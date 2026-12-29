import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { DelegatorConfig, InProcessRuntime, RuntimeContext, RuntimeDescriptor } from '../src/types.ts';
import {
  createCapturingFetch,
  makeDefaultConfig,
  mockResponse,
  mustExist,
  withGlobalFetch,
} from './helpers/batch-a.ts';
import { makeTempGitRepo } from './helpers/git.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-oneshot-'));

const { buildDirectApiRequest, directApiRuntimeFromDescriptor } = await import('../src/runtimes/direct_api.ts');
const { openaiChatParser } = await import('../src/parsers/openai-chat.ts');
const { executeRun } = await import('../src/runner.ts');
const { readMeta, listRuns } = await import('../src/runstore.ts');
const { ConfigError } = await import('../src/config.ts');

const apiDescriptor: RuntimeDescriptor = {
  mode: 'direct-api',
  protocol: 'openai',
  auth: ['api-key', 'none'],
  request: {
    method: 'POST',
    path: '/chat/completions',
    headers: {
      'content-type': 'application/json',
      Authorization: 'Bearer {{secret(provider.id)}}',
    },
    json: {
      model: '{{model.id}}',
      messages: [{ role: 'user', content: '{{brief}}' }],
      stream: false,
    },
  },
  output: { parser: 'builtin:openai-chat' },
};

const buildRequest = (c: RuntimeContext) => buildDirectApiRequest('api', apiDescriptor, c);
const parseResponse = (json: unknown) => openaiChatParser.parse(json);
const apiOneshotRuntime = directApiRuntimeFromDescriptor('api', apiDescriptor);

interface CtxOverrides {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  brief?: string;
}

