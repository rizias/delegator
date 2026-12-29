import { test } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { Envelope } from '../src/types.ts';
import { undoRun } from '../src/runner.ts';
import { loadPackagedRuntimes } from '../src/config.ts';
import * as store from '../src/runstore.ts';
import { mustExist, withHeldSlot } from './helpers/batch-a.ts';
import { setup, type ContinueSetup, runCli, getFakeRuntime } from './helpers/continue.ts';

function configureOpencode(s: ContinueSetup, version: number) {
  s.backend.version = version;
  Object.assign(mustExist(s.cfg.providers.fake), {
    protocol: 'opencode',
    auth: 'subscription',
    defaultRuntime: 'opencode',
  });
  mustExist(s.cfg.workers.fake).runtime = 'opencode';
  mustExist(s.cfg.runtimes).opencode = {
    command: 'opencode',
    args: ['run'],
    prompt: { mode: 'argv-last' },
    parser: 'builtin:opencode-run-json-events',
    session: { preassign: 'none', resumeArgs: ['run', '--session', '{{session.id}}'] },
  };
}

test.each(['none', 'uuid'] as const)(
  '1,14: continue remembers PELICAN (%s), keeps root cwd and emits both patches and lineage',
  async (mode) => {
    const s = setup(mode);
    const first = await s.run();
    const child = await s.cont(first.runId);
    assert.equal(child.status, 'completed', child.stopReason);
    assert.match(child.summary, /PELICAN/);
    const patchFile = mustExist(child.changes.patchFile, 'patchFile');
    const incrementalFile = mustExist(child.changes.incrementalPatchFile, 'incrementalPatchFile');
    assert.match(s.fs.readFileSync(patchFile, 'utf8'), /a.txt/);
    assert.match(s.fs.readFileSync(patchFile, 'utf8'), /b.txt/);
    const incremental = s.fs.readFileSync(incrementalFile, 'utf8');
    assert.match(incremental, /b.txt/);
    assert.doesNotMatch(incremental, /a.txt/);
    const meta = store.readMeta(child.runId, s.ports);
    assert.equal(meta.parentRunId, first.runId);
    assert.equal(meta.worktree, store.readMeta(first.runId, s.ports).worktree);
    assert.ok(meta.parentTree);
    const contInfo = mustExist(child.continuation, 'child.continuation');
    assert.deepEqual(
      Object.keys(contInfo).sort(),
      ['parentRunId', 'rootRunId', 'depth', 'sessionId', 'sessionAgeMs', 'cacheLikelyWarm'].sort(),
    );
    assert.equal(contInfo.rootRunId, first.runId);
    assert.equal(contInfo.depth, 1);
    assert.equal(child.sessionId, first.sessionId);
    const logs = s.fs.readFileSync(child.logsPath, 'utf8');
    const firstLine = mustExist(logs.split('\n')[0], 'first log line');
    assert.match((JSON.parse(firstLine) as { raw: string }).raw, /^continue: parent /);
    assert.match(logs, /spawn: .*resume/);
  },
);

test('5: missing worktree produces a rejected child', async () => {
  const s = setup();
  const p = await s.run();
  s.ports.workspace.removeWorktree(s.repo, store.readMeta(p.runId, s.ports).worktree);
  const c = await s.cont(p.runId);
  assert.equal(c.status, 'rejected');
  assert.equal(mustExist(c.errors[0]).type, 'continue-worktree-gone');
  assert.equal(store.readMeta(c.runId, s.ports).parentRunId, p.runId);
});

test('7: missing backend session fails without cold fallback', async () => {
  const s = setup();
  const p = await s.run();
  store.updateMeta(p.runId, { session: { id: 'unknown-id', source: 'parsed' } }, s.ports);
  const c = await s.cont(p.runId);
  assert.equal(c.status, 'failed');
  assert.equal(mustExist(c.errors[0]).type, 'continue-session-not-found');
  assert.equal(mustExist(s.fs.readFileSync(c.logsPath, 'utf8').match(/spawn:/g)).length, 1);
});

