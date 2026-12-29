import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DelegatorConfig, Envelope, RunMeta, WorkerConfig, WorkerRuntimeAdapter } from '../../src/types.ts';
import type * as RunStore from '../../src/runstore.ts';
import { tryAcquireSlot } from '../../src/semaphore.ts';
import { defaultFs, type FsPort, type RuntimePorts } from '../../src/ports.ts';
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

export function withTempFile<T>(file: string, content: string, fn: () => T): T {
  fs.writeFileSync(file, content, 'utf8');
  try {
    return fn();
  } finally {
    fs.unlinkSync(file);
  }
}

export function rejectSpawnMetadata(fs: FsPort): FsPort {
  return {
    ...fs,
    writeFileSync(file, data, options) {
      if (path.basename(String(file)).startsWith('meta.json')) {
        const meta = JSON.parse(String(data)) as Partial<RunMeta>;
        if (meta.state === 'running' && meta.pid) throw new Error('post-spawn metadata failure');
      }
      fs.writeFileSync(file, data, options);
    },
  };
}

export function observeStateWrites(fs: FsPort, before: (source: string) => void): FsPort {
  return {
    ...fs,
    renameSync(from, to) {
      if (path.basename(String(to)) === 'state.json') before(String(from));
      fs.renameSync(from, to);
    },
  };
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

export function asAdapter(rt: unknown): WorkerRuntimeAdapter {
  return rt as WorkerRuntimeAdapter;
}

interface SeedModernRunOpts {
  endedAtMs?: number;
  state?: RunMeta['state'];
  ownerPid?: number;
  payloadBytes?: number;
  retention?: 'keep-unfinished' | 'on-finish' | 'keep';
  patch?: (dir: string) => string;
}

export function seedModernRun(
  store: typeof RunStore,
  ports: RuntimePorts,
  repo: string,
  id: string,
  opts: SeedModernRunOpts = {},
): { meta: RunMeta; dir: string } {
  store.setRunsProject(repo, ports);
  const createdAt = new Date(opts.endedAtMs ?? ports.clock.now()).toISOString();
  const state = opts.state ?? 'done';
  const runtime = 'codex';
  const created = store.createRun(
    makeRunMeta({
      id,
      createdAt,
      endedAt: state === 'running' ? undefined : createdAt,
      state,
      request: { cwd: repo, policy: 'review', budget: { wallClockMs: 60_000 } },
      workerId: 'codex/sim',
      providerId: 'p',
      runtime,
      ownerPid: opts.ownerPid ?? process.pid,
      session: { id: 'ses_' + id, source: 'parsed' },
    }),
    'brief',
    store.newRunId,
    ports,
  );
  assert.equal(created.id, id);
  const { dir, baseCommit } = ports.workspace.createWorktree(repo, id);
  const patchText = opts.patch?.(dir) ?? '';
  if (opts.payloadBytes) {
    fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(opts.payloadBytes, 0x61));
  }
  const meta = store.updateMeta(
    id,
    {
      worktree: dir,
      baseCommit,
      checkout: {
        kind: 'present',
        protocolVersion: 2,
        rootRunId: id,
        worktree: dir,
        lastUsedAt: createdAt,
        sizeBytes: null,
        retention: opts.retention ?? 'keep-unfinished',
        continueTtlMs: 3_600_000,
      },
    },
    ports,
  );
  const patchFile = patchText ? store.writePatch(id, patchText, ports) : undefined;
  if (state !== 'running') {
    store.writeEnvelope(
      id,
      makeEnvelope(id, {
        status: 'completed',
        workerId: 'codex/sim',
        runtime,
        summary: 'ok',
        changes: {
          diffStat: patchText ? '1 file changed, 1 insertion(+)' : '',
          filesTouched: patchText ? ['seed.txt'] : [],
          patchFile,
          applied: false,
        },
        usage: { wallClockMs: 10 },
        stopReason: 'worker finished',
        logsPath: store.eventsPath(id, ports),
        worktree: dir,
      }),
      ports,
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

export function copyFileProbe(): {
  copyFile: FsPort['copyFile'];
  getMaxInFlight: () => number;
  getSawFiclone: () => number;
} {
  const original = fs.promises.copyFile.bind(fs.promises);
  let inFlight = 0;
  let maxInFlight = 0;
  let sawFiclone = 0;
  const copyFile: FsPort['copyFile'] = async (from, to, mode) => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    if (mode === fs.constants.COPYFILE_FICLONE) sawFiclone += 1;
    try {
      return await original(from, to, mode);
    } finally {
      inFlight -= 1;
    }
  };
  return {
    copyFile,
    getMaxInFlight: () => maxInFlight,
    getSawFiclone: () => sawFiclone,
  };
}

export function withHeldChainSlot<T>(scope: string, runId: string, ports: RuntimePorts, fn: () => T): T {
  const slot = tryAcquireSlot(scope, { limit: 1, runId }, ports);
  assert.ok(slot);
  try {
    return fn();
  } finally {
    slot.release();
  }
}

export async function runSequential(
  count: number,
  fn: () => Promise<Envelope>,
  clock: { advanceByAsync(ms: number): Promise<void> },
): Promise<Envelope[]> {
  const envs: Envelope[] = [];
  for (let i = 0; i < count; i++) {
    envs.push(await fn());
    await clock.advanceByAsync(5);
  }
  return envs;
}
