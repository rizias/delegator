import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { DelegatorConfig } from '../src/types.ts';
import { makeDefaultConfig, mustExist } from './helpers/batch-a.ts';
import { integration, jsonLine, memoryRunFs } from './helpers/integration.ts';
import { executeRun } from '../src/runner.ts';

const THOUGHTS = 3000;
const DELTAS = 4000;
const EXPECTED = Array.from({ length: DELTAS }, (_, i) => String(i % 10)).join('');

const events = [
  ...Array.from({ length: THOUGHTS }, (_, i) => jsonLine({ type: 'thought', data: 'thinking ' + i })),
  ...Array.from({ length: DELTAS }, (_, i) => jsonLine({ type: 'text', data: String(i % 10) })),
  jsonLine({
    type: 'end',
    stopReason: 'EndTurn',
    usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: DELTAS, total_tokens: DELTAS + 15 },
    num_turns: 1,
  }),
];

function config(): DelegatorConfig {
  const defaults = makeDefaultConfig().defaults;
  return makeDefaultConfig({
    defaults: {
      ...defaults,
      budget: { wallClockMs: 60_000 },
    },
    runtimes: {
      'grok-sim': {
        mode: 'command',
        command: 'grok-sim',
        prompt: { mode: 'stdin' },
        parser: 'builtin:grok-streaming-json-events',
      },
    },
    providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'grok-sim' } },
  });
}

test('a token-per-line stream longer than the event cap keeps its WHOLE answer', async () => {
  const { request } = integration({
    fs: memoryRunFs(),
    worker: ({ cwd }, workspace) => {
      workspace.writeFile(cwd, 'grok-sim.txt', 'ok\n');
      return events;
    },
  });
  const env = await executeRun(
    { ...request, workerId: 'simmer', brief: 'stream a long answer', skipPrune: true },
    config(),
  );

  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(env.summary.length, DELTAS, 'no delta was dropped from the middle');
  assert.equal(env.summary, EXPECTED);
  const tokens = mustExist(env.usage.tokens, 'env.usage.tokens');
  assert.equal(tokens.input, 15);
  assert.equal(tokens.output, DELTAS);
});
