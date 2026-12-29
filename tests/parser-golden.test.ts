import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { WorkerRuntimeAdapter } from '../src/types.ts';
import { claudeStreamJsonParser } from '../src/parsers/claude-stream-json.ts';
import { codexExecJsonParser } from '../src/parsers/codex-exec-json.ts';
import { opencodeNdjsonParser } from '../src/parsers/opencode-ndjson.ts';
import { piNdjsonParser } from '../src/parsers/pi-ndjson.ts';

type ParserLike = Pick<WorkerRuntimeAdapter, 'parseLine' | 'finalSummary' | 'finalUsage'>;

function runFixture(parser: ParserLike, file: string) {
  const text = fs.readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8');
  const events = text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => parser.parseLine(l, 'stdout'));
  return { summary: parser.finalSummary('', events), usage: parser.finalUsage(events) };
}

const CASES: ReadonlyArray<{ name: string; parser: ParserLike; file: string; total: number; iterations: number }> = [
  { name: 'claude', parser: claudeStreamJsonParser, file: 'claude.jsonl', total: 43227, iterations: 1 },
  { name: 'codex', parser: codexExecJsonParser, file: 'codex.jsonl', total: 22645, iterations: 1 },
  { name: 'opencode', parser: opencodeNdjsonParser, file: 'opencode.jsonl', total: 20222, iterations: 1 },
  { name: 'pi', parser: piNdjsonParser, file: 'pi.jsonl', total: 5692, iterations: 1 },
];

test.each(CASES)('golden: $name real "1 + 1" run maps to summary "2" and correct usage', (c) => {
  const { summary, usage } = runFixture(c.parser, c.file);
  assert.equal(summary.trim(), '2', `${c.name}: final summary is the answer "2"`);
  assert.equal(usage.iterations, c.iterations, `${c.name}: iteration count`);
  assert.equal(usage.tokens?.total, c.total, `${c.name}: total token usage`);
});
