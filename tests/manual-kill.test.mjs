import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-manual-kill-'));
process.env.DELEGATOR_HOME = home;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { executeRun } = await import('../dist/runner.js');
const { _assumeBinariesForTest } = await import('../dist/registry.js');

_assumeBinariesForTest(['node']);

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-manual-kill-repo-'));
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

const forever = "require('node:fs').writeFileSync('partial.txt','partial work\\n');process.stdout.write(JSON.stringify({type:'text',data:'working'})+'\\n');setInterval(()=>{},1000)";
const quick = "process.stdout.write(JSON.stringify({type:'text',data:'ok'})+'\\n')";

function config(script) {
  return {
    version: 1,
    defaults: {
      policy: 'review',
      budget: { wallClockMs: 120_000 },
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
        parser: 'builtin:grok-streaming-json-events',
      },
    },
    providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'sim' } },
    tiers: {},
  };
}

function runDirs() {
  const projects = path.join(home, 'projects');
  if (!fs.existsSync(projects)) return [];
  return fs.readdirSync(projects).flatMap((p) =>
    fs.readdirSync(path.join(projects, p))
      .filter((n) => n.startsWith('dlg_'))
      .map((n) => ({ id: n, dir: path.join(projects, p, n) })));
}

function cli(args, cwd) {
  return spawnSync(process.execPath, [path.join(root, 'dist', 'cli.js'), ...args, '--cwd', cwd], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CI: '1', DELEGATOR_HOME: home },
  });
}

async function waitForRunningPid(known) {
  for (let i = 0; i < 300; i++) {
    for (const r of runDirs()) {
      if (known.has(r.id)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(r.dir, 'meta.json'), 'utf8'));
        if (meta.state === 'running' && meta.pid) return r;
      } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('run never reached running state');
}

test('dlg kill ends the run as killed-manual, keeps the partial patch and does not retry', async () => {
  const repo = makeRepo();
  const known = new Set(runDirs().map((r) => r.id));
  const pending = executeRun({ workerId: 'simmer', brief: 'work forever', cwd: repo, policy: 'review' }, config(forever));
  const run = await waitForRunningPid(known);

  const killed = cli(['kill', run.id], repo);
  assert.equal(killed.status, 0, killed.stderr);
  assert.match(killed.stdout, /^killed /, 'dlg kill confirms the worker is gone');
  assert.ok(fs.existsSync(path.join(run.dir, 'kill-request.json')), 'kill request is recorded');

  const env = await pending;
  assert.equal(env.status, 'killed-manual', env.stopReason);
  assert.equal(env.stopReason, 'killed manually (dlg kill)');
  assert.deepEqual(env.errors.map((e) => e.type), ['manual-kill']);
  assert.deepEqual(env.changes.filesTouched, ['partial.txt']);
  const spawns = fs.readFileSync(path.join(run.dir, 'events.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l))
    .filter((e) => e.stream === 'system' && e.raw.startsWith('spawn: '));
  assert.equal(spawns.length, 1, 'a manually killed worker is not spawned again');
});

test('interrupting the delegator process stops the worker and ends the run as killed-manual', async () => {
  const repo = makeRepo();
  const known = new Set(runDirs().map((r) => r.id));
  const pending = executeRun({ workerId: 'simmer', brief: 'work forever', cwd: repo, policy: 'review' }, config(forever));
  const run = await waitForRunningPid(known);
  const workerPid = JSON.parse(fs.readFileSync(path.join(run.dir, 'meta.json'), 'utf8')).pid;
  assert.equal(process.listenerCount('SIGINT'), 1);

  process.emit('SIGINT', 'SIGINT');

  const env = await pending;
  assert.equal(env.status, 'killed-manual', env.stopReason);
  assert.equal(env.stopReason, 'delegator was stopped (SIGINT)');
  assert.deepEqual(env.changes.filesTouched, ['partial.txt']);
  assert.equal(process.listenerCount('SIGINT'), 0, 'the handler is removed once the worker is gone');
  assert.throws(() => process.kill(workerPid, 0), 'the worker process no longer exists');
});

test('dlg clean --worktrees leaves a run in progress alone', async () => {
  const repo = makeRepo();
  const known = new Set(runDirs().map((r) => r.id));
  const pending = executeRun({ workerId: 'simmer', brief: 'work forever', cwd: repo, policy: 'review' }, config(forever));
  const run = await waitForRunningPid(known);
  const worktree = path.join(run.dir, 'worktree');
  assert.ok(fs.existsSync(worktree));

  const { reapWorktrees } = await import('../dist/runstore.js');
  const reaped = reapWorktrees();
  assert.equal(reaped.skippedActive, 1);
  assert.ok(fs.existsSync(path.join(worktree, 'seed.txt')), 'the running worker keeps its work area');

  process.emit('SIGINT', 'SIGINT');
  await pending;
});

test('dlg kill on a finished run sends no signal and says so', async () => {
  const repo = makeRepo();
  const env = await executeRun({ workerId: 'simmer', brief: 'finish fast', cwd: repo, policy: 'review' }, config(quick));
  assert.equal(env.status, 'completed', env.stopReason);

  const r = cli(['kill', env.runId, '--json'], repo);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { runId: env.runId, alreadyFinished: true, signalSent: false });
  const dir = runDirs().find((x) => x.id === env.runId).dir;
  assert.equal(fs.existsSync(path.join(dir, 'kill-request.json')), false);
});
