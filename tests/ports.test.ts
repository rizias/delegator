import { afterEach, expect, test } from 'vitest';
import {
  DEFAULT_EVENT_COOLDOWN_MS,
  DEFAULT_TURN_DONE_GRACE_MS,
  getRuntimePorts,
  resetRuntimePorts,
  setRuntimePorts,
} from '../src/ports.ts';
import { createFakeClock, createFaultFs, createFsError } from './helpers/ports.ts';

afterEach(() => resetRuntimePorts());

test('runtime ports default to 15s turn-done grace and 1.5s event cooldown', () => {
  const ports = getRuntimePorts();
  expect(ports.turnDoneGraceMs).toBe(DEFAULT_TURN_DONE_GRACE_MS);
  expect(ports.eventCooldownMs).toBe(DEFAULT_EVENT_COOLDOWN_MS);
  expect(DEFAULT_TURN_DONE_GRACE_MS).toBe(15_000);
  expect(DEFAULT_EVENT_COOLDOWN_MS).toBe(1_500);
});

test('fake clock advances timers deterministically and records sleepSync calls', () => {
  const clock = createFakeClock(1_000);
  const fired: number[] = [];
  clock.setTimeout(() => fired.push(clock.now()), 500);
  const cancelled = clock.setTimeout(() => fired.push(-1), 600);
  clock.clearTimeout(cancelled);

  clock.sleepSync(250);
  expect(clock.sleepCalls).toEqual([250]);
  expect(clock.now()).toBe(1_250);
  expect(fired).toEqual([]);

  clock.advanceBy(500);
  expect(fired).toEqual([1_750]);
});

test('setRuntimePorts injects clock and fault fs and resetRuntimePorts restores defaults', () => {
  const clock = createFakeClock(42);
  const err = createFsError('EBUSY', 'busy');
  const fs = createFaultFs({
    appendFileSync: () => {
      throw err;
    },
  });
  setRuntimePorts({ clock, fs, turnDoneGraceMs: 250, eventCooldownMs: 300 });
  expect(getRuntimePorts().clock.now()).toBe(42);
  expect(getRuntimePorts().turnDoneGraceMs).toBe(250);
  expect(getRuntimePorts().eventCooldownMs).toBe(300);
  expect(() => getRuntimePorts().fs.appendFileSync('x', 'y')).toThrow('busy');

  resetRuntimePorts();
  expect(getRuntimePorts().turnDoneGraceMs).toBe(DEFAULT_TURN_DONE_GRACE_MS);
  expect(getRuntimePorts().eventCooldownMs).toBe(DEFAULT_EVENT_COOLDOWN_MS);
});
