import { test } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { DelegatorConfig, TierConfig } from '../src/types.ts';
import { DEFAULT_BRIEF, makeBaseConfig, requireDefined } from './helpers/batch-b.ts';
import { integration, memoryRunFs, plainRuntime, scriptedWorkers, type ResponsePlan } from './helpers/integration.ts';
import { executeRun } from '../src/runner.ts';
import { descriptorToAdapter } from '../src/runtimes/factory.ts';
import { mergedRuntimeDescriptors } from '../src/config.ts';

function baseConfig(tiers: Record<string, TierConfig>): DelegatorConfig {
  return makeBaseConfig({
    providers: {
      anth: { kind: 'anthropic', auth: 'subscription' },
      cdx: { kind: 'codex-cli', auth: 'subscription' },
    },
    workers: {
      w1: { provider: 'anth', model: 'm1', runtime: 'claude' },
      w2: { provider: 'cdx', model: 'm2', runtime: 'codex' },
    },
    tiers,
  });
}

const RATE_LIMIT = 'API Error: 429 {"type":"rate_limit_error","message":"slow down"}\n';
const OPENCODE_401 =
  JSON.stringify({
    type: 'error',
    timestamp: 1781800023173,
    sessionID: 'ses_test',
    error: {
      name: 'APIError',
      data: {
        message: 'Unauthorized: unauthorized: AuthenticateToken authentication failed',
        statusCode: 401,
        responseBody: 'unauthorized: unauthorized: AuthenticateToken authentication failed\n',
      },
    },
  }) + '\n';

const opencode = descriptorToAdapter('opencode', requireDefined(mergedRuntimeDescriptors({}).opencode), undefined, {
  readVersion: () => 1,
});

const success = { stdout: 'done', files: { 'out.txt': 'done' } };

function run(cfg: DelegatorConfig, first: string, second: ResponsePlan = success) {
  const { request } = integration({
    home: path.resolve('mem-fallback'),
    fs: memoryRunFs(false),
    worker: scriptedWorkers({
      opencode: { stdout: first },
      claude: { stderr: first, exitCode: 1 },
      codex: second,
    }),
  });
  return executeRun({ ...request, tier: 't', brief: DEFAULT_BRIEF }, cfg, {
    claude: plainRuntime('claude'),
    codex: plainRuntime('codex'),
    opencode,
  });
}

test('auto fallback: 429 on the first worker advances to the second, which completes', async () => {
  const cfg = baseConfig({ t: { chain: ['w1', 'w2'], fallback: 'auto' } });
  const env = await run(cfg, RATE_LIMIT);
  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(env.workerId, 'w2', 'the worker that ran is recorded, not the first one');
  assert.ok(env.changes.filesTouched.includes('out.txt'));
  const attempts = requireDefined(env.attempts, 'env.attempts');
  assert.equal(attempts.length, 2, 'both attempts recorded');
  const first = requireDefined(attempts[0], 'attempts[0]');
  const second = requireDefined(attempts[1], 'attempts[1]');
  assert.equal(first.workerId, 'w1');
  assert.equal(first.outcome, 'failed-over');
  assert.equal(first.errType, 'rate-limit');
  assert.equal(second.workerId, 'w2');
  assert.equal(second.outcome, 'ran');
  assert.equal(second.status, 'completed');
});

test('auto fallback: opencode type:error with exit 0 is classified as provider auth failure', async () => {
  const cfg = baseConfig({ t: { chain: ['oc1', 'w2'], fallback: 'auto' } });
  cfg.providers.oc = { kind: 'opencode', auth: 'subscription' };
  cfg.workers.oc1 = { provider: 'oc', model: 'github-copilot/gpt-6.1-sol', runtime: 'opencode' };
  const env = await run(cfg, OPENCODE_401);
  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(env.workerId, 'w2', 'the opencode provider error should fall over to the next worker');
  const attempts = requireDefined(env.attempts, 'env.attempts');
  const first = requireDefined(attempts[0], 'attempts[0]');
  const second = requireDefined(attempts[1], 'attempts[1]');
  assert.equal(first.workerId, 'oc1');
  assert.equal(first.outcome, 'failed-over');
  assert.equal(first.errType, 'auth');
  assert.equal(second.workerId, 'w2');
  assert.equal(second.outcome, 'ran');
});

test('a task/code crash does NOT fall over (fallback is for provider failures only)', async () => {
  const cfg = baseConfig({ t: { chain: ['w1', 'w2'], fallback: 'auto' } });
  const env = await run(cfg, 'TypeError: boom');
  assert.equal(env.status, 'failed');
  assert.equal(env.workerId, 'w1', "stayed on the first worker — a crash is the Brain's call");
  assert.equal(requireDefined(env.errors[0], 'errors[0]').type, 'worker-crash');
});

test('fallback: report never auto-advances even on a 429', async () => {
  const cfg = baseConfig({ t: { chain: ['w1', 'w2'], fallback: 'report' } });
  const env = await run(cfg, RATE_LIMIT);
  assert.equal(env.status, 'failed');
  assert.equal(env.workerId, 'w1', 'report leaves the choice to the Brain');
  assert.equal(requireDefined(env.errors[0], 'errors[0]').type, 'rate-limit');
});

test("auto fallback exhausts the chain: last worker's result stands", async () => {
  const cfg = baseConfig({ t: { chain: ['w1', 'w2'], fallback: 'auto' } });
  const env = await run(cfg, RATE_LIMIT, { stderr: 'fetch failed: ECONNREFUSED', exitCode: 1 });
  assert.equal(env.status, 'failed');
  assert.equal(env.workerId, 'w2', 'the last worker tried is the recorded result');
  assert.equal(requireDefined(env.errors[0], 'errors[0]').type, 'server');
  const attempts = requireDefined(env.attempts, 'env.attempts');
  assert.equal(attempts.length, 2);
  assert.equal(requireDefined(attempts[0], 'attempts[0]').outcome, 'failed-over');
  assert.equal(requireDefined(attempts[1], 'attempts[1]').outcome, 'ran');
});
