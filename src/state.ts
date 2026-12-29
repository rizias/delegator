import { z } from 'zod';
import { defaultClock, defaultFs, isFsErrorCode, type ClockPort, type FsPort, type ProcessPort } from './ports.js';
import { withFileLock, writeAtomic } from './persistence.js';
import { configHome, stateFilePath } from './paths.js';

const BreakerSchema = z
  .object({
    state: z.enum(['closed', 'open', 'half-open']),
    failures: z.number().int().nonnegative(),
    openedAt: z.number().optional(),
    cooldownMs: z.number().optional(),
    cooldownFromProvider: z.boolean().optional(),
    lastErrType: z.string().optional(),
    lastError: z.string().optional(),
    lastFailureAt: z.number().optional(),
  })
  .strict();

const KeyCooldownSchema = z
  .object({
    hash: z.string(),
    until: z.number(),
    reason: z.string().optional(),
  })
  .strict();

const StateSchema = z
  .object({
    keyCursor: z.record(z.number().int().nonnegative()).optional(),
    breaker: z.record(BreakerSchema).optional(),
    keyCooldown: z.record(z.array(KeyCooldownSchema)).optional(),
  })
  .strict() satisfies z.ZodType<DelegatorState>;

export type KeyCooldownEntry = z.infer<typeof KeyCooldownSchema>;
export type BreakerEntry = z.infer<typeof BreakerSchema>;
export interface DelegatorState {
  keyCursor?: Record<string, number>;
  breaker?: Record<string, BreakerEntry>;
  keyCooldown?: Record<string, KeyCooldownEntry[]>;
}

export function readStateStrict(fs: FsPort = defaultFs, home = configHome()): DelegatorState {
  let raw: string;
  try {
    raw = fs.readFileSync(stateFilePath(home), 'utf8');
  } catch (error) {
    if (isFsErrorCode(error, 'ENOENT')) return {};
    throw error;
  }
  return StateSchema.parse(JSON.parse(raw));
}

export function readState(fs: FsPort = defaultFs, home = configHome()): DelegatorState {
  try {
    return readStateStrict(fs, home);
  } catch {
    return {};
  }
}

export function writeState(
  s: DelegatorState,
  fs: FsPort = defaultFs,
  clock: ClockPort = defaultClock,
  home = configHome(),
): void {
  fs.mkdirSync(home, { recursive: true });
  writeAtomic(stateFilePath(home), JSON.stringify(s, null, 2), fs, clock);
}

export function mutateState<T>(
  fn: (s: DelegatorState) => T,
  fs: FsPort = defaultFs,
  clock: ClockPort = defaultClock,
  proc?: ProcessPort,
  home = configHome(),
): T {
  fs.mkdirSync(home, { recursive: true });
  return withFileLock(
    stateFilePath(home),
    fs,
    clock,
    () => {
      const state = readStateStrict(fs, home);
      const result = fn(state);
      writeState(state, fs, clock, home);
      return result;
    },
    proc,
  );
}
