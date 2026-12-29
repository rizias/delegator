import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { getParser } from '../dist/parsers/registry.js';

const CASES = [
  { name: 'codex', parser: 'builtin:codex-exec-json-events', field: 'thread_id', type: 'thread.started', fixture: 'codex.jsonl' },
  { name: 'claude', parser: 'builtin:claude-stream-json-events', field: 'session_id', type: 'system', fixture: 'claude.jsonl' },
  { name: 'opencode', parser: 'builtin:opencode-run-json-events', field: 'sessionID', type: 'step_start', fixture: 'opencode.jsonl' },
  { name: 'grok', parser: 'builtin:grok-streaming-json-events', field: 'sessionId', type: 'end' },
];

for (const c of CASES) {
  const parser = getParser(c.parser);
  if (c.fixture) {
    test(`${c.name}: sessionId from the existing fixture is REDACTED`, () => {
      const events = fs.readFileSync(new URL(`./fixtures/${c.fixture}`, import.meta.url), 'utf8')
        .split('\n').filter((line) => line.trim() !== '')
        .map((line) => parser.parseLine(line, 'stdout'));
      assert.equal(parser.sessionId(events), 'REDACTED');
    });
  }

  test(`${c.name}: sessionId uses the first valid stdout ID and is undefined when absent`, () => {
    const event = (id, stream = 'stdout') =>
      parser.parseLine(JSON.stringify({ type: c.type, [c.field]: id }), stream);
    const invalid = ['not JSON', 'null', '[]', '42', '{}']
      .map((line) => parser.parseLine(line, 'stdout'));
    invalid.push(event('stderr-id', 'stderr'), event(''), event(42));
    assert.equal(parser.sessionId([]), undefined);
    assert.equal(parser.sessionId(invalid), undefined);
    assert.equal(parser.sessionId([...invalid, event('first-id'), event('second-id')]), 'first-id');
  });
}

test('claude: sessionId is read from init, assistant or result', () => {
  const parser = getParser('builtin:claude-stream-json-events');
  for (const obj of [
    { type: 'system', subtype: 'init', session_id: 'init-id' },
    { type: 'assistant', session_id: 'assistant-id' },
    { type: 'result', session_id: 'result-id' },
  ]) {
    assert.equal(parser.sessionId([parser.parseLine(JSON.stringify(obj), 'stdout')]), obj.session_id);
  }
});

test('codex and grok: sessionId requires thread.started and end respectively', () => {
  for (const [preset, field] of [
    ['builtin:codex-exec-json-events', 'thread_id'],
    ['builtin:grok-streaming-json-events', 'sessionId'],
  ]) {
    const parser = getParser(preset);
    const events = [parser.parseLine(JSON.stringify({ type: 'other', [field]: 'wrong-id' }), 'stdout')];
    assert.equal(parser.sessionId(events), undefined);
  }
});
