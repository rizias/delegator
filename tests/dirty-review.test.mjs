import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-dirty-home-'));
process.env.DELEGATOR_HOME = home;
const { createDirtySnapshot, removeDirtySnapshot } = await import('../dist/worktree.js');
const { executeRun } = await import('../dist/runner.js');
const { projectKey } = await import('../dist/paths.js');
const { placeholderValues } = await import('../dist/runtimes/factory.js');
const { _assumeBinariesForTest } = await import('../dist/registry.js');
_assumeBinariesForTest(['claude']);

function git(cwd, ...args) { execFileSync('git', args, { cwd, stdio: 'pipe' }); }

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-dirty-repo-'));
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'HEAD\n');
  fs.writeFileSync(path.join(dir, 'deleted.txt'), 'delete me\n');
  fs.writeFileSync(path.join(dir, '.env.test'), 'test-secret\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.env\nignored/\n');
  git(dir, 'add', '-A');
  git(dir, 'add', '-f', '.env.test');
  git(dir, 'commit', '-q', '-m', 'seed');
  return dir;
}

function baseConfig() {
  return {
    version: 1,
    defaults: {
      policy: 'review', budget: { wallClockMs: 30_000 },
      checkpointSeconds: 90, stallSeconds: 120, silenceKillSeconds: 300,
      keepRuns: 50, queueTimeoutSeconds: 5, queuePollSeconds: 1,
      autoApply: { maxFiles: 10, maxLines: 400 },
      retries: { rateLimit: 0, server: 0 }, breaker: { failures: 3, cooldownMs: 600_000 },
      keyCooldownMs: 900_000,
    },
    privacy: { sensitivePaths: [] },
    providers: { anth: { kind: 'anthropic', auth: 'subscription' } },
    workers: { w1: { provider: 'anth', model: 'm1', runtime: 'claude' } },
    tiers: { t: { chain: ['w1'], fallback: 'report' } },
  };
}

function runtime(script) {
  return {
    id: 'w1', binary: 'node',
    buildSpawn: (ctx) => ({ command: 'node', args: ['-e', script], env: {}, cwd: ctx.worktree, stdinData: ctx.brief }),
    parseLine: (line, stream) => ({ ts: Date.now(), stream, kind: 'output', raw: line }),
    finalSummary: (tail) => tail || 'summary',
    finalUsage: () => ({}),
  };
}

test('dirty snapshots copy current tracked bytes and omit deleted, symlinked, and ignored files', () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'WORKING TREE\n');
  fs.rmSync(path.join(repo, 'deleted.txt'));
  fs.writeFileSync(path.join(repo, '.env'), 'ignored\n');
  fs.mkdirSync(path.join(repo, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'nested', '.gitignore'), 'ignored.txt\n');
  fs.writeFileSync(path.join(repo, 'nested', 'ignored.txt'), 'ignored\n');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'untracked\n');
  const outside = path.join(os.tmpdir(), 'dlg-dirty-outside.txt');
  fs.writeFileSync(outside, 'outside\n');
  try { fs.symlinkSync(outside, path.join(repo, 'linked.txt')); } catch { return; }

  const snapshot = createDirtySnapshot(repo, 'dlg_snapshot_default', { includeUntracked: false });
  assert.equal(fs.readFileSync(path.join(snapshot.dir, 'tracked.txt'), 'utf8'), 'WORKING TREE\n');
  assert.equal(fs.readFileSync(path.join(snapshot.dir, '.env.test'), 'utf8'), 'test-secret\n');
  assert.ok(!fs.existsSync(path.join(snapshot.dir, 'deleted.txt')));
  assert.ok(!fs.existsSync(path.join(snapshot.dir, '.env')));
  assert.ok(!fs.existsSync(path.join(snapshot.dir, 'nested', 'ignored.txt')));
  assert.ok(!fs.existsSync(path.join(snapshot.dir, 'untracked.txt')));
  assert.ok(!fs.existsSync(path.join(snapshot.dir, 'linked.txt')));
  removeDirtySnapshot(snapshot.dir);

  const withUntracked = createDirtySnapshot(repo, 'dlg_snapshot_untracked', { includeUntracked: true });
  assert.equal(fs.readFileSync(path.join(withUntracked.dir, 'untracked.txt'), 'utf8'), 'untracked\n');
  assert.ok(!fs.existsSync(path.join(withUntracked.dir, '.env')));
  assert.ok(!fs.existsSync(path.join(withUntracked.dir, 'nested', 'ignored.txt')));
  removeDirtySnapshot(withUntracked.dir);
});

test('dirty run reviews the snapshot, skips patch and verification, and cleans it up', async () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'DIRTY CONTENT\n');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'VISIBLE\n');
  const script =
    `const fs=require('node:fs');` +
    `process.stdout.write(JSON.stringify({tracked:fs.readFileSync('tracked.txt','utf8'),untracked:fs.existsSync('untracked.txt')}));` +
    `process.exit(0);`;
  const env = await executeRun({
    tier: 't', brief: 'Review the files', cwd: repo, policy: 'review',
    dirty: true, includeUntracked: true,
  }, baseConfig(), { claude: runtime(script) });

  const runRoot = path.join(home, 'projects', projectKey(repo), env.runId);
  assert.equal(env.status, 'completed', env.stopReason);
  assert.match(env.summary, /DIRTY CONTENT/);
  assert.match(env.summary, /"untracked":true/);
  assert.equal(env.changes.patchFile, undefined);
  assert.equal(fs.existsSync(path.join(runRoot, 'patch.diff')), false);
  assert.equal(fs.existsSync(path.join(runRoot, 'worktree')), false);
  assert.equal(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8'), 'DIRTY CONTENT\n');
});

test('clean run still uses a HEAD worktree', async () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'WORKING TREE\n');
  const script = `const fs=require('node:fs');const value=fs.readFileSync('tracked.txt','utf8');fs.writeFileSync('out.txt',value);process.stdout.write(value);process.exit(0);`;
  const env = await executeRun({ tier: 't', brief: 'Read the file', cwd: repo, policy: 'review' }, baseConfig(), {
    claude: runtime(script),
  });
  assert.equal(env.status, 'completed', env.stopReason);
  assert.match(env.summary, /HEAD/);
  assert.ok(env.changes.patchFile);
});

test('dirty runtimes receive a filesystem-snapshot boundary prompt', () => {
  const values = placeholderValues('claude', {
    brief: 'Review files', worktree: 'C:/snapshot', dirty: true,
    budget: { wallClockMs: 1000 }, resolved: {
      workerId: 'w1', providerId: 'anth', worker: { provider: 'anth', runtime: 'claude' },
      provider: { kind: 'anthropic', auth: 'subscription' },
    },
  });
  assert.match(values.worktreeBoundaryPrompt, /plain FILESYSTEM SNAPSHOT/);
  assert.match(values.worktreeBoundaryPrompt, /NOT a git worktree/);
  assert.match(values.worktreeBoundaryPrompt, /Do not use git to decide what changed/);
});

test('dirty flags reject invalid repositories and flag combinations', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-not-git-'));
  await assert.rejects(
    executeRun({ tier: 't', brief: 'Review', cwd: dir, policy: 'review', dirty: true }, baseConfig(), { claude: runtime('process.exit(0)') }),
    /--dirty requires a git repository/,
  );
  await assert.rejects(
    executeRun({ tier: 't', brief: 'Review', cwd: dir, policy: 'review', includeUntracked: true }, baseConfig(), { claude: runtime('process.exit(0)') }),
    /--include-untracked requires --dirty/,
  );
});
