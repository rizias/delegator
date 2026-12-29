import { test } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { Envelope } from '../src/types.ts';
import * as store from '../src/runstore.ts';
import { mustExist, readNestedRecord, withHeldSlot } from './helpers/batch-a.ts';
import { makeTempDir } from './helpers/temp.ts';
import { setup, type ContinueSetup, editConfig, runCli } from './helpers/continue.ts';

test('CLI --last selects the newest eligible run and status, result and logs show continuation', async () => {
  const s = setup();
  const first = await runCli(s, ['run', '-w', 'fake', '--task', 'secret word is PELICAN\nWRITE a.txt one', '--json']);
  assert.equal(first.exitCode, 0, first.stderr);
  const p = JSON.parse(first.stdout) as Envelope;
  const second = await runCli(s, [
    'continue',
    '--last',
    '--task',
    'what was the secret word? WRITE b.txt two',
    '--json',
  ]);
  assert.equal(second.exitCode, 0, second.stderr);
  const c = JSON.parse(second.stdout) as Envelope;
  assert.match(c.summary, /PELICAN/);
  assert.equal(mustExist(c.continuation).parentRunId, p.runId);
  assert.equal((await runCli(s, ['continue', p.runId, '-m', 'old head', '--json'])).exitCode, 3);
  const again = await runCli(s, ['continue', '--last', '-m', 'remember the word', '--json']);
  assert.equal(again.exitCode, 0, again.stderr);
  const next = JSON.parse(again.stdout) as Envelope;
  const nextCont = mustExist(next.continuation);
  assert.equal(nextCont.parentRunId, c.runId);
  assert.equal(nextCont.depth, 2);
  assert.equal(nextCont.rootRunId, p.runId);
  assert.equal(typeof nextCont.sessionAgeMs, 'number');
  assert.equal(nextCont.sessionId, p.sessionId);
  assert.match((await runCli(s, ['status'])).stdout, new RegExp(`↳ continues ${c.runId}`));
  const status = await runCli(s, ['status', next.runId]);
  assert.match(status.stdout, /chain:/);
  assert.match(status.stdout, /applied=false/);
  assert.match(status.stdout, /session age:/);
  const result = await runCli(s, ['result', next.runId]);
  assert.match(result.stdout, /continuation:/);
  assert.match(result.stdout, /incremental diff:/);
  const logs = await runCli(s, ['logs', next.runId, '--tail', '1000']);
  assert.match(logs.stdout, /continue: parent/);
  assert.match(logs.stdout, /spawn: .*resume/);
  const latest = await runCli(s, ['run', '-w', 'fake', '-m', 'secret word is NEWEST\nWRITE d.txt four', '--json']);
  assert.equal(latest.exitCode, 0, latest.stderr);
  const newest = await runCli(s, ['continue', '--last', '-m', 'what was the secret word?', '--json']);
  assert.equal(newest.exitCode, 0, newest.stderr);
  const newestEnv = JSON.parse(newest.stdout) as Envelope;
  assert.equal(mustExist(newestEnv.continuation).parentRunId, (JSON.parse(latest.stdout) as Envelope).runId);
  assert.match(newestEnv.summary, /NEWEST/);
  const badArgSets: string[][] = [
    [p.runId, '--last', '-m', 'text'],
    ['-m', 'text'],
    [next.runId],
    [next.runId, '-w', 'fake', '-m', 'text'],
    [next.runId, '--tier', 'x', '-m', 'text'],
    [next.runId, '--dirty', '-m', 'text'],
    [next.runId, '-m', 'one', '--task', 'two'],
    [next.runId, '-m', 'text', '--budget', 'garbage'],
    [next.runId, '-m', 'text', '--policy', 'garbage'],
  ];
  await Promise.all(
    badArgSets.map(async (args) => {
      assert.equal((await runCli(s, ['continue', ...args])).exitCode, 2, args.join(' '));
    }),
  );
});

