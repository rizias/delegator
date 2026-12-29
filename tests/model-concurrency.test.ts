import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { InProcessRuntime } from '../src/types.ts';
import { DEFAULT_BRIEF } from './helpers/batch-b.ts';
import { integration, memoryRunFs } from './helpers/integration.ts';
import { executeRun } from '../src/runner.ts';
import { loadConfig } from '../src/config.ts';

const home = 'queue';
const provider = { kind: 'anthropic', auth: 'subscription' };
const limits = { concurrent: 1 };
const fs = memoryRunFs();
fs.writeFileSync(
  path.join(home, 'providers.yaml'),
  JSON.stringify({
    version: 1,
    defaults: { queueTimeoutSeconds: 1, queuePollSeconds: 1 },
    providers: {
      free: provider,
      single: { ...provider, maxConcurrent: 1 },
      shared: { ...provider, maxConcurrent: 2 },
      inherited: { ...provider, models: { m1: { limits } } },
    },
    workers: {
      first: { provider: 'free', runtime: 'api', model: 'm1', limits },
      same: { provider: 'free', runtime: 'api', model: 'm1', limits },
      other: { provider: 'free', runtime: 'api', model: 'm2' },
      singleA: { provider: 'single', runtime: 'api', model: 'm1' },
      singleB: { provider: 'single', runtime: 'api', model: 'm2' },
      named: { provider: 'inherited', runtime: 'api', model: 'm1' },
      sharedA: { provider: 'shared', runtime: 'api', model: 'm1', limits },
      sharedB: { provider: 'shared', runtime: 'api', model: 'm1', limits },
      sharedOther: { provider: 'shared', runtime: 'api', model: 'm2' },
    },
  }),
);
const config = loadConfig(path.join(home, 'repo'), { fs, configHome: home });
const timeout = config.defaults.queueTimeoutSeconds * 1000;

async function hold(worker: string) {
  const { request, spawn, clock } = integration({ home, classify: 'none', fs: memoryRunFs() });
  const result = { status: 'completed', summary: 'ok', stopReason: 'ok', errType: 'internal', failure: null } as const;
  const execute = vi
    .fn<InProcessRuntime['execute']>()
    .mockResolvedValue(result)
    .mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => clock.setTimeout(resolve, 3 * timeout));
      return result;
    });
  const runtimes = { api: { id: 'api', execute } };
  const start = (workerId: string) =>
    executeRun({ ...request, workerId, brief: DEFAULT_BRIEF, skipPrune: true }, config, runtimes);
  const holder = start(worker);
  await clock.advanceByAsync(0);
  assert.equal(execute.mock.calls.length, 1, 'holder acquired its slot');
  assert.equal(spawn.spawnStreaming.mock.calls.length, 0);
  return {
    async finish() {
      await clock.advanceByAsync(3 * timeout);
      return holder;
    },
    async run(workerId: string) {
      const pending = start(workerId);
      await clock.advanceByAsync(timeout);
      return pending;
    },
  };
}

test('limits.concurrent caps a model across workers (2nd run of that model is rejected)', async () => {
  const { finish, run } = await hold('first');
  const b = await run('same');
  assert.equal(b.status, 'rejected', b.stopReason);
  assert.match(b.stopReason, /queue timeout: model/i, b.stopReason);

  assert.equal((await finish()).status, 'completed');
  assert.equal((await run('first')).status, 'completed');
});

test('provider maxConcurrent gates a second run across different models', async () => {
  const { finish, run } = await hold('singleA');
  const b = await run('singleB');
  assert.equal(b.status, 'rejected', b.stopReason);
  assert.match(b.stopReason, /queue timeout: scope/i, b.stopReason);
  assert.doesNotMatch(b.stopReason, /model/i, b.stopReason);

  assert.equal((await finish()).status, 'completed');
});

test('a model without limits.concurrent does not queue behind another model slot', async () => {
  const { finish, run } = await hold('first');
  const b = await run('other');
  assert.equal(b.status, 'completed', b.stopReason);

  assert.equal((await finish()).status, 'completed');
});

test('limits.concurrent under the model config gates a named worker with no own limit', async () => {
  const { finish, run } = await hold('named');
  const b = await run('named');
  assert.equal(b.status, 'rejected', b.stopReason);
  assert.match(b.stopReason, /queue timeout: model/i, b.stopReason);

  assert.equal((await finish()).status, 'completed');
});

test('a model-slot timeout releases the provider slot it briefly held', async () => {
  const { finish, run } = await hold('sharedA');
  const contended = await run('sharedB');
  assert.equal(contended.status, 'rejected', contended.stopReason);
  assert.match(contended.stopReason, /queue timeout: model/i, contended.stopReason);
  const other = await run('sharedOther');
  assert.equal(other.status, 'completed', other.stopReason);

  assert.equal((await finish()).status, 'completed');
});
