import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { DelegatorConfig } from '../src/types.ts';
import { makeDefaultConfig, mustExist } from './helpers/batch-a.ts';
import { makeTempGitRepo } from './helpers/git.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-delta-'));

const { executeRun } = await import('../src/runner.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');

_assumeBinariesForTest(['node']);

const THOUGHTS = 3000;
const DELTAS = 4000;
const EXPECTED = Array.from({ length: DELTAS }, (_, i) => String(i % 10)).join('');

const script = `
const out = [];
for (let i = 0; i < ${THOUGHTS}; i++) out.push(JSON.stringify({ type: 'thought', data: 'thinking ' + i }));
for (let i = 0; i < ${DELTAS}; i++) out.push(JSON.stringify({ type: 'text', data: String(i % 10) }));
out.push(JSON.stringify({
  type: 'end', stopReason: 'EndTurn',
  usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: ${DELTAS}, total_tokens: ${DELTAS + 15} },
  num_turns: 1,
}));
require('node:fs').writeFileSync('grok-sim.txt', 'ok\\n');
process.stdout.write(out.join('\\n') + '\\n');
`;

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
        command: 'node',
        args: ['-e', script],
        prompt: { mode: 'stdin' },
        parser: 'builtin:grok-streaming-json-events',
      },
    },
    providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'grok-sim' } },
  });
}

test('a token-per-line stream longer than the event cap keeps its WHOLE answer', async () => {
  const repo = makeTempGitRepo('dlg-delta-repo-');
  const env = await executeRun(
    { workerId: 'simmer', brief: 'stream a long answer', cwd: repo, policy: 'review' },
    config(),
  );

  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(env.summary.length, DELTAS, 'no delta was dropped from the middle');
  assert.equal(env.summary, EXPECTED);
  const tokens = mustExist(env.usage.tokens, 'env.usage.tokens');
  assert.equal(tokens.input, 15);
  assert.equal(tokens.output, DELTAS);
});
