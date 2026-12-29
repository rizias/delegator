import { expect, test, vi } from 'vitest';
import { Checkpointer } from '../src/control.ts';
import { createFakeClock } from './helpers/ports.ts';

function monitor(hashes: string[], deadline = 1000) {
  const clock = createFakeClock(0);
  const onKill = vi.fn<(reason: string, diagnosis: string) => void>();
  const checker = new Checkpointer({
    clock,
    deadline,
    checkpointMs: 10,
    stallMs: 1,
    silenceKillMs: 900,
    budget: { wallClockMs: 1000 },
    getDiffHash: () => hashes.shift() ?? 'a',
    getLastEventTs: () => 0,
    onKill,
  });
  checker.start();
  return { clock, onKill, checker };
}

test('a diff read error starts a new unchanged sequence', () => {
  const { clock, onKill } = monitor(['a', 'a', 'err:busy', 'a', 'a', 'a']);
  Array.from({ length: 5 }, () => clock.advanceBy(10));
  expect(onKill).not.toHaveBeenCalled();
  clock.advanceBy(10);
  expect(onKill).toHaveBeenCalledWith('no-progress', expect.stringContaining('unchanged'));
});

test('a failed diff clears the previous cycle and hash history', () => {
  const { clock, onKill } = monitor(['a', 'b', 'a', 'err:busy', 'b', 'a', 'b', 'a']);
  Array.from({ length: 7 }, () => clock.advanceBy(10));
  expect(onKill).not.toHaveBeenCalled();
  clock.advanceBy(10);
  expect(onKill).toHaveBeenCalledWith('no-progress', expect.stringContaining('oscillating'));
});

test('a restarted checkpointer keeps the original deadline even after diff errors', () => {
  const { clock, checker, onKill } = monitor(['err:busy', 'err:busy'], 25);
  clock.advanceBy(10);
  checker.stop();
  clock.advanceBy(7);
  checker.start();
  clock.advanceBy(8);
  clock.advanceBy(1000);
  expect(onKill).toHaveBeenCalledOnce();
  expect(onKill).toHaveBeenCalledWith('timeout', expect.stringContaining('1000ms'));
  expect(clock.scheduledDelays).toEqual([10, 10, 8]);
});
