import { expect, test } from 'vitest';
import { killTree } from '../src/proc.ts';
import { killTreeFixture, groupSurvivorFixture } from './helpers/kill-tree.ts';

const platforms = [
  {
    platform: 'linux',
    graceful: [-4242, 'SIGTERM'],
    forced: [-4242, 'SIGKILL'],
    graceMs: 5000,
  },
  {
    platform: 'win32',
    graceful: ['taskkill', '/PID', '4242', '/T'],
    forced: ['taskkill', '/PID', '4242', '/T', '/F'],
    graceMs: 3000,
  },
] as const;

test.each(platforms)('$platform returns immediately after a graceful exit', async ({ platform, graceful }) => {
  const { proc, clock, calls } = killTreeFixture(platform, 0);
  expect(await killTree(4242, { proc, clock })).toEqual({ terminated: true });
  expect(calls).toEqual([[0, ...graceful]]);
  expect(clock.scheduledDelays).toEqual([]);
});

test.each(platforms)('$platform stops polling on the first observed exit', async ({ platform, graceful }) => {
  const { proc, clock, calls } = killTreeFixture(platform, 75);
  expect(await killTree(4242, { proc, clock })).toEqual({ terminated: true });
  expect(calls).toEqual([[0, ...graceful]]);
  expect(clock.scheduledDelays).toEqual([50, 50]);
});

test.each(platforms)('$platform checks once more at the grace deadline', async ({ platform, graceful }) => {
  const { proc, clock, calls } = killTreeFixture(platform, 25);
  expect(await killTree(4242, { proc, clock, graceMs: 25, pollMs: 10 })).toEqual({ terminated: true });
  expect(calls).toEqual([[0, ...graceful]]);
  expect(clock.scheduledDelays).toEqual([10, 10, 5]);
});

test.each(platforms)(
  '$platform escalates only after the full grace window and checks for exit',
  async ({ platform, graceful, forced, graceMs }) => {
    const { proc, clock, calls } = killTreeFixture(platform, graceMs + 1);
    expect(await killTree(4242, { proc, clock })).toEqual({ terminated: true });
    expect(calls).toEqual([
      [0, ...graceful],
      [graceMs, ...forced],
    ]);
    expect(clock.now()).toBe(graceMs + 50);
  },
);

test('a process that survives forced termination has a bounded wait', async () => {
  const { proc, clock, calls } = killTreeFixture('linux', Infinity);
  expect(await killTree(4242, { proc, clock, graceMs: 0, pollMs: 200 })).toEqual({ terminated: false });
  expect(calls).toEqual([
    [0, -4242, 'SIGTERM'],
    [0, -4242, 'SIGKILL'],
  ]);
  expect(clock.scheduledDelays).toEqual(Array.from({ length: 20 }, () => 100));
});

test('ESRCH during graceful termination is harmless when the process has gone', async () => {
  const { proc, clock, calls } = killTreeFixture('linux', -1);
  expect(await killTree(4242, { proc, clock })).toEqual({ terminated: true });
  expect(calls).toEqual([
    [0, -4242, 'SIGTERM'],
    [0, 4242, 'SIGTERM'],
  ]);
  expect(clock.scheduledDelays).toEqual([]);
});

test('a missing process group falls back to the individual process for both signals', async () => {
  const { proc, clock, calls } = killTreeFixture('linux', 31, true);
  expect(await killTree(4242, { proc, clock, graceMs: 30, pollMs: 10 })).toEqual({ terminated: true });
  expect(calls).toEqual([
    [0, -4242, 'SIGTERM'],
    [0, 4242, 'SIGTERM'],
    [30, -4242, 'SIGKILL'],
    [30, 4242, 'SIGKILL'],
  ]);
});

test('POSIX escalates to SIGKILL when leader exits but a group descendant survives', async () => {
  const { proc, clock, calls } = groupSurvivorFixture({ leaderZombie: false, groupAliveUntilMs: Infinity });
  expect(await killTree(4242, { proc, clock, graceMs: 30, pollMs: 10 })).toEqual({ terminated: true });
  expect(calls).toEqual([
    [0, -4242, 'SIGTERM'],
    [30, -4242, 'SIGKILL'],
  ]);
});

test('POSIX escalates to SIGKILL when leader is zombie and ps reports a live descendant', async () => {
  const { proc, clock, calls } = groupSurvivorFixture({
    leaderZombie: true,
    groupAliveUntilMs: Infinity,
    psOutput: '4242 Z\n4243 S\n',
  });
  expect(await killTree(4242, { proc, clock, graceMs: 30, pollMs: 10 })).toEqual({ terminated: true });
  expect(calls.filter((call) => call[1] === -4242)).toEqual([
    [0, -4242, 'SIGTERM'],
    [30, -4242, 'SIGKILL'],
  ]);
});

test('POSIX returns immediately when leader is zombie and no group descendants remain', async () => {
  const { proc, clock, calls } = groupSurvivorFixture({
    leaderZombie: true,
    groupAliveUntilMs: 0,
    psOutput: '4242 Z\n',
  });
  expect(await killTree(4242, { proc, clock, graceMs: 30, pollMs: 10 })).toEqual({ terminated: true });
  expect(calls.filter((call) => call[1] === -4242)).toEqual([[0, -4242, 'SIGTERM']]);
  expect(clock.scheduledDelays).toEqual([]);
});
