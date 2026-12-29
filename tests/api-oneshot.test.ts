import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { DelegatorConfig, InProcessRuntime } from '../src/types.ts';
import { makeDefaultConfig, mustExist } from './helpers/batch-a.ts';
import { integration, memoryRunFs } from './helpers/integration.ts';
import { executeRun } from '../src/runner.ts';
import { readMeta, listRuns } from '../src/runstore.ts';
import { ConfigError } from '../src/config.ts';

function mem(fetchImpl?: typeof fetch) {
  return integration({
    home: path.resolve('mem-api-oneshot'),
    fs: memoryRunFs(false),
    fetchImpl,
  });
}

function answer() {
  return Response.json({
    choices: [{ message: { content: 'The answer is 4.' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
  });
}

function baseConfig(): DelegatorConfig {
  return makeDefaultConfig({
    providers: {
      lmstudio: { kind: 'openai-compatible', auth: 'api-key', baseUrl: 'http://localhost:1234/v1' },
    },
    workers: {
      'lmstudio-oneshot': { provider: 'lmstudio', model: 'local-model', runtime: 'api' },
    },
  });
}

test('executeRun: api-oneshot returns reply with EMPTY changes (in-process branch, no worktree)', async () => {
  const { request } = mem(async () => answer());
  const env = await executeRun(
    {
      workerId: 'lmstudio-oneshot',
      brief: 'Answer in one short sentence: what is 2+2?',
      ...request,
      budgetOverride: { wallClockMs: 5000 },
    },
    baseConfig(),
  );
  assert.equal(env.status, 'completed');
  assert.equal(env.runtime, 'api');
  assert.equal(env.summary, 'The answer is 4.');
  assert.deepEqual(env.changes.filesTouched, [], 'a non-agentic run produces no diff');
  assert.equal(env.changes.diffStat, '');
  assert.equal(env.changes.applied, false);
  assert.equal(mustExist(env.usage.tokens, 'env.usage.tokens').total, 8);
  assert.equal(env.usage.iterations, 1);
});

test('executeRun: api-oneshot worker without model auto-resolves the only loaded model before the call', async () => {
  const cfg = baseConfig();
  cfg.workers['lmstudio-oneshot'] = { provider: 'lmstudio', runtime: 'api' };
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ models: [] }))
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'auto-local-model' }] }))
    .mockResolvedValueOnce(answer());
  const { request } = mem(fetchImpl);
  const env = await executeRun({ ...request, workerId: 'lmstudio-oneshot', brief: 'say ok' }, cfg);
  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(fetchImpl.mock.calls.length, 3);
  assert.equal(JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body)).model, 'auto-local-model');
  assert.equal(env.model, 'auto-local-model');
});

test('executeRun: effortIntent "highest" resolves to the strongest level the worker declares', async () => {
  const { request } = mem();
  const cfg = baseConfig();
  cfg.workers['lmstudio-oneshot'] = {
    provider: 'lmstudio',
    model: 'local-model',
    runtime: 'api',
    reasoningEffortLevels: ['minimal', 'low', 'medium', 'high'],
  };
  let seenEffort: string | undefined = 'UNSET';
  const fakeRuntime: InProcessRuntime = {
    id: 'api',
    execute: async (c) => {
      seenEffort = c.resolved.worker.reasoningEffort;
      return { status: 'completed', summary: 'ok', stopReason: 'ok', errType: 'server', failure: null };
    },
  };
  const env = await executeRun(
    { workerId: 'lmstudio-oneshot', brief: 'hi', ...request, effortIntent: 'highest' },
    cfg,
    { api: fakeRuntime },
  );
  assert.equal(env.status, 'completed');
  assert.equal(seenEffort, 'high', "highest = last declared level, in the worker's own vocabulary");
});

