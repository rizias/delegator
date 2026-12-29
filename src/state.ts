import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { configHome, ensureDir, stateFilePath } from './paths.js';

export interface BreakerEntry {
  state: 'closed' | 'open' | 'half-open';
  failures: number;
  openedAt?: number;
  cooldownMs?: number;
  cooldownFromProvider?: boolean;
  lastErrType?: string;
  lastError?: string;
  lastFailureAt?: number;
}

export interface KeyCooldownEntry {
  hash: string;
  until: number;
  reason?: string;
}

export interface DelegatorState {
  keyCursor?: Record<string, number>;
  breaker?: Record<string, BreakerEntry>;
  keyCooldown?: Record<string, KeyCooldownEntry[]>;
}

export function readState(): DelegatorState {
  try {
    return JSON.parse(fs.readFileSync(stateFilePath(), 'utf8')) as DelegatorState;
  } catch {
    return {};
  }
}

export function writeState(s: DelegatorState): void {
  ensureDir(configHome());
  const p = stateFilePath();
  const tmp = `${p}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

export function mutateState<T>(fn: (s: DelegatorState) => T): T {
  const s = readState();
  const r = fn(s);
  writeState(s);
  return r;
}
