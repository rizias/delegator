import assert from 'node:assert/strict';
import childProcess, { type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { vi } from 'vitest';
import type {
  DelegatorConfig,
  Envelope,
  InProcessRuntime,
  RunMeta,
  WorkerConfig,
  WorkerRuntimeAdapter,
} from '../../src/types.ts';
import type * as RunStore from '../../src/runstore.ts';
import { createWorktree } from '../../src/worktree.ts';
import { acquireSlot, tryAcquireSlot } from '../../src/semaphore.ts';
import { killTree, processAlive } from '../../src/proc.ts';
import { createRuntimePorts, defaultFs, type RuntimePorts } from '../../src/ports.ts';
import { createFaultFs } from './ports.ts';

export type BatchConfigOverrides = Omit<Partial<DelegatorConfig>, 'defaults'> & {
  defaults?: Partial<DelegatorConfig['defaults']>;
};

export function makeBatchConfig(overrides: BatchConfigOverrides = {}): DelegatorConfig {
  return {
    version: 1,
    defaults: {
      policy: 'review',
      budget: { wallClockMs: 60_000 },
      checkpointSeconds: 90,
      stallSeconds: 120,
      silenceKillSeconds: 300,
      keepRuns: 50,
      worktreeRetention: 'keep-unfinished',
      deps: { mode: 'copy', copyConcurrency: 16 },
      continue: { keepWorktreeMs: 3_600_000, cacheTtlWarnMs: 300_000 },
      worktrees: {
        maxBytes: 20 * 1024 ** 3,
        gcIntervalMs: 3_600_000,
        abandonedUnfinishedMs: 72 * 3_600_000,
        autoGc: false,
      },
      queueTimeoutSeconds: 5,
      queuePollSeconds: 1,
      autoApply: { maxFiles: 10, maxLines: 400 },
      retries: { rateLimit: 0, server: 0 },
      breaker: { failures: 3, cooldownMs: 600_000 },
      keyCooldownMs: 900_000,
      ...overrides.defaults,
    },
    privacy: overrides.privacy ?? { sensitivePaths: [] },
    runtimes: overrides.runtimes ?? {},
    providers: overrides.providers ?? {},
    workers: overrides.workers ?? {},
    tiers: overrides.tiers ?? {},
    verify: overrides.verify,
    restrict: overrides.restrict,
    warnings: overrides.warnings,
  };
}

export function makeRunMeta(overrides: Partial<RunMeta> = {}): RunMeta {
  return {
    id: 'dlg_test0001',
    createdAt: new Date(0).toISOString(),
    state: 'preparing',
    request: { workerId: 'w', cwd: process.cwd(), policy: 'review', budget: { wallClockMs: 1 } },
    workerId: 'w',
    providerId: 'p',
    runtime: 'claude',
    worktree: '',
    baseCommit: '',
    ...overrides,
  };
}

export function makeEnvelope(runId: string, overrides: Partial<Envelope> = {}): Envelope {
  return {
    envelopeVersion: 1,
    runId,
    status: 'completed',
    workerId: 'w',
    runtime: 'claude',
    summary: 'ok',
    changes: { diffStat: '', filesTouched: [], applied: false },
    verification: { build: { status: 'skipped' }, test: { status: 'skipped' }, lint: { status: 'skipped' } },
    usage: { wallClockMs: 5 },
    stopReason: 'done',
    errors: [],
    logsPath: '',
    ...overrides,
  };
}

export function killQuietly(child: ChildProcess): void {
  try {
    child.kill('SIGKILL');
  } catch {}
}

export function dirSymlinkType(): 'junction' | 'dir' {
  return process.platform === 'win32' ? 'junction' : 'dir';
}

export function countDirEntries(dir: string): number {
  return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
}

export function findFilesNamed(root: string, fileName: string): string[] {
  const found: string[] = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, ent.name);
    if (ent.isDirectory()) found.push(...findFilesNamed(full, fileName));
    else if (ent.name === fileName) found.push(full);
  }
  return found;
}

export function envWithPath(searchPath: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.toLowerCase() === 'path') delete env[name];
  }
  env.PATH = searchPath;
  return env;
}

export async function withChdir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(prev);
  }
}

