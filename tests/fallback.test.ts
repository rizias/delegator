import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { DelegatorConfig, RuntimeContext, TierConfig, WorkerRuntimeAdapter } from '../src/types.ts';
import { DEFAULT_BRIEF, makeBaseConfig, makeRepo, makeStubRuntime, requireDefined } from './helpers/batch-b.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-home-'));
const { executeRun } = await import('../src/runner.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');
const { descriptorToAdapter } = await import('../src/runtimes/factory.ts');
const { mergedRuntimeDescriptors } = await import('../src/config.ts');
const opencodeDesc = requireDefined(mergedRuntimeDescriptors({}).opencode, 'opencode descriptor');
const opencodeRuntime = descriptorToAdapter('opencode', opencodeDesc);
_assumeBinariesForTest(['claude', 'codex', 'opencode']);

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

function opencodeErrorRuntime(stdout: string): WorkerRuntimeAdapter {
  return {
    ...opencodeRuntime,
    binary: 'node',
    buildSpawn: (ctx: RuntimeContext) => ({
      command: 'node',
      args: ['-e', `process.stdout.write(${JSON.stringify(stdout)});`],
      env: {},
      cwd: ctx.worktree,
    }),
  };
}

test('auto fallback: 429 on the first worker advances to the second, which completes', async () => {
  const repo = makeRepo();
  const cfg = baseConfig({ t: { chain: ['w1', 'w2'], fallback: 'auto' } });
  const runtimes = {
    claude: makeStubRuntime('w1', { stderr: RATE_LIMIT, exit: 1 }),
    codex: makeStubRuntime('w2', { writeFile: 'out.txt', stdout: 'done\n', exit: 0 }),
  };

  const env = await executeRun({ tier: 't', brief: DEFAULT_BRIEF, cwd: repo, policy: 'review' }, cfg, runtimes);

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
  const repo = makeRepo();
  const cfg = baseConfig({ t: { chain: ['oc1', 'w2'], fallback: 'auto' } });
  cfg.providers.oc = { kind: 'opencode', auth: 'subscription' };
  cfg.workers.oc1 = { provider: 'oc', model: 'github-copilot/gpt-6.1-sol', runtime: 'opencode' };
  const runtimes = {
    opencode: opencodeErrorRuntime(OPENCODE_401),
    codex: makeStubRuntime('w2', { writeFile: 'out.txt', stdout: 'done\n', exit: 0 }),
  };

  const env = await executeRun({ tier: 't', brief: DEFAULT_BRIEF, cwd: repo, policy: 'review' }, cfg, runtimes);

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
  const repo = makeRepo();
  const cfg = baseConfig({ t: { chain: ['w1', 'w2'], fallback: 'auto' } });
  const runtimes = {
    claude: makeStubRuntime('w1', { stderr: 'TypeError: boom\n', exit: 1 }),
    codex: makeStubRuntime('w2', { writeFile: 'out.txt', exit: 0 }),
  };

  const env = await executeRun({ tier: 't', brief: DEFAULT_BRIEF, cwd: repo, policy: 'review' }, cfg, runtimes);

  assert.equal(env.status, 'failed');
  assert.equal(env.workerId, 'w1', "stayed on the first worker — a crash is the Brain's call");
  assert.equal(requireDefined(env.errors[0], 'errors[0]').type, 'worker-crash');
});

test('fallback: report never auto-advances even on a 429', async () => {
  const repo = makeRepo();
  const cfg = baseConfig({ t: { chain: ['w1', 'w2'], fallback: 'report' } });
  const runtimes = {
    claude: makeStubRuntime('w1', { stderr: RATE_LIMIT, exit: 1 }),
    codex: makeStubRuntime('w2', { writeFile: 'out.txt', exit: 0 }),
  };

  const env = await executeRun({ tier: 't', brief: DEFAULT_BRIEF, cwd: repo, policy: 'review' }, cfg, runtimes);

  assert.equal(env.status, 'failed');
  assert.equal(env.workerId, 'w1', 'report leaves the choice to the Brain');
  assert.equal(requireDefined(env.errors[0], 'errors[0]').type, 'rate-limit');
});

test("auto fallback exhausts the chain: last worker's result stands", async () => {
  const repo = makeRepo();
  const cfg = baseConfig({ t: { chain: ['w1', 'w2'], fallback: 'auto' } });
  const runtimes = {
    claude: makeStubRuntime('w1', { stderr: RATE_LIMIT, exit: 1 }),
    codex: makeStubRuntime('w2', { stderr: 'fetch failed: ECONNREFUSED\n', exit: 1 }),
  };

  const env = await executeRun({ tier: 't', brief: DEFAULT_BRIEF, cwd: repo, policy: 'review' }, cfg, runtimes);

  assert.equal(env.status, 'failed');
  assert.equal(env.workerId, 'w2', 'the last worker tried is the recorded result');
  assert.equal(requireDefined(env.errors[0], 'errors[0]').type, 'server');
  const attempts = requireDefined(env.attempts, 'env.attempts');
  assert.equal(attempts.length, 2);
  assert.equal(requireDefined(attempts[0], 'attempts[0]').outcome, 'failed-over');
  assert.equal(requireDefined(attempts[1], 'attempts[1]').outcome, 'ran');
});
