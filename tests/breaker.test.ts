import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { FailureClass } from '../src/classify.ts';
import { assertAll, makeDefaultConfig, mustExist, repeatCheck } from './helpers/batch-a.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-test-'));
const { recordWorkerOutcome, workerBreakerView } = await import('../src/breaker.ts');

const defaults = makeDefaultConfig().defaults;
const cfg = makeDefaultConfig({
  defaults: {
    ...defaults,
    breaker: { failures: 3, cooldownMs: 10_000 },
  },
});
const t0 = 1_000_000;

test('clean worker is available', () => {
  assert.equal(workerBreakerView('clean', cfg, t0).status, 'available');
});

test('server failures: the breaker opens as a MARK and the worker stays runnable throughout', () => {
  const w = 'srv';
  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'server' }, cfg, t0);
  assert.equal(workerBreakerView(w, cfg, t0).status, 'degraded');
  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'server' }, cfg, t0);
  assert.equal(workerBreakerView(w, cfg, t0).status, 'degraded');

  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'server' }, cfg, t0);
  const open = workerBreakerView(w, cfg, t0);
  assert.equal(open.status, 'degraded', 'an open circuit is a warning, not a ban');
  assert.equal(open.state, 'open', 'the open state is still recorded for the orchestrator to read');
  const retryHintMs = mustExist(open.retryHintMs, 'open.retryHintMs');
  assert.ok(retryHintMs > 0 && retryHintMs <= 10_000);

  assert.equal(workerBreakerView(w, cfg, t0 + 9_999).status, 'degraded');
  const half = workerBreakerView(w, cfg, t0 + 10_000);
  assert.equal(half.status, 'degraded');
  assert.equal(half.state, 'half-open');

  recordWorkerOutcome(w, { kind: 'success' }, cfg, t0 + 11_000);
  assert.equal(workerBreakerView(w, cfg, t0 + 11_000).status, 'available');
});

test('auth failure marks immediately but never benches the worker', () => {
  const w = 'auth';
  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'auth' }, cfg, t0);
  const v = workerBreakerView(w, cfg, t0);
  assert.equal(v.status, 'degraded');
  assert.equal(v.state, 'open');
});

test('rate-limit Retry-After is kept as the recovery estimate, not as a ban', () => {
  const w = 'quota';
  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'rate-limit', retryAfterMs: 30_000 }, cfg, t0);
  const v = workerBreakerView(w, cfg, t0 + 10_000);
  assert.equal(v.status, 'degraded');
  assert.equal(v.state, 'open');
  const reason = mustExist(v.reason, 'v.reason');
  assert.match(
    reason,
    /the provider suggested about \d+s before it recovers/,
    'only a real Retry-After may claim a provider estimate',
  );
  assert.doesNotMatch(reason, /estimated recovery/);
  assert.equal(workerBreakerView(w, cfg, t0 + 30_000).state, 'half-open');
});

test('open-circuit reason uses delegator estimate when cooldown is not from the provider', () => {
  const w = 'srv-reason';
  repeatCheck(3, () => {
    recordWorkerOutcome(w, { kind: 'provider-failure', class: 'server' }, cfg, t0);
  });
  const v = workerBreakerView(w, cfg, t0);
  assert.equal(v.status, 'degraded');
  assert.equal(v.state, 'open');
  const reason = mustExist(v.reason, 'v.reason');
  assert.match(reason, /estimated recovery in \d+s/, 'default cooldown must not be attributed to the provider');
  assert.doesNotMatch(reason, /the provider suggested/);
  assert.match(reason, /3 recent failure\(s\) \(server\)/);
});

test('auth open-circuit also uses delegator estimate (no Retry-After)', () => {
  const w = 'auth-reason';
  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'auth' }, cfg, t0);
  const v = workerBreakerView(w, cfg, t0);
  const reason = mustExist(v.reason, 'v.reason');
  assert.match(reason, /estimated recovery in \d+s/);
  assert.doesNotMatch(reason, /the provider suggested/);
});

const failureClasses: readonly FailureClass[] = ['server', 'auth', 'rate-limit'];
const probeOffsets: readonly number[] = [0, 5_000, 10_000, 60_000];

test('no breaker state ever reports a status outside the runnable set', () => {
  const w = 'never-unavailable';
  assertAll(failureClasses, (cls) => {
    repeatCheck(5, () => recordWorkerOutcome(w, { kind: 'provider-failure', class: cls }, cfg, t0));
    assertAll(probeOffsets, (offset) => {
      const s = workerBreakerView(w, cfg, t0 + offset).status;
      assert.ok(s === 'available' || s === 'degraded', `${cls} @${offset}ms reported ${s}`);
    });
  });
});

test('a success resets accumulated failures', () => {
  const w = 'reset';
  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'server' }, cfg, t0);
  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'server' }, cfg, t0);
  recordWorkerOutcome(w, { kind: 'success' }, cfg, t0);
  assert.equal(workerBreakerView(w, cfg, t0).status, 'available');
  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'server' }, cfg, t0);
  assert.equal(workerBreakerView(w, cfg, t0).status, 'degraded');
});

test('ignore outcomes (crash/kill) never touch the breaker', () => {
  const w = 'crash';
  recordWorkerOutcome(w, { kind: 'ignore' }, cfg, t0);
  assert.equal(workerBreakerView(w, cfg, t0).status, 'available');
});

test('breaker state persists across a fresh state read (new process simulation)', async () => {
  const w = 'persist';
  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'auth' }, cfg, t0);
  vi.resetModules();
  const { workerBreakerView: freshView } = await import('../src/breaker.ts');
  assert.equal(freshView(w, cfg, t0).status, 'degraded');
  assert.equal(freshView(w, cfg, t0).state, 'open', 'the mark survives a fresh process');
});
