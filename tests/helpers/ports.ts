import { defaultClock, defaultFs, type ClockPort, type TimerHandle, type FsPort } from '../../src/ports.ts';

export interface FakeClock extends ClockPort {
  currentMs: number;
  readonly sleepCalls: number[];
  readonly scheduledDelays: number[];
  advanceBy(ms: number): void;
  advanceByAsync(ms: number): Promise<void>;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolve) => process.nextTick(resolve));
}

export function createFakeClock(initialMs = 1_700_000_000_000): FakeClock {
  const timers = new Map<TimerHandle, { fireAt: number; fn: () => void; repeat?: number }>();
  function schedule(fn: () => void, ms: number, repeat?: number) {
    const handle: TimerHandle = { unref() {} };
    clock.scheduledDelays.push(ms);
    timers.set(handle, { fireAt: clock.currentMs + Math.max(0, ms), fn, repeat });
    return handle;
  }
  function fireNext(target: number): boolean {
    let next: TimerHandle | undefined;
    let earliest = Infinity;
    for (const [handle, timer] of timers) {
      if (timer.fireAt <= target && timer.fireAt < earliest) {
        next = handle;
        earliest = timer.fireAt;
      }
    }
    if (!next) return false;
    const timer = timers.get(next)!;
    clock.currentMs = Math.max(clock.currentMs, timer.fireAt);
    if (timer.repeat === undefined) timers.delete(next);
    else timer.fireAt += timer.repeat;
    timer.fn();
    return true;
  }
  const clock: FakeClock = {
    currentMs: initialMs,
    sleepCalls: [],
    scheduledDelays: [],
    now: () => clock.currentMs,
    setTimeout: (fn, ms) => schedule(fn, ms),
    clearTimeout: (handle) => {
      timers.delete(handle);
    },
    setInterval: (fn, ms) => schedule(fn, Math.max(1, ms), Math.max(1, ms)),
    clearInterval: (handle) => {
      timers.delete(handle);
    },
    sleepSync: (ms) => {
      clock.sleepCalls.push(ms);
      clock.currentMs += ms;
    },
    advanceBy: (ms) => {
      const target = clock.currentMs + ms;
      clock.currentMs = target;
      while (fireNext(target)) {}
    },
    async advanceByAsync(ms) {
      const target = clock.currentMs + ms;
      await flushMicrotasks();
      while (fireNext(target)) await flushMicrotasks();
      clock.currentMs = Math.max(clock.currentMs, target);
    },
  };
  return clock;
}

export interface FastSleepClock extends ClockPort {
  readonly sleepCalls: number[];
}

export function createFastSleepClock(): FastSleepClock {
  const clock: FastSleepClock = {
    ...defaultClock,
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

export function createManualTimeoutClock(): {
  clock: Pick<ClockPort, 'now' | 'setTimeout' | 'clearTimeout'>;
  fireTimeout(): void;
} {
  let pending: { handle: TimerHandle; fn: () => void } | undefined;
  let nowMs = 0;
  return {
    clock: {
      now: () => nowMs++,
      setTimeout: (fn) => {
        const handle: TimerHandle = {};
        pending = { handle, fn };
        return handle;
      },
      clearTimeout: (handle) => {
        if (pending?.handle === handle) pending = undefined;
      },
    },
    fireTimeout: () => {
      if (!pending) throw new Error('expected a pending timeout');
      const { fn } = pending;
      pending = undefined;
      fn();
    },
  };
}
