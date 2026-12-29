import { test } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  acquireSlot as acquire,
  hasLiveSlotHolder,
  scopeOccupancy as occupancy,
  type AcquireOpts,
} from '../src/semaphore.ts';
import { defaultFs } from '../src/ports.ts';
import { makeTempDir } from './helpers/temp.ts';
import { createFakeClock, createFsError } from './helpers/ports.ts';
import { memoryRunFs } from './helpers/integration.ts';
import { createFailClosedPorts } from './helpers/in-memory-ports.ts';

const home = 'semaphore';
const clock = createFakeClock();
const fs = memoryRunFs();
const base = createFailClosedPorts({ configHome: home, clock, fs });
const ports = {
  ...base,
  proc: {
    ...base.proc,
    kill: () => {
      throw createFsError('ESRCH', 'dead holder');
    },
  },
};
const acquireSlot = (scope: string, options: AcquireOpts) => acquire(scope, options, ports);
const scopeOccupancy = (scope: string) => occupancy(scope, ports);
async function waitForSlot(scope: string, options: AcquireOpts) {
  const pending = acquireSlot(scope, options);
  await clock.advanceByAsync(options.queueTimeoutMs);
  return pending;
}

function lockDir(scope: string): string {
  const dir = path.join(home, 'locks', scope);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const touch = (dir: string, name: string): void => {
  fs.closeSync(fs.openSync(path.join(dir, name), 'wx'));
};

test('unbounded scope returns immediately', async () => {
  const slot = await acquireSlot('s0', { limit: 0, runId: 'r', queueTimeoutMs: 100, pollMs: 10 });
  assert.ok(slot);
  slot.release();
});

test('second acquire waits until the first releases', async () => {
  const a = await acquireSlot('s1', { limit: 1, runId: 'a', queueTimeoutMs: 2000, pollMs: 20 });
  assert.ok(a);
  let waited = false;
  const bP = acquireSlot('s1', {
    limit: 1,
    runId: 'b',
    queueTimeoutMs: 2000,
    pollMs: 20,
    onWait: () => {
      waited = true;
    },
  });
  clock.setTimeout(() => a.release(), 120);
  await clock.advanceByAsync(120);
  const b = await bP;
  assert.ok(b, 'queued acquire must eventually get the slot');
  assert.ok(waited, 'onWait must fire while queueing');
  assert.equal(b.waitedMs, 120);
  b.release();
});

test('queue timeout returns null instead of hanging', async () => {
  const a = await acquireSlot('s2', { limit: 1, runId: 'a', queueTimeoutMs: 5000, pollMs: 20 });
  assert.ok(a);
  const b = await waitForSlot('s2', { limit: 1, runId: 'b', queueTimeoutMs: 150, pollMs: 20 });
  assert.equal(b, null);
  a.release();
});

test('a dead holder ticket is garbage-collected and its slot freed', async () => {
  const dir = lockDir('s3');
  touch(dir, 'ticket-0000000001-999999-0-dead');
  const slot = await acquireSlot('s3', { limit: 1, runId: 'live', queueTimeoutMs: 500, pollMs: 20 });
  assert.ok(slot, 'a dead holder must not wedge the queue');
  assert.ok(!fs.existsSync(path.join(dir, 'ticket-0000000001-999999-0-dead')), 'the dead ticket must be GCed');
  assert.equal(scopeOccupancy('s3').held, 1);
  slot.release();
  assert.equal(scopeOccupancy('s3').held, 0);
});

test('a live earlier ticket keeps the slot; a later arrival waits and cleans up', async () => {
  const dir = lockDir('s4');
  const holder = `ticket-0000000001-${process.pid}-0-stalled`;
  touch(dir, holder);
  const thief = await waitForSlot('s4', { limit: 1, runId: 'thief', queueTimeoutMs: 150, pollMs: 20 });
  assert.equal(thief, null, 'a live holder must never be displaced');
  assert.ok(fs.existsSync(path.join(dir, holder)), 'the holder ticket must be untouched');
  const residue = fs.readdirSync(dir).filter((f) => f.includes('thief'));
  assert.deepEqual(residue, [], 'a timed-out waiter must remove its own ticket');
});

test('a live chooser blocks admission until it finishes (doorway wait)', async () => {
  const dir = lockDir('s5');
  const chooser = `choosing-${process.pid}-0-other`;
  touch(dir, chooser);
  const slot = await waitForSlot('s5', { limit: 1, runId: 'me', queueTimeoutMs: 150, pollMs: 20 });
  assert.equal(slot, null, 'no admission while a live peer is choosing');
  fs.rmSync(path.join(dir, chooser));
  const slot2 = await acquireSlot('s5', { limit: 1, runId: 'me2', queueTimeoutMs: 500, pollMs: 20 });
  assert.ok(slot2, 'once the chooser is gone the queue moves');
  slot2.release();
});

test('a dead chooser is ignored and garbage-collected', async () => {
  const dir = lockDir('s6');
  touch(dir, 'choosing-999999-0-crashed');
  const slot = await acquireSlot('s6', { limit: 1, runId: 'x', queueTimeoutMs: 500, pollMs: 20 });
  assert.ok(slot, 'a crashed chooser must not wedge the doorway');
  assert.ok(!fs.existsSync(path.join(dir, 'choosing-999999-0-crashed')));
  slot.release();
});

test('persistent EBUSY retires all semaphore markers until garbage collection can delete them', async () => {
  const scope = 'busy';
  const dir = lockDir(scope);
  const busy = {
    ...ports,
    fs: {
      ...fs,
      rmSync() {
        throw createFsError('EBUSY', 'still locked');
      },
    },
  };
  const opts = { limit: 1, runId: 'first', queueTimeoutMs: 0, pollMs: 10 };
  const slot = await acquire(scope, opts, busy);
  assert.ok(slot);
  slot.release();
  const trash = fs.readdirSync(dir).sort();
  assert.equal(trash.length, 3);
  assert.match(trash.join('\n'), /^\.trash-\d+-\d+-choosing-/m);
  assert.match(trash.join('\n'), /^\.trash-\d+-\d+-ticket-/m);
  assert.match(trash.join('\n'), /^\.trash-\d+-\d+-held-/m);
  assert.equal(hasLiveSlotHolder(scope, busy), false);
  assert.deepEqual(scopeOccupancy(scope), { held: 0, holders: [] });
  assert.deepEqual(fs.readdirSync(dir).sort(), trash);
  const next = await acquireSlot(scope, { ...opts, runId: 'second' });
  assert.ok(next);
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.startsWith('.trash-')),
    [],
  );
  next.release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('release leaves an empty scope dir (no residue of any kind)', async () => {
  const dir = lockDir('s8');
  const a = await acquireSlot('s8', { limit: 1, runId: 'a', queueTimeoutMs: 500, pollMs: 20 });
  assert.ok(a);
  assert.equal(scopeOccupancy('s8').held, 1);
  a.release();
  assert.deepEqual(fs.readdirSync(dir), [], 'release must remove the ticket and the held marker');
});

test('two concurrent acquirers past one dead ticket admit exactly one', async () => {
  const dir = lockDir('s10');
  touch(dir, 'ticket-0000000001-999999-0-dead');
  const pending = Promise.all([
    acquireSlot('s10', { limit: 1, runId: 'a', queueTimeoutMs: 200, pollMs: 20 }),
    acquireSlot('s10', { limit: 1, runId: 'b', queueTimeoutMs: 200, pollMs: 20 }),
  ]);
  await clock.advanceByAsync(200);
  const [a, b] = await pending;
  const winners = [a, b].filter((slot) => slot !== null);
  assert.equal(winners.length, 1, `exactly one of two racers must win (got ${winners.length})`);
  const winner = winners[0];
  assert.ok(winner);
  assert.equal(scopeOccupancy('s10').held, 1, 'occupancy must never exceed the limit');
  winner.release();
  assert.deepEqual(fs.readdirSync(dir), [], 'loser and winner must both leave no residue');
});

test('two tickets that tie on number AND runId still both count (total order)', async () => {
  const dir = lockDir('s12');
  touch(dir, `ticket-0000000005-${process.pid}-1-dup`);
  touch(dir, `ticket-0000000005-${process.pid}-2-dup`);
  const late = await waitForSlot('s12', { limit: 2, runId: 'late', queueTimeoutMs: 150, pollMs: 20 });
  assert.equal(late, null, 'both tied tickets must occupy the two slots ahead of a later arrival');
  const three = await acquireSlot('s12', { limit: 3, runId: 'third', queueTimeoutMs: 500, pollMs: 20 });
  assert.ok(three, 'with limit 3 the later arrival fits behind the tied pair');
  three.release();
});

test('the same runId can acquire twice in one process without throwing', async () => {
  const a = await acquireSlot('s13', { limit: 2, runId: 'same', queueTimeoutMs: 500, pollMs: 20 });
  const b = await acquireSlot('s13', { limit: 2, runId: 'same', queueTimeoutMs: 500, pollMs: 20 });
  assert.ok(a && b, 'duplicate (pid, runId) must be disambiguated, not crash');
  assert.equal(scopeOccupancy('s13').held, 2);
  a.release();
  b.release();
  assert.deepEqual(fs.readdirSync(lockDir('s13')), []);
});

test('a ticket number wider than 10 digits is still visible', async () => {
  const dir = lockDir('s14');
  touch(dir, `ticket-19999999999-${process.pid}-0-huge`);
  const slot = await waitForSlot('s14', { limit: 1, runId: 'x', queueTimeoutMs: 150, pollMs: 20 });
  assert.equal(slot, null, 'an overflowed-width live ticket must still occupy its slot');
});

test('occupancy reports holders, not waiters', async () => {
  const configHome = makeTempDir('dlg-semaphore-');
  const real = { ...ports, configHome, fs: defaultFs };
  const a = await acquire('s11', { limit: 1, runId: 'a', queueTimeoutMs: 2000, pollMs: 20 }, real);
  assert.ok(a);
  const bP = acquire('s11', { limit: 1, runId: 'b', queueTimeoutMs: 2000, pollMs: 20 }, real);
  await clock.advanceByAsync(80);
  const occ = occupancy('s11', real);
  assert.equal(occ.held, 1, 'a queued waiter must not count as a holder');
  const holder = occ.holders[0];
  assert.ok(holder);
  assert.equal(holder.runId, 'a');
  assert.ok(holder.pid === process.pid, 'holder identity comes from the marker name');
  const dir = path.join(configHome, 'locks', 's11');
  const held = defaultFs.readdirSync(dir).find((file) => file.startsWith('held-'));
  assert.ok(held);
  assert.equal(holder.ts, Math.round(defaultFs.statSync(path.join(dir, held)).mtimeMs));
  a.release();
  await clock.advanceByAsync(20);
  const b = await bP;
  assert.ok(b, 'the waiter takes over after release');
  assert.equal(occupancy('s11', real).held, 1);
  b.release();
  assert.equal(occupancy('s11', real).held, 0);
});