export function withTempFile<T>(file: string, content: string, fn: () => T): T {
  fs.writeFileSync(file, content, 'utf8');
  try {
    return fn();
  } finally {
    fs.unlinkSync(file);
  }
}

export async function assertSlotAvailableAndRelease(
  scope: string,
  opts: { limit: number; runId: string; queueTimeoutMs: number; pollMs: number },
): Promise<void> {
  const slot = await acquireSlot(scope, opts);
  try {
    assert.ok(slot, `${scope} slot remained held`);
  } finally {
    slot?.release();
  }
}

export function createMetadataFailurePorts(state: { injected: boolean; pid: number | undefined }): RuntimePorts {
  return createRuntimePorts({
    fs: createFaultFs({
      writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
        const [file, data] = args;
        if (!state.injected && path.basename(String(file)).startsWith('meta.json')) {
          const meta = JSON.parse(String(data)) as Partial<RunMeta>;
          if (meta.state === 'running' && meta.pid) {
            state.pid = meta.pid;
            state.injected = true;
            throw new Error('post-spawn metadata failure');
          }
        }
        return defaultFs.writeFileSync(...args);
      },
    }),
  });
}

export function createGuardianFailureSpy(state: { injected: boolean; pid: number | undefined }): {
  spy: { mockRestore(): void };
} {
  const original = childProcess.spawn.bind(childProcess);
  const spy = vi
    .spyOn(childProcess, 'spawn')
    .mockImplementation((command: string, args?: readonly string[], options?: SpawnOptions): ChildProcess => {
      if (args?.[0] && /^guardian\.[jt]s$/.test(path.basename(args[0]))) {
        state.injected = true;
        state.pid = Number(args[2]);
        throw new Error('post-spawn guardian failure');
      }
      return original(command, args ?? [], options ?? {});
    });
  syncBuiltinESMExports();
  return { spy };
}

export function createOverlappingStateRenameSpy(temporaries: string[], onFirst: () => void): { mockRestore(): void } {
  const original = fs.renameSync.bind(fs);
  return vi.spyOn(fs, 'renameSync').mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
    if (path.basename(String(to)) === 'state.json') {
      temporaries.push(String(from));
      if (temporaries.length === 1) onFirst();
    }
    return original(from, to);
  });
}

export function createStateRenameFailureSpy(
  shouldFail: (to: fs.PathLike) => boolean,
  message: string,
): { mockRestore(): void } {
  const original = fs.renameSync.bind(fs);
  return vi.spyOn(fs, 'renameSync').mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
    if (shouldFail(to)) throw new Error(message);
    return original(from, to);
  });
}

export function installPostSpawnFailure(
  failure: 'metadata' | 'guardian',
  state: { injected: boolean; pid: number | undefined },
): { ports?: RuntimePorts } {
  if (failure === 'metadata') {
    return { ports: createMetadataFailurePorts(state) };
  }
  createGuardianFailureSpy(state);
  return {};
}

export function createAtomicRecordFaultFs(opts: {
  record: 'meta' | 'envelope';
  readCurrent: () => unknown;
  expectedPrevious: unknown;
  publishInner: () => void;
  state: { interrupted: boolean; interleaved: boolean };
}): ReturnType<typeof createFaultFs> {
  return createFaultFs({
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      const [file] = args;
      if (!opts.state.interrupted && path.basename(String(file)).startsWith(`${opts.record}.json`)) {
        opts.state.interrupted = true;
        defaultFs.writeFileSync(file, '{broken', 'utf8');
        assert.deepEqual(opts.readCurrent(), opts.expectedPrevious);
      }
      return defaultFs.writeFileSync(...args);
    },
    renameSync: (from: fs.PathLike, to: fs.PathLike) => {
      if (!opts.state.interleaved && path.basename(String(to)) === `${opts.record}.json`) {
        opts.state.interleaved = true;
        opts.publishInner();
      }
      return defaultFs.renameSync(from, to);
    },
  });
}

export interface ExpectedScaffoldWorker {
  provider: string;
  model: string;
  runtime: string;
  reasoningEffort?: string;
  reasoningEffortLevels?: string[];
}

