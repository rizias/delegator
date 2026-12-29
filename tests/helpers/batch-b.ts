import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import type {
  DelegatorConfig,
  ProviderConfig,
  RuntimeArg,
  RuntimeContext,
  RuntimeDescriptor,
  TierConfig,
  WorkerConfig,
  WorkerEvent,
  WorkerRuntimeAdapter,
} from '../../src/types.ts';
import { gitExec, makeTempDir } from './git.ts';

export const DEFAULT_BRIEF = '## Goal\nwrite out.txt\n## Definition of done\nout.txt exists\n';

export function makeRepo(
  prefix = 'dlg-repo-',
  seedFiles: Record<string, string> = { 'seed.txt': 'seed\n' },
  forceAddFiles: string[] = [],
): string {
  const dir = makeTempDir(prefix);
  gitExec(dir, 'init', '-q');
  gitExec(dir, 'config', 'user.email', 'test@example.com');
  gitExec(dir, 'config', 'user.name', 'test');
  gitExec(dir, 'config', 'commit.gpgsign', 'false');
  for (const [name, content] of Object.entries(seedFiles)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  gitExec(dir, 'add', '-A');
  for (const name of forceAddFiles) {
    gitExec(dir, 'add', '-f', name);
  }
  gitExec(dir, 'commit', '-q', '-m', 'seed');
  return dir;
}

export interface BaseConfigOptions {
  policy?: DelegatorConfig['defaults']['policy'];
  wallClockMs?: number;
  stallSeconds?: number;
  silenceKillSeconds?: number;
  keepRuns?: number;
  worktreeRetention?: DelegatorConfig['defaults']['worktreeRetention'];
  queueTimeoutSeconds?: number;
  queuePollSeconds?: number;
  retries?: DelegatorConfig['defaults']['retries'];
  breaker?: DelegatorConfig['defaults']['breaker'];
  providers?: Record<string, ProviderConfig>;
  workers?: Record<string, WorkerConfig>;
  tiers?: Record<string, TierConfig>;
  runtimes?: Record<string, RuntimeDescriptor>;
}

function makeDefaultConfig(opts: BaseConfigOptions): DelegatorConfig['defaults'] {
  return {
    policy: opts.policy ?? 'review',
    budget: { wallClockMs: opts.wallClockMs ?? 30_000 },
    checkpointSeconds: 90,
    stallSeconds: opts.stallSeconds ?? 120,
    silenceKillSeconds: opts.silenceKillSeconds ?? 300,
    keepRuns: opts.keepRuns ?? 50,
    worktreeRetention: opts.worktreeRetention ?? 'keep-unfinished',
    deps: { mode: 'copy', copyConcurrency: 4 },
    continue: { keepWorktreeMs: 86_400_000, cacheTtlWarnMs: 300_000 },
    worktrees: { maxBytes: null, gcIntervalMs: 3_600_000, abandonedUnfinishedMs: 604_800_000, autoGc: false },
    queueTimeoutSeconds: opts.queueTimeoutSeconds ?? 5,
    queuePollSeconds: opts.queuePollSeconds ?? 1,
    autoApply: { maxFiles: 10, maxLines: 400 },
    retries: opts.retries ?? { rateLimit: 0, server: 0 },
    breaker: opts.breaker ?? { failures: 3, cooldownMs: 600_000 },
    keyCooldownMs: 900_000,
  };
}

export function makeBaseConfig(opts: BaseConfigOptions = {}): DelegatorConfig {
  return {
    version: 1,
    defaults: makeDefaultConfig(opts),
    privacy: { sensitivePaths: [] },
    providers: opts.providers ?? { anth: { kind: 'anthropic', auth: 'subscription' } },
    workers: opts.workers ?? { w1: { provider: 'anth', model: 'm1', runtime: 'claude' } },
    tiers: opts.tiers ?? { t: { chain: ['w1'], fallback: 'report' } },
    ...(opts.runtimes ? { runtimes: opts.runtimes } : {}),
  };
}

export function makeScriptRuntime(id: string, script: string): WorkerRuntimeAdapter {
  return {
    id,
    binary: 'node',
    buildSpawn: (ctx: RuntimeContext) => ({
      command: 'node',
      args: ['-e', script],
      env: {},
      cwd: ctx.worktree,
      stdinData: ctx.brief,
    }),
    parseLine: (line: string, stream: 'stdout' | 'stderr'): WorkerEvent => ({
      ts: Date.now(),
      stream,
      kind: 'output',
      raw: line,
    }),
    finalSummary: (tail: string) => tail || `summary ${id}`,
    finalUsage: () => ({}),
  };
}

export interface StubRuntimeOptions {
  stderr?: string;
  stdout?: string;
  exit?: number;
  writeFile?: string | null;
}

export function makeStubRuntime(id: string, opts: StubRuntimeOptions = {}): WorkerRuntimeAdapter {
  const lines: string[] = [];
  if (opts.writeFile) {
    lines.push(`require('node:fs').writeFileSync(${JSON.stringify(opts.writeFile)},'from ${id}');`);
  }
  if (opts.stdout) lines.push(`process.stdout.write(${JSON.stringify(opts.stdout)});`);
  if (opts.stderr) lines.push(`process.stderr.write(${JSON.stringify(opts.stderr)});`);
  lines.push(`process.exit(${opts.exit ?? 0});`);
  return makeScriptRuntime(id, lines.join(''));
}

export function requireDefined<T>(value: T | undefined | null, label = 'value'): T {
  assert.ok(value !== undefined && value !== null, `expected ${label} to be defined`);
  return value;
}

export function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export async function withPatchedFetch<T>(impl: typeof fetch, run: () => Promise<T>): Promise<T> {
  const orig = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await run();
  } finally {
    globalThis.fetch = orig;
  }
}