test('CLI 11: file/budget/effort/policy options, human cache warning and JSON-only cache state', async () => {
  const s = setup();
  const first = await runCli(s, ['run', '-w', 'fake', '-m', 'secret word is PELICAN\nWRITE a.txt one', '--json']);
  assert.equal(first.exitCode, 0, first.stderr);
  const p = JSON.parse(first.stdout) as Envelope;
  store.updateMeta(p.runId, { endedAt: new Date(s.clock.now() - 60_000).toISOString() }, s.ports);
  const warm = await runCli(s, ['continue', p.runId, '-m', 'WRITE b.txt two']);
  assert.equal(warm.exitCode, 0, warm.stderr);
  assert.match(warm.stderr, /session age 1m/);
  assert.doesNotMatch(warm.stderr, /warning:/);
  const head = store.chainHead(p.runId, s.ports);
  store.updateMeta(head.id, { endedAt: new Date(s.clock.now() - 600_000).toISOString() }, s.ports);
  const brief = path.join(s.home, 'followup.md');
  s.fs.writeFileSync(brief, 'WRITE c.txt three');
  editConfig(s, (raw) => {
    readNestedRecord(raw, 'defaults').policy = 'auto';
  });
  const stale = await runCli(s, [
    'continue',
    head.id,
    '-f',
    brief,
    '--budget',
    '1m',
    '--effort',
    'low',
    '--policy',
    'review',
  ]);
  assert.equal(stale.exitCode, 0, stale.stderr);
  assert.match(stale.stderr, /warning: session idle .* > 5m/);
  const child = store.chainHead(p.runId, s.ports);
  assert.equal(child.reasoningEffort, 'low');
  assert.equal(child.request.budget.wallClockMs, 60_000);
  assert.equal(mustExist(store.readEnvelope(child.id, s.ports)).changes.applied, false);
  store.updateMeta(child.id, { endedAt: new Date(s.clock.now() - 600_000).toISOString() }, s.ports);
  const json = await runCli(s, [
    'continue',
    child.id,
    '--task',
    'what was the secret word?',
    '--policy',
    'review',
    '--json',
  ]);
  assert.equal(json.exitCode, 0, json.stderr);
  const jsonEnv = JSON.parse(json.stdout) as Envelope;
  assert.equal(mustExist(jsonEnv.continuation).cacheLikelyWarm, false);
  assert.doesNotMatch(json.stderr, /warning:|session age/);
  assert.equal('warnings' in jsonEnv, false);
  const last = jsonEnv.runId;
  assert.equal((await runCli(s, ['gc', '--json'])).exitCode, 0);
  assert.ok(s.fs.existsSync(store.readMeta(p.runId, s.ports).worktree));
  assert.equal((await runCli(s, ['apply', last, '--json'])).exitCode, 0);
  assert.ok(s.workspace.files(s.repo).has('a.txt'));
  assert.ok(s.workspace.files(s.repo).has('c.txt'));
  assert.equal((await runCli(s, ['undo', last, '--json'])).exitCode, 0);
  assert.equal(s.workspace.files(s.repo).has('a.txt'), false);
  const cleaned = await runCli(s, ['clean', '--worktrees', '--json']);
  assert.equal(cleaned.exitCode, 0);
  assert.equal((JSON.parse(cleaned.stdout) as { dropped: number }).dropped, 1);
  assert.ok(store.readEnvelope(last, s.ports));
});

