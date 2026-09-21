import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-fidelity-'));
process.env.DELEGATOR_HOME = home;

const { executeRun } = await import('../dist/runner.js');
const { _assumeBinariesForTest } = await import('../dist/registry.js');

_assumeBinariesForTest(['node']);

const PAIRS = 3500;
const LONG = 'L'.repeat(9000);

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-fidelity-repo-'));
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
for (let i = 0; i < ${PAIRS}; i++) {
  out.push(JSON.stringify({ type: 'text', data: '<' + i + '>' }));
  out.push(JSON.stringify({ type: 'thought', data: 'thinking ' + i }));
}
out.push(JSON.stringify({ type: 'tool_call_update', body: '${LONG}' }));
process.stdout.write(out.join('\\n') + '\\n');
`;

function config() {
  return {
    version: 1,
    defaults: {
      policy: 'review',
      budget: { wallClockMs: 120_000 },
      checkpointSeconds: 90, stallSeconds: 120, silenceKillSeconds: 300,
      keepRuns: 50, queueTimeoutSeconds: 5, queuePollSeconds: 1,
      autoApply: { maxFiles: 10, maxLines: 400 },
      retries: { rateLimit: 0, server: 0 },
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
        parser: 'builtin:grok-streaming-json-events',
      },
    },
    providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'sim' } },
    tiers: {},
  };
}

function findEventsFile(root) {
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, ent.name);
    if (ent.isDirectory()) {
      const found = findEventsFile(full);
      if (found) return found;
    } else if (ent.name === 'events.jsonl') return full;
  }
  return null;
}

test('7000 interleaved events lose nothing from the middle and a 9000-char line is stored complete', async () => {
  const repo = makeRepo();
  const env = await executeRun({ workerId: 'simmer', brief: 'stream', cwd: repo, policy: 'review' }, config());
  assert.equal(env.status, 'completed', env.stopReason);

  const expected = Array.from({ length: PAIRS }, (_, i) => '<' + i + '>').join('');
  assert.ok(env.summary.startsWith(expected), 'every text fragment, including the middle ones, is in the summary');

  const events = fs.readFileSync(findEventsFile(home), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const stdout = events.filter((e) => e.stream === 'stdout');
  assert.equal(stdout.length, PAIRS * 2 + 1, 'every worker line is in events.jsonl');
  const long = stdout[stdout.length - 1];
  assert.equal(long.raw, JSON.stringify({ type: 'tool_call_update', body: LONG }), 'a long line is stored byte-for-byte');
});

test('with no structured final message the summary is the whole output, first line included', async () => {
  const repo = makeRepo();
  const cfg = config();
  cfg.runtimes.sim = {
    mode: 'command',
    command: 'node',
    args: ['-e', "for (let i = 0; i < 200; i++) console.log('line-' + i + '-' + 'y'.repeat(200))"],
    prompt: { mode: 'stdin' },
    parser: 'builtin:generic-lines',
  };
  const env = await executeRun({ workerId: 'simmer', brief: 'print', cwd: repo, policy: 'review' }, cfg);
  assert.equal(env.status, 'completed', env.stopReason);
  const lines = env.summary.split('\n');
  assert.equal(lines.length, 200);
  assert.ok(lines[0].startsWith('line-0-'));
  assert.ok(lines[199].startsWith('line-199-'));
});

test('a run stopped by its budget still hands over every message the worker had written', async () => {
  const repo = makeRepo();
  const cfg = config();
  cfg.defaults.budget = { wallClockMs: 3000 };
  cfg.defaults.checkpointSeconds = 1;
  const lines = ['first finding', 'second finding', 'third finding']
    .map((text, i) => JSON.stringify({ type: 'item.completed', item: { id: 'item_' + i, type: 'agent_message', text } }));
  cfg.runtimes.sim = {
    mode: 'command',
    command: 'node',
    args: ['-e', `process.stdout.write(${JSON.stringify(lines.join('\n') + '\n')});setInterval(()=>{},1000)`],
    prompt: { mode: 'stdin' },
    parser: 'builtin:codex-exec-json-events',
  };
  const env = await executeRun({ workerId: 'simmer', brief: 'review', cwd: repo, policy: 'review' }, cfg);
  assert.equal(env.status, 'killed-timeout', env.stopReason);
  assert.deepEqual(env.messages, ['first finding', 'second finding', 'third finding']);
});

test('a provider error at the START of a long output still classifies the failure', async () => {
  const repo = makeRepo();
  const cfg = config();
  cfg.runtimes.sim = {
    mode: 'command',
    command: 'node',
    args: ['-e', "console.error('HTTP 429 Too Many Requests');for (let i = 0; i < 400; i++) console.log('filler-' + 'z'.repeat(100));process.exit(1)"],
    prompt: { mode: 'stdin' },
    parser: 'builtin:generic-lines',
  };
  const env = await executeRun({ workerId: 'simmer', brief: 'fail', cwd: repo, policy: 'review' }, cfg);
  assert.equal(env.status, 'failed', env.stopReason);
  assert.deepEqual(env.errors.map((e) => e.type), ['rate-limit']);
});