test('executeRun: effortIntent "highest" with NO declared levels runs with no effort', async () => {
  const { request } = mem();
  const cfg = baseConfig();
  cfg.workers['lmstudio-oneshot'] = { provider: 'lmstudio', model: 'local-model', runtime: 'api' };
  let seenEffort: string | undefined = 'UNSET';
  const fakeRuntime: InProcessRuntime = {
    id: 'api',
    execute: async (c) => {
      seenEffort = c.resolved.worker.reasoningEffort;
      return { status: 'completed', summary: 'ok', stopReason: 'ok', errType: 'server', failure: null };
    },
  };
  const env = await executeRun(
    { workerId: 'lmstudio-oneshot', brief: 'hi', ...request, effortIntent: 'highest' },
    cfg,
    { api: fakeRuntime },
  );
  assert.equal(env.status, 'completed');
  assert.equal(seenEffort, undefined, 'no levels declared -> no effort forced, worker still runs');
});

test('executeRun: unknown explicit --effort ends REJECTED, never stuck preparing', async () => {
  const { request } = mem();
  const cfg = baseConfig();
  cfg.workers['lmstudio-oneshot'] = {
    provider: 'lmstudio',
    model: 'local-model',
    runtime: 'api',
    reasoningEffortLevels: ['low', 'high'],
  };
  let ran = false;
  const fakeRuntime: InProcessRuntime = {
    id: 'api',
    execute: async () => {
      ran = true;
      return { status: 'completed', summary: 'ok', stopReason: 'ok', errType: 'server', failure: null };
    },
  };
  const env = await executeRun(
    { workerId: 'lmstudio-oneshot', brief: 'hi', ...request, effortOverride: 'turbo' },
    cfg,
    { api: fakeRuntime },
  );
  assert.equal(env.status, 'rejected', 'a bad explicit effort is a clean rejection, not a throw');
  assert.equal(ran, false, 'the worker never ran');
  assert.match(env.stopReason, /not a level/);
  assert.equal(
    readMeta(env.runId, request.ports).state,
    'done',
    'the persisted run is finalized, not left in preparing',
  );
});

test('executeRun: a runtime that throws yields a terminal, finalized run — never stranded in preparing', async () => {
  const { request } = mem();
  const fakeRuntime: InProcessRuntime = {
    id: 'api',
    execute: async () => {
      throw new Error('boom in runtime');
    },
  };
  const env = await executeRun({ workerId: 'lmstudio-oneshot', brief: 'hi', ...request }, baseConfig(), {
    api: fakeRuntime,
  });
  assert.equal(env.status, 'rejected', 'an unexpected throw becomes a terminal rejection');
  assert.equal(
    readMeta(env.runId, request.ports).state,
    'done',
    'the PERSISTED run reached a terminal state, not preparing',
  );
});

test('executeRun: ConfigError mid-run propagates (exit 2) after finalizing the run', async () => {
  const { request } = mem();
  const fakeRuntime: InProcessRuntime = {
    id: 'api',
    execute: async () => {
      throw new ConfigError('simulated config problem');
    },
  };
  await assert.rejects(
    () =>
      executeRun({ workerId: 'lmstudio-oneshot', brief: 'hi', ...request }, baseConfig(), {
        api: fakeRuntime,
      }),
    (e: unknown) => e instanceof ConfigError,
    'a ConfigError must keep propagating for exit 2',
  );
  assert.deepEqual(
    listRuns(request.ports).filter((m) => m.state === 'preparing'),
    [],
    'the run was finalized before the re-throw — no preparing zombie left behind',
  );
});

test('executeRun: an api-oneshot worker that cannot be reached returns a clear FAILED envelope', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error('connect ECONNREFUSED'));
  const { request } = mem(fetchImpl);
  const env = await executeRun({ ...request, workerId: 'lmstudio-oneshot', brief: 'what is 2+2?' }, baseConfig());
  assert.equal(env.status, 'failed');
  assert.match(env.summary, /could not reach/);
  assert.deepEqual(env.changes.filesTouched, []);
  assert.equal(mustExist(env.errors[0], 'env.errors[0]').type, 'server');
});