test('CLI: rejection types exit 3; backend session not found exits 4', async () => {
  const s = setup();
  const first = await runCli(s, ['run', '-w', 'fake', '-m', 'WRITE a.txt one', '--json']);
  assert.equal(first.exitCode, 0, first.stderr);
  const p = JSON.parse(first.stdout) as Envelope;
  const original = store.readMeta(p.runId, s.ports);
  const reject = async (type: string) => {
    const result = await runCli(s, ['continue', p.runId, '-m', 'follow up', '--json']);
    assert.equal(result.exitCode, 3, result.stderr);
    assert.equal((JSON.parse(result.stdout) as Envelope).errors[0]?.type, type);
  };
  store.updateMeta(p.runId, { session: undefined }, s.ports);
  await reject('continue-no-session');
  store.updateMeta(p.runId, original, s.ports);
  await withHeldSlot(`continue-${store.currentProjectKey()}-${p.runId}`, 'cli-holder', s.ports, async () => {
    await reject('continue-locked');
  });
  store.updateMeta(p.runId, { state: 'running', ownerPid: process.pid }, s.ports);
  await reject('continue-locked');
  store.updateMeta(p.runId, original, s.ports);
  editConfig(s, (raw) => {
    const models = readNestedRecord(readNestedRecord(readNestedRecord(raw, 'providers'), 'fake'), 'models');
    readNestedRecord(models, 'model').disabled = true;
  });
  await reject('continue-worker-unavailable');
  editConfig(s, (raw) => {
    const models = readNestedRecord(readNestedRecord(readNestedRecord(raw, 'providers'), 'fake'), 'models');
    delete readNestedRecord(models, 'model').disabled;
  });
  let session: unknown;
  editConfig(s, (raw) => {
    const fake = readNestedRecord(readNestedRecord(raw, 'runtimes'), 'fake');
    session = fake.session;
    delete fake.session;
  });
  await reject('continue-unsupported');
  editConfig(s, (raw) => {
    readNestedRecord(readNestedRecord(raw, 'runtimes'), 'fake').session = session;
  });
  store.updateMeta(p.runId, { session: { id: 'unknown-id', source: 'parsed' } }, s.ports);
  const missing = await runCli(s, ['continue', p.runId, '-m', 'follow up', '--json']);
  assert.equal(missing.exitCode, 4, missing.stderr);
  const failed = JSON.parse(missing.stdout) as Envelope;
  assert.equal(failed.errors[0]?.type, 'continue-session-not-found');
  s.ports.workspace.removeWorktree(s.repo, original.worktree);
  const gone = await runCli(s, ['continue', failed.runId, '-m', 'follow up', '--json']);
  assert.equal(gone.exitCode, 3);
  assert.equal((JSON.parse(gone.stdout) as Envelope).errors[0]?.type, 'continue-worktree-gone');
  const dirty = await runCli(s, [
    'run',
    '-w',
    'fake',
    '--dirty',
    '-m',
    'secret word is PELICAN\nWRITE dirty.txt dirty',
    '--json',
  ]);
  assert.equal(dirty.exitCode, 0, dirty.stderr);
  const dirtyEnv = JSON.parse(dirty.stdout) as Envelope;
  const dirtySnap = store.readMeta(dirtyEnv.runId, s.ports).worktree;
  assert.equal(s.fs.existsSync(dirtySnap), true);
  s.workspace.writeFile(s.repo, 'seed.txt', 'CHANGED IN REPO\n');
  const dirtyChild = await runCli(s, [
    'continue',
    dirtyEnv.runId,
    '--policy',
    'auto',
    '-m',
    'what was the secret word? WRITE dirty2.txt two',
    '--json',
  ]);
  assert.equal(dirtyChild.exitCode, 0, dirtyChild.stderr);
  const dcEnv = JSON.parse(dirtyChild.stdout) as Envelope;
  assert.match(dcEnv.summary, /PELICAN/);
  assert.equal(dcEnv.changes.patchFile, undefined);
  assert.equal(dcEnv.changes.incrementalPatchFile, undefined);
  assert.equal(dcEnv.changes.applied, false);
  assert.equal(store.readMeta(dcEnv.runId, s.ports).request.dirty, true);
  assert.equal(store.readMeta(dcEnv.runId, s.ports).request.policy, 'review');
  assert.equal(s.workspace.files(dirtySnap).get('seed.txt'), 'seed');
  assert.equal(s.workspace.files(s.repo).has('dirty.txt'), false);
  assert.equal(s.workspace.files(s.repo).has('dirty2.txt'), false);
  s.workspace.classifyRepo.mockReturnValue('none');
  const nongit: ContinueSetup = { ...s, repo: makeTempDir('dlg-continue-nongit-') };
  const answer = await runCli(nongit, ['run', '-w', 'fake', '-m', 'WRITE plain.txt plain', '--json']);
  assert.equal(answer.exitCode, 0, answer.stderr);
  const noGitChild = await runCli(nongit, [
    'continue',
    (JSON.parse(answer.stdout) as Envelope).runId,
    '-m',
    'follow up',
    '--json',
  ]);
  assert.equal(noGitChild.exitCode, 3);
  assert.equal((JSON.parse(noGitChild.stdout) as Envelope).errors[0]?.type, 'continue-unsupported');
});
