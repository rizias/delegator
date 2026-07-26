// Circuit breaker: open after N hard failures, half-open after cooldown,
// auth opens immediately, success closes. Deterministic via an injected `now`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-test-'));
const { recordWorkerOutcome, workerBreakerView } = await import('../dist/breaker.js');

const cfg = { defaults: { breaker: { failures: 3, cooldownMs: 10_000 } } };
const t0 = 1_000_000;

test('clean worker is available', () => {
  assert.equal(workerBreakerView('clean', cfg, t0).status, 'available');
});

// ADR-0028: the breaker MARKS a worker, it never blocks one. `state` still tracks open/half-open so the
// history is visible, but the reported status never leaves the runnable set (available | degraded).
test('server failures: the breaker opens as a MARK and the worker stays runnable throughout', () => {
  const w = 'srv';
  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'server' }, cfg, t0);
  assert.equal(workerBreakerView(w, cfg, t0).status, 'degraded'); // 1 failure
  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'server' }, cfg, t0);
  assert.equal(workerBreakerView(w, cfg, t0).status, 'degraded'); // 2 failures

  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'server' }, cfg, t0); // 3 = threshold
  const open = workerBreakerView(w, cfg, t0);
  assert.equal(open.status, 'degraded', 'an open circuit is a warning, not a ban');
  assert.equal(open.state, 'open', 'the open state is still recorded for the orchestrator to read');
  assert.ok(open.retryHintMs > 0 && open.retryHintMs <= 10_000);

  assert.equal(workerBreakerView(w, cfg, t0 + 9_999).status, 'degraded'); // still cooling, still runnable
  const half = workerBreakerView(w, cfg, t0 + 10_000);
  assert.equal(half.status, 'degraded');
  assert.equal(half.state, 'half-open');

  recordWorkerOutcome(w, { kind: 'success' }, cfg, t0 + 11_000);
  assert.equal(workerBreakerView(w, cfg, t0 + 11_000).status, 'available'); // a success clears the mark
});

test('auth failure marks immediately but never benches the worker', () => {
  // The operator usually fixes a rejected credential in seconds; refusing to run until a cooldown
  // elapses was the dogfooding failure ADR-0028 removes.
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
  assert.equal(v.status, 'degraded'); // runnable
  assert.equal(v.state, 'open');      // default cd would have reopened; the provider's 30s wins
  assert.match(v.reason, /the provider suggested about \d+s before it recovers/,
    'only a real Retry-After may claim a provider estimate');
  assert.doesNotMatch(v.reason, /estimated recovery/);
  assert.equal(workerBreakerView(w, cfg, t0 + 30_000).state, 'half-open');
});

test('open-circuit reason uses delegator estimate when cooldown is not from the provider', () => {
  // Three server errors open with the configured default — that is OUR estimate, not the provider's.
  const w = 'srv-reason';
  for (let i = 0; i < 3; i++) {
    recordWorkerOutcome(w, { kind: 'provider-failure', class: 'server' }, cfg, t0);
  }
  const v = workerBreakerView(w, cfg, t0);
  assert.equal(v.status, 'degraded');
  assert.equal(v.state, 'open');
  assert.match(v.reason, /estimated recovery in \d+s/,
    'default cooldown must not be attributed to the provider');
  assert.doesNotMatch(v.reason, /the provider suggested/);
  assert.match(v.reason, /3 recent failure\(s\) \(server\)/);
});

test('auth open-circuit also uses delegator estimate (no Retry-After)', () => {
  const w = 'auth-reason';
  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'auth' }, cfg, t0);
  const v = workerBreakerView(w, cfg, t0);
  assert.match(v.reason, /estimated recovery in \d+s/);
  assert.doesNotMatch(v.reason, /the provider suggested/);
});

test('no breaker state ever reports a status outside the runnable set', () => {
  const w = 'never-unavailable';
  for (const cls of ['server', 'auth', 'rate-limit']) {
    for (let i = 0; i < 5; i++) recordWorkerOutcome(w, { kind: 'provider-failure', class: cls }, cfg, t0);
    for (const at of [t0, t0 + 5_000, t0 + 10_000, t0 + 60_000]) {
      const s = workerBreakerView(w, cfg, at).status;
      assert.ok(s === 'available' || s === 'degraded', `${cls} @${at - t0}ms reported ${s}`);
    }
  }
});

test('a success resets accumulated failures', () => {
  const w = 'reset';
  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'server' }, cfg, t0);
  recordWorkerOutcome(w, { kind: 'provider-failure', class: 'server' }, cfg, t0);
  recordWorkerOutcome(w, { kind: 'success' }, cfg, t0);
  assert.equal(workerBreakerView(w, cfg, t0).status, 'available');
  // The next failure starts the count from 1, so a single error does not re-open.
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
  // Re-import with a fresh module registry would still read the same file; here we
  // assert the on-disk state drives the view (no in-memory caching).
  const { workerBreakerView: freshView } = await import('../dist/breaker.js?cachebust=1');
  assert.equal(freshView(w, cfg, t0).status, 'degraded');
  assert.equal(freshView(w, cfg, t0).state, 'open', 'the mark survives a fresh process');
});
