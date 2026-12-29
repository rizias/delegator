import fs from 'node:fs';
import { expect, test } from 'vitest';
import { contenders } from './helpers/contenders.ts';

test('two processes enter a single semaphore slot in release order', async () => {
  const { owner, waiter, events } = await contenders('slot');
  owner.child.stdin.end();
  expect(await owner.done).toEqual([0, null]);
  expect(await waiter.done).toEqual([0, null]);
  expect(events()).toEqual(['owner', 'release-owner', 'waiter', 'release-waiter']);
});

test('a process blocked on withFileLock recovers after the owner dies inside its update', async () => {
  const { owner, waiter, events, lockFile } = await contenders('lock');
  expect(fs.readFileSync(lockFile, 'utf8')).toBe(String(owner.child.pid));
  expect(owner.child.kill('SIGKILL')).toBe(true);
  await owner.done;
  expect(await waiter.done).toEqual([0, null]);
  expect(events()).toEqual(['owner', 'waiter']);
  expect(fs.existsSync(lockFile)).toBe(false);
});
