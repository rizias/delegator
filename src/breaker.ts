import type { DiscoveryPorts } from './ports.js';
import type { DelegatorConfig } from './types.js';
import type { FailureClass } from './classify.js';
import { mutateState, readState, type BreakerEntry, type DelegatorState } from './state.js';

export type WorkerOutcome =
  | { kind: 'success' }
  | { kind: 'provider-failure'; class: FailureClass; retryAfterMs?: number; evidence?: string }
  | { kind: 'ignore' };

export interface BreakerView {
  status: 'available' | 'degraded' | 'unavailable';
  state: 'closed' | 'open' | 'half-open';
  reason?: string;
  retryHintMs?: number;
}

function breakerCfg(cfg: DelegatorConfig): { failures: number; cooldownMs: number } {
  return cfg.defaults.breaker;
}

export function recordWorkerOutcome(
  workerId: string,
  outcome: WorkerOutcome,
  cfg: DelegatorConfig,
  now: number = Date.now(),
  ports: DiscoveryPorts = {},
): void {
  if (outcome.kind === 'ignore') return;
  const { failures: threshold, cooldownMs } = breakerCfg(cfg);

  mutateState(
    (s) => {
      const map = (s.breaker ??= {});
      if (outcome.kind === 'success') {
        map[workerId] = { state: 'closed', failures: 0 };
        return;
      }

      const prev = map[workerId];
      const failures = (prev?.failures ?? 0) + 1;
      const entry: BreakerEntry = {
        state: 'closed',
        failures,
        lastErrType: outcome.class,
        lastError: outcome.evidence,
        lastFailureAt: now,
      };

      const openImmediately = outcome.class === 'auth';
      const quotaWindow = outcome.class === 'rate-limit' && outcome.retryAfterMs !== undefined;
      if (openImmediately || quotaWindow || failures >= threshold) {
        entry.state = 'open';
        entry.openedAt = now;
        const fromProvider = outcome.retryAfterMs !== undefined && outcome.retryAfterMs > 0;
        entry.cooldownMs = fromProvider ? outcome.retryAfterMs! : cooldownMs;
        entry.cooldownFromProvider = fromProvider;
      }
      map[workerId] = entry;
    },
    ports.fs,
    ports.clock,
    ports.proc,
    ports.configHome,
  );
}

function openBreakerView(entry: BreakerEntry, cfg: DelegatorConfig, now: number): BreakerView {
  const cd = entry.cooldownMs ?? breakerCfg(cfg).cooldownMs;
  const elapsed = now - (entry.openedAt ?? now);
  if (elapsed >= cd) {
    return {
      status: 'degraded',
      state: 'half-open',
      reason: `circuit half-open: probing after cooldown (last: ${entry.lastErrType ?? 'failure'})`,
    };
  }
  const remainingSec = Math.ceil((cd - elapsed) / 1000);
  const recovery = entry.cooldownFromProvider
    ? `the provider suggested about ${remainingSec}s before it recovers`
    : `estimated recovery in ${remainingSec}s`;
  return {
    status: 'degraded',
    state: 'open',
    reason: `${entry.failures} recent failure(s) (${entry.lastErrType ?? 'provider error'}); ${recovery}`,
    retryHintMs: cd - elapsed,
  };
}

export function workerBreakerView(
  workerId: string,
  cfg: DelegatorConfig,
  now: number = Date.now(),
  snapshot?: DelegatorState,
): BreakerView {
  const entry = (snapshot ?? readState()).breaker?.[workerId];
  if (!entry || (entry.state === 'closed' && entry.failures === 0)) {
    return { status: 'available', state: 'closed' };
  }
  if (entry.state === 'open') return openBreakerView(entry, cfg, now);
  if (entry.state === 'half-open') {
    return { status: 'degraded', state: 'half-open', reason: 'circuit half-open: probe in flight' };
  }
  return {
    status: 'degraded',
    state: 'closed',
    reason: `${entry.failures} recent provider error(s) (${entry.lastErrType ?? 'unknown'})`,
  };
}
