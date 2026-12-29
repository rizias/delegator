import { spawnSync, spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { isFsErrorCode } from './ports.js';
import type { SpawnSpec } from './types.js';

const binaryCache = new Map<string, string | null>();

const EXIT_DRAIN_MS = 3000;

export function resolveBinary(name: string): string | null {
  if (binaryCache.has(name)) return binaryCache.get(name)!;
  if (isAbsolute(name)) {
    let resolved: string | null = null;
    try {
      if (statSync(name).isFile()) {
        if (process.platform !== 'win32') accessSync(name, constants.X_OK);
        resolved = process.platform === 'win32' ? preferExecutableSibling(name) : name;
      }
    } catch (err) {
      if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM')) return null;
      throw err;
    }
    binaryCache.set(name, resolved);
    return resolved;
  }
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  const result = spawnSync(cmd, [name], { encoding: 'utf8', windowsHide: true });
  const lines =
    result.status === 0
      ? result.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length > 0)
      : [];
  const trimmed =
    process.platform === 'win32'
      ? (lines.find((l) => /\.(exe|com|cmd|bat)$/i.test(l)) ?? lines[0] ?? null)
      : (lines[0] ?? null);
  const resolved = process.platform === 'win32' ? preferExecutableSibling(trimmed) : trimmed;
  binaryCache.set(name, resolved);
  return resolved;
}

export function preferExecutableSibling(resolved: string | null): string | null {
  if (!resolved || !/\.ps1$/i.test(resolved)) return resolved;
  for (const ext of ['.cmd', '.bat', '.exe']) {
    const sibling = resolved.slice(0, -4) + ext;
    if (existsSync(sibling)) return sibling;
  }
  return resolved;
}

export interface SpawnedProc {
  pid: number;
  wait(): Promise<{ exitCode: number | null; signal: string | null }>;
  killed: boolean;
}

const CREDENTIAL_ENV =
  /API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|_KEY$|_PAT$/i;

export function workerEnv(
  specEnv?: Record<string, string>,
  preserveEnv?: string[],
  clearEnv?: string[],
): NodeJS.ProcessEnv {
  const keep = preserveEnv ?? [];
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (CREDENTIAL_ENV.test(k) && !keep.some((p) => k.startsWith(p))) continue;
    out[k] = v;
  }
  const merged: NodeJS.ProcessEnv = { ...out, ...specEnv };
  if (process.platform === 'win32') {
    for (const name of clearEnv ?? []) {
      const lower = name.toLowerCase();
      for (const k of Object.keys(merged)) if (k.toLowerCase() === lower) delete merged[k];
    }
  } else {
    for (const name of clearEnv ?? []) delete merged[name];
  }
  return merged;
}

export function describeSpawn(spec: SpawnSpec, secret?: string): string {
  const args = secret ? spec.args.map((a) => a.split(secret).join('<secret>')) : spec.args;
  return `spawn: ${[spec.command, ...args].join(' ')} (cwd: ${spec.cwd})`;
}

