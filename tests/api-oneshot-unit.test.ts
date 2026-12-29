import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { RuntimeContext, RuntimeDescriptor } from '../src/types.ts';
import { createCapturingFetch, mockResponse, mustExist } from './helpers/batch-a.ts';
import { buildDirectApiRequest, directApiRuntimeFromDescriptor } from '../src/runtimes/direct_api.ts';
import { openaiChatParser } from '../src/parsers/openai-chat.ts';
import { createFakeClock } from './helpers/ports.ts';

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

test('the direct API aborts via the supplied context clock without real time passing', async () => {
  const clock = createFakeClock();
  const fetchImpl: typeof fetch = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = mustExist(init?.signal, 'abort signal');
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  const request = apiOneshotRuntime.execute({ ...ctx(), clock, fetchImpl }, { timeoutMs: 75 });
  clock.advanceBy(75);
  const result = await request;
  assert.equal(result.errType, 'timeout');
  assert.deepEqual(clock.scheduledDelays, [75]);
});

test('the direct API cancels its request timeout once the response is consumed', async () => {
  const clock = createFakeClock();
  const signals: AbortSignal[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    signals.push(mustExist(init?.signal, 'abort signal'));
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  };
  const result = await apiOneshotRuntime.execute(ctx(), { clock, fetchImpl, timeoutMs: 10 });
  clock.advanceBy(50);
  assert.equal(result.status, 'completed');
  assert.equal(signals[0]?.aborted, false);
});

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
