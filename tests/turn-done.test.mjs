import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const { executeRun } = await import('../dist/runner.js');
const { _assumeBinariesForTest } = await import('../dist/registry.js');

_assumeBinariesForTest(['node']);

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-turn-done-repo-'));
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

// Prints a finished codex turn, then either exits or hangs like codex.exe waiting on a stuck sandbox setup.
function workerScript({ hang }) {
  const lines = [
    { type: 'thread.started', thread_id: 'thread-1' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'done' } },
    { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 1 } },
  ].map((l) => JSON.stringify(l) + '\n').join('');
  return `require("node:fs").writeFileSync("out.txt","ok\\n");process.stdout.write(${JSON.stringify(lines)});`
    + (hang ? 'setInterval(()=>{},1000);' : '');
}

function config(script, wallClockMs) {
  return {
    version: 1,
    defaults: {
      policy: 'review',
      budget: { wallClockMs },
      checkpointSeconds: 90, stallSeconds: 120, silenceKillSeconds: 300,
      keepRuns: 50, queueTimeoutSeconds: 5, queuePollSeconds: 1,
      autoApply: { maxFiles: 10, maxLines: 400 },
      retries: { rateLimit: 2, server: 2 },
      breaker: { failures: 3, cooldownMs: 600_000 },
      keyCooldownMs: 900_000,
    },
    privacy: { sensitivePaths: [] },
    runtimes: {
      sim: {
        mode: 'command',
        command: 'node',
        args: ['-e', script],
        prompt: { mode: 'stdin' },
        parser: 'builtin:codex-exec-json-events',
      },
    },
    providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'sim' } },
    tiers: {},
  };
}

test('a worker that keeps running after its final turn completes shortly after the grace period', { timeout: 90_000 }, async () => {
  const repo = makeRepo();
  const started = Date.now();
  const env = await executeRun({ workerId: 'simmer', brief: 'finish', cwd: repo, policy: 'review' },
    config(workerScript({ hang: true }), 300_000));
  const elapsed = Date.now() - started;
  assert.equal(env.status, 'completed', env.stopReason);
  assert.match(env.stopReason, /after its final turn/);
  assert.match(env.summary, /done/);
  assert.deepEqual(env.changes.filesTouched, ['out.txt']);
  assert.equal(env.usage.tokens?.total, 12);
  assert.ok(elapsed >= 15_000 && elapsed < 60_000, `run took ${elapsed}ms`);
});

test('a worker that exits after its final turn completes without waiting for the grace period', { timeout: 60_000 }, async () => {
  const repo = makeRepo();
  const started = Date.now();
  const env = await executeRun({ workerId: 'simmer', brief: 'finish', cwd: repo, policy: 'review' },
    config(workerScript({ hang: false }), 300_000));
  const elapsed = Date.now() - started;
  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(env.stopReason, 'worker finished');
  assert.ok(elapsed < 15_000, `run took ${elapsed}ms`);
});