import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { ChainEnvelopeError } from '../src/chain-apply.ts';
import { executeRun } from '../src/runner.ts';
import * as store from '../src/runstore.ts';
import type { WorkspacePort, SpawnPort } from '../src/ports.ts';
import type { RunContinuation } from '../src/continue.ts';
import type { WorkerRuntimeAdapter } from '../src/types.ts';
import { makeBatchConfig, makeEnvelope, makeRunMeta } from './helpers/batch-c.ts';
import { makeTempDir } from './helpers/temp.ts';
import { createRuntimePorts, defaultWorkspace, defaultSpawn } from '../src/default-ports.ts';
import { createFakeClock } from './helpers/ports.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

const deletion = 'diff --git a/a b/a\ndeleted file mode 100644\n--- a/a\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n';
const removed = { patch: deletion, diffStat: '1 file changed, 1 deletion(-)', filesTouched: ['a'] };
const empty = { patch: '', diffStat: '', filesTouched: [] };

function continuationFixture() {
  process.env.DELEGATOR_HOME = makeTempDir('dlg-auto-');
  const cwd = makeTempDir('dlg-auto-repo-');
  store.setRunsProject(cwd);
  const dir = makeTempDir('dlg-auto-wt-');
  const root = store.createRun(
    makeRunMeta({ id: 'dlg_parent', state: 'done', baseCommit: 'original', worktree: dir }),
    'brief',
  );
  store.writeEnvelope(
    root.id,
    makeEnvelope(root.id, { changes: { filesTouched: ['a'], diffStat: '', applied: true } }),
  );
  const continuation: RunContinuation = {
    root,
    session: { id: 's', source: 'parsed' },
    parentTree: 'parent',
    info: {
      parentRunId: root.id,
      rootRunId: root.id,
      depth: 1,
      sessionId: 's',
      sessionAgeMs: 1,
      cacheLikelyWarm: true,
    },
    resolved: {
      providerId: 'p',
      workerId: 'w',
      worker: { provider: 'p', runtime: 'fake', model: 'm' },
      provider: { kind: 'openai-compatible', auth: 'none' },
    },
  };
  const runtime: WorkerRuntimeAdapter = {
    id: 'fake',
    binary: 'fake',
    buildSpawn: () => ({ command: 'fake', env: {}, args: [], cwd: dir }),
    parseLine: (raw, stream) => ({ raw, stream, ts: 0, kind: 'output' }),
    finalSummary: () => 'complete',
    finalUsage: () => ({}),
  };
  const cfg = makeBatchConfig({ defaults: { worktreeRetention: 'keep', retries: { server: 1, rateLimit: 0 } } });
  const clock = createFakeClock();
  const extract = vi.fn<WorkspacePort['extractPatch']>();
  const apply = vi.fn<WorkspacePort['applyPatch']>();
  const remove = vi.fn<WorkspacePort['removeWorktree']>();
  const spawn = vi.fn<SpawnPort['spawnStreaming']>().mockReturnValue({
    pid: 0,
    killed: false,
    wait: async () => ({ exitCode: 0, signal: null }),
  });
  const ports = createRuntimePorts({
    clock,
    spawn: { ...defaultSpawn, resolveBinary: (name) => name, spawnStreaming: spawn },
    workspace: {
      ...defaultWorkspace,
      classifyRepo: () => 'git',
      currentCommit: () => 'different-head',
      initProject: () => ({ excluded: false }),
      extractPatch: extract,
      applyPatch: apply,
      removeWorktree: remove,
    },
  });
  const run = () =>
    executeRun(
      { cwd, workerId: 'w', brief: 'cancel prior change', policy: 'auto', skipPrune: true, ports },
      cfg,
      { fake: runtime },
      continuation,
    );
  return { root, dir, apply, extract, remove, spawn, run, clock };
}

test('an incremental deletion may cancel a chain-created file absent from the base', async () => {
  const { dir, apply, extract, run } = continuationFixture();
  extract.mockReturnValueOnce(empty).mockReturnValueOnce(removed);
  const result = await run();
  expect(extract.mock.calls).toEqual([
    [dir, 'original'],
    [dir, 'parent'],
  ]);
  expect(result.changes).toMatchObject({ applied: true, appliedPatchKind: 'incremental' });
  expect(apply).toHaveBeenCalledOnce();
  expect(apply.mock.calls[0]?.[1]).toBe(result.changes.incrementalPatchFile);
});

test('a cumulative deletion from the base prevents automatic application', async () => {
  const { apply, extract, run } = continuationFixture();
  extract.mockReturnValue(removed);
  const result = await run();
  expect(result.changes.applied).toBe(false);
  expect(result.errors).toContainEqual(
    expect.objectContaining({ message: expect.stringMatching(/deletes a base file/) }),
  );
  expect(apply).not.toHaveBeenCalled();
});

test('corrupt parent blocks automatic application before spawn, staging or deletion', async () => {
  const { root, apply, extract, remove, spawn, run } = continuationFixture();
  fs.writeFileSync(path.join(store.resolveRunDir(root.id), 'envelope.json'), '{bad');
  await expect(run()).rejects.toThrow(ChainEnvelopeError);
  expect(spawn).not.toHaveBeenCalled();
  expect(extract).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

function retryFixture(extraDelay: number) {
  const { clock, spawn, extract, run } = continuationFixture();
  const schedule = clock.setTimeout;
  vi.spyOn(clock, 'setTimeout')
    .mockImplementationOnce(schedule)
    .mockImplementationOnce((fn, ms) => {
      const handle = schedule(fn, ms);
      clock.advanceBy(ms + extraDelay);
      return handle;
    });
  extract.mockReturnValue(empty);
  spawn.mockImplementationOnce((_spec, onLine) => ({
    pid: 0,
    killed: false,
    wait: async () => {
      clock.advanceBy(700);
      onLine('HTTP 503', 'stderr');
      return { exitCode: 1, signal: null };
    },
  }));
  return { clock, spawn, run };
}

test('a retry only gets the time left after execution and backoff', async () => {
  const { clock, spawn, run } = retryFixture(0);
  const result = await run();
  expect(result.status).toBe('completed');
  expect(spawn).toHaveBeenCalledTimes(2);
  const [initial, backoff, second] = clock.scheduledDelays;
  expect(initial).toBe(60_000);
  expect(second).toBe(60_000 - 700 - backoff!);
});

test('a retry waking after the deadline never starts another worker', async () => {
  const { spawn, run } = retryFixture(60_000);
  const result = await run();
  expect(result.status).toBe('failed');
  expect(spawn).toHaveBeenCalledOnce();
});
