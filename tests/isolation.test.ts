import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { DelegatorConfig, TierConfig } from '../src/types.ts';
import { makeBaseConfig, makeRepo, makeScriptRuntime } from './helpers/batch-b.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-home-'));
process.env.DELEGATOR_HOME = home;
const { executeRun } = await import('../src/runner.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');
const { projectKey } = await import('../src/paths.ts');
_assumeBinariesForTest(['claude']);

const BRIEF = '## Goal\nwrite specs\n## Definition of done\nfiles exist\n';

function baseConfig(
  tiers: Record<string, TierConfig>,
  worktreeRetention?: DelegatorConfig['defaults']['worktreeRetention'],
): DelegatorConfig {
  return makeBaseConfig({ tiers, worktreeRetention });
}

test('run state and worktree live under ~/.delegator/projects/<project-key>/<runId>', async () => {
  const repo = makeRepo();
  const oldInRepoRuntime = path.join(repo, '.delegator', 'worktrees', 'old');
  fs.mkdirSync(oldInRepoRuntime, { recursive: true });
  const cfg = baseConfig({ t: { chain: ['w1'], fallback: 'report' } }, 'keep');
  const script = `require('node:fs').writeFileSync('out.txt','ok');process.stdout.write('done\\n');process.exit(0);`;

  const env = await executeRun({ tier: 't', brief: BRIEF, cwd: repo, policy: 'review' }, cfg, {
    claude: makeScriptRuntime('w1', script),
  });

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
  const repo = makeRepo();
  const cfg = baseConfig({ t: { chain: ['w1'], fallback: 'report' } });
  const script = `require('node:fs').writeFileSync('out.txt','ok');process.stdout.write('done\\n');process.exit(0);`;

  const env = await executeRun({ tier: 't', brief: BRIEF, cwd: repo, policy: 'review' }, cfg, {
    claude: makeScriptRuntime('w1', script),
  });

  const runRoot = path.join(home, 'projects', projectKey(repo), env.runId);
  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(env.worktree, undefined, 'completed run must not retain its heavy checkout by default');
  assert.ok(!fs.existsSync(path.join(runRoot, 'worktree')), 'worktree dir is reclaimed');
  assert.ok(fs.existsSync(path.join(runRoot, 'patch.diff')), 'patch.diff persists so `dlg apply` still works');
  assert.ok(fs.existsSync(path.join(runRoot, 'envelope.json')), 'receipt persists');
});

test('worktreeRetention keep-unfinished: a failed run KEEPS its checkout (recoverable)', async () => {
  const repo = makeRepo();
  const cfg = baseConfig({ t: { chain: ['w1'], fallback: 'report' } });
  const script = `process.stderr.write('boom\\n');process.exit(1);`;

  const env = await executeRun({ tier: 't', brief: BRIEF, cwd: repo, policy: 'review' }, cfg, {
    claude: makeScriptRuntime('w1', script),
  });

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
  const repo = makeRepo();
  const cfg = baseConfig({ t: { chain: ['w1'], fallback: 'report' } });
  const escaped = path.join(repo, 'main-tree-write.txt');
  const script =
    `require('node:fs').writeFileSync(${JSON.stringify(escaped)},'outside');` +
    `process.stdout.write('done\\n');process.exit(0);`;

  const env = await executeRun({ tier: 't', brief: BRIEF, cwd: repo, policy: 'review' }, cfg, {
    claude: makeScriptRuntime('w1', script),
  });

  assert.equal(env.status, 'completed', env.stopReason);
  assert.ok(!env.errors.some((e) => String(e.type) === 'isolation-escape'));
  assert.equal(env.changes.filesTouched.length, 0);
});
