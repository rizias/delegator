import { accessSync, closeSync, constants, existsSync, openSync, readFileSync, statSync } from 'node:fs';
import { delimiter as hostPathDelimiter, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { spawnChild, spawnChildSync } from './node-spawn.js';
import {
  DEFAULT_EXIT_DRAIN_MS,
  killTreeGraceMs,
  type SpawnedProc,
  defaultClock,
  isFsErrorCode,
  type ClockPort,
  type FsPort,
  type LoggedCommandExit,
  type LoggedCommandHandle,
  type ProcessPort,
  type SpawnPort,
} from './ports.js';
import type { ErrorEntry, SpawnSpec } from './types.js';

export const WINDOWS_CMD_MAX_LENGTH = 8191;
export const WINDOWS_PATH_HEADROOM = 1024;
export const WINDOWS_SAFE_PATH_LIMIT = WINDOWS_CMD_MAX_LENGTH - WINDOWS_PATH_HEADROOM;

function pathDelimiterFor(platform: NodeJS.Platform): string {
  if (platform === process.platform) return hostPathDelimiter;
  return platform === 'win32' ? ';' : ':';
}

function isPathEnvKey(key: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? key.toLowerCase() === 'path' : key === 'PATH';
}

export function normalizePathValue(value: string, platform: NodeJS.Platform = process.platform): string {
  const isWin = platform === 'win32';
  const delimiter = pathDelimiterFor(platform);
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of value.split(delimiter)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const isDriveRoot = isWin && /^[A-Za-z]:[\\/]+$/.test(trimmed);
    const isRoot = isWin ? /^[\\/]+$/.test(trimmed) : /^\/+$/.test(trimmed);
    const entry = isDriveRoot
      ? `${trimmed.slice(0, 2)}\\`
      : isRoot
        ? isWin
          ? '\\'
          : '/'
        : isWin
          ? trimmed.replace(/[\\/]+$/, '')
          : trimmed.replace(/\/+$/, '');
    const key = isWin ? entry.replaceAll('/', '\\').toLowerCase() : entry;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(entry);
  }
  return kept.join(delimiter);
}

export function hasEnvPath(env: NodeJS.ProcessEnv | undefined, platform: NodeJS.Platform = process.platform): boolean {
  if (!env) return false;
  return Object.entries(env).some(([key, value]) => value !== undefined && isPathEnvKey(key, platform));
}

export function getEnvPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | undefined {
  const delimiter = pathDelimiterFor(platform);
  const values: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (isPathEnvKey(key, platform) && value !== undefined) values.push(value);
  }
  return values.length > 0 ? normalizePathValue(values.join(delimiter), platform) : undefined;
}

export function normalizeEnvPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const delimiter = pathDelimiterFor(platform);
  const out: NodeJS.ProcessEnv = {};
  const pathValues: string[] = [];
  let sawPathKey = false;
  for (const [key, value] of Object.entries(env)) {
    if (isPathEnvKey(key, platform)) {
      if (value !== undefined) {
        sawPathKey = true;
        pathValues.push(value);
      }
      continue;
    }
    out[key] = value;
  }
  if (sawPathKey) {
    out.PATH = normalizePathValue(pathValues.join(delimiter), platform);
  }
  return out;
}

export interface EnvironmentPreflightInput {
  readonly command: string;
  readonly repo?: string;
  readonly worktree?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly resolveBinary: SpawnPort['resolveBinary'];
  readonly fs: Pick<FsPort, 'lstatSync' | 'statSync'>;
  readonly depsCopied?: boolean;
  readonly checkBinaries?: boolean;
}

export interface EnvironmentPreflightFailure {
  readonly errType: ErrorEntry['type'];
  readonly reason: string;
}

type EntryProbe = { state: 'missing' } | { state: 'error'; code: string } | { state: 'ok'; directory: boolean };

function probeEntry(fs: Pick<FsPort, 'lstatSync' | 'statSync'>, target: string): EntryProbe {
  try {
    const entry = fs.lstatSync(target);
    if (!entry) return { state: 'missing' };
    const isLink = typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink();
    const resolved = isLink ? fs.statSync(target) : entry;
    if (!resolved) return { state: 'error', code: 'ENOENT' };
    return { state: 'ok', directory: resolved.isDirectory() };
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR')) return { state: 'missing' };
    if (isFsErrorCode(err, 'EACCES', 'EPERM', 'ELOOP')) {
      return { state: 'error', code: String((err as NodeJS.ErrnoException).code) };
    }
    throw err;
  }
}

