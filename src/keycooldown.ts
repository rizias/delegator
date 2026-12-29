import type { DiscoveryPorts } from './ports.js';
import crypto from 'node:crypto';
import { mutateState, type DelegatorState } from './state.js';

export function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

export function parkKey(
  providerId: string,
  key: string,
  untilMs: number,
  reason?: string,
  ports: DiscoveryPorts = {},
): void {
  const hash = hashKey(key);
  mutateState(
    (s) => {
      const map = (s.keyCooldown ??= {});
      const list = (map[providerId] ??= []);
      const existing = list.find((e) => e.hash === hash);
      if (existing) {
        existing.until = Math.max(existing.until, untilMs);
        if (reason) existing.reason = reason;
      } else {
        list.push({ hash, until: untilMs, ...(reason ? { reason } : {}) });
      }
    },
    ports.fs,
    ports.clock,
    ports.proc,
    ports.configHome,
  );
}

export function activeParkedHashes(state: DelegatorState, providerId: string, now: number): Set<string> {
  const map = state.keyCooldown;
  const list = map?.[providerId];
  if (!map || !list) return new Set();
  const active = list.filter((e) => e.until > now);
  if (active.length) map[providerId] = active;
  else delete map[providerId];
  return new Set(active.map((e) => e.hash));
}

export function isKeyParked(providerId: string, key: string, now: number = Date.now()): boolean {
  const hash = hashKey(key);
  return mutateState((s) => activeParkedHashes(s, providerId, now)).has(hash);
}
