import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { getParser } from '../src/parsers/registry.ts';
import { requireDefined } from './helpers/batch-b.ts';

interface SessionCase {
  name: string;
  parser: string;
  field: string;
  type: string;
  fixture?: string;
}

const CASES: readonly SessionCase[] = [
  {
    name: 'codex',
    parser: 'builtin:codex-exec-json-events',
    field: 'thread_id',
    type: 'thread.started',
    fixture: 'codex.jsonl',
  },
  {
    name: 'claude',
    parser: 'builtin:claude-stream-json-events',
    field: 'session_id',
    type: 'system',
    fixture: 'claude.jsonl',
  },
  {
    name: 'opencode',
    parser: 'builtin:opencode-run-json-events',
    field: 'sessionID',
    type: 'step_start',
    fixture: 'opencode.jsonl',
  },
  { name: 'grok', parser: 'builtin:grok-streaming-json-events', field: 'sessionId', type: 'end' },
];

const FIXTURE_CASES = CASES.filter((c): c is SessionCase & { fixture: string } => c.fixture !== undefined);

test.each(FIXTURE_CASES)('$name: sessionId from the existing fixture is REDACTED', (c) => {
  const parser = getParser(c.parser);
  const sessionId = requireDefined(parser.sessionId, `${c.name}.sessionId`);
  const events = fs
    .readFileSync(new URL(`./fixtures/${c.fixture}`, import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => parser.parseLine(line, 'stdout'));
  assert.equal(sessionId(events), 'REDACTED');
});

test.each(CASES)('$name: sessionId uses the first valid stdout ID and is undefined when absent', (c) => {
  const parser = getParser(c.parser);
  const sessionId = requireDefined(parser.sessionId, `${c.name}.sessionId`);
  const event = (id: unknown, stream: 'stdout' | 'stderr' = 'stdout') =>
    parser.parseLine(JSON.stringify({ type: c.type, [c.field]: id }), stream);
  const invalid = ['not JSON', 'null', '[]', '42', '{}'].map((line) => parser.parseLine(line, 'stdout'));
  invalid.push(event('stderr-id', 'stderr'), event(''), event(42));
  assert.equal(sessionId([]), undefined);
  assert.equal(sessionId(invalid), undefined);
  assert.equal(sessionId([...invalid, event('first-id'), event('second-id')]), 'first-id');
});

test('claude: sessionId is read from init, assistant or result', () => {
  const parser = getParser('builtin:claude-stream-json-events');
  const sessionId = requireDefined(parser.sessionId, 'claude.sessionId');
  const samples = [
    { type: 'system', subtype: 'init', session_id: 'init-id' },
    { type: 'assistant', session_id: 'assistant-id' },
    { type: 'result', session_id: 'result-id' },
  ];
  samples.forEach((obj) => {
    assert.equal(sessionId([parser.parseLine(JSON.stringify(obj), 'stdout')]), obj.session_id);
  });
});

test('codex and grok: sessionId requires thread.started and end respectively', () => {
  const samples: ReadonlyArray<readonly [string, string]> = [
    ['builtin:codex-exec-json-events', 'thread_id'],
    ['builtin:grok-streaming-json-events', 'sessionId'],
  ];
  samples.forEach(([preset, field]) => {
    const parser = getParser(preset);
    const sessionId = requireDefined(parser.sessionId, `${preset}.sessionId`);
    const events = [parser.parseLine(JSON.stringify({ type: 'other', [field]: 'wrong-id' }), 'stdout')];
    assert.equal(sessionId(events), undefined);
  });
});