export function assertExpectedWorkers(
  handles: Record<string, ExpectedScaffoldWorker>,
  resolve: (handle: string) => WorkerConfig | undefined,
): void {
  for (const [handle, expectedWorker] of Object.entries(handles)) {
    const worker = resolve(handle);
    assert.ok(worker, `handle resolves: ${handle}`);
    assert.equal(worker.provider, expectedWorker.provider);
    assert.equal(worker.model, expectedWorker.model);
    assert.equal(worker.runtime, expectedWorker.runtime);
    if (expectedWorker.reasoningEffort !== undefined) {
      assert.equal(worker.reasoningEffort, expectedWorker.reasoningEffort);
    }
    if (expectedWorker.reasoningEffortLevels !== undefined) {
      assert.deepEqual(worker.reasoningEffortLevels, expectedWorker.reasoningEffortLevels);
    }
  }
}

export function assertPackagedSessionDescriptor(
  id: 'codex' | 'grok' | 'claude' | 'opencode',
  firstArgs: string[],
  firstSessionId: string | undefined,
  resumedArgs: string[],
  resumedStdin: string | undefined,
  brief: string,
): void {
  if (id === 'codex') {
    assert.equal(resumedArgs[resumedArgs.indexOf('--sandbox') + 1], 'workspace-write');
    assert.ok(resumedArgs.includes('--skip-git-repo-check'));
    assert.equal(resumedStdin, brief);
    return;
  }
  if (id === 'grok') {
    assert.equal(firstArgs[firstArgs.indexOf('-s') + 1], firstSessionId);
    assert.ok(!resumedArgs.includes('-s'));
    assert.equal(resumedArgs[resumedArgs.indexOf('--disallowed-tools') + 1], 'Agent');
    assert.ok(resumedArgs.includes('--no-subagents'));
    assert.equal(fs.readFileSync(resumedArgs[resumedArgs.indexOf('--prompt-file') + 1]!, 'utf8'), brief);
    return;
  }
  if (id === 'claude') {
    assert.equal(firstArgs[firstArgs.indexOf('--session-id') + 1], firstSessionId);
    assert.ok(!resumedArgs.includes('--session-id'));
    assert.equal(resumedArgs[resumedArgs.indexOf('--disallowedTools') + 1], 'Task');
    assert.ok(resumedArgs.includes('--append-system-prompt'));
    return;
  }
  assert.equal(resumedArgs.at(-1), brief);
}

export async function loadOpencodeVersionCommand(): Promise<
  (version: string, handler?: string) => { command: string; probes: string }
> {
  const url: string = new URL('../fixtures/opencode-version-command.mjs', import.meta.url).href;
  const mod = (await import(url)) as {
    opencodeVersionCommand: (version: string, handler?: string) => { command: string; probes: string };
  };
  return mod.opencodeVersionCommand;
}

export function asAdapter(rt: unknown): WorkerRuntimeAdapter {
  return rt as WorkerRuntimeAdapter;
}

export function asInProcess(rt: unknown): InProcessRuntime {
  return rt as InProcessRuntime;
}

export function workerTurnDoneScript(hang: boolean): string {
  const lines = [
    { type: 'thread.started', thread_id: 'thread-1' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'done' } },
    {
      type: 'turn.completed',
      usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 1 },
    },
  ]
    .map((l) => JSON.stringify(l) + '\n')
    .join('');
  return (
    `require("node:fs").writeFileSync("out.txt","ok\\n");process.stdout.write(${JSON.stringify(lines)});` +
    (hang ? 'setInterval(()=>{},1000);' : '')
  );
}

export interface SeedModernRunOpts {
  createdAt?: string;
  endedAtMs?: number;
  state?: RunMeta['state'];
  runtime?: RunMeta['runtime'];
  ownerPid?: number;
  session?: RunMeta['session'] | null;
  payloadBytes?: number;
  retention?: 'keep-unfinished' | 'on-finish' | 'keep';
  continueTtlMs?: number;
  patch?: string;
  status?: Envelope['status'];
  applied?: boolean;
}

function resolveSeedSession(id: string, session: SeedModernRunOpts['session']): RunMeta['session'] {
  if (session === null) return undefined;
  return session ?? { id: `ses_${id}`, source: 'parsed' };
}