function lstatExists(
  fs: Pick<FsPort, 'lstatSync'>,
  target: string,
): { state: 'missing' } | { state: 'present' } | { state: 'error'; code: string } {
  try {
    return fs.lstatSync(target) ? { state: 'present' } : { state: 'missing' };
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR')) return { state: 'missing' };
    if (isFsErrorCode(err, 'EACCES', 'EPERM', 'ELOOP')) {
      return { state: 'error', code: String((err as NodeJS.ErrnoException).code) };
    }
    throw err;
  }
}

function checkWorktreeDeps(input: EnvironmentPreflightInput): EnvironmentPreflightFailure | null {
  if (!input.worktree) return null;
  const nodeModulesDir = join(input.worktree, 'node_modules');
  const nm = probeEntry(input.fs, nodeModulesDir);
  if (nm.state === 'missing') {
    if (input.depsCopied) {
      return {
        errType: 'internal',
        reason: `pre-flight failed: node_modules is missing in worktree (${nodeModulesDir})`,
      };
    }
    return null;
  }
  if (nm.state === 'error' || !nm.directory) {
    return {
      errType: 'internal',
      reason: `pre-flight failed: node_modules is not a readable directory in worktree (${nodeModulesDir})`,
    };
  }
  const binDir = join(nodeModulesDir, '.bin');
  const binLink = lstatExists(input.fs, binDir);
  if (binLink.state === 'error') {
    return {
      errType: 'internal',
      reason: `pre-flight failed: node_modules/.bin is unreadable in worktree (${binDir}: ${binLink.code})`,
    };
  }
  if (binLink.state === 'present') {
    const bin = probeEntry(input.fs, binDir);
    if (bin.state !== 'ok' || !bin.directory) {
      return {
        errType: 'internal',
        reason: `pre-flight failed: node_modules/.bin is broken or not a directory in worktree (${binDir})`,
      };
    }
    return null;
  }
  if (input.repo) {
    const sourceBin = probeEntry(input.fs, join(input.repo, 'node_modules', '.bin'));
    if (sourceBin.state === 'ok' && sourceBin.directory) {
      return {
        errType: 'internal',
        reason: `pre-flight failed: node_modules/.bin is missing in worktree (${binDir})`,
      };
    }
  }
  return null;
}

export function preflightWorkerEnvironment(input: EnvironmentPreflightInput): EnvironmentPreflightFailure | null {
  const normalizedEnv = normalizeEnvPath(input.env, input.platform);
  if (input.platform === 'win32') {
    const pathValue = getEnvPath(normalizedEnv, input.platform);
    if (pathValue !== undefined && pathValue.length > WINDOWS_SAFE_PATH_LIMIT) {
      const entries = pathValue.split(pathDelimiterFor(input.platform)).filter(Boolean).length;
      return {
        errType: 'internal',
        reason:
          `pre-flight failed: Windows PATH is still ${pathValue.length} chars (${entries} unique entries) ` +
          `after deduplication, exceeding the safe ${WINDOWS_SAFE_PATH_LIMIT}-char limit ` +
          `(cmd.exe max ${WINDOWS_CMD_MAX_LENGTH} with ${WINDOWS_PATH_HEADROOM}-char headroom for nested ` +
          'node_modules/.bin); remove unused entries from your user/system PATH',
      };
    }
  }
  if (input.checkBinaries !== false) {
    const checks: Array<{ name: string; reason: string }> = [
      {
        name: input.command,
        reason: `pre-flight failed: worker CLI binary "${input.command}" not found on PATH`,
      },
      {
        name: 'node',
        reason: 'pre-flight failed: required binary "node" not found on PATH',
      },
      {
        name: 'git',
        reason: 'pre-flight failed: required binary "git" not found on PATH',
      },
    ];
    for (const check of checks) {
      if (input.resolveBinary(check.name, { env: normalizedEnv }) === null) {
        return { errType: 'cli-missing', reason: check.reason };
      }
    }
  }
  return checkWorktreeDeps(input);
}

const binaryCache = new Map<string, string | null>();

export type { SpawnedProc } from './ports.js';

