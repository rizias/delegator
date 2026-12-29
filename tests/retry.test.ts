import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { DelegatorConfig } from '../src/types.ts';
import { retryPlan, type FailureVerdict } from '../src/classify.ts';
import { makeBatchConfig } from './helpers/batch-c.ts';
import { integration, plainRuntime, retryWorker } from './helpers/integration.ts';
import { executeRun } from '../src/runner.ts';

const RETRIES = { rateLimit: 3, server: 2 };
const server: FailureVerdict = {
  class: 'server',
  errType: 'server',
  transient: true,
  reason: 'server error',
  evidence: '503',
};
const rl = (retryAfterMs?: number): FailureVerdict => ({
  class: 'rate-limit',
  errType: 'rate-limit',
  transient: true,
  retryAfterMs,
  reason: 'rate limit',
  evidence: '429',
});
const auth: FailureVerdict = {
  class: 'auth',
  errType: 'auth',
  transient: false,
  reason: 'auth error',
  evidence: '401',
};

test('retryPlan: no failure / non-transient never retries', () => {
  assert.equal(retryPlan(null, true, 0, RETRIES, 30_000).retry, false);
  assert.equal(retryPlan(auth, true, 0, RETRIES, 30_000).retry, false);
});

test('retryPlan: a transient failure with an empty patch retries within the cap', () => {
  assert.equal(retryPlan(server, true, 0, RETRIES, 30_000).retry, true);
  assert.equal(retryPlan(server, true, 1, RETRIES, 30_000).retry, true);
  assert.equal(retryPlan(server, true, 2, RETRIES, 30_000).retry, false);
});

test('retryPlan: a non-empty patch is never retried (work is not reproducible)', () => {
  assert.equal(retryPlan(server, false, 0, RETRIES, 30_000).retry, false);
});

test('retryPlan: rate-limit uses its own (larger) cap and honors Retry-After', () => {
  assert.equal(retryPlan(rl(), true, 2, RETRIES, 30_000).retry, true);
  const p = retryPlan(rl(8_000), true, 0, RETRIES, 30_000);
  assert.ok(p.delayMs >= 8_000, `honors Retry-After (${p.delayMs})`);
});

test('retryPlan: respects the remaining wall-clock budget', () => {
  assert.equal(retryPlan(server, true, 0, RETRIES, 1_500).retry, false);
  const p = retryPlan(rl(50_000), true, 0, RETRIES, 10_000);
  assert.equal(p.retry, false, 'does not retry early when provider delay cannot fit remaining');
  assert.equal(p.delayMs, 0);
});

function cfgWith(retries: { rateLimit: number; server: number }): DelegatorConfig {
  return makeBatchConfig({
    defaults: {
      budget: { wallClockMs: 30_000 },
      retries,
      breaker: { failures: 99, cooldownMs: 600_000 },
    },
    providers: { anth: { kind: 'anthropic', auth: 'subscription' } },
    workers: { w1: { provider: 'anth', model: 'm1', runtime: 'claude' } },
  });
}

const BRIEF = '## Goal\nwrite out.txt\n## Definition of done\nout.txt exists\n';

async function retryRun(retries: number, recover: boolean) {
  const { request, spawn, clock } = integration({ worker: retryWorker(recover) });
  const pending = executeRun({ ...request, workerId: 'w1', brief: BRIEF }, cfgWith({ rateLimit: 3, server: retries }), {
    claude: plainRuntime('claude'),
  });
  await clock.advanceByAsync(30_000);
  return { env: await pending, attempts: spawn.spawnStreaming.mock.calls.length };
}

test('a transient 503 with no work is retried, and the retry completes', async () => {
  const { env, attempts } = await retryRun(2, true);
  assert.equal(env.status, 'completed', env.stopReason);
  assert.ok(env.changes.filesTouched.includes('out.txt'));
  assert.equal(attempts, 2, 'worker spawned twice (1 failure + 1 retry)');
});

test('a persistent transient failure exhausts the bounded retries then fails', async () => {
  const { env, attempts } = await retryRun(1, false);
  assert.equal(env.status, 'failed');
  assert.equal(env.errors[0]?.type, 'server');
  assert.equal(attempts, 2, 'initial spawn + exactly 1 retry (server cap = 1)');
});