test('OpenCode resume rejects a newly created session and preserves the requested session id', async () => {
  const s = setup();
  configureOpencode(s, 1);
  const first = await s.run();
  assert.equal(first.status, 'completed', first.stopReason);
  const child = await s.cont(first.runId);
  assert.equal(child.status, 'completed', child.stopReason);
  assert.equal(child.sessionId, first.sessionId);
  assert.match(child.summary, /PELICAN/);
  const requested = 'unknown-opencode-session';
  store.updateMeta(child.runId, { session: { id: requested, source: 'parsed' } }, s.ports);
  const failed = await s.cont(child.runId, 'WRITE unexpected.txt fresh', { policy: 'auto' });
  assert.equal(failed.status, 'failed', failed.stopReason);
  assert.equal(mustExist(failed.errors[0]).type, 'continue-session-not-found');
  assert.match(failed.stopReason, /instead of requested session unknown-opencode-session/);
  assert.equal(failed.sessionId, requested);
  assert.equal(mustExist(store.readMeta(failed.runId, s.ports).session).id, requested);
  assert.equal(failed.changes.applied, false);
  assert.equal(mustExist(s.fs.readFileSync(failed.logsPath, 'utf8').match(/spawn:/g)).length, 1);
});

test('OpenCode 2 checks session existence before a CLI can recreate the same id', async () => {
  const s = setup();
  configureOpencode(s, 2);
  const first = await s.run('secret word is PELICAN WRITE a.txt one');
  assert.equal(first.status, 'completed', first.stopReason);
  const child = await s.cont(first.runId);
  assert.equal(child.status, 'completed', child.stopReason);
  assert.equal(child.sessionId, first.sessionId);
  const requested = 'unknown-session-with-same-id';
  store.updateMeta(child.runId, { session: { id: requested, source: 'parsed' } }, s.ports);
  const failed = await s.cont(child.runId, 'WRITE unexpected.txt fresh');
  assert.equal(failed.status, 'failed', failed.stopReason);
  assert.equal(mustExist(failed.errors[0]).type, 'continue-session-not-found');
  assert.equal(failed.sessionId, requested);
  assert.equal(s.workspace.files(store.readMeta(first.runId, s.ports).worktree).has('unexpected.txt'), false);
  assert.doesNotMatch(s.fs.readFileSync(failed.logsPath, 'utf8'), /spawn:|private-export-content/);
  s.backend.unavailable = true;
  const unavailable = await s.cont(failed.runId);
  assert.equal(unavailable.status, 'failed');
  assert.equal(mustExist(unavailable.errors[0]).type, 'internal');
  assert.equal(s.spawn.spawnStreaming.mock.calls.length, 2);
  assert.deepEqual(
    s.probe.mock.calls.map(([, args]) => args?.slice(0, 2)),
    Array(3).fill(['session', 'export']),
  );
  assert.doesNotMatch(s.fs.readFileSync(child.logsPath, 'utf8'), /private-export-content/);
});

test('packaged Claude missing-session diagnostic produces the continuation error without fallback', async () => {
  const s = setup();
  const fakeRuntime = getFakeRuntime(s);
  mustExist(fakeRuntime.env).FAKE_MISSING_SESSION_ERROR = 'No conversation found with session ID:';
  const claudeSession = mustExist(mustExist(loadPackagedRuntimes().claude).session);
  mustExist(fakeRuntime.session).notFoundPattern = claudeSession.notFoundPattern;
  const parent = await s.run();
  store.updateMeta(parent.runId, { session: { id: 'unknown-id', source: 'parsed' } }, s.ports);
  const child = await s.cont(parent.runId);
  assert.equal(child.status, 'failed');
  assert.equal(mustExist(child.errors[0]).type, 'continue-session-not-found');
  assert.equal(mustExist(s.fs.readFileSync(child.logsPath, 'utf8').match(/spawn:/g)).length, 1);
});

test('a successful answer quoting a missing-session diagnostic remains completed', async () => {
  const s = setup();
  const p = await s.run('The literal diagnostic is no session.\nWRITE a.txt one');
  const c = await s.cont(p.runId);
  assert.match(c.summary, /no session/);
  assert.equal(c.status, 'completed', c.stopReason);
});

test('6: an actual direct-api run cannot continue', async () => {
  const s = setup();
  s.cfg.providers.local = {
    kind: 'openai-compatible',
    protocol: 'openai',
    auth: 'none',
    baseUrl: 'https://example.test/v1',
  };
  s.cfg.workers.local = { provider: 'local', runtime: 'api', model: 'test-model' };
  const parent = await s.run('reply DONE', { workerId: 'local' });
  assert.equal(parent.status, 'completed');
  const child = await s.cont(parent.runId);
  assert.equal(child.status, 'rejected');
  assert.equal(mustExist(child.errors[0]).type, 'continue-unsupported');
  const cli = await runCli(s, ['continue', parent.runId, '-m', 'follow up', '--json']);
  assert.equal(cli.exitCode, 3, cli.stderr);
  assert.equal((JSON.parse(cli.stdout) as Envelope).errors[0]?.type, 'continue-unsupported');
});