function ctx(overrides: CtxOverrides = {}): RuntimeContext {
  const {
    apiKey = 'secret-key',
    baseUrl = 'https://api.example.com/v1',
    model = 'gpt-x',
    brief = 'Answer in one short sentence: what is 2+2?',
  } = overrides;
  return {
    brief,
    worktree: '',
    budget: { wallClockMs: 5000 },
    resolved: {
      workerId: 'w',
      providerId: 'p',
      worker: { provider: 'p', model, runtime: 'api' },
      provider: { kind: 'openai-compatible', baseUrl },
      apiKey,
    },
  };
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

test('buildRequest: URL appends /chat/completions to the /v1 baseUrl', () => {
  const r = buildRequest(ctx({ baseUrl: 'https://api.example.com/v1' }));
  assert.equal(r.url, 'https://api.example.com/v1/chat/completions');
  assert.equal(r.method, 'POST');
});

test('buildRequest: trailing slashes on baseUrl are collapsed', () => {
  const r = buildRequest(ctx({ baseUrl: 'https://api.example.com/v1///' }));
  assert.equal(r.url, 'https://api.example.com/v1/chat/completions');
});

test('buildRequest WITH a key sends Authorization: Bearer <key>', () => {
  const r = buildRequest(ctx({ apiKey: 'sk-test-123' }));
  assert.equal(r.headers['authorization'], 'Bearer sk-test-123');
  assert.equal(r.headers['content-type'], 'application/json');
});

test('buildRequest localhost WITHOUT a key sends NO Authorization header', () => {
  const r = buildRequest(ctx({ apiKey: undefined, baseUrl: 'http://localhost:1234/v1' }));
  assert.equal(r.headers['authorization'], undefined, 'a local provider must send no auth');
  assert.match(r.url, /localhost:1234\/v1\/chat\/completions$/);
});

test('buildRequest: body is the OpenAI Chat Completions shape (model + one user message + stream:false)', () => {
  const r = buildRequest(ctx({ model: 'qwen2.5-coder', brief: 'hello' }));
  const body = JSON.parse(r.body) as {
    model: string;
    stream: boolean;
    messages: Array<{ role: string; content: string }>;
  };
  assert.equal(body.model, 'qwen2.5-coder');
  assert.equal(body.stream, false);
  assert.deepEqual(body.messages, [{ role: 'user', content: 'hello' }]);
});

test('parseResponse: extracts content + token usage (prompt/completion/total)', () => {
  const { summary, tokens } = parseResponse({
    choices: [{ message: { content: 'The answer is 4.' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
  assert.equal(summary, 'The answer is 4.');
  const t = mustExist(tokens, 'tokens');
  assert.equal(t.input, 10);
  assert.equal(t.output, 5);
  assert.equal(t.total, 15);
});

test('parseResponse: captures OpenAI reasoning_tokens without subtracting them from completion_tokens', () => {
  const { tokens } = parseResponse({
    choices: [{ message: { content: 'ok' } }],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 220,
      total_tokens: 320,
      completion_tokens_details: { reasoning_tokens: 200 },
    },
  });
  const t = mustExist(tokens, 'tokens');
  assert.equal(t.input, 100);
  assert.equal(t.output, 220);
  assert.equal(t.reasoning, 200);
  assert.equal(t.total, 320);
});

test('parseResponse: computes total when the server omits it', () => {
  const { tokens } = parseResponse({
    choices: [{ message: { content: 'hi' } }],
    usage: { prompt_tokens: 7, completion_tokens: 3 },
  });
  assert.equal(mustExist(tokens, 'tokens').total, 10);
});

test('parseResponse: trims whitespace and yields empty summary for blank content', () => {
  assert.equal(parseResponse({ choices: [{ message: { content: '  x  ' } }] }).summary, 'x');
  assert.equal(parseResponse({ choices: [{ message: { content: '   ' } }] }).summary, '');
  assert.equal(parseResponse({ choices: [] }).summary, '');
});

test('parseResponse: no usage block -> no tokens', () => {
  const { summary, tokens } = parseResponse({ choices: [{ message: { content: 'ok' } }] });
  assert.equal(summary, 'ok');
  assert.equal(tokens, undefined);
});

test('execute: 2xx -> completed, summary is the reply, tokens carried; auth + body sent correctly', async () => {
  const { fetchImpl, calls } = createCapturingFetch({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content: '4' } }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    }),
  });
  const res = await apiOneshotRuntime.execute(ctx({ apiKey: 'sk-live' }), { timeoutMs: 5000, fetchImpl });
  assert.equal(res.status, 'completed');
  assert.equal(res.summary, '4');
  assert.equal(mustExist(res.tokens, 'res.tokens').total, 4);
  assert.equal(res.failure, null);
  const captured = mustExist(calls[0], 'captured request');
  assert.equal(captured.headers['authorization'], 'Bearer sk-live');
  assert.deepEqual(JSON.parse(captured.body).messages, [
    { role: 'user', content: 'Answer in one short sentence: what is 2+2?' },
  ]);
});

test('execute: localhost call sends no Authorization header', async () => {
  const { fetchImpl, calls } = createCapturingFetch({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
  });
  await apiOneshotRuntime.execute(ctx({ apiKey: undefined, baseUrl: 'http://localhost:1234/v1' }), {
    timeoutMs: 5000,
    fetchImpl,
  });
  assert.equal(mustExist(calls[0], 'captured request').headers['authorization'], undefined);
});

test('execute: connection error -> failed, "could not reach", server failure (eligible for fallover)', async () => {
  const fetchImpl: typeof fetch = async () => {
    throw new Error('connect ECONNREFUSED 127.0.0.1:1234');
  };
  const res = await apiOneshotRuntime.execute(ctx({ apiKey: undefined, baseUrl: 'http://localhost:1234/v1' }), {
    timeoutMs: 5000,
    fetchImpl,
  });
  assert.equal(res.status, 'failed');
  assert.match(res.summary, /could not reach http:\/\/localhost:1234/);
  assert.match(res.summary, /ECONNREFUSED/);
  const failure = mustExist(res.failure, 'res.failure');
  assert.equal(failure.class, 'server');
  assert.equal(failure.errType, 'server');
  assert.equal(res.errType, 'server');
});

test('execute: HTTP 429 -> rate-limit failure with Retry-After honored', async () => {
  const fetchImpl: typeof fetch = async () =>
    mockResponse({
      ok: false,
      status: 429,
      headers: { 'retry-after': '30' },
      text: async () => '{"error":"rate limited"}',
    });
  const res = await apiOneshotRuntime.execute(ctx({ apiKey: 'k' }), { timeoutMs: 5000, fetchImpl });
  assert.equal(res.status, 'failed');
  const failure = mustExist(res.failure, 'res.failure');
  assert.equal(failure.class, 'rate-limit');
  assert.equal(failure.errType, 'rate-limit');
  assert.equal(failure.retryAfterMs, 30_000, 'retry-after: 30 (seconds) -> 30000ms');
});

test('execute: HTTP 401 -> auth failure', async () => {
  const fetchImpl: typeof fetch = async () =>
    mockResponse({
      ok: false,
      status: 401,
      text: async () => '{"error":{"code":"invalid_api_key"}}',
    });
  const res = await apiOneshotRuntime.execute(ctx({ apiKey: 'bad' }), { timeoutMs: 5000, fetchImpl });
  assert.equal(res.status, 'failed');
  const failure = mustExist(res.failure, 'res.failure');
  assert.equal(failure.class, 'auth');
  assert.equal(failure.errType, 'auth');
});

test('execute: HTTP 503 -> server failure', async () => {
  const fetchImpl: typeof fetch = async () =>
    mockResponse({
      ok: false,
      status: 503,
      text: async () => 'service unavailable',
    });
  const res = await apiOneshotRuntime.execute(ctx({ apiKey: 'k' }), { timeoutMs: 5000, fetchImpl });
  assert.equal(mustExist(res.failure, 'res.failure').class, 'server');
});

test('execute: timeout (abort) -> failed, errType timeout, NOT a provider failure', async () => {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  const fetchImpl: typeof fetch = async () => {
    throw e;
  };
  const res = await apiOneshotRuntime.execute(ctx({ apiKey: undefined, baseUrl: 'http://localhost:1234/v1' }), {
    timeoutMs: 5000,
    fetchImpl,
  });
  assert.equal(res.status, 'failed');
  assert.equal(res.errType, 'timeout');
  assert.equal(res.failure, null, 'a budget timeout must not blame the provider / breaker');
  assert.match(res.summary, /timed out/);
});

test('execute: HTTP 400 (request/config error) -> failed but NOT a provider failure (no fallover)', async () => {
  const fetchImpl: typeof fetch = async () =>
    mockResponse({
      ok: false,
      status: 400,
      text: async () => '{"error":{"message":"model not found"}}',
    });
  const res = await apiOneshotRuntime.execute(ctx({ apiKey: 'k' }), { timeoutMs: 5000, fetchImpl });
  assert.equal(res.status, 'failed');
  assert.equal(res.failure, null, 'a 400 is a request error, not a provider outage');
  assert.match(res.summary, /HTTP 400/);
});

test('execute: 2xx with empty content -> failed (clear, not a silent empty success)', async () => {
  const fetchImpl: typeof fetch = async () =>
    mockResponse({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '' } }] }),
    });
  const res = await apiOneshotRuntime.execute(ctx({ apiKey: 'k' }), { timeoutMs: 5000, fetchImpl });
  assert.equal(res.status, 'failed');
  assert.equal(res.failure, null);
  assert.match(res.summary, /empty reply/);
});

test('execute: 2xx with unparseable body -> failed', async () => {
  const fetchImpl: typeof fetch = async () =>
    mockResponse({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('Unexpected token < in JSON');
      },
    });
  const res = await apiOneshotRuntime.execute(ctx({ apiKey: 'k' }), { timeoutMs: 5000, fetchImpl });
  assert.equal(res.status, 'failed');
  assert.match(res.summary, /could not parse/);
});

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
