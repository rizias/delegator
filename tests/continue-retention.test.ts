import { test } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import { applyRun, undoRun } from '../src/runner.ts';
import * as store from '../src/runstore.ts';
import { mustExist, withHeldSlot } from './helpers/batch-a.ts';
import { errorField } from './helpers/errors.ts';
import { createLockedRenameFs, setPresentCheckoutTtl } from './helpers/wave4.ts';
import { setup, runCli, getFakeRuntime } from './helpers/continue.ts';

test('2: apply child cumulatively and undo both files; applying its parent conflicts', async () => {
  const s = setup();
  const p = await s.run();
  const c = await s.cont(p.runId);
  assert.equal(applyRun(c.runId, s.cfg, s.ports).changes.appliedPatchKind, 'cumulative');
  assert.equal(s.workspace.files(s.repo).get('a.txt'), 'one');
  assert.equal(s.workspace.files(s.repo).get('b.txt'), 'two');
  assert.throws(
    () => applyRun(p.runId, s.cfg, s.ports),
    (err: unknown) => errorField(err, 'type') === 'apply-chain-conflict',
  );
  undoRun(c.runId, s.ports);
  assert.equal(s.workspace.files(s.repo).has('a.txt'), false);
  assert.equal(s.workspace.files(s.repo).has('b.txt'), false);
});

test('3,4: apply keeps worktree; 3-step prefix applies incrementally and names reverse undo order', async () => {
  const s = setup();
  const p = await s.run();
  applyRun(p.runId, s.cfg, s.ports);
  assert.ok(s.fs.existsSync(store.readMeta(p.runId, s.ports).worktree));
  const c = await s.cont(p.runId);
  assert.equal(c.status, 'completed');
  assert.equal(applyRun(c.runId, s.cfg, s.ports).changes.appliedPatchKind, 'incremental');
  assert.throws(
    () => applyRun(p.runId, s.cfg, s.ports),
    (err: unknown) => {
      assert.equal(errorField(err, 'type'), 'apply-chain-conflict');
      assert.match(String(errorField(err, 'message')), new RegExp(`dlg undo ${c.runId} before dlg apply ${p.runId}`));
      return true;
    },
  );
  const next = await s.cont(c.runId, 'WRITE c.txt three');
  assert.equal(applyRun(next.runId, s.cfg, s.ports).changes.appliedPatchKind, 'incremental');
  assert.equal(s.workspace.files(s.repo).get('c.txt'), 'three');
  assert.throws(
    () => applyRun(p.runId, s.cfg, s.ports),
    (err: unknown) => {
      assert.equal(errorField(err, 'type'), 'apply-chain-conflict');
      assert.match(String(errorField(err, 'message')), new RegExp(`dlg undo ${next.runId}, dlg undo ${c.runId}`));
      return true;
    },
  );
  undoRun(next.runId, s.ports);
  undoRun(c.runId, s.ports);
  assert.equal(s.workspace.files(s.repo).get('a.txt'), 'one');
  assert.equal(s.workspace.files(s.repo).has('b.txt'), false);
  assert.throws(
    () => applyRun(next.runId, s.cfg, s.ports),
    (err: unknown) => {
      assert.equal(errorField(err, 'type'), 'apply-chain-conflict');
      assert.match(String(errorField(err, 'message')), new RegExp(`dlg undo ${p.runId}`));
      return true;
    },
  );
  undoRun(p.runId, s.ports);
  applyRun(next.runId, s.cfg, s.ports);
  undoRun(next.runId, s.ports);
  ['a.txt', 'b.txt', 'c.txt'].forEach((name) => {
    assert.equal(s.workspace.files(s.repo).has(name), false);
  });
});

