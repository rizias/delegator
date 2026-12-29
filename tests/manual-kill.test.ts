import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { DelegatorConfig, WorkerEvent } from '../src/types.ts';
import { listRunDirs, makeBaseConfig, makeRepo, requireDefined, waitForRunningRun } from './helpers/batch-b.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-manual-kill-'));
process.env.DELEGATOR_HOME = home;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { executeRun } = await import('../src/runner.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');

_assumeBinariesForTest(['node']);

const forever = [
  "require('node:fs').writeFileSync('partial.txt','partial work\\n');",
  "process.stdout.write(JSON.stringify({type:'text',data:'working'})+'\\n');",
  'setInterval(()=>{},1000)',
].join('');
const quick = "process.stdout.write(JSON.stringify({type:'text',data:'ok'})+'\\n')";

function config(script: string): DelegatorConfig {
  return makeBaseConfig({
    wallClockMs: 120_000,
    retries: { rateLimit: 2, server: 2 },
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
  });
}

function cli(args: string[], cwd: string): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [path.join(root, 'dist', 'cli.js'), ...args, '--cwd', cwd], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CI: '1', DELEGATOR_HOME: home },
  });
}

test('dlg kill ends the run as killed-manual, keeps the partial patch and does not retry', async () => {
  const repo = makeRepo('dlg-manual-kill-repo-');
  const known = new Set(listRunDirs(home).map((r) => r.id));
  const pending = executeRun(
    { workerId: 'simmer', brief: 'work forever', cwd: repo, policy: 'review' },
    config(forever),
  );
  const run = await waitForRunningRun(home, known);

  const killed = cli(['kill', run.id], repo);
  assert.equal(killed.status, 0, killed.stderr);
  assert.match(killed.stdout, /^killed /, 'dlg kill confirms the worker is gone');
  assert.ok(fs.existsSync(path.join(run.dir, 'kill-request.json')), 'kill request is recorded');

  const env = await pending;
  assert.equal(env.status, 'killed-manual', env.stopReason);
  assert.equal(env.stopReason, 'killed manually (dlg kill)');
  assert.deepEqual(
    env.errors.map((e) => e.type),
    ['manual-kill'],
  );
  assert.deepEqual(env.changes.filesTouched, ['partial.txt']);
  const spawns = fs
    .readFileSync(path.join(run.dir, 'events.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as WorkerEvent)
    .filter((e) => e.stream === 'system' && e.raw.startsWith('spawn: '));
  assert.equal(spawns.length, 1, 'a manually killed worker is not spawned again');
});

test('interrupting the delegator process stops the worker and ends the run as killed-manual', async () => {
  const repo = makeRepo('dlg-manual-kill-repo-');
  const known = new Set(listRunDirs(home).map((r) => r.id));
  const pending = executeRun(
    { workerId: 'simmer', brief: 'work forever', cwd: repo, policy: 'review' },
    config(forever),
  );
  const run = await waitForRunningRun(home, known);
  const meta = JSON.parse(fs.readFileSync(path.join(run.dir, 'meta.json'), 'utf8')) as { pid?: number };
  const workerPid = requireDefined(meta.pid, 'meta.pid');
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
  const repo = makeRepo('dlg-manual-kill-repo-');
  const known = new Set(listRunDirs(home).map((r) => r.id));
  const pending = executeRun(
    { workerId: 'simmer', brief: 'work forever', cwd: repo, policy: 'review' },
    config(forever),
  );
  const run = await waitForRunningRun(home, known);
  const worktree = path.join(run.dir, 'worktree');
  assert.ok(fs.existsSync(worktree));

  const { reapWorktrees } = await import('../src/runstore.ts');
  const reaped = reapWorktrees();
  assert.equal(reaped.skippedActive, 1);
  assert.ok(fs.existsSync(path.join(worktree, 'seed.txt')), 'the running worker keeps its work area');

  process.emit('SIGINT', 'SIGINT');
  await pending;
});

test('dlg kill on a finished run sends no signal and says so', async () => {
  const repo = makeRepo('dlg-manual-kill-repo-');
  const env = await executeRun(
    { workerId: 'simmer', brief: 'finish fast', cwd: repo, policy: 'review' },
    config(quick),
  );
  assert.equal(env.status, 'completed', env.stopReason);

  const r = cli(['kill', env.runId, '--json'], repo);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { runId: env.runId, alreadyFinished: true, signalSent: false });
  const dir = requireDefined(
    listRunDirs(home).find((x) => x.id === env.runId),
    'finished run dir',
  ).dir;
  assert.equal(fs.existsSync(path.join(dir, 'kill-request.json')), false);
});
