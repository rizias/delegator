import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-spawnrec-'));

const { executeRun } = await import('../dist/runner.js');
const { describeSpawn } = await import('../dist/proc.js');
const { _assumeBinariesForTest } = await import('../dist/registry.js');

_assumeBinariesForTest(['node']);

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-spawnrec-repo-'));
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

const script = "process.stdout.write(JSON.stringify({ type: 'text', data: 'ok' }) + '\\n')";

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
      'flag-sim': {
        mode: 'command',
        command: 'node',
        args: ['-e', script, '--', '--no-subagents'],
        prompt: { mode: 'stdin' },
        parser: 'builtin:grok-streaming-json-events',
      },
    },
    providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'flag-sim' } },
    tiers: {},
  };
}

function findEventsFiles(root) {
  const found = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, ent.name);
    if (ent.isDirectory()) found.push(...findEventsFiles(full));
    else if (ent.name === 'events.jsonl') found.push(full);
  }
  return found;
}

test('describeSpawn writes command, args and cwd verbatim', () => {
  const line = describeSpawn({ command: 'grok', args: ['-m', 'grok-4.6', '--no-subagents'], env: {}, cwd: '/wt' });
  assert.equal(line, 'spawn: grok -m grok-4.6 --no-subagents (cwd: /wt)');
});

test('describeSpawn replaces the secret value with <secret>, also inside an argument', () => {
  const line = describeSpawn(
    { command: 'tool', args: ['--key', 'sk-123', '--header=Bearer sk-123'], env: {}, cwd: '/wt' },
    'sk-123',
  );
  assert.equal(line, 'spawn: tool --key <secret> --header=Bearer <secret> (cwd: /wt)');
});

test('a run records its worker command line in events.jsonl before worker output', async () => {
  const repo = makeRepo();
  const env = await executeRun(
    { workerId: 'simmer', brief: 'say ok', cwd: repo, policy: 'review' },
    config(),
  );
  assert.equal(env.status, 'completed', env.stopReason);

  const files = findEventsFiles(process.env.DELEGATOR_HOME);
  assert.equal(files.length, 1);
  const events = fs.readFileSync(files[0], 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const spawnIdx = events.findIndex((e) => e.stream === 'system' && e.raw.startsWith('spawn: '));
  const firstStdoutIdx = events.findIndex((e) => e.stream === 'stdout');
  assert.ok(spawnIdx >= 0, 'spawn record present');
  assert.ok(spawnIdx < firstStdoutIdx, 'spawn record precedes worker output');
  assert.ok(events[spawnIdx].raw.includes('--no-subagents'), events[spawnIdx].raw);
  assert.ok(events[spawnIdx].raw.includes('(cwd: '), events[spawnIdx].raw);
});