export function spawnStreaming(
  spec: SpawnSpec,
  onLine: (line: string, stream: 'stdout' | 'stderr') => void,
): SpawnedProc {
  const env = workerEnv(spec.env, spec.preserveEnv, spec.clearEnv);

  let command = spec.command;
  let args = spec.args;
  let useShell = false;
  const windowsVerbatimArguments = false;

  const resolved = resolveBinary(spec.command);

  if (process.platform === 'win32' && resolved !== null) {
    const lower = resolved.toLowerCase();
    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
      command = process.env.ComSpec ?? 'cmd.exe';
      args = ['/d', '/s', '/c', resolved, ...spec.args];
      useShell = false;
    } else if (lower.endsWith('.ps1')) {
      command = 'powershell.exe';
      args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolved, ...spec.args];
      useShell = false;
    } else {
      command = resolved;
    }
  } else if (resolved !== null) {
    command = resolved;
  }

  const child = spawn(command, args, {
    cwd: spec.cwd,
    env,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: [spec.stdinData !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    shell: useShell,
    windowsVerbatimArguments,
  });

  if (spec.stdinData !== undefined && child.stdin) {
    child.stdin.on('error', () => {});
    child.stdin.write(spec.stdinData);
    child.stdin.end();
  }

  const pid = child.pid ?? 0;
  let _killed = false;

  const rl_stdout = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  const rl_stderr = createInterface({ input: child.stderr!, crlfDelay: Infinity });

  rl_stdout.on('line', (line) => onLine(line, 'stdout'));
  rl_stderr.on('line', (line) => onLine(line, 'stderr'));

  const waitPromise = new Promise<{ exitCode: number | null; signal: string | null }>((resolve, reject) => {
    child.on('error', (err) => {
      _killed = true;
      reject(err);
    });

    child.on('close', (exitCode, signal) => {
      resolve({ exitCode, signal });
    });
    child.on('exit', (exitCode, signal) => {
      setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve({ exitCode, signal });
      }, EXIT_DRAIN_MS).unref();
    });
  });

  const proc: SpawnedProc = {
    get pid() {
      return pid;
    },
    wait() {
      return waitPromise;
    },
    get killed() {
      return _killed;
    },
  };

  return proc;
}

export interface ProcessPort {
  readonly platform: NodeJS.Platform;
  kill(pid: number, signal?: NodeJS.Signals | number): unknown;
  spawnSync(
    command: string,
    args?: readonly string[],
    options?: Parameters<typeof spawnSync>[2],
  ): { status: number | null; stdout: string | Buffer | null; stderr?: string | Buffer | null; error?: Error };
  readFileSync(file: string, encoding: BufferEncoding): string;
}

export const defaultProcessPort: ProcessPort = {
  get platform(): NodeJS.Platform {
    return process.platform;
  },
  kill: (pid, signal) => process.kill(pid, signal),
  spawnSync: (command, args, options) => spawnSync(command, args, options),
  readFileSync: (file, encoding) => readFileSync(file, encoding),
};

function isZombie(pid: number, proc: ProcessPort): boolean {
  if (proc.platform === 'linux') {
    try {
      const stat = proc.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z';
    } catch (err) {
      if (isFsErrorCode(err, 'ENOENT', 'EACCES', 'EPERM', 'ESRCH') || err instanceof Error) return false;
      throw err;
    }
  }
  if (proc.platform === 'darwin') {
    try {
      const result = proc.spawnSync('/bin/ps', ['-p', String(pid), '-o', 'state='], {
        encoding: 'utf8',
        windowsHide: true,
        shell: false,
      });
      if (result.status !== 0 || result.error || typeof result.stdout !== 'string') return false;
      return /^Z[+<>AELNSsVWX]*$/.test(result.stdout.trim());
    } catch (err) {
      if (isFsErrorCode(err, 'ENOENT', 'EACCES', 'EPERM') || err instanceof Error) return false;
      throw err;
    }
  }
  return false;
}

export function processAlive(pid: number, proc: ProcessPort = defaultProcessPort): boolean {
  try {
    proc.kill(pid, 0);
  } catch (e) {
    return isFsErrorCode(e, 'EPERM');
  }
  return !isZombie(pid, proc);
}

export async function killTree(pid: number): Promise<{ terminated: boolean }> {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T'], { encoding: 'utf8', windowsHide: true });
    await new Promise<void>((r) => setTimeout(r, 3000));
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
  } else {
    const tryKill = (sig: NodeJS.Signals): void => {
      try {
        process.kill(-pid, sig);
      } catch (e) {
        const err = e as NodeJS.ErrnoException;
        if (err.code !== 'ESRCH') {
          try {
            process.kill(pid, sig);
          } catch (e2) {
            const err2 = e2 as NodeJS.ErrnoException;
            if (err2.code !== 'ESRCH') throw err2;
          }
        }
      }
    };

    tryKill('SIGTERM');
    await new Promise<void>((r) => setTimeout(r, 5000));
    tryKill('SIGKILL');
  }
  for (let i = 0; i < 20 && processAlive(pid); i++) {
    await new Promise<void>((r) => setTimeout(r, 100));
  }
  return { terminated: !processAlive(pid) };
}
