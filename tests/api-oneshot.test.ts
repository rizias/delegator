import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { DelegatorConfig, InProcessRuntime } from '../src/types.ts';
import { makeDefaultConfig, mockResponse, mustExist, withGlobalFetch } from './helpers/batch-a.ts';
import { makeTempGitRepo, makeTempDir } from './helpers/git.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-oneshot-');

const { executeRun } = await import('../src/runner.ts');
const { readMeta, listRuns } = await import('../src/runstore.ts');
const { ConfigError } = await import('../src/config.ts');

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
  const repo = makeTempGitRepo('dlg-repo-');
  const fakeRuntime: InProcessRuntime = {
    id: 'api',
    execute: async () => ({
      status: 'completed',
      summary: 'The answer is 4.',
      stopReason: 'api-oneshot: single completion call succeeded',
      errType: 'server',
      tokens: { input: 5, output: 3, total: 8 },
      failure: null,
    }),
  };
  const env = await executeRun(
    {
      workerId: 'lmstudio-oneshot',
      brief: 'Answer in one short sentence: what is 2+2?',
      cwd: repo,
      policy: 'review',
      budgetOverride: { wallClockMs: 5000 },
    },
    baseConfig(),
    { api: fakeRuntime },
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
  const repo = makeTempGitRepo('dlg-repo-');
  const cfg = baseConfig();
  cfg.workers['lmstudio-oneshot'] = { provider: 'lmstudio', runtime: 'api' };
  let fetchedModels = false;
  let seenModel: string | undefined;
  const fetchMock: typeof fetch = async () => {
    fetchedModels = true;
    return mockResponse({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: 'auto-local-model' }] }),
    });
  };
  const fakeRuntime: InProcessRuntime = {
    id: 'api',
    execute: async (runCtx) => {
      seenModel = runCtx.resolved.worker.model;
      return {
        status: 'completed',
        summary: 'ok',
        stopReason: 'api-oneshot: single completion call succeeded',
        errType: 'server',
        failure: null,
      };
    },
  };
  await withGlobalFetch(fetchMock, async () => {
    const env = await executeRun({ workerId: 'lmstudio-oneshot', brief: 'say ok', cwd: repo, policy: 'review' }, cfg, {
      api: fakeRuntime,
    });
    assert.equal(env.status, 'completed');
    assert.equal(fetchedModels, true);
    assert.equal(seenModel, 'auto-local-model');
    assert.equal(env.model, 'auto-local-model');
  });
});

test('executeRun: effortIntent "highest" resolves to the strongest level the worker declares', async () => {
  const repo = makeTempGitRepo('dlg-repo-');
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
    { workerId: 'lmstudio-oneshot', brief: 'hi', cwd: repo, policy: 'review', effortIntent: 'highest' },
    cfg,
    { api: fakeRuntime },
  );
  assert.equal(env.status, 'completed');
  assert.equal(seenEffort, 'high', "highest = last declared level, in the worker's own vocabulary");
});

test('executeRun: effortIntent "highest" with NO declared levels runs with no effort', async () => {
  const repo = makeTempGitRepo('dlg-repo-');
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
    { workerId: 'lmstudio-oneshot', brief: 'hi', cwd: repo, policy: 'review', effortIntent: 'highest' },
    cfg,
    { api: fakeRuntime },
  );
  assert.equal(env.status, 'completed');
  assert.equal(seenEffort, undefined, 'no levels declared -> no effort forced, worker still runs');
});

test('executeRun: unknown explicit --effort ends REJECTED, never stuck preparing', async () => {
  const repo = makeTempGitRepo('dlg-repo-');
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
    { workerId: 'lmstudio-oneshot', brief: 'hi', cwd: repo, policy: 'review', effortOverride: 'turbo' },
    cfg,
    { api: fakeRuntime },
  );
  assert.equal(env.status, 'rejected', 'a bad explicit effort is a clean rejection, not a throw');
  assert.equal(ran, false, 'the worker never ran');
  assert.match(env.stopReason, /not a level/);
  assert.equal(readMeta(env.runId).state, 'done', 'the persisted run is finalized, not left in preparing');
});

test('executeRun: a runtime that throws yields a terminal, finalized run — never stranded in preparing', async () => {
  const repo = makeTempGitRepo('dlg-repo-');
  const fakeRuntime: InProcessRuntime = {
    id: 'api',
    execute: async () => {
      throw new Error('boom in runtime');
    },
  };
  const env = await executeRun(
    { workerId: 'lmstudio-oneshot', brief: 'hi', cwd: repo, policy: 'review' },
    baseConfig(),
    {
      api: fakeRuntime,
    },
  );
  assert.equal(env.status, 'rejected', 'an unexpected throw becomes a terminal rejection');
  assert.equal(readMeta(env.runId).state, 'done', 'the PERSISTED run reached a terminal state, not preparing');
});

test('executeRun: ConfigError mid-run propagates (exit 2) after finalizing the run', async () => {
  const repo = makeTempGitRepo('dlg-repo-');
  const fakeRuntime: InProcessRuntime = {
    id: 'api',
    execute: async () => {
      throw new ConfigError('simulated config problem');
    },
  };
  await assert.rejects(
    () =>
      executeRun({ workerId: 'lmstudio-oneshot', brief: 'hi', cwd: repo, policy: 'review' }, baseConfig(), {
        api: fakeRuntime,
      }),
    (e: unknown) => e instanceof ConfigError,
    'a ConfigError must keep propagating for exit 2',
  );
  assert.deepEqual(
    listRuns().filter((m) => m.state === 'preparing'),
    [],
    'the run was finalized before the re-throw — no preparing zombie left behind',
  );
});

test('executeRun: an api-oneshot worker that cannot be reached returns a clear FAILED envelope', async () => {
  const repo = makeTempGitRepo('dlg-repo-');
  const fakeRuntime: InProcessRuntime = {
    id: 'api',
    execute: async (_c) => ({
      status: 'failed',
      summary: 'could not reach http://localhost:1234/v1: connect ECONNREFUSED',
      stopReason: 'api-oneshot: could not reach the server',
      errType: 'server',
      failure: { class: 'server', errType: 'server', reason: 'connect ECONNREFUSED' },
    }),
  };
  const env = await executeRun(
    { workerId: 'lmstudio-oneshot', brief: 'what is 2+2?', cwd: repo, policy: 'review' },
    baseConfig(),
    { api: fakeRuntime },
  );
  assert.equal(env.status, 'failed');
  assert.match(env.summary, /could not reach/);
  assert.deepEqual(env.changes.filesTouched, []);
  assert.equal(mustExist(env.errors[0], 'env.errors[0]').type, 'server');
});
