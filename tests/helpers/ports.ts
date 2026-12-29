import { createRuntimePorts, defaultClock, defaultFs, type ClockPort, type FsPort } from '../../src/ports.ts';

export interface FakeClock extends ClockPort {
  currentMs: number;
  readonly sleepCalls: number[];
  readonly scheduledDelays: number[];
  advanceBy(ms: number): void;
}

export function createFakeClock(initialMs = 1_700_000_000_000): FakeClock {
  let nextId = 1;
  const timers = new Map<number, { fireAt: number; fn: () => void }>();
  const clock: FakeClock = {
    currentMs: initialMs,
    sleepCalls: [],
    scheduledDelays: [],
    now: () => clock.currentMs,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      clock.scheduledDelays.push(ms);
      timers.set(id, { fireAt: clock.currentMs + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as unknown as number);
    },
    sleepSync: (ms) => {
      clock.sleepCalls.push(ms);
      clock.currentMs += ms;
    },
    advanceBy: (ms) => {
      const target = clock.currentMs + ms;
      clock.currentMs = target;
      const due = [...timers.entries()].filter(([, t]) => t.fireAt <= target).sort((a, b) => a[1].fireAt - b[1].fireAt);
      for (const [id, entry] of due) {
        if (!timers.has(id)) continue;
        timers.delete(id);
        entry.fn();
      }
    },
  };
  return clock;
}

export interface RecordingScaledClock extends ClockPort {
  readonly scheduledDelays: number[];
  firedCount: number;
}

export function createRecordingScaledClock(maxDelayMs = 100): RecordingScaledClock {
  const clock: RecordingScaledClock = {
    scheduledDelays: [],
    firedCount: 0,
    now: () => defaultClock.now(),
    setTimeout: (fn, ms) => {
      clock.scheduledDelays.push(ms);
      const scaled = Math.min(ms, maxDelayMs);
      return defaultClock.setTimeout(() => {
        clock.firedCount += 1;
        fn();
      }, scaled);
    },
    clearTimeout: (handle) => defaultClock.clearTimeout(handle),
    sleepSync: (ms) => defaultClock.sleepSync(ms),
  };
  return clock;
}

export interface FastSleepClock extends ClockPort {
  readonly sleepCalls: number[];
}

export function createFastSleepClock(): FastSleepClock {
  const clock: FastSleepClock = {
    sleepCalls: [],
    now: () => defaultClock.now(),
    setTimeout: (fn, ms) => defaultClock.setTimeout(fn, ms),
    clearTimeout: (handle) => defaultClock.clearTimeout(handle),
    sleepSync: (ms) => {
      clock.sleepCalls.push(ms);
    },
  };
  return clock;
}

export function createFsError(code: string, message: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(message);
  err.code = code;
  return err;
}

export function createFaultFs(overrides: Partial<FsPort>): FsPort {
  return { ...defaultFs, ...overrides };
}

export { createRuntimePorts };
