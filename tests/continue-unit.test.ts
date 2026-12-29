import assert from 'node:assert/strict';
import { expect, test } from 'vitest';
import type { InProcessRuntime, WorkerRuntimeAdapter } from '../src/types.ts';
import {
  checkContinueWorker,
  usageSince,
  validateChainLockAndHead,
  validateContinuePreconditions,
} from '../src/continue.ts';
import { ContinueError } from '../src/chain-apply.ts';
import { makeBatchConfig, makeEnvelope, makeRunMeta } from './helpers/batch-c.ts';
import { errorField } from './helpers/errors.ts';
import { makeTempDir } from './helpers/temp.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-continue-unit-home-');
const store = await import('../src/runstore.ts');

const fakeInProcess: InProcessRuntime = {
  id: 'api',
  execute: async () => ({ status: 'completed', summary: '', stopReason: '', errType: 'internal', failure: null }),
};

const fakeAdapter: WorkerRuntimeAdapter = {
  id: 'fake',
  binary: 'node',
  session: { preassign: 'none', resumeArgs: ['resume', '{{session.id}}'] },
  buildSpawn: (ctx) => ({ command: 'node', args: [], env: {}, cwd: ctx.worktree }),
  parseLine: (line, stream) => ({ ts: 0, stream, kind: 'output', raw: line }),
  finalSummary: () => '',
  finalUsage: () => ({}),
};

test('usageSince returns delta when total grew and leaves smaller totals intact', () => {
  expect(usageSince({ input: 15, output: 5, total: 20 }, { input: 10, output: 3, total: 13 })).toEqual({
    input: 5,
    output: 2,
    total: 7,
  });
  expect(usageSince({ input: 10, output: 2, total: 12 }, { input: 10, output: 2, total: 12 })).toEqual({
    input: 10,
    output: 2,
    total: 12,
  });
  expect(usageSince(undefined, { total: 5 })).toBeUndefined();
});

test.each<readonly [string, Parameters<typeof validateContinuePreconditions>, ContinueError['type'], RegExp]>([
  [
    'missing runtime',
    [makeRunMeta({ id: 'dlg_1' }), null, 'fake', undefined],
    'continue-unsupported',
    /not configured/,
  ],
  [
    'in-process runtime',
    [makeRunMeta({ id: 'dlg_1' }), null, 'api', fakeInProcess],
    'continue-unsupported',
    /direct-api/,
  ],
  [
    'runtime without resumeArgs',
    [makeRunMeta({ id: 'dlg_1' }), null, 'fake', { ...fakeAdapter, session: undefined }],
    'continue-unsupported',
    /no session\.resumeArgs/,
  ],
  [
    'non-git parent',
    [makeRunMeta({ id: 'dlg_1', baseCommit: 'no-git' }), null, 'fake', fakeAdapter],
    'continue-unsupported',
    /non-Git workspace/,
  ],
  [
    'rejected parent envelope',
    [makeRunMeta({ id: 'dlg_1' }), makeEnvelope('dlg_1', { status: 'rejected' }), 'fake', fakeAdapter],
    'continue-unsupported',
    /was rejected/,
  ],
  [
    'missing session id',
    [makeRunMeta({ id: 'dlg_1', session: undefined }), null, 'fake', fakeAdapter],
    'continue-no-session',
    /no saved session/,
  ],
])('validateContinuePreconditions rejects %s', (_label, args, expectedType, expectedMsg) => {
  assert.throws(
    () => validateContinuePreconditions(...args),
    (err: unknown) =>
      err instanceof ContinueError && errorField(err, 'type') === expectedType && expectedMsg.test(err.message),
  );
});

test('validateContinuePreconditions returns saved session when valid', () => {
  const session = { id: 'ses-1', source: 'parsed' as const };
  const parent = makeRunMeta({ id: 'dlg_ok', baseCommit: 'abc', session });
  expect(validateContinuePreconditions(parent, makeEnvelope('dlg_ok'), 'fake', fakeAdapter)).toEqual(session);
});

test('checkContinueWorker rejects disabled or missing provider workers', () => {
  const cfg = makeBatchConfig({
    providers: { fake: { kind: 'openai-compatible', auth: 'none', models: { m: { disabled: true } } } },
    workers: { w: { provider: 'fake', runtime: 'api', model: 'm' } },
  });
  const parent = makeRunMeta({ id: 'dlg_cw', providerId: 'fake', workerId: 'w', model: 'm' });
  expect(() => checkContinueWorker(parent, 'w', 'm', cfg)).toThrow(/unavailable/);
});

test('validateChainLockAndHead rejects null slot and gone worktree', () => {
  const root = makeRunMeta({ id: 'dlg_lk', worktree: '' });
  expect(() => validateChainLockAndHead(root, root, 'w', null)).toThrow(/already being continued/);
  expect(() => validateChainLockAndHead(root, root, 'w', { release: () => {}, slot: 1, waitedMs: 0 })).toThrow(
    /worktree is gone/,
  );
});

test('validateChainLockAndHead rejects non-head and active chain members', () => {
  const repo = makeTempDir('dlg-head-repo-');
  const wt = makeTempDir('dlg-head-wt-');
  store.setRunsProject(repo);
  const root = store.createRun(
    makeRunMeta({
      id: 'dlg_h_root',
      state: 'done',
      ownerPid: process.pid,
      worktree: wt,
      request: { cwd: repo, workerId: 'w', policy: 'review', budget: { wallClockMs: 1000 } },
    }),
    'brief',
  );
  store.writeEnvelope(root.id, makeEnvelope(root.id, { status: 'completed', logsPath: store.eventsPath(root.id) }));
  const child = store.createRun(
    makeRunMeta({
      id: 'dlg_h_child',
      rootRunId: root.id,
      parentRunId: root.id,
      state: 'done',
      ownerPid: process.pid,
      worktree: wt,
      request: { cwd: repo, workerId: 'w', policy: 'review', budget: { wallClockMs: 1000 } },
    }),
    'child',
  );
  store.writeEnvelope(child.id, makeEnvelope(child.id, { status: 'completed', logsPath: store.eventsPath(child.id) }));
  const slot = { release: () => {}, slot: 1, waitedMs: 0 };
  expect(() => validateChainLockAndHead(root, root, 'w', slot)).toThrow(new RegExp(child.id));

  store.updateMeta(child.id, { state: 'running' });
  expect(() => validateChainLockAndHead(store.readMeta(child.id), root, 'w', slot)).toThrow(/active run/);
});