test('reverse-patch undo, pendingOp, conflict rollback, locked apply/undo, single journal line', async () => {
  const s = setup();
  const root = await s.run('WRITE x.txt hello');
  const cancel = await s.cont(root.runId, 'delete x.txt');
  assert.equal(cancel.changes.patchFile, undefined);
  assert.ok(cancel.changes.incrementalPatchFile);
  applyRun(root.runId, s.cfg, s.ports);
  assert.equal(applyRun(cancel.runId, s.cfg, s.ports).changes.appliedPatchKind, 'incremental');
  assert.equal(s.workspace.files(s.repo).has('x.txt'), false);
  undoRun(cancel.runId, s.ports);
  assert.equal(s.workspace.files(s.repo).has('x.txt'), true);
  undoRun(root.runId, s.ports);
  assert.equal(s.workspace.files(s.repo).has('x.txt'), false);

  const prevKind = mustExist(store.readEnvelope(root.runId, s.ports)).changes.appliedPatchKind;
  s.workspace.writeFile(s.repo, 'x.txt', 'conflict\n');
  assert.throws(() => applyRun(root.runId, s.cfg, s.ports));
  const afterConflict = mustExist(store.readEnvelope(root.runId, s.ports));
  assert.equal(afterConflict.changes.pendingOp, undefined);
  assert.equal(afterConflict.changes.appliedPatchKind, prevKind);
  assert.equal(afterConflict.changes.applied, false);
  s.workspace.deleteFile(s.repo, 'x.txt');

  const childEnv = mustExist(store.readEnvelope(cancel.runId, s.ports));
  store.writeEnvelope(cancel.runId, { ...childEnv, changes: { ...childEnv.changes, pendingOp: 'applying' } }, s.ports);
  assert.throws(() => applyRun(root.runId, s.cfg, s.ports), new RegExp(cancel.runId));
  store.writeEnvelope(cancel.runId, childEnv, s.ports);

  await withHeldSlot(store.chainLockScope(store.currentProjectKey(), root.runId), 'holder', s.ports, async () => {
    assert.throws(
      () => applyRun(root.runId, s.cfg, s.ports),
      (err: unknown) => errorField(err, 'type') === 'continue-locked',
    );
    assert.throws(
      () => undoRun(root.runId, s.ports),
      (err: unknown) => errorField(err, 'type') === 'continue-locked',
    );
    assert.equal(s.fs.existsSync(store.readMeta(root.runId, s.ports).worktree), true);
  });

  const journalPath = path.join(s.home, 'runs.jsonl');
  const beforeLines = s.fs.readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).length;
  const autoEnv = await s.run('WRITE auto_one.txt ok', { policy: 'auto' });
  const afterLines = s.fs.readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(afterLines.length - beforeLines, 1);
  assert.equal((JSON.parse(mustExist(afterLines.at(-1))) as { runId: string }).runId, autoEnv.runId);
  assert.equal(autoEnv.changes.pendingOp, undefined);
  assert.equal(autoEnv.changes.applied, true);
  undoRun(autoEnv.runId, s.ports);
});

test('undo refuses applied descendants and names them while unapplied descendants do not block it', async () => {
  const s = setup();
  const parent = await s.run();
  applyRun(parent.runId, s.cfg, s.ports);
  const child = await s.cont(parent.runId);
  applyRun(child.runId, s.cfg, s.ports);
  const unapplied = await s.cont(child.runId, 'WRITE c.txt three');
  assert.equal(unapplied.status, 'completed', unapplied.stopReason);
  assert.throws(
    () => undoRun(parent.runId, s.ports),
    (error: unknown) => {
      assert.equal(errorField(error, 'type'), 'apply-chain-conflict');
      const message = String(errorField(error, 'message'));
      assert.match(message, new RegExp(`dlg undo ${child.runId}`));
      assert.ok(!message.includes(unapplied.runId));
      return true;
    },
  );
  const blocked = await runCli(s, ['undo', parent.runId, '--json']);
  assert.equal(blocked.exitCode, 1);
  assert.match(blocked.stderr, new RegExp(`dlg undo ${child.runId}`));
  assert.ok(!blocked.stderr.includes(unapplied.runId));
  assert.equal(mustExist(store.readEnvelope(parent.runId, s.ports)).changes.applied, true);
  assert.equal(mustExist(store.readEnvelope(child.runId, s.ports)).changes.applied, true);
  assert.equal(s.workspace.files(s.repo).get('a.txt'), 'one');
  assert.equal(s.workspace.files(s.repo).get('b.txt'), 'two');
  undoRun(child.runId, s.ports);
  undoRun(parent.runId, s.ports);
  ['a.txt', 'b.txt', 'c.txt'].forEach((name) => {
    assert.equal(s.workspace.files(s.repo).has(name), false);
  });
});

