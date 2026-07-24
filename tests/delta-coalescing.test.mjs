// Regression: a runtime that streams ONE event PER TOKEN (grok) must not lose the middle of its
// answer to the runner's in-memory event cap. Before delta coalescing, a stream longer than 5000
// events kept only the first 2500 and the last 2500, so a long final message was silently
// reassembled WITH HOLES — a wrong answer reported as a clean success.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-delta-'));

const { executeRun } = await import('../dist/runner.js');
const { _assumeBinariesForTest } = await import('../dist/registry.js');

_assumeBinariesForTest(['node']);

const THOUGHTS = 3000;
const DELTAS = 4000; // 3000 + 4000 + 1 = 7001 lines > the 5000-event cap
const EXPECTED = Array.from({ length: DELTAS }, (_, i) => String(i % 10)).join('');

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-delta-repo-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'seed.txt'), 'seed\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'seed');
  return dir;
}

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

function config() {
  return {
    version: 1,
    defaults: {
      policy: 'review',
      budget: { wallClockMs: 60_000 },
      checkpointSeconds: 90, stallSeconds: 120, silenceKillSeconds: 300,
      keepRuns: 50, queueTimeoutSeconds: 5, queuePollSeconds: 1,
      autoApply: { maxFiles: 10, maxLines: 400 },
      retries: { rateLimit: 0, server: 0 },
      breaker: { failures: 3, cooldownMs: 600_000 },
      keyCooldownMs: 900_000,
    },
    privacy: { sensitivePaths: [] },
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
    tiers: {},
  };
}

test('a token-per-line stream longer than the event cap keeps its WHOLE answer', async () => {
  const repo = makeRepo();
  const env = await executeRun(
    { workerId: 'simmer', brief: 'stream a long answer', cwd: repo, policy: 'review' },
    config(),
  );

  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(env.summary.length, DELTAS, 'no delta was dropped from the middle');
  assert.equal(env.summary, EXPECTED);
  // The terminal event still governs usage, and the cache read is folded into input.
  assert.equal(env.usage.tokens.input, 15);
  assert.equal(env.usage.tokens.output, DELTAS);
});
