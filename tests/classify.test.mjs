// Error classification + backoff math (ARCHITECTURE §5). Pure, no I/O.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyFailure, parseRetryAfter, backoffBase, computeBackoff, retryPlan,
} from '../dist/classify.js';

test('a momentary 429 classifies as a retryable rate-limit', () => {
  for (const s of [
    'API Error: 429 {"type":"rate_limit_error","message":"rate limited"}',
    'Error: Too Many Requests',
    'requests per minute limit reached for this model',
  ]) {
    const v = classifyFailure(s);
    assert.equal(v?.class, 'rate-limit', s);
    assert.equal(v?.errType, 'rate-limit');
    assert.equal(v?.transient, true, s);
  }
});

test('a SPENT allowance is a rate-limit that is not retried', () => {
  // Waiting seconds cannot refill a plan's quota; with no recovery time offered there is nothing to
  // wait for, so the run ends and reports instead of retrying into the same wall.
  // Only unambiguous spent-allowance evidence: usage limit, insufficient_quota, out of/insufficient credits.
  // RESOURCE_EXHAUSTED and bare "quota exceeded" are retryable capacity signals (see next test).
  for (const s of [
    // The real message that exposed this (grok, free tier):
    "You've reached your free Grok Build usage limit for now. Get SuperGrok for much higher limits, or try again later",
    'openai error: insufficient_quota',
    'error: out of credits',
  ]) {
    const v = classifyFailure(s);
    assert.equal(v?.class, 'rate-limit', s);
    assert.equal(v?.transient, false, s);
    assert.match(v.reason, /allowance is spent/);
  }
});

test('RESOURCE_EXHAUSTED and bare quota-exceeded stay retryable rate-limits', () => {
  // These two say "capacity", not "your allowance is gone": they may clear on their own, so they must
  // stay retryable. Treating them as a spent allowance suppressed a retry that should have happened.
  // The costs are asymmetric — a needless retry wastes seconds, a suppressed one loses the run.
  for (const s of [
    'RESOURCE_EXHAUSTED: please retry',
    'quota exceeded for this key',
  ]) {
    const v = classifyFailure(s);
    assert.equal(v?.class, 'rate-limit', s);
    assert.equal(v?.transient, true, s);
    assert.doesNotMatch(v.reason, /allowance is spent/);
  }
});

test('a spent-allowance message that DOES state a delay stays retryable', () => {
  const v = classifyFailure('usage limit reached; retry after 20 seconds');
  assert.equal(v?.class, 'rate-limit');
  assert.equal(v?.transient, true, 'a stated recovery time is something we can actually wait for');
  assert.equal(v?.retryAfterMs, 20_000);
});

test('a spent allowance is never retried, however much budget is left', () => {
  const spent = classifyFailure("You've reached your free Grok Build usage limit for now");
  const plan = retryPlan(spent, true, 0, { rateLimit: 3, server: 2 }, 900_000);
  assert.equal(plan.retry, false);
  assert.equal(plan.delayMs, 0);
});

test('401/403 + auth error names classify as auth and are NOT transient', () => {
  for (const s of [
    'API Error: 401 {"type":"authentication_error"}',
    'HTTP 403 Forbidden',
    'invalid_api_key: the provided key is wrong',
    'Error: Unauthorized',
    'permission_error: x-api-key missing',
  ]) {
    const v = classifyFailure(s);
    assert.equal(v?.class, 'auth', s);
    assert.equal(v?.transient, false);
  }
});

test('5xx / network signatures classify as server (transient)', () => {
  for (const s of [
    'API Error: 503 Service Unavailable',
    'Internal Server Error',
    '529 {"type":"overloaded_error"}',
    'Error: ECONNREFUSED 127.0.0.1:443',
    'fetch failed: getaddrinfo ENOTFOUND api.z.ai',
    'socket hang up',
  ]) {
    const v = classifyFailure(s);
    assert.equal(v?.class, 'server', s);
    assert.equal(v?.transient, true);
  }
});

test('a genuine task/code error is NOT classified (stays a worker-crash)', () => {
  for (const s of [
    'TypeError: cannot read property foo of undefined',
    'tests failed: 3 assertions',
    'I could not find the file you mentioned',
    '',
  ]) {
    assert.equal(classifyFailure(s), null, JSON.stringify(s));
  }
});

test('rate-limit wins over a co-occurring 5xx (ordered detection)', () => {
  // A 429 body sometimes mentions a gateway; it must still read as rate-limit.
  const v = classifyFailure('429 Too Many Requests (behind gateway 502)');
  assert.equal(v?.class, 'rate-limit');
});

test('parseRetryAfter understands header, prose, and JSON-ms shapes', () => {
  assert.equal(parseRetryAfter('Retry-After: 30'), 30_000);
  assert.equal(parseRetryAfter('please try again in 2 minutes'), 120_000);
  assert.equal(parseRetryAfter('{"retry_after_ms": 4500}'), 4500);
  assert.equal(parseRetryAfter('no hint here'), undefined);
});

test('classifyFailure surfaces the parsed Retry-After', () => {
  const v = classifyFailure('429 rate_limit_error. Retry-After: 12');
  assert.equal(v?.class, 'rate-limit');
  assert.equal(v?.retryAfterMs, 12_000);
});

test('backoffBase is exponential and capped', () => {
  assert.equal(backoffBase(0), 1000);
  assert.equal(backoffBase(1), 2000);
  assert.equal(backoffBase(2), 4000);
  assert.equal(backoffBase(10), 60_000); // capped
});

