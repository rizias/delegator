import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { RunMeta } from '../src/types.ts';
import { killQuietly, makeRunMeta } from './helpers/batch-c.ts';
import { makeTempDir } from './helpers/git.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-reaper-home-');

const { createRun, listRuns, readMeta, readEnvelope } = await import('../src/runstore.ts');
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