test('retention: keep-unfinished preserves sessions; clean uses head endedAt and keeps receipts', async () => {
  const s = setup();
  s.cfg.defaults.worktreeRetention = 'keep-unfinished';
  const p = await s.run();
  const root = store.readMeta(p.runId, s.ports);
  assert.ok(s.fs.existsSync(root.worktree));
  const old = new Date(s.clock.now() - 25 * 3_600_000).toISOString();
  store.updateMeta(p.runId, { endedAt: old }, s.ports);
  const c = await s.cont(p.runId);
  assert.deepEqual(store.readMeta(c.runId, s.ports).session, root.session);
  assert.equal(store.readMeta(c.runId, s.ports).rootRunId, p.runId);
  assert.equal(store.reapWorktrees(s.cfg, s.ports).dropped, 0);
  const configDir = path.join(path.dirname(p.logsPath), 'claude-config-test');
  s.fs.mkdirSync(configDir);
  const rootSession = mustExist(root.session, 'root.session');
  store.updateMeta(p.runId, { session: { ...rootSession, configDir } }, s.ports);
  store.updateMeta(c.runId, { endedAt: old }, s.ports);
  assert.equal(store.reapWorktrees(s.cfg, s.ports).dropped, 1);
  assert.equal(s.fs.existsSync(root.worktree), false);
  assert.equal(s.fs.existsSync(configDir), false);
  assert.ok(store.readEnvelope(p.runId, s.ports));
  assert.ok(store.readEnvelope(c.runId, s.ports));
  assert.equal(store.reapWorktrees(s.cfg, s.ports).dropped, 0);
});

test.each([
  { retention: 'keep-unfinished' as const, keepWorktreeMs: 0 },
  { retention: 'on-finish' as const, keepWorktreeMs: 3_600_000 },
])(
  'retention: $retention with keepWorktreeMs=$keepWorktreeMs removes completed worktree immediately',
  async ({ retention, keepWorktreeMs }) => {
    const s = setup();
    s.cfg.defaults.worktreeRetention = retention;
    s.cfg.defaults.continue.keepWorktreeMs = keepWorktreeMs;
    const p = await s.run();
    assert.equal(s.fs.existsSync(store.readMeta(p.runId, s.ports).worktree), false);
    assert.equal(mustExist((await s.cont(p.runId)).errors[0]).type, 'continue-worktree-gone');
  },
);

test('prune treats chains as units, respects TTL over keepRuns, protects active members', async () => {
  const s = setup();
  s.cfg.defaults.keepRuns = 1;
  s.cfg.defaults.worktreeRetention = 'keep-unfinished';
  const p = await s.run();
  const c = await s.cont(p.runId);
  assert.ok(store.readMeta(p.runId, s.ports));
  assert.ok(store.readMeta(c.runId, s.ports));
  store.updateMeta(c.runId, { state: 'running' }, s.ports);
  const newer = await s.run();
  assert.ok(store.readMeta(p.runId, s.ports));
  assert.equal(store.reapWorktrees(s.cfg, s.ports).skippedActive, 1);
  store.updateMeta(c.runId, { state: 'done', endedAt: new Date(s.clock.now()).toISOString() }, s.ports);
  const protectedRemoved = store.pruneRuns(1, s.cfg, s.ports);
  assert.deepEqual(protectedRemoved, []);
  assert.ok(store.readMeta(p.runId, s.ports));
  assert.ok(store.readMeta(c.runId, s.ports));
  const expired = new Date(s.clock.now() - 2 * 3_600_000).toISOString();
  store.updateMeta(c.runId, { endedAt: expired }, s.ports);
  setPresentCheckoutTtl(store, s.ports, p.runId, 'keep-unfinished', 3_600_000);
  const removed = store.pruneRuns(1, s.cfg, s.ports);
  assert.ok(removed.includes(p.runId));
  assert.ok(removed.includes(c.runId));
  assert.ok(removed.indexOf(c.runId) < removed.indexOf(p.runId));
  assert.ok(store.readMeta(newer.runId, s.ports));
});

