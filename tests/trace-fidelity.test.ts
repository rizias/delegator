import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { WorkerEvent } from '../src/types.ts';
import { executeRun } from '../src/runner.ts';
import { makeBatchConfig } from './helpers/batch-c.ts';
import { integration, jsonLine, memoryRunFs } from './helpers/integration.ts';
import type { SpawnEvent } from './helpers/in-memory-ports.ts';

const PAIRS = 3500;
const LONG = 'L'.repeat(9000);

function trace(parser: string, events: SpawnEvent[], wallClockMs = 120_000) {
  const { request, clock, ports } = integration({ fs: memoryRunFs(), worker: () => events });
  const cfg = makeBatchConfig({
    defaults: { budget: { wallClockMs }, checkpointSeconds: 1 },
    runtimes: { sim: { mode: 'command', command: 'sim', prompt: { mode: 'stdin' }, parser } },
    providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'sim' } },
  });
  const pending = executeRun({ ...request, workerId: 'simmer', brief: 'stream', skipPrune: true }, cfg);
  return { pending, clock, fs: ports.fs };
}

test('7000 interleaved events lose nothing from the middle and a 9000-char line is stored complete', async () => {
  const stream = Array.from({ length: PAIRS }, (_, i) => [
    jsonLine({ type: 'text', data: '<' + i + '>' }),
    jsonLine({ type: 'thought', data: 'thinking ' + i }),
  ]).flat();
  stream.push(jsonLine({ type: 'tool_call_update', body: LONG }));
  const { pending, fs } = trace('builtin:grok-streaming-json-events', stream);
  const env = await pending;
  assert.equal(env.status, 'completed', env.stopReason);

  const expected = Array.from({ length: PAIRS }, (_, i) => '<' + i + '>').join('');
  assert.ok(env.summary.startsWith(expected), 'every text fragment, including the middle ones, is in the summary');

  const eventsFile = env.logsPath;
  const events = fs
    .readFileSync(eventsFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as WorkerEvent);
  const stdout = events.filter((e) => e.stream === 'stdout');
  assert.equal(stdout.length, PAIRS * 2 + 1, 'every worker line is in events.jsonl');
  const long = stdout[stdout.length - 1];
  assert.ok(long);
  assert.equal(
    long.raw,
    JSON.stringify({ type: 'tool_call_update', body: LONG }),
    'a long line is stored byte-for-byte',
  );
});

test('with no structured final message the summary is the whole output, first line included', async () => {
  const events = Array.from({ length: 200 }, (_, i) => ({
    type: 'stdout' as const,
    line: 'line-' + i + '-' + 'y'.repeat(200),
  }));
  const env = await trace('builtin:generic-lines', events).pending;
  assert.equal(env.status, 'completed', env.stopReason);
  const lines = env.summary.split('\n');
  assert.equal(lines.length, 200);
  const firstLine = lines[0];
  const lastLine = lines[199];
  assert.ok(firstLine?.startsWith('line-0-'));
  assert.ok(lastLine?.startsWith('line-199-'));
});

test('a run stopped by its budget still hands over every message the worker had written', async () => {
  const findings = ['first finding', 'second finding', 'third finding'];
  const events = findings.map((text, i) =>
    jsonLine({ type: 'item.completed', item: { id: 'item_' + i, type: 'agent_message', text } }),
  );
  const { pending, clock } = trace(
    'builtin:codex-exec-json-events',
    [...events, { type: 'close', afterMs: 60_000 }],
    3000,
  );
  await clock.advanceByAsync(3000);
  const env = await pending;
  assert.equal(env.status, 'killed-timeout', env.stopReason);
  assert.deepEqual(env.messages, ['first finding', 'second finding', 'third finding']);
});

test('a provider error at the START of a long output still classifies the failure', async () => {
  const env = await trace('builtin:generic-lines', [
    { type: 'stderr', line: 'HTTP 429 Too Many Requests' },
    ...Array.from({ length: 400 }, () => ({ type: 'stdout' as const, line: 'filler-' + 'z'.repeat(100) })),
    { type: 'close', exitCode: 1 },
  ]).pending;
  assert.equal(env.status, 'failed', env.stopReason);
  assert.deepEqual(
    env.errors.map((e) => e.type),
    ['rate-limit'],
  );
});