function findOnPath(name: string, env?: NodeJS.ProcessEnv): string | null {
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  const childEnv = normalizeEnvPath(env ?? process.env);
  const result = spawnChildSync(cmd, [name], { encoding: 'utf8', windowsHide: true, env: childEnv });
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
  return process.platform === 'win32' ? preferExecutableSibling(trimmed) : trimmed;
}

export function resolveBinary(name: string, opts?: { env?: NodeJS.ProcessEnv; bypassCache?: boolean }): string | null {
  const cacheable = !opts?.bypassCache && !opts?.env;
  if (cacheable && binaryCache.has(name)) return binaryCache.get(name)!;
  let resolved: string | null = null;
  if (isAbsolute(name)) {
    try {
      if (statSync(name).isFile()) {
        if (process.platform !== 'win32') accessSync(name, constants.X_OK);
        resolved = process.platform === 'win32' ? preferExecutableSibling(name) : name;
      }
    } catch (err) {
      if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM')) return null;
      throw err;
    }
  } else {
    resolved = findOnPath(name, opts?.env);
  }
  if (cacheable) binaryCache.set(name, resolved);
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

const CREDENTIAL_ENV =
  /API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|_KEY$|_PAT$/i;

function mergeEnvWithSpec(
  host: NodeJS.ProcessEnv,
  specEnv: Record<string, string> | undefined,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  if (!specEnv) return { ...host };
  const out: NodeJS.ProcessEnv = { ...host };
  if (hasEnvPath(specEnv, platform)) {
    for (const key of Object.keys(out)) {
      if (isPathEnvKey(key, platform)) delete out[key];
    }
  }
  return { ...out, ...specEnv };
}

function clearEnvKeys(env: NodeJS.ProcessEnv, clearEnv: string[] | undefined, platform: NodeJS.Platform): void {
  if (!clearEnv?.length) return;
  if (platform === 'win32') {
    for (const name of clearEnv) {
      const lower = name.toLowerCase();
      for (const k of Object.keys(env)) if (k.toLowerCase() === lower) delete env[k];
    }
    return;
  }
  for (const name of clearEnv) delete env[name];
}

export function workerEnv(
  specEnv?: Record<string, string>,
  preserveEnv?: string[],
  clearEnv?: string[],
  opts?: { baseEnv?: NodeJS.ProcessEnv; platform?: NodeJS.Platform },
): NodeJS.ProcessEnv {
  const platform = opts?.platform ?? process.platform;
  const baseEnv = opts?.baseEnv ?? process.env;
  const keep = preserveEnv ?? [];
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (CREDENTIAL_ENV.test(k) && !keep.some((p) => k.startsWith(p))) continue;
    out[k] = v;
  }
  const merged = normalizeEnvPath(mergeEnvWithSpec(out, specEnv, platform), platform);
  clearEnvKeys(merged, clearEnv, platform);
  return merged;
}

export function describeSpawn(spec: SpawnSpec, secret?: string): string {
  const args = secret ? spec.args.map((a) => a.split(secret).join('<secret>')) : spec.args;
  return `spawn: ${[spec.command, ...args].join(' ')} (cwd: ${spec.cwd})`;
}