test('8: a held chain slot rejects continuation and releasing it allows continuation', async () => {
  const s = setup();
  const p = await s.run();
  await withHeldSlot(`continue-${store.currentProjectKey()}-${p.runId}`, 'holder', s.ports, async () => {
    assert.equal(mustExist((await s.cont(p.runId)).errors[0]).type, 'continue-locked');
  });
  assert.equal((await s.cont(p.runId)).status, 'completed');
  assert.equal(s.fs.existsSync(path.join(path.dirname(p.logsPath), 'continue.lock')), false);
});

test.each(['', 'not a process id'] as const)(
  'obsolete continue.lock (%j) does not block continuation',
  async (contents) => {
    const s = setup();
    const parent = await s.run();
    const lock = path.join(path.dirname(parent.logsPath), 'continue.lock');
    s.fs.writeFileSync(lock, contents);
    const child = await s.cont(parent.runId);
    assert.equal(child.status, 'completed', child.stopReason);
    assert.equal(s.fs.readFileSync(lock, 'utf8'), contents);
  },
);

test('9: non-head rejects with the actual head ID; rejected children are ignored', async () => {
  const s = setup();
  const p = await s.run();
  const c = await s.cont(p.runId);
  const rejected = await s.cont(p.runId);
  assert.equal(mustExist(rejected.errors[0]).type, 'continue-not-chain-head');
  assert.match(rejected.stopReason, new RegExp(c.runId));
  assert.equal(store.chainHead(p.runId, s.ports).id, c.runId);
  assert.equal(mustExist((await s.cont(c.runId, 'WRITE c.txt three')).continuation).depth, 2);
});

test.each([
  [10, false],
  [1, true],
] as const)('11: session age %im sets cacheLikelyWarm=%s', async (minutes, warm) => {
  const s = setup();
  const p = await s.run();
  store.updateMeta(p.runId, { endedAt: new Date(s.clock.now() - minutes * 60_000).toISOString() }, s.ports);
  let notice: NonNullable<Envelope['continuation']> | undefined;
  const c = await s.cont(p.runId, 'WRITE b.txt two', {
    onStart: (info) => {
      notice = info;
    },
  });
  const contInfo = mustExist(c.continuation);
  assert.equal(contInfo.cacheLikelyWarm, warm);
  assert.equal(mustExist(notice).cacheLikelyWarm, warm);
  assert.ok(contInfo.sessionAgeMs >= minutes * 60_000);
});

test('12: a manually killed parent retains its session and can continue', async () => {
  const s = setup();
  mustExist(getFakeRuntime(s).args).push('--wait');
  const running = s.run();
  await s.clock.advanceByAsync(0);
  const meta = mustExist(
    store.listRuns(s.ports).find((m) => m.state === 'running' && m.session),
    'worker session',
  );
  const pid = mustExist(meta.pid, 'meta.pid');
  store.requestKill(meta.id, s.ports);
  await s.spawn.killTree(pid);
  const p = await running;
  assert.equal(p.status, 'killed-manual');
  assert.equal((await s.cont(p.runId)).status, 'completed');
});

test('13: continue uses the actual fallback worker/model and has one candidate', async () => {
  const s = setup();
  const fakeWorker = mustExist(s.cfg.workers.fake);
  s.cfg.workers.first = { ...fakeWorker, runtime: 'failing', model: 'first-model', fallback: 'fake' };
  const fakeRuntime = getFakeRuntime(s);
  mustExist(s.cfg.runtimes).failing = { ...fakeRuntime, env: { ...fakeRuntime.env, FAKE_FAIL: '1' } };
  const p = await s.run(undefined, { workerId: 'first', effortOverride: 'low' });
  assert.equal(p.workerId, 'fake');
  const c = await s.cont(p.runId);
  assert.equal(c.workerId, 'fake');
  assert.equal(store.readMeta(c.runId, s.ports).reasoningEffort, 'low');
  const logs = s.fs.readFileSync(c.logsPath, 'utf8');
  assert.match(logs, /spawn: .*--model model/);
  assert.doesNotMatch(logs, /first-model/);
});

test('transient retry uses the incremental patch rather than the already nonempty cumulative patch', async () => {
  const s = setup();
  const p = await s.run();
  s.cfg.defaults.retries.server = 1;
  s.backend.retryOnce = true;
  const pending = s.cont(p.runId);
  await s.clock.advanceByAsync(30_000);
  const c = await pending;
  assert.equal(c.status, 'completed', c.stopReason);
  assert.equal(mustExist(s.fs.readFileSync(c.logsPath, 'utf8').match(/spawn:/g)).length, 2);
  assert.match(s.fs.readFileSync(mustExist(c.changes.incrementalPatchFile), 'utf8'), /b.txt/);
});