export function extractHeaders(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!init?.headers) return out;
  const entries = new Headers(init.headers);
  entries.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

export function tryCreateSymlink(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath);
    return true;
  } catch {
    return false;
  }
}

export function assertSymlinkOmitted(snapshotDir: string, created: boolean, name: string): void {
  if (created) {
    assert.ok(!fs.existsSync(path.join(snapshotDir, name)));
  }
}

export function disabledTargetLines(target: string): string[] {
  if (target.startsWith('      ')) {
    return ['providers:', '  p:', '    protocol: openai', '    auth: none', '    models:', target, 'workers: {}'];
  }
  return ['providers:', '  p:', '    protocol: openai', '    auth: none', target, '    models: [a]', 'workers: {}'];
}

export function assertAllIncluded(text: string, needles: string[]): void {
  for (const needle of needles) {
    assert.ok(text.includes(needle), `expected output to include ${JSON.stringify(needle)}`);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function killPidSafe(pid: number | undefined, signal: NodeJS.Signals | number = 'SIGKILL'): void {
  if (pid === undefined) return;
  try {
    process.kill(pid, signal);
  } catch {}
}

export function killOrphanFromPidFile(pidFile: string): void {
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    if (Number.isFinite(pid) && pid > 0) process.kill(pid);
  } catch {}
}

export function makeFakeWorkerBinary(binDir: string, pidFile: string): void {
  const script =
    `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
    `process.stdout.write(JSON.stringify({ type: 'text', data: 'working' }) + '\\n');\n` +
    `setInterval(() => {}, 1000);\n`;
  fs.writeFileSync(path.join(binDir, 'worker.cjs'), script);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'fakeworker.cmd'), '@node "%~dp0worker.cjs"\r\n');
  } else {
    fs.writeFileSync(path.join(binDir, 'fakeworker'), '#!/bin/sh\nexec node "$(dirname "$0")/worker.cjs"\n', {
      mode: 0o755,
    });
  }
}

export async function waitForPidFile(pidFile: string, timeoutMs = 120_000, pollMs = 100): Promise<number> {
  const attempts = Math.ceil(timeoutMs / pollMs);
  for (let i = 0; i < attempts && !fs.existsSync(pidFile); i++) {
    await sleep(pollMs);
  }
  assert.ok(fs.existsSync(pidFile), `the worker started within ${Math.round(timeoutMs / 1000)} s`);
  return Number(fs.readFileSync(pidFile, 'utf8'));
}

export async function waitForPidGone(pid: number, seconds: number, pollMs = 100): Promise<boolean> {
  const attempts = seconds * Math.round(1000 / pollMs);
  for (let i = 0; i < attempts && isPidAlive(pid); i++) {
    await sleep(pollMs);
  }
  return !isPidAlive(pid);
}

export function collectKillRequests(home: string): Array<{ reason?: string; killed?: number[] }> {
  const found: Array<{ reason?: string; killed?: number[] }> = [];
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name === 'kill-request.json') {
        found.push(JSON.parse(fs.readFileSync(full, 'utf8')) as { reason?: string; killed?: number[] });
      }
    }
  };
  walk(home);
  return found;
}

export function readPidsFromFiles(pidFiles: string[]): number[] {
  return pidFiles.filter((f) => fs.existsSync(f)).map((f) => Number(fs.readFileSync(f, 'utf8')));
}

export function withChdir<T>(dir: string, fn: () => T): T {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return fn();
  } finally {
    process.chdir(previous);
  }
}

export interface RunDirEntry {
  id: string;
  dir: string;
}

export function listRunDirs(home: string): RunDirEntry[] {
  const projects = path.join(home, 'projects');
  if (!fs.existsSync(projects)) return [];
  return fs.readdirSync(projects).flatMap((p) =>
    fs
      .readdirSync(path.join(projects, p))
      .filter((n) => n.startsWith('dlg_'))
      .map((n) => ({ id: n, dir: path.join(projects, p, n) })),
  );
}

export async function waitForRunningRun(
  home: string,
  known: Set<string>,
  maxAttempts = 300,
  pollMs = 100,
): Promise<RunDirEntry> {
  for (let i = 0; i < maxAttempts; i++) {
    for (const r of listRunDirs(home)) {
      if (known.has(r.id)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(r.dir, 'meta.json'), 'utf8')) as {
          state?: string;
          pid?: number;
        };
        if (meta.state === 'running' && meta.pid) return r;
      } catch {}
    }
    await sleep(pollMs);
  }
  throw new Error('run never reached running state');
}

export function buildOrphanWorkerScript(pidFile: string, exitAfterOutput: boolean): string {
  const orphan =
    'const c=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},60000)"],' +
    '{detached:true,stdio:["ignore","inherit","inherit"],windowsHide:true});' +
    `require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(c.pid));c.unref();`;
  const output = `process.stdout.write(${JSON.stringify(JSON.stringify({ type: 'text', data: 'done' }) + '\n')});`;
  return orphan + output + (exitAfterOutput ? '' : 'setInterval(()=>{},1000);');
}

export function withTempDir<T>(prefix: string, run: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function buildModelChainLines(count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const suffix = i + 1 < count ? `{ fallback: p/m${i + 1} }` : '{}';
    return `      m${i}: ${suffix}`;
  });
}

export interface ProcessMockOptions {
  platform: NodeJS.Platform;
  kill: (target: number, signal?: NodeJS.Signals | number) => unknown;
  spawnSync: (
    command: string,
    args?: readonly string[],
    options?: childProcess.SpawnSyncOptions,
  ) => Partial<childProcess.SpawnSyncReturns<string | null>>;
  readFileSync?: (file: fs.PathOrFileDescriptor, encoding?: BufferEncoding) => string;
}

export async function withProcessMocks(opts: ProcessMockOptions, run: () => Promise<void>): Promise<void> {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  const killDescriptor = Object.getOwnPropertyDescriptor(process, 'kill');
  const spawnSyncDescriptor = Object.getOwnPropertyDescriptor(childProcess, 'spawnSync');
  const readFileSyncDescriptor = Object.getOwnPropertyDescriptor(fs, 'readFileSync');

  try {
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: opts.platform });
    Object.defineProperty(process, 'kill', { ...killDescriptor, value: opts.kill });
    Object.defineProperty(childProcess, 'spawnSync', { ...spawnSyncDescriptor, value: opts.spawnSync });
    if (opts.readFileSync) {
      Object.defineProperty(fs, 'readFileSync', { ...readFileSyncDescriptor, value: opts.readFileSync });
    }
    syncBuiltinESMExports();
    await run();
  } finally {
    if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor);
    if (killDescriptor) Object.defineProperty(process, 'kill', killDescriptor);
    if (spawnSyncDescriptor) Object.defineProperty(childProcess, 'spawnSync', spawnSyncDescriptor);
    if (readFileSyncDescriptor) Object.defineProperty(fs, 'readFileSync', readFileSyncDescriptor);
    syncBuiltinESMExports();
  }
}

export function opencodeSessionCtx(baseCtx: RuntimeContext, mode: 'new' | 'resume', effort?: string): RuntimeContext {
  return {
    ...baseCtx,
    resolved: {
      ...baseCtx.resolved,
      worker: { ...baseCtx.resolved.worker, reasoningEffort: effort },
    },
    ...(mode === 'resume' ? { session: { mode: 'resume', id: 'saved-session', source: 'parsed' } } : {}),
  };
}

export function assertOpenCodeV2Flags(
  args: string[],
  mode: 'new' | 'resume',
  effort: string | undefined,
  brief: string,
): void {
  const expectedModel = effort ? 'provider/model#high' : 'provider/model';
  assert.equal(args[args.indexOf('-m') + 1], expectedModel);
  assert.ok(args.includes('--auto'));
  for (const flag of ['--pure', '--variant', '--dangerously-skip-permissions']) {
    assert.ok(!args.includes(flag), flag);
  }
  if (mode === 'resume') {
    assert.equal(args[args.indexOf('--session') + 1], 'saved-session');
  }
  assert.equal(args.at(-1), brief);
}

export function verifyOpenCodeVersionMatrix(
  dir: string,
  descriptor: RuntimeDescriptor,
  baseCtx: RuntimeContext,
  buildAdapter: (id: string, desc: RuntimeDescriptor) => WorkerRuntimeAdapter,
): void {
  for (const [major, version] of [
    [1, '1.18.34'],
    [2, 'opencode v2.4.1'],
  ] as const) {
    const command = path.join(dir, `opencode${major}.cmd`);
    fs.writeFileSync(command, `@echo off\r\necho ${version}\r\n`);
    const runtime = buildAdapter('opencode', { ...descriptor, command });
    const ctx: RuntimeContext = {
      ...baseCtx,
      resolved: { ...baseCtx.resolved, worker: { ...baseCtx.resolved.worker, extraArgs: [] } },
    };
    const args = runtime.buildSpawn(ctx).args;
    assert.equal(args.includes('--standalone'), major === 2);
    assert.equal(args.includes('--auto'), major === 2);
    assert.equal(args.includes('--pure'), major === 1);
    assert.equal(args[args.indexOf('-m') + 1], major === 2 ? 'provider/model#high' : 'provider/model');
    assert.equal(args.at(-1), 'BRIEF');
    if (major === 2) {
      assertOpenCodeV2StandaloneOverrides(command, descriptor, ctx, buildAdapter);
    }
  }
}

function assertOpenCodeV2StandaloneOverrides(
  command: string,
  descriptor: RuntimeDescriptor,
  ctx: RuntimeContext,
  buildAdapter: (id: string, desc: RuntimeDescriptor) => WorkerRuntimeAdapter,
): void {
  const runtime = buildAdapter('opencode', { ...descriptor, command });
  for (const explicit of [
    ['--server', 'http://localhost:4096'],
    ['--server=http://localhost:4096'],
    ['--standalone=true'],
    ['--standalone=false'],
  ]) {
    const overrideCtx: RuntimeContext = {
      ...ctx,
      resolved: { ...ctx.resolved, worker: { ...ctx.resolved.worker, extraArgs: explicit } },
    };
    const configured = runtime.buildSpawn(overrideCtx).args;
    assert.ok(!configured.includes('--standalone'));
    assert.deepEqual(configured.slice(-explicit.length - 1), [...explicit, 'BRIEF']);
  }
  const positionalArgs: RuntimeArg[] = ['run', '--', '--server'];
  const positional = buildAdapter('opencode', { ...descriptor, command, args: positionalArgs });
  assert.deepEqual(positional.buildSpawn(ctx).args, ['run', '--standalone', '--', '--server', 'BRIEF']);
}

export function variantFlagValue(args: string[]): string | undefined {
  const idx = args.indexOf('--variant');
  return idx >= 0 ? args[idx + 1] : undefined;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function withOptionalMaxConcurrent(provider: ProviderConfig, maxConcurrent?: number): ProviderConfig {
  return maxConcurrent === undefined ? provider : { ...provider, maxConcurrent };
}

export function withReasoningEffort(worker: WorkerConfig, effort?: string): WorkerConfig {
  return effort === undefined ? worker : { ...worker, reasoningEffort: effort };
}

function buildWinVersionScript(version: string, probes: string, handler?: string): string {
  const probeLines = `:version\r\necho probe>>"${probes}"\r\necho ${version}\r\n`;
  if (!handler) return `@echo off\r\necho probe>>"${probes}"\r\necho ${version}\r\n`;
  return (
    `@echo off\r\nif "%~1"=="--version" goto version\r\n` +
    `"${process.execPath}" "${handler}" %*\r\nexit /b %ERRORLEVEL%\r\n${probeLines}`
  );
}

function buildPosixVersionScript(version: string, probes: string, handler: string | undefined): string {
  const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";
  if (!handler) return `#!/bin/sh\nprintf 'probe\\n' >> ${quote(probes)}\nprintf '%s\\n' ${quote(version)}\n`;
  return (
    `#!/bin/sh\nif [ "$1" = "--version" ]; then\n` +
    `printf 'probe\\n' >> ${quote(probes)}\nprintf '%s\\n' ${quote(version)}\nexit 0\nfi\n` +
    `exec ${quote(process.execPath)} ${quote(handler)} "$@"\n`
  );
}

export function opencodeVersionCommand(version: string, handler?: string): { command: string; probes: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-oc-version-'));
  const command = path.join(dir, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  const probes = path.join(dir, 'probes');
  const script =
    process.platform === 'win32'
      ? buildWinVersionScript(version, probes, handler)
      : buildPosixVersionScript(version, probes, handler);
  fs.writeFileSync(command, script, { mode: 0o700 });
  return { command, probes };
}