export function spawnStreaming(
  spec: SpawnSpec,
  onLine: (line: string, stream: 'stdout' | 'stderr') => void,
  opts?: { exitDrainMs?: number; clock?: Pick<ClockPort, 'setTimeout'> },
): SpawnedProc {
  const env = workerEnv(spec.env, spec.preserveEnv, spec.clearEnv);

  let command = spec.command;
  let args = spec.args;
  let useShell = false;
  const windowsVerbatimArguments = false;

  const resolved = resolveBinary(spec.command, hasEnvPath(spec.env) ? { env } : undefined);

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

  const child = spawnChild(command, args, {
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
      const handle = (opts?.clock ?? defaultClock).setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve({ exitCode, signal });
      }, opts?.exitDrainMs ?? DEFAULT_EXIT_DRAIN_MS);
      handle.unref?.();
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

export type { ProcessPort } from './ports.js';

export const defaultProcessPort: ProcessPort = {
  get platform(): NodeJS.Platform {
    return process.platform;
  },
  kill: (pid, signal) => process.kill(pid, signal),
  spawnSync: spawnChildSync,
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

function sendTreeSignal(pid: number, proc: ProcessPort, signal: 'SIGTERM' | 'SIGKILL'): void {
  if (proc.platform === 'win32') {
    const args = ['/PID', String(pid), '/T'];
    if (signal === 'SIGKILL') args.push('/F');
    proc.spawnSync('taskkill', args, { encoding: 'utf8', windowsHide: true });
    return;
  }
  try {
    proc.kill(-pid, signal);
  } catch {
    try {
      proc.kill(pid, signal);
    } catch (error) {
      if (!isFsErrorCode(error, 'ESRCH')) throw error;
    }
  }
}

function sleepAsync(clock: ClockPort, ms: number): Promise<void> {
  return new Promise((resolve) => clock.setTimeout(resolve, ms));
}

function leaderState(pid: number, proc: ProcessPort): 'alive' | 'zombie' | 'gone' {
  try {
    proc.kill(pid, 0);
  } catch (e) {
    return isFsErrorCode(e, 'EPERM') ? 'alive' : 'gone';
  }
  return isZombie(pid, proc) ? 'zombie' : 'alive';
}

function groupExists(pid: number, proc: ProcessPort): boolean {
  try {
    proc.kill(-pid, 0);
    return true;
  } catch (e) {
    return isFsErrorCode(e, 'EPERM');
  }
}

function hasLiveGroupDescendant(pid: number, proc: ProcessPort): boolean {
  let result: ReturnType<ProcessPort['spawnSync']>;
  try {
    result = proc.spawnSync('/bin/ps', ['-g', String(pid), '-o', 'pid=,state='], {
      encoding: 'utf8',
      shell: false,
    });
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT', 'EACCES', 'EPERM') || err instanceof Error) return false;
    throw err;
  }
  if (result.status !== 0 || result.error || typeof result.stdout !== 'string') return false;
  return result.stdout
    .split(/\r?\n/)
    .map((line) => /^(\d+)\s+(\S+)$/.exec(line.trim()))
    .some((m) => m !== null && Number(m[1]) !== pid && !/^Z/.test(m[2]!));
}

function treeAlive(pid: number, proc: ProcessPort): boolean {
  const state = leaderState(pid, proc);
  if (state === 'alive') return true;
  if (proc.platform === 'win32') return false;
  return state === 'gone' ? groupExists(pid, proc) : hasLiveGroupDescendant(pid, proc);
}

async function waitForExit(
  pid: number,
  proc: ProcessPort,
  clock: ClockPort,
  pollMs: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = clock.now() + timeoutMs;
  while (treeAlive(pid, proc)) {
    const remaining = deadline - clock.now();
    if (remaining <= 0) return false;
    await sleepAsync(clock, Math.min(pollMs, remaining));
  }
  return true;
}

export async function killTree(
  pid: number,
  opts?: { graceMs?: number; pollMs?: number; clock?: ClockPort; proc?: ProcessPort },
): Promise<{ terminated: boolean }> {
  const proc = opts?.proc ?? defaultProcessPort;
  const clock = opts?.clock ?? defaultClock;
  const pollMs = Math.max(1, opts?.pollMs ?? 50);
  const graceMs = opts?.graceMs ?? killTreeGraceMs(proc.platform);
  sendTreeSignal(pid, proc, 'SIGTERM');
  if (await waitForExit(pid, proc, clock, pollMs, graceMs)) return { terminated: true };

  sendTreeSignal(pid, proc, 'SIGKILL');
  const forcedPollMs = Math.min(pollMs, 100);
  return { terminated: await waitForExit(pid, proc, clock, forcedPollMs, 20 * forcedPollMs) };
}

export function spawnLoggedCommand(
  file: string,
  args: readonly string[],
  cwd: string,
  logFile: string,
  env?: NodeJS.ProcessEnv,
): LoggedCommandHandle {
  const fd = openSync(logFile, 'w');
  try {
    const child = spawnChild(file, [...args], {
      cwd,
      env: normalizeEnvPath(env ?? process.env),
      detached: process.platform !== 'win32',
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
    const exited = new Promise<LoggedCommandExit>((resolve) => {
      child.once('close', (status, signal) => resolve({ status, signal }));
      child.once('error', (spawnError) => resolve({ status: null, signal: null, spawnError }));
    });
    return {
      pid: child.pid,
      exited,
      forceKill: () => {
        child.kill('SIGKILL');
      },
    };
  } catch (error) {
    const spawnError = error instanceof Error ? error : new Error(String(error));
    return {
      exited: Promise.resolve({ status: null, signal: null, spawnError }),
      forceKill: () => {},
    };
  } finally {
    closeSync(fd);
  }
}
