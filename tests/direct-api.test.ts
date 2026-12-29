import { makeTempDir } from './helpers/temp.ts';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { InProcessRuntime, ProviderConfig, RuntimeContext, RuntimeDescriptor } from '../src/types.ts';
import {
  buildOptionalAuthHeader,
  createCapturingFetch,
  makeHeadersObject,
  mockResponse,
  mustExist,
} from './helpers/batch-a.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-direct-api-');

const { buildDirectApiRequest, directApiRuntimeFromDescriptor } = await import('../src/runtimes/direct_api.ts');
const { buildRuntimeRegistry } = await import('../src/runtimes/index.ts');
const { openaiChatParser } = await import('../src/parsers/openai-chat.ts');

interface CtxOverrides {
  apiKey?: string;
  baseUrl?: string;
  providerKind?: ProviderConfig['kind'];
  providerId?: string;
  model?: string;
  brief?: string;
}

function ctx(overrides: CtxOverrides = {}): RuntimeContext {
  const {
    apiKey = 'secret-key',
    baseUrl = 'https://api.example.com/v1',
    providerKind = 'openai-compatible',
    providerId = 'p',
    model = 'gpt-x',
    brief = 'Answer in one short sentence: what is 2+2?',
  } = overrides;
  return {
    brief,
    worktree: '',
    budget: { wallClockMs: 5000 },
    resolved: {
      workerId: 'w',
      providerId,
      worker: { provider: providerId, model, runtime: 'api' },
      provider: { kind: providerKind, baseUrl },
      apiKey,
    },
  };
}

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

function buildApiOneshotRequest(c: RuntimeContext, includeAuth: boolean) {
  const { provider, worker, apiKey } = c.resolved;
  const base = (provider.baseUrl ?? '').replace(/\/+$/, '');
  const headers = makeHeadersObject({
    'content-type': 'application/json',
    ...buildOptionalAuthHeader(includeAuth, apiKey),
  });
  return {
    url: `${base}/chat/completions`,
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: worker.model,
      messages: [{ role: 'user', content: c.brief }],
      stream: false,
    }),
  };
}

test('direct-api request equals api_oneshot for keyed non-local provider', () => {
  const c = ctx({ apiKey: 'sk-test-123', baseUrl: 'https://api.example.com/v1///', brief: 'hello "json"\nline' });
  const oldReq = buildApiOneshotRequest(c, true);
  const newReq = buildDirectApiRequest('api', apiDescriptor, c);
  assert.deepEqual({ ...newReq, body: JSON.parse(newReq.body) }, { ...oldReq, body: JSON.parse(oldReq.body) });
});

test('direct-api request equals api_oneshot for local keyless provider', () => {
  const c = ctx({ apiKey: undefined, baseUrl: 'http://localhost:1234/v1' });
  const oldReq = buildApiOneshotRequest(c, false);
  const newReq = buildDirectApiRequest('api', apiDescriptor, c);
  assert.deepEqual({ ...newReq, body: JSON.parse(newReq.body) }, { ...oldReq, body: JSON.parse(oldReq.body) });
  assert.equal(newReq.headers.authorization, undefined);
  assert.equal(newReq.headers.Authorization, undefined);
});

test('builtin:openai-chat parses content and token usage', () => {
  const parsed = openaiChatParser.parse({
    choices: [{ message: { content: ' The answer is 4. ' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
  assert.equal(parsed.summary, 'The answer is 4.');
  assert.deepEqual(parsed.tokens, { input: 10, output: 5, reasoning: undefined, total: 15 });
});

test('direct-api executor uses injected fetch and parser', async () => {
  const runtime = directApiRuntimeFromDescriptor('api', apiDescriptor);
  const { fetchImpl, calls } = createCapturingFetch({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content: '4' } }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    }),
  });
  const res = await runtime.execute(ctx({ apiKey: 'sk-live' }), { timeoutMs: 5000, fetchImpl });
  assert.equal(res.status, 'completed');
  assert.equal(res.summary, '4');
  assert.deepEqual(res.tokens, { input: 3, output: 1, reasoning: undefined, total: 4 });
  const captured = mustExist(calls[0], 'captured call');
  assert.equal(captured.url, 'https://api.example.com/v1/chat/completions');
  assert.equal(captured.method, 'POST');
  assert.equal(captured.headers.authorization, 'Bearer sk-live');
  assert.deepEqual(JSON.parse(captured.body), {
    model: 'gpt-x',
    messages: [{ role: 'user', content: 'Answer in one short sentence: what is 2+2?' }],
    stream: false,
  });
});

test('direct-api executor returns an error result for non-2xx responses', async () => {
  const runtime = directApiRuntimeFromDescriptor('api', apiDescriptor);
  const fetchImpl: typeof fetch = async () =>
    mockResponse({
      ok: false,
      status: 400,
      text: async () => '{"error":{"message":"model not found"}}',
    });
  const res = await runtime.execute(ctx({ apiKey: 'k' }), { timeoutMs: 5000, fetchImpl });
  assert.equal(res.status, 'failed');
  assert.equal(res.failure, null);
  assert.match(res.summary, /HTTP 400/);
});

test('aborting the HTTP error body read reports a timeout', async () => {
  const runtime = directApiRuntimeFromDescriptor('api', apiDescriptor);
  const text = async () => Promise.reject(new DOMException('body aborted', 'AbortError'));
  const fetchImpl = async () => mockResponse({ ok: false, status: 503, text });
  const result = await runtime.execute(ctx(), { timeoutMs: 5000, fetchImpl });
  assert.equal(result.status, 'failed');
  assert.equal(result.errType, 'timeout');
  assert.equal(result.failure, null);
});

test('api runtime registry entry is in-process', () => {
  const runtime = mustExist(buildRuntimeRegistry({}).api, 'api runtime');
  assert.equal(typeof (runtime as InProcessRuntime).execute, 'function');
  assert.equal((runtime as { buildSpawn?: unknown }).buildSpawn, undefined);
});