test('clean protects chains, deletes rejected receipt alone, supports --chain, retries project trash', async () => {
  const s = setup();
  s.cfg.defaults.worktreeRetention = 'keep-unfinished';
  const root = await s.run();
  const child = await s.cont(root.runId);
  const rej = await s.cont(root.runId, 'not head');
  assert.equal(rej.status, 'rejected');
  assert.equal(store.readMeta(rej.runId, s.ports).worktree, '');
  const rootWt = store.readMeta(root.runId, s.ports).worktree;

  const cleanRej = await runCli(s, ['clean', rej.runId, '--json']);
  assert.equal(cleanRej.exitCode, 0, cleanRej.stderr);
  assert.deepEqual((JSON.parse(cleanRej.stdout) as { removed: string[] }).removed, [rej.runId]);
  assert.equal(s.fs.existsSync(rootWt), true);

  const cleanRoot = await runCli(s, ['clean', root.runId, '--json']);
  assert.equal(cleanRoot.exitCode, 1);
  assert.match(cleanRoot.stderr, /--chain/);
  assert.equal(s.fs.existsSync(rootWt), true);

  store.updateMeta(child.runId, { state: 'running', ownerPid: process.pid }, s.ports);
  const cleanAllActive = await runCli(s, ['clean', '--all', '--json']);
  assert.equal(cleanAllActive.exitCode, 0, cleanAllActive.stderr);
  assert.ok((JSON.parse(cleanAllActive.stdout) as { skippedActive: string[] }).skippedActive.includes(root.runId));
  assert.equal(s.fs.existsSync(rootWt), true);

  store.updateMeta(child.runId, { state: 'done' }, s.ports);
  const cleanChain = await runCli(s, ['clean', root.runId, '--chain', '--json']);
  assert.equal(cleanChain.exitCode, 0, cleanChain.stderr);
  const ccJson = JSON.parse(cleanChain.stdout) as { removed: string[] };
  assert.ok(ccJson.removed.includes(child.runId));
  assert.ok(ccJson.removed.includes(root.runId));
  assert.equal(s.fs.existsSync(rootWt), false);

  const projDir = path.join(s.home, 'projects', store.currentProjectKey());
  const trash = path.join(projDir, `.reclaiming-${root.runId}-9999-test`);
  s.fs.mkdirSync(trash, { recursive: true });
  s.fs.writeFileSync(path.join(trash, 'junk.txt'), 'junk');
  assert.equal(
    store.listRunsInProject(store.currentProjectKey(), { readonly: true, ports: s.ports }).unreadableIds.length,
    0,
  );
  const gcRes = store.gcWorktrees({
    scope: { kind: 'project', projectKey: store.currentProjectKey() },
    mode: 'policy',
    config: s.cfg,
    ports: s.ports,
  });
  assert.equal(gcRes.dropped >= 1, true);
  assert.equal(s.fs.existsSync(trash), false);
});