function resolveSeedTimestamps(opts: SeedModernRunOpts): { createdAt: string; endedAt: string } {
  const createdAt = opts.createdAt ?? new Date(opts.endedAtMs ?? Date.now()).toISOString();
  const endedAt = opts.endedAtMs !== undefined ? new Date(opts.endedAtMs).toISOString() : createdAt;
  return { createdAt, endedAt };
}

export function seedModernRun(
  store: typeof RunStore,
  repo: string,
  id: string,
  opts: SeedModernRunOpts = {},
): { meta: RunMeta; dir: string } {
  store.setRunsProject(repo);
  const { createdAt, endedAt } = resolveSeedTimestamps(opts);
  const state = opts.state ?? 'done';
  const runtime = opts.runtime ?? 'codex';
  const created = store.createRun(
    makeRunMeta({
      id,
      createdAt,
      endedAt: state === 'running' ? undefined : endedAt,
      state,
      request: { cwd: repo, policy: 'review', budget: { wallClockMs: 60_000 } },
      workerId: 'codex/sim',
      providerId: 'p',
      runtime,
      ownerPid: opts.ownerPid ?? process.pid,
      session: resolveSeedSession(id, opts.session),
    }),
    'brief',
  );
  assert.equal(created.id, id);
  const { dir, baseCommit } = createWorktree(repo, id);
  if (opts.payloadBytes) {
    fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(opts.payloadBytes, 0x61));
  }
  const meta = store.updateMeta(id, {
    worktree: dir,
    baseCommit,
    checkout: {
      kind: 'present',
      protocolVersion: 2,
      rootRunId: id,
      worktree: dir,
      lastUsedAt: endedAt,
      sizeBytes: null,
      retention: opts.retention ?? 'keep-unfinished',
      continueTtlMs: opts.continueTtlMs ?? 3_600_000,
    },
  });
  const patchText = opts.patch ?? '';
  const patchFile = patchText ? store.writePatch(id, patchText) : undefined;
  if (state !== 'running') {
    store.writeEnvelope(
      id,
      makeEnvelope(id, {
        status: opts.status ?? 'completed',
        workerId: 'codex/sim',
        runtime,
        summary: 'ok',
        changes: {
          diffStat: patchText ? '1 file changed, 1 insertion(+)' : '',
          filesTouched: patchText ? ['seed.txt'] : [],
          patchFile,
          applied: Boolean(opts.applied),
        },
        usage: { wallClockMs: 10 },
        stopReason: 'worker finished',
        logsPath: store.eventsPath(id),
        worktree: dir,
      }),
    );
  }
  return { meta, dir };
}

export function createDependencyPackages(repo: string, count: number): void {
  for (let i = 0; i < count; i++) {
    const file = path.join(repo, 'node_modules', `pkg-${i}`, 'index.js');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `module.exports = ${i};\n`);
  }
}

export function spyCopyFileConcurrency(): {
  getMaxInFlight: () => number;
  getSawFiclone: () => number;
} {
  const original = fs.promises.copyFile.bind(fs.promises);
  let inFlight = 0;
  let maxInFlight = 0;
  let sawFiclone = 0;
  vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode) => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    if (mode === fs.constants.COPYFILE_FICLONE) sawFiclone += 1;
    await new Promise((r) => setTimeout(r, 5));
    try {
      return await original(from, to, mode);
    } finally {
      inFlight -= 1;
    }
  });
  return {
    getMaxInFlight: () => maxInFlight,
    getSawFiclone: () => sawFiclone,
  };
}

export function withHeldChainSlot<T>(scope: string, runId: string, fn: () => T): T {
  const slot = tryAcquireSlot(scope, { limit: 1, runId });
  assert.ok(slot);
  try {
    return fn();
  } finally {
    slot.release();
  }
}

export async function killTreeIfAlive(pid: number | undefined): Promise<void> {
  if (pid && processAlive(pid)) await killTree(pid);
}

export async function runSequential(count: number, fn: () => Promise<Envelope>): Promise<Envelope[]> {
  const envs: Envelope[] = [];
  for (let i = 0; i < count; i++) {
    envs.push(await fn());
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return envs;
}