test('computeBackoff stays within jitter bounds and the cap', () => {
  for (let i = 0; i < 6; i++) {
    const base = backoffBase(i);
    for (let s = 0; s < 50; s++) {
      const ms = computeBackoff(i);
      assert.ok(ms >= base * 0.5 - 1, `>=lo (i=${i}, ms=${ms})`);
      assert.ok(ms <= base * 1.5 + 1, `<=hi (i=${i}, ms=${ms})`);
      assert.ok(ms <= 60_000, 'capped');
    }
  }
});

test('computeBackoff honors an explicit Retry-After', () => {
  for (let s = 0; s < 50; s++) {
    const ms = computeBackoff(0, 10_000);
    assert.ok(ms >= 10_000, `>= retryAfter (${ms})`);
    assert.ok(ms <= 12_500, `<= retryAfter+25% (${ms})`);
  }
});

test('computeBackoff honors a long provider Retry-After (no capMs*2 clamp)', () => {
  // Provider said 600s — must not be silently shortened to ~120s.
  for (let s = 0; s < 50; s++) {
    const ms = computeBackoff(0, 600_000);
    assert.ok(ms >= 600_000, `>= provider delay (${ms})`);
    assert.ok(ms <= 600_000 * 1.25, `<= provider delay + 25% (${ms})`);
  }
});

test('computeBackoff bounds a huge provider delay by the one-hour sanity ceiling', () => {
  const ONE_HOUR = 60 * 60 * 1000;
  for (let s = 0; s < 50; s++) {
    const ms = computeBackoff(0, 10 * 60 * 60 * 1000); // 10 hours
    assert.ok(ms >= ONE_HOUR, `>= one-hour floor after cap (${ms})`);
    assert.ok(ms <= ONE_HOUR * 1.25, `<= one-hour + 25% jitter (${ms})`);
  }
});

test('computeBackoff exponential path still respects capMs when no provider hint', () => {
  for (let i = 0; i < 6; i++) {
    for (let s = 0; s < 20; s++) {
      const ms = computeBackoff(i);
      assert.ok(ms <= 60_000, `capped at capMs (i=${i}, ms=${ms})`);
      assert.ok(ms >= 0, `non-negative (i=${i}, ms=${ms})`);
    }
  }
});

const RATE_LIMIT_VERDICT = {
  class: 'rate-limit',
  errType: 'rate-limit',
  transient: true,
  retryAfterMs: 600_000,
  reason: 'provider returned a rate-limit (429); retry after 600s',
  evidence: '429',
};

const RETRIES = { rateLimit: 3, server: 2 };

test('retryPlan refuses when provider delay cannot fit remaining wall-clock', () => {
  const plan = retryPlan(RATE_LIMIT_VERDICT, true, 0, RETRIES, 60_000);
  assert.equal(plan.retry, false);
  assert.equal(plan.delayMs, 0);
});

test('retryPlan refuses a quota window longer than the backoff cap, however much budget is left', () => {
  // 600s is the provider's own reopen estimate; the breaker parks the worker with it. Sitting it out
  // inside this run would just burn the caller's wall clock, so the run ends and the orchestrator
  // chooses another worker.
  const plan = retryPlan(RATE_LIMIT_VERDICT, true, 0, RETRIES, 900_000);
  assert.equal(plan.retry, false);
  assert.equal(plan.delayMs, 0);
});

test('retryPlan still waits out a SHORT provider delay', () => {
  const short = { ...RATE_LIMIT_VERDICT, retryAfterMs: 30_000, reason: 'retry after 30s' };
  for (let s = 0; s < 30; s++) {
    const plan = retryPlan(short, true, 0, RETRIES, 900_000);
    assert.equal(plan.retry, true, 'a 30s window is worth waiting out');
    assert.ok(plan.delayMs >= 30_000, `delay >= 30s (${plan.delayMs})`);
    assert.ok(plan.delayMs <= 30_000 * 1.25, `delay <= 30s+25% (${plan.delayMs})`);
  }
});

test('retryPlan accepts a delay exactly at the cap (jitter must not push it over)', () => {
  const atCap = { ...RATE_LIMIT_VERDICT, retryAfterMs: 60_000, reason: 'retry after 60s' };
  for (let s = 0; s < 30; s++) {
    assert.equal(retryPlan(atCap, true, 0, RETRIES, 900_000).retry, true);
  }
});

test('retryPlan never retries a non-transient failure', () => {
  const auth = {
    class: 'auth',
    errType: 'auth',
    transient: false,
    reason: 'provider rejected credentials (401/403)',
    evidence: '401',
  };
  const plan = retryPlan(auth, true, 0, RETRIES, 900_000);
  assert.equal(plan.retry, false);
  assert.equal(plan.delayMs, 0);
});

test('retryPlan never retries when the patch is non-empty', () => {
  const plan = retryPlan(RATE_LIMIT_VERDICT, false, 0, RETRIES, 900_000);
  assert.equal(plan.retry, false);
  assert.equal(plan.delayMs, 0);
});

test('retryPlan never retries when the per-class retry cap is exceeded', () => {
  const plan = retryPlan(RATE_LIMIT_VERDICT, true, 3, RETRIES, 900_000);
  assert.equal(plan.retry, false);
  assert.equal(plan.delayMs, 0);
});

test('classification evidence carries the complete matching line', () => {
  const line = 'HTTP 429 too many requests ' + 'detail '.repeat(100) + 'END-OF-LINE';
  const v = classifyFailure(['noise before', line, 'noise after'].join('\n'));
  assert.equal(v.class, 'rate-limit');
  assert.equal(v.evidence, line);
});