test('missing patchFile blocks undo, pendingOp downgrades auto, locked rename keeps receipts', async () => {
  const s1 = setup();
  const r1 = await s1.run('WRITE undo_miss.txt one');
  applyRun(r1.runId, s1.cfg, s1.ports);
  const env1 = mustExist(store.readEnvelope(r1.runId, s1.ports));
  s1.fs.rmSync(mustExist(env1.changes.patchFile));
  assert.throws(() => undoRun(r1.runId, s1.ports), /missing on disk/);
  assert.equal(mustExist(store.readEnvelope(r1.runId, s1.ports)).changes.applied, true);
  assert.equal(mustExist(store.readEnvelope(r1.runId, s1.ports)).changes.pendingOp, undefined);

  const s2 = setup();
  const root2 = await s2.run('WRITE p_root.txt one');
  const rootEnv2 = mustExist(store.readEnvelope(root2.runId, s2.ports));
  store.writeEnvelope(root2.runId, { ...rootEnv2, changes: { ...rootEnv2.changes, pendingOp: 'applying' } }, s2.ports);
  const autoCont = await s2.cont(root2.runId, 'WRITE p_child.txt two', { policy: 'auto' });
  assert.equal(autoCont.status, 'completed', autoCont.stopReason);
  assert.equal(autoCont.changes.applied, false);
  assert.equal(autoCont.changes.pendingOp, undefined);
  assert.match(
    autoCont.errors.map((e) => e.message).join('\n'),
    new RegExp(`auto-apply downgraded to review.*${root2.runId}.*git status`),
  );
  assert.equal(s2.workspace.files(s2.repo).has('p_child.txt'), false);

  const s3 = setup();
  s3.cfg.defaults.keepRuns = 1;
  s3.cfg.defaults.worktreeRetention = 'keep-unfinished';
  const root3 = await s3.run('WRITE lock_a.txt one');
  const child3 = await s3.cont(root3.runId, 'WRITE lock_b.txt two');
  const newer3 = await s3.run('WRITE lock_c.txt three');
  const oldIso = new Date(s3.clock.now() - 25 * 3_600_000).toISOString();
  store.updateMeta(root3.runId, { endedAt: oldIso }, s3.ports);
  store.updateMeta(child3.runId, { endedAt: oldIso }, s3.ports);
  const root3Worktree = store.readMeta(root3.runId, s3.ports).worktree;
  const lockedPorts = {
    ...s3.ports,
    projectKey: store.currentProjectKey(),
    fs: createLockedRenameFs(root3Worktree, s3.fs),
  };
  assert.throws(
    () => store.cleanRun(root3.runId, { chain: true, config: s3.cfg, ports: lockedPorts }),
    /locked on disk/,
  );
  assert.ok(store.readMeta(root3.runId, s3.ports));
  assert.ok(store.readMeta(child3.runId, s3.ports));
  assert.equal(s3.fs.existsSync(root3Worktree), true);

  const pruned = store.pruneRuns(1, s3.cfg, lockedPorts);
  assert.ok(!pruned.includes(root3.runId));
  assert.ok(!pruned.includes(child3.runId));
  assert.ok(store.readMeta(root3.runId, s3.ports));
  assert.ok(store.readMeta(child3.runId, s3.ports));

  const allRes = store.cleanAllRuns(s3.cfg, lockedPorts);
  assert.ok(allRes.skippedLocked.includes(root3.runId));
  assert.ok(!allRes.removed.includes(root3.runId));
  assert.ok(!allRes.removed.includes(child3.runId));
  assert.ok(allRes.removed.includes(newer3.runId));
  assert.ok(store.readMeta(root3.runId, s3.ports));
  assert.ok(store.readMeta(child3.runId, s3.ports));

  const s4 = setup();
  s4.cfg.defaults.worktreeRetention = 'keep-unfinished';
  const root4 = await s4.run('dirty base review', { dirty: true });
  const snap4 = store.readMeta(root4.runId, s4.ports).worktree;
  assert.equal(s4.fs.existsSync(snap4), true);
  assert.equal(mustExist(store.readMeta(root4.runId, s4.ports).checkout).kind, 'present');
  const fakeRuntime4 = getFakeRuntime(s4);
  const origCmd = fakeRuntime4.command;
  fakeRuntime4.command = path.join(s4.home, 'nonexistent-worker-binary-xyz');
  const rej4 = await s4.cont(root4.runId, 'follow up that fails spawn');
  fakeRuntime4.command = origCmd;
  assert.equal(rej4.status, 'rejected');
  assert.equal(rej4.worktree, undefined);
  assert.equal(store.readMeta(rej4.runId, s4.ports).worktree, '');
  assert.equal(s4.fs.existsSync(snap4), true);
  assert.equal(mustExist(store.readMeta(root4.runId, s4.ports).checkout).kind, 'present');
});
