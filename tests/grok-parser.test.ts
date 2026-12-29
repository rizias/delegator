import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { WorkerEvent } from '../src/types.ts';
import { grokStreamingJsonParser } from '../src/parsers/grok-streaming-json.ts';
import { getParser } from '../src/parsers/registry.ts';
import { requireDefined } from './helpers/batch-b.ts';

function parseEvents(text: string): WorkerEvent[] {
  return text
    .trim()
    .split('\n')
    .map((line) => grokStreamingJsonParser.parseLine(line, 'stdout'));
}

function parseFixture(text: string, stdoutTail = '') {
  const events = parseEvents(text);
  return {
    events,
    summary: grokStreamingJsonParser.finalSummary(stdoutTail, events),
    usage: grokStreamingJsonParser.finalUsage(events),
  };
}

test('golden: Grok streaming JSON excludes thoughts and maps terminal usage', () => {
  const endLine = JSON.stringify({
    type: 'end',
    stopReason: 'EndTurn',
    sessionId: 's1',
    requestId: 'r1',
    usage: {
      input_tokens: 22860,
      cache_read_input_tokens: 128,
      output_tokens: 30,
      reasoning_tokens: 27,
      total_tokens: 23018,
    },
    num_turns: 1,
    modelUsage: {
      'grok-4.5-build-free': { inputTokens: 22860, outputTokens: 30, cacheReadInputTokens: 128, modelCalls: 1 },
    },
  });
  const { events, summary, usage } = parseFixture(
    [
      '{"type":"thought","data":"The user wants "}',
      '{"type":"thought","data":"PROBE_OK."}',
      '{"type":"text","data":"PROBE"}',
      '{"type":"text","data":"_"}',
      '{"type":"text","data":"OK"}',
      endLine,
    ].join('\n'),
  );

  assert.equal(summary, 'PROBE_OK');
  assert.equal(requireDefined(grokStreamingJsonParser.sessionId, 'sessionId')(events), 's1');
  assert.equal(usage.iterations, 1);
  const tokens = requireDefined(usage.tokens, 'usage.tokens');
  assert.deepEqual(tokens, { input: 22988, output: 30, reasoning: 27, total: 23018 });
  assert.equal(requireDefined(tokens.input) + requireDefined(tokens.output), tokens.total);
});

test('golden: Grok streaming JSON tolerates unknown types and preserves reported turns', () => {
  const endLine = JSON.stringify({
    type: 'end',
    stopReason: 'EndTurn',
    usage: {
      input_tokens: 23058,
      cache_read_input_tokens: 23040,
      output_tokens: 86,
      reasoning_tokens: 55,
      total_tokens: 46184,
    },
    num_turns: 2,
    modelUsage: {},
  });
  const { summary, usage } = parseFixture(
    ['{"type":"session","data":"whatever"}', '{"type":"text","data":"done"}', endLine].join('\n'),
  );

  assert.equal(summary, 'done');
  assert.equal(usage.iterations, 2);
  const tokens = requireDefined(usage.tokens, 'usage.tokens');
  assert.deepEqual(tokens, { input: 46098, output: 86, reasoning: 55, total: 46184 });
  assert.equal(requireDefined(tokens.input) + requireDefined(tokens.output), tokens.total);
});

test('a text delta longer than the raw clip keeps its FULL text in the summary', () => {
  const data = 'x'.repeat(5000);
  const ev = grokStreamingJsonParser.parseLine(JSON.stringify({ type: 'text', data }), 'stdout');

  assert.equal(ev.raw, JSON.stringify({ type: 'text', data }), 'raw keeps the complete line');
  assert.equal(ev.text, data, 'text is captured from the FULL line');
  assert.equal(grokStreamingJsonParser.finalSummary('', [ev]), data);
});

test('text events are marked as deltas so the runner can coalesce them', () => {
  const ev = grokStreamingJsonParser.parseLine('{"type":"text","data":"a"}', 'stdout');
  assert.equal(ev.delta, true);
  assert.notEqual(grokStreamingJsonParser.parseLine('{"type":"thought","data":"a"}', 'stdout').delta, true);
});

test('thoughts are noise: a killed run never shows the user raw reasoning JSON', () => {
  const thought = grokStreamingJsonParser.parseLine('{"type":"thought","data":"hmm"}', 'stdout');
  assert.equal(thought.kind, 'noise');
  assert.equal(thought.text, undefined);
});

test('a killed run (no end event) returns the partial answer and no invented usage', () => {
  const { summary, usage } = parseFixture(`
{"type":"thought","data":"working"}
{"type":"text","data":"half an ans"}
{"type":"text","data":"wer"}
`);

  assert.equal(summary, 'half an answer');
  assert.equal(usage.tokens, undefined);
  assert.equal(usage.iterations, undefined);
});

test('a terminal error surfaces its own text instead of raw protocol JSON', () => {
  const { summary } = parseFixture(`
{"type":"thought","data":"trying"}
{"type":"error","data":"rate limited by upstream"}
`);
  assert.equal(summary, 'rate limited by upstream');
});

test('an error never contaminates an answer the worker did produce', () => {
  const { summary } = parseFixture(`
{"type":"text","data":"the real answer"}
{"type":"error","data":"late non-fatal warning"}
`);
  assert.equal(summary, 'the real answer');
});

test('a second terminal event carrying only turns does not blank the reported tokens', () => {
  const { usage } = parseFixture(`
{"type":"text","data":"x"}
{"type":"end","usage":{"input_tokens":10,"output_tokens":2,"total_tokens":12},"num_turns":1}
{"type":"end","num_turns":3}
`);

  assert.deepEqual(usage.tokens, { input: 10, output: 2, total: 12 });
  assert.equal(usage.iterations, 3);
});

test('malformed text payloads are ignored rather than stringified into the answer', () => {
  const { summary } = parseFixture(`
{"type":"text","data":{"nested":"object"}}
{"type":"text","data":"only this"}
`);
  assert.equal(summary, 'only this');
});

test('garbage Grok line is a safe output event and the preset is registered', () => {
  assert.doesNotThrow(() => grokStreamingJsonParser.parseLine('not json', 'stdout'));
  assert.equal(grokStreamingJsonParser.parseLine('not json', 'stdout').kind, 'output');
  assert.equal(getParser('builtin:grok-streaming-json-events'), grokStreamingJsonParser);
});
