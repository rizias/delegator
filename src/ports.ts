import fs from 'node:fs';

export interface ClockPort {
  now(): number;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
  sleepSync(ms: number): void;
}

export interface FsPort {
  appendFileSync: typeof fs.appendFileSync;
  copyFileSync: typeof fs.copyFileSync;
  lstatSync: typeof fs.lstatSync;
  renameSync: typeof fs.renameSync;
  rmdirSync: typeof fs.rmdirSync;
  statSync: typeof fs.statSync;
  writeFileSync: typeof fs.writeFileSync;
  readFileSync: typeof fs.readFileSync;
  rmSync: typeof fs.rmSync;
  mkdirSync: typeof fs.mkdirSync;
  existsSync: typeof fs.existsSync;
  readdirSync: typeof fs.readdirSync;
  unlinkSync: typeof fs.unlinkSync;
}

export interface RuntimePorts {
  readonly clock: ClockPort;
  readonly fs: FsPort;
  readonly turnDoneGraceMs: number;
  readonly eventCooldownMs: number;
}

export const DEFAULT_TURN_DONE_GRACE_MS = 15_000;
export const DEFAULT_EVENT_COOLDOWN_MS = 1_500;

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export const defaultClock: ClockPort = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
  sleepSync: (ms) => {
    if (ms > 0) Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
  },
};

export const defaultFs: FsPort = {
  appendFileSync: fs.appendFileSync.bind(fs),
  copyFileSync: fs.copyFileSync.bind(fs),
  lstatSync: fs.lstatSync.bind(fs),
  renameSync: fs.renameSync.bind(fs),
  rmdirSync: fs.rmdirSync.bind(fs),
  statSync: fs.statSync.bind(fs),
  writeFileSync: fs.writeFileSync.bind(fs),
  readFileSync: fs.readFileSync.bind(fs),
  rmSync: fs.rmSync.bind(fs),
  mkdirSync: fs.mkdirSync.bind(fs),
  existsSync: fs.existsSync.bind(fs),
  readdirSync: fs.readdirSync.bind(fs),
  unlinkSync: fs.unlinkSync.bind(fs),
};

export const defaultRuntimePorts: Readonly<RuntimePorts> = Object.freeze({
  clock: defaultClock,
  fs: defaultFs,
  turnDoneGraceMs: DEFAULT_TURN_DONE_GRACE_MS,
  eventCooldownMs: DEFAULT_EVENT_COOLDOWN_MS,
});

export function createRuntimePorts(overrides: Partial<RuntimePorts> = {}): RuntimePorts {
  return {
    clock: overrides.clock ?? defaultClock,
    fs: overrides.fs ?? defaultFs,
    turnDoneGraceMs: overrides.turnDoneGraceMs ?? DEFAULT_TURN_DONE_GRACE_MS,
    eventCooldownMs: overrides.eventCooldownMs ?? DEFAULT_EVENT_COOLDOWN_MS,
  };
}

export function getRuntimePorts(): RuntimePorts {
  return defaultRuntimePorts;
}

export function isFsErrorCode(err: unknown, ...codes: string[]): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && codes.includes(code);
}
