import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import type { RunMeta } from '../src/types.ts';
import { killQuietly, makeEnvelope, makeRunMeta } from './helpers/batch-c.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-reaper-home-'));
process.env.DELEGATOR_HOME = home;

const { createRun, listRuns, readMeta, readEnvelope, writeEnvelope } = await import('../src/runstore.ts');
const { pidAlive } = await import('../src/semaphore.ts');

const DEAD_PID = 2147483646;

let seq = 0;
function mkMeta(overrides: Partial<RunMeta> = {}): RunMeta {
  seq += 1;
  return makeRunMeta({
    id: `dlg_reap${String(seq).padStart(4, '0')}`,
    ...overrides,
  });
}

test('listRuns reaps a non-terminal run whose owner process is dead (orphan -> terminal failed)', () => {
  const m = createRun(mkMeta({ ownerPid: DEAD_PID }), 'brief');
  assert.equal(readMeta(m.id).state, 'preparing', 'precondition: created as a live/preparing run');

  const listed = listRuns().find((r) => r.id === m.id);
  assert.ok(listed);
  assert.equal(listed.state, 'done', 'the orphan is flipped to a terminal state in the returned list');
  assert.equal(readMeta(m.id).state, 'done', 'and the flip is persisted');

  const env = readEnvelope(m.id);
  assert.ok(env, 'a terminal envelope is written so `dlg result` is not empty for a reaped run');
  assert.equal(env.status, 'failed');
  assert.match(env.stopReason, /orphaned/);
});

test('listRuns does NOT reap a non-terminal run whose owner is still alive', () => {
  const m = createRun(mkMeta({ ownerPid: process.pid }), 'brief');
  const listed = listRuns().find((r) => r.id === m.id);
  assert.ok(listed);
  assert.equal(listed.state, 'preparing', 'a live-owner run is genuinely in progress — leave it');
  assert.equal(readEnvelope(m.id), null, 'no premature terminal envelope for a live run');
});

test('listRuns leaves a legacy run with no ownerPid stamp untouched (liveness cannot be judged)', () => {
  const id = 'dlg_legacy01';
  const dir = path.join(home, 'projects', 'default', id);
  fs.mkdirSync(dir, { recursive: true });
  const meta = mkMeta({ id });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');

  const listed = listRuns().find((r) => r.id === id);
  assert.ok(listed);
  assert.equal(listed.state, 'preparing', 'without an ownerPid the reaper must not guess — leave it');
  assert.equal(readEnvelope(id), null);
});

test('createRun stamps ownerPid = process.pid by default (the production orphan-detection anchor)', () => {
  const m = createRun(mkMeta(), 'brief');
  assert.equal(m.ownerPid, process.pid, 'the returned meta carries the owner stamp');
  assert.equal(readMeta(m.id).ownerPid, process.pid, 'and it is persisted to disk');
});

test('reaper preserves a real envelope when a dead-owner meta is closed', () => {
  const m = createRun(mkMeta({ ownerPid: DEAD_PID }), 'brief');
  const realEnv = makeEnvelope(m.id, { summary: 'REAL RESULT' });
  writeEnvelope(m.id, realEnv);

  const listed = listRuns().find((r) => r.id === m.id);
  assert.ok(listed);
  assert.equal(listed.state, 'done', 'the orphan meta is closed so it stops showing as live');
  const env = readEnvelope(m.id);
  assert.ok(env);
  assert.equal(env.status, 'completed', 'the REAL envelope is preserved, not replaced with failed');
  assert.equal(env.summary, 'REAL RESULT');
});

test('reaping is idempotent — a second listing does not rewrite the reaped run', () => {
  const m = createRun(mkMeta({ ownerPid: DEAD_PID }), 'brief');
  listRuns();
  const envAfterFirst = JSON.stringify(readEnvelope(m.id));
  listRuns();
  assert.equal(JSON.stringify(readEnvelope(m.id)), envAfterFirst, 'the terminal envelope is stable across listings');
  assert.equal(readMeta(m.id).state, 'done');
});

test('reaping an orphan finalizes the run without signaling m.pid', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' });
  await new Promise((r) => child.once('spawn', r));
  const childPid = child.pid;
  assert.ok(childPid);
  assert.ok(pidAlive(childPid), 'precondition: the stand-in worker child is running');

  const m = createRun(mkMeta({ ownerPid: DEAD_PID, pid: childPid }), 'brief');
  listRuns();
  await new Promise((r) => setTimeout(r, 300));

  assert.equal(readMeta(m.id).state, 'done', 'the orphan run record is finalized');
  const env = readEnvelope(m.id);
  assert.ok(env);
  assert.equal(env.status, 'failed');
  assert.ok(pidAlive(childPid), 'the reaper must NOT terminate by pid — never risk killing a wrong/own process');
  killQuietly(child);
});