test('auto policy applies a continuation incrementally and preserves the live session worktree', async () => {
  const s = setup();
  s.cfg.defaults.worktreeRetention = 'keep-unfinished';
  const p = await s.run(undefined, { policy: 'auto' });
  assert.equal(p.changes.applied, true);
  const c = await s.cont(p.runId, undefined, { policy: 'auto' });
  assert.equal(c.changes.applied, true);
  assert.equal(c.changes.appliedPatchKind, 'incremental');
  assert.ok(s.fs.existsSync(store.readMeta(p.runId, s.ports).worktree));
  undoRun(c.runId, s.ports);
  undoRun(p.runId, s.ports);
});

test('auto policy applies a continuation that cancels its parent via incremental patch', async () => {
  const s = setup();
  s.cfg.defaults.worktreeRetention = 'keep-unfinished';
  const root = await s.run('WRITE cancel_me.txt hello', { policy: 'auto' });
  assert.equal(root.status, 'completed', root.stopReason);
  assert.equal(root.changes.applied, true);
  assert.equal(s.workspace.files(s.repo).has('cancel_me.txt'), true);

  const cancel = await s.cont(root.runId, 'delete cancel_me.txt', { policy: 'auto' });
  assert.equal(cancel.status, 'completed', cancel.stopReason);
  assert.equal(cancel.changes.patchFile, undefined);
  assert.ok(cancel.changes.incrementalPatchFile);
  assert.equal(cancel.changes.applied, true);
  assert.equal(cancel.changes.appliedPatchKind, 'incremental');
  assert.deepEqual(cancel.errors, []);
  assert.equal(s.workspace.files(s.repo).has('cancel_me.txt'), false);
});

test.each([
  { retention: 'keep-unfinished' as const, keepWorktreeMs: 0 },
  { retention: 'on-finish' as const, keepWorktreeMs: 3_600_000 },
])(
  'dirty snapshot ($retention, keepWorktreeMs=$keepWorktreeMs) is deleted immediately',
  async ({ retention, keepWorktreeMs }) => {
    const ds = setup();
    ds.cfg.defaults.worktreeRetention = retention;
    ds.cfg.defaults.continue.keepWorktreeMs = keepWorktreeMs;
    const d = await ds.run('dirty review', { dirty: true });
    assert.equal(ds.fs.existsSync(store.readMeta(d.runId, ds.ports).worktree), false);
    const rej = await ds.cont(d.runId, 'follow up');
    assert.equal(rej.status, 'rejected');
    assert.equal(mustExist(rej.errors[0]).type, 'continue-worktree-gone');
  },
);

test('dirty timeout continues review-only and missing dirty session exits 4', async () => {
  const s = setup();
  s.cfg.defaults.worktreeRetention = 'keep-unfinished';
  const fakeRuntime = getFakeRuntime(s);
  const origArgs = fakeRuntime.args;
  fakeRuntime.args = ['--wait', '--sid', 'dirty-sess-1'];
  const pending = s.run('secret word is PELICAN', { dirty: true, budgetOverride: { wallClockMs: 1200 } });
  await s.clock.advanceByAsync(1200);
  const dTimeout = await pending;
  fakeRuntime.args = origArgs;
  assert.equal(dTimeout.status, 'killed-timeout');
  assert.equal(dTimeout.sessionId, 'dirty-sess-1');
  const snap = store.readMeta(dTimeout.runId, s.ports).worktree;
  assert.equal(s.fs.existsSync(snap), true);
  const resumed = await s.cont(dTimeout.runId, 'what was the secret word?', { policy: 'auto' });
  assert.equal(resumed.status, 'completed', resumed.stopReason);
  assert.equal(resumed.sessionId, 'dirty-sess-1');
  assert.match(resumed.summary, /PELICAN/);
  assert.equal(resumed.changes.patchFile, undefined);
  assert.equal(store.readMeta(resumed.runId, s.ports).request.policy, 'review');

  store.updateMeta(resumed.runId, { session: { id: 'missing-dirty-id', source: 'parsed' } }, s.ports);
  const miss = await runCli(s, ['continue', resumed.runId, '-m', 'follow up', '--json']);
  assert.equal(miss.exitCode, 4);
  assert.equal((JSON.parse(miss.stdout) as Envelope).errors[0]?.type, 'continue-session-not-found');
});
