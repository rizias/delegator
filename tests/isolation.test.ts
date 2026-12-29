import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { DelegatorConfig, TierConfig } from '../src/types.ts';
import { makeBaseConfig } from './helpers/batch-b.ts';
import { integration, plainRuntime, type Worker } from './helpers/integration.ts';
import { executeRun } from '../src/runner.ts';
import { projectKey } from '../src/paths.ts';

const BRIEF = '## Goal\nwrite specs\n## Definition of done\nfiles exist\n';

function baseConfig(
  tiers: Record<string, TierConfig>,
  worktreeRetention?: DelegatorConfig['defaults']['worktreeRetention'],
): DelegatorConfig {
  return makeBaseConfig({ tiers, worktreeRetention });
}

function setup(worker: Worker) {
  const { request, cwd: repo, home } = integration({ realDirs: true, worker });
  const run = (cfg: DelegatorConfig) =>
    executeRun({ ...request, tier: 't', brief: BRIEF }, cfg, { claude: plainRuntime('claude') });
  return { run, repo, home };
}

function writingWorker() {
  return setup(({ cwd }, workspace) => {
    workspace.writeFile(cwd, 'out.txt', 'ok');
    return [{ type: 'stdout', line: 'done' }];
  });
}

test('run state and worktree live under ~/.delegator/projects/<project-key>/<runId>', async () => {
  const { run, repo, home } = writingWorker();
  const oldInRepoRuntime = path.join(repo, '.delegator', 'worktrees', 'old');
  fs.mkdirSync(oldInRepoRuntime, { recursive: true });
  const cfg = baseConfig({ t: { chain: ['w1'], fallback: 'report' } }, 'keep');
  const env = await run(cfg);
  const runRoot = path.join(home, 'projects', projectKey(repo), env.runId);
  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(env.worktree, path.join(runRoot, 'worktree'));
  assert.equal(env.logsPath, path.join(runRoot, 'events.jsonl'));
  assert.equal(env.changes.patchFile, path.join(runRoot, 'patch.diff'));
  assert.ok(fs.existsSync(path.join(runRoot, 'meta.json')));
  assert.ok(fs.existsSync(path.join(runRoot, 'envelope.json')));
  assert.ok(fs.existsSync(path.join(runRoot, 'brief.md')));
  assert.ok(fs.existsSync(oldInRepoRuntime), 'old in-repo runtime dirs are ignored, not migrated or removed');
  assert.deepEqual(fs.readdirSync(path.join(repo, '.delegator', 'worktrees')), ['old']);
});

test('worktreeRetention keep-unfinished (default): completed run drops checkout and keeps patch.diff', async () => {
  const { run, repo, home } = writingWorker();
  const cfg = baseConfig({ t: { chain: ['w1'], fallback: 'report' } });
  const env = await run(cfg);
  const runRoot = path.join(home, 'projects', projectKey(repo), env.runId);
  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(env.worktree, undefined, 'completed run must not retain its heavy checkout by default');
  assert.ok(!fs.existsSync(path.join(runRoot, 'worktree')), 'worktree dir is reclaimed');
  assert.ok(fs.existsSync(path.join(runRoot, 'patch.diff')), 'patch.diff persists so `dlg apply` still works');
  assert.ok(fs.existsSync(path.join(runRoot, 'envelope.json')), 'receipt persists');
});

test('worktreeRetention keep-unfinished: a failed run KEEPS its checkout (recoverable)', async () => {
  const { run, repo, home } = setup(() => [
    { type: 'stderr', line: 'boom' },
    { type: 'close', exitCode: 1 },
  ]);
  const cfg = baseConfig({ t: { chain: ['w1'], fallback: 'report' } });
  const env = await run(cfg);
  const runRoot = path.join(home, 'projects', projectKey(repo), env.runId);
  assert.notEqual(env.status, 'completed', `expected a non-completed status, got ${env.status}`);
  assert.equal(
    env.worktree,
    path.join(runRoot, 'worktree'),
    'an unfinished run retains its checkout for inspection/resume',
  );
  assert.ok(fs.existsSync(path.join(runRoot, 'worktree')), 'worktree dir is kept');
});

test('main repo dirt during a run is not treated as an isolation-escape failure', async () => {
  const { run, repo } = setup((_spec, workspace) => {
    workspace.writeFile(repo, 'main-tree-write.txt', 'outside');
    return [{ type: 'stdout', line: 'done' }];
  });
  const env = await run(baseConfig({ t: { chain: ['w1'], fallback: 'report' } }));
  assert.equal(env.status, 'completed', env.stopReason);
  assert.ok(!env.errors.some((e) => String(e.type) === 'isolation-escape'));
  assert.equal(env.changes.filesTouched.length, 0);
});
