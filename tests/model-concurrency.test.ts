import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { DelegatorConfig, InProcessResult, InProcessRuntime, RuntimeContext, WorkerConfig } from '../src/types.ts';
import { DEFAULT_BRIEF, errorMessage, makeBaseConfig, withOptionalMaxConcurrent } from './helpers/batch-b.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-home-'));
const { executeRun } = await import('../src/runner.ts');
const { loadConfig } = await import('../src/config.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');
_assumeBinariesForTest(['claude']);

const T = { timeout: 10_000 };
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-conc-'));

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

interface Gate {
  entered: Deferred;
  release: Deferred;
}

const deferred = (): Deferred => {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

function holdingRuntime(gated: Record<string, Gate>): InProcessRuntime {
  return {
    id: 'claude',
    async execute(ctx: RuntimeContext): Promise<InProcessResult> {
      const model = ctx.resolved.worker.model ?? '';
      const g = gated[model];
      await Promise.resolve(g?.entered.resolve()).then(() => g?.release.promise);
      return { status: 'completed', summary: 'ok', stopReason: 'ok', errType: 'internal', failure: null };
    },
  };
}

function cfg(
  providerId: string,
  { providerMax, workers }: { providerMax?: number; workers: Record<string, WorkerConfig> },
): DelegatorConfig {
  const provider = { kind: 'anthropic' as const, auth: 'subscription' as const };
  return makeBaseConfig({
    wallClockMs: 60_000,
    queueTimeoutSeconds: 0.2,
    queuePollSeconds: 0.02,
    retries: { rateLimit: 1, server: 1 },
    breaker: { failures: 99, cooldownMs: 600_000 },
    providers: {
      [providerId]: withOptionalMaxConcurrent(provider, providerMax),
    },
    workers,
    tiers: {},
  });
}

const run = (c: DelegatorConfig, runtimes: Record<string, InProcessRuntime>, workerId: string, cwd: string) =>
  executeRun({ workerId, brief: DEFAULT_BRIEF, cwd, policy: 'review' }, c, runtimes);

async function launchHolder(
  c: DelegatorConfig,
  runtimes: Record<string, InProcessRuntime>,
  workerId: string,
  cwd: string,
  gate: Gate,
) {
  const holder = run(c, runtimes, workerId, cwd);
  const outcome = await Promise.race([
    gate.entered.promise.then(() => 'held'),
    holder.then(
      (r) => `ended:${r.status}:${r.stopReason}`,
      (e: unknown) => `errored:${errorMessage(e)}`,
    ),
  ]);
  assert.equal(outcome, 'held', `holder ended before acquiring its slot (${outcome})`);
  return { holder };
}

test('limits.concurrent caps a model across workers (2nd run of that model is rejected)', T, async () => {
  const cwd = tmp();
  const gate: Gate = { entered: deferred(), release: deferred() };
  const runtimes = { claude: holdingRuntime({ m1: gate }) };
  const c = cfg('pa', {
    workers: {
      w1: { provider: 'pa', model: 'm1', runtime: 'claude', limits: { concurrent: 1 } },
      w2: { provider: 'pa', model: 'm1', runtime: 'claude', limits: { concurrent: 1 } },
    },
  });

  const { holder } = await launchHolder(c, runtimes, 'w1', cwd, gate);
  const b = await run(c, runtimes, 'w2', cwd);
  assert.equal(b.status, 'rejected', b.stopReason);
  assert.match(b.stopReason, /queue timeout: model/i, b.stopReason);

  gate.release.resolve();
  assert.equal((await holder).status, 'completed');
  assert.equal((await run(c, runtimes, 'w1', cwd)).status, 'completed');
});

test('provider maxConcurrent gates a second run across different models', T, async () => {
  const cwd = tmp();
  const gate: Gate = { entered: deferred(), release: deferred() };
  const runtimes = { claude: holdingRuntime({ m1: gate }) };
  const c = cfg('pb', {
    providerMax: 1,
    workers: {
      w1: { provider: 'pb', model: 'm1', runtime: 'claude' },
      w2: { provider: 'pb', model: 'm2', runtime: 'claude' },
    },
  });

  const { holder } = await launchHolder(c, runtimes, 'w1', cwd, gate);
  const b = await run(c, runtimes, 'w2', cwd);
  assert.equal(b.status, 'rejected', b.stopReason);
  assert.match(b.stopReason, /queue timeout: scope/i, b.stopReason);
  assert.doesNotMatch(b.stopReason, /model/i, b.stopReason);

  gate.release.resolve();
  assert.equal((await holder).status, 'completed');
});

test('a model without limits.concurrent does not queue behind another model slot', T, async () => {
  const cwd = tmp();
  const gate: Gate = { entered: deferred(), release: deferred() };
  const runtimes = { claude: holdingRuntime({ m1: gate }) };
  const c = cfg('pc', {
    workers: {
      w1: { provider: 'pc', model: 'm1', runtime: 'claude', limits: { concurrent: 1 } },
      w2: { provider: 'pc', model: 'm2', runtime: 'claude' },
    },
  });

  const { holder } = await launchHolder(c, runtimes, 'w1', cwd, gate);
  const b = await run(c, runtimes, 'w2', cwd);
  assert.equal(b.status, 'completed', b.stopReason);

  gate.release.resolve();
  assert.equal((await holder).status, 'completed');
});

test('limits.concurrent under the model config gates a named worker with no own limit', T, async () => {
  const cwd = tmp();
  const gate: Gate = { entered: deferred(), release: deferred() };
  const runtimes = { claude: holdingRuntime({ m1: gate }) };
  const home = tmp();
  process.env.DELEGATOR_HOME = home;
  fs.writeFileSync(
    path.join(home, 'providers.yaml'),
    JSON.stringify({
      version: 1,
      defaults: { queueTimeoutSeconds: 1, queuePollSeconds: 1 },
      providers: { pd: { kind: 'anthropic', auth: 'subscription', models: { m1: { limits: { concurrent: 1 } } } } },
      workers: { w1: { provider: 'pd', model: 'm1', runtime: 'claude' } },
    }),
  );
  const c = loadConfig(cwd);

  const { holder } = await launchHolder(c, runtimes, 'w1', cwd, gate);
  const b = await run(c, runtimes, 'w1', cwd);
  assert.equal(b.status, 'rejected', b.stopReason);
  assert.match(b.stopReason, /queue timeout: model/i, b.stopReason);

  gate.release.resolve();
  assert.equal((await holder).status, 'completed');
});

test('a model-slot timeout releases the provider slot it briefly held', T, async () => {
  const cwd = tmp();
  const gate: Gate = { entered: deferred(), release: deferred() };
  const runtimes = { claude: holdingRuntime({ m1: gate }) };
  const c = cfg('pe', {
    providerMax: 2,
    workers: {
      w1: { provider: 'pe', model: 'm1', runtime: 'claude', limits: { concurrent: 1 } },
      w1b: { provider: 'pe', model: 'm1', runtime: 'claude', limits: { concurrent: 1 } },
      w2: { provider: 'pe', model: 'm2', runtime: 'claude' },
    },
  });

  const { holder } = await launchHolder(c, runtimes, 'w1', cwd, gate);
  const contended = await run(c, runtimes, 'w1b', cwd);
  assert.equal(contended.status, 'rejected', contended.stopReason);
  assert.match(contended.stopReason, /queue timeout: model/i, contended.stopReason);
  const other = await run(c, runtimes, 'w2', cwd);
  assert.equal(other.status, 'completed', other.stopReason);

  gate.release.resolve();
  assert.equal((await holder).status, 'completed');
});
