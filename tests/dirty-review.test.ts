import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertSymlinkOmitted,
  makeBaseConfig,
  makeRepo,
  makeScriptRuntime,
  requireDefined,
  tryCreateSymlink,
} from './helpers/batch-b.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-dirty-home-'));
process.env.DELEGATOR_HOME = home;
const { createDirtySnapshot, removeDirtySnapshot } = await import('../src/worktree.ts');
const { executeRun } = await import('../src/runner.ts');
const { projectKey } = await import('../src/paths.ts');
const { placeholderValues } = await import('../src/runtimes/factory.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');
_assumeBinariesForTest(['claude']);

const DIRTY_SEED = {
  'tracked.txt': 'HEAD\n',
  'deleted.txt': 'delete me\n',
  '.env.test': 'test-secret\n',
  '.gitignore': '.env\nignored/\n',
};

test('dirty snapshots copy current tracked bytes and omit deleted, symlinked, and ignored files', () => {
  const repo = makeRepo('dlg-dirty-repo-', DIRTY_SEED, ['.env.test']);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'WORKING TREE\n');
  fs.rmSync(path.join(repo, 'deleted.txt'));
  fs.writeFileSync(path.join(repo, '.env'), 'ignored\n');
  fs.mkdirSync(path.join(repo, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'nested', '.gitignore'), 'ignored.txt\n');
  fs.writeFileSync(path.join(repo, 'nested', 'ignored.txt'), 'ignored\n');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'untracked\n');
  const outside = path.join(os.tmpdir(), 'dlg-dirty-outside.txt');
  fs.writeFileSync(outside, 'outside\n');
  const symlinkCreated = tryCreateSymlink(outside, path.join(repo, 'linked.txt'));

  const snapshot = createDirtySnapshot(repo, 'dlg_snapshot_default', { includeUntracked: false });
  assert.equal(fs.readFileSync(path.join(snapshot.dir, 'tracked.txt'), 'utf8'), 'WORKING TREE\n');
  assert.equal(fs.readFileSync(path.join(snapshot.dir, '.env.test'), 'utf8'), 'test-secret\n');
  assert.ok(!fs.existsSync(path.join(snapshot.dir, 'deleted.txt')));
  assert.ok(!fs.existsSync(path.join(snapshot.dir, '.env')));
  assert.ok(!fs.existsSync(path.join(snapshot.dir, 'nested', 'ignored.txt')));
  assert.ok(!fs.existsSync(path.join(snapshot.dir, 'untracked.txt')));
  assertSymlinkOmitted(snapshot.dir, symlinkCreated, 'linked.txt');
  removeDirtySnapshot(snapshot.dir);

  const withUntracked = createDirtySnapshot(repo, 'dlg_snapshot_untracked', { includeUntracked: true });
  assert.equal(fs.readFileSync(path.join(withUntracked.dir, 'untracked.txt'), 'utf8'), 'untracked\n');
  assert.ok(!fs.existsSync(path.join(withUntracked.dir, '.env')));
  assert.ok(!fs.existsSync(path.join(withUntracked.dir, 'nested', 'ignored.txt')));
  removeDirtySnapshot(withUntracked.dir);
});

test('dirty run reviews the snapshot, skips patch and verification, and cleans it up', async () => {
  const repo = makeRepo('dlg-dirty-repo-', DIRTY_SEED, ['.env.test']);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'DIRTY CONTENT\n');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'VISIBLE\n');
  const script = [
    `const fs=require('node:fs');`,
    `const out={tracked:fs.readFileSync('tracked.txt','utf8'),untracked:fs.existsSync('untracked.txt')};`,
    `process.stdout.write(JSON.stringify(out));`,
    `process.exit(0);`,
  ].join('');
  const env = await executeRun(
    {
      tier: 't',
      brief: 'Review the files',
      cwd: repo,
      policy: 'review',
      dirty: true,
      includeUntracked: true,
    },
    makeBaseConfig(),
    { claude: makeScriptRuntime('w1', script) },
  );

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
  const repo = makeRepo('dlg-dirty-repo-', DIRTY_SEED, ['.env.test']);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'WORKING TREE\n');
  const script = [
    `const fs=require('node:fs');`,
    `const value=fs.readFileSync('tracked.txt','utf8');`,
    `fs.writeFileSync('out.txt',value);`,
    `process.stdout.write(value);`,
    `process.exit(0);`,
  ].join('');
  const env = await executeRun({ tier: 't', brief: 'Read the file', cwd: repo, policy: 'review' }, makeBaseConfig(), {
    claude: makeScriptRuntime('w1', script),
  });
  assert.equal(env.status, 'completed', env.stopReason);
  assert.match(env.summary, /HEAD/);
  assert.ok(env.changes.patchFile);
});

test('dirty runtimes receive a filesystem-snapshot boundary prompt', () => {
  const values = placeholderValues('claude', {
    brief: 'Review files',
    worktree: 'C:/snapshot',
    dirty: true,
    budget: { wallClockMs: 1000 },
    resolved: {
      workerId: 'w1',
      providerId: 'anth',
      worker: { provider: 'anth', runtime: 'claude' },
      provider: { kind: 'anthropic', auth: 'subscription' },
    },
  });
  const boundary = requireDefined(values.worktreeBoundaryPrompt, 'worktreeBoundaryPrompt');
  assert.match(boundary, /plain FILESYSTEM SNAPSHOT/);
  assert.match(boundary, /NOT a git worktree/);
  assert.match(boundary, /Do not use git to decide what changed/);
});

test('dirty flags reject invalid repositories and flag combinations', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-not-git-'));
  await assert.rejects(
    executeRun({ tier: 't', brief: 'Review', cwd: dir, policy: 'review', dirty: true }, makeBaseConfig(), {
      claude: makeScriptRuntime('w1', 'process.exit(0)'),
    }),
    /--dirty requires a git repository/,
  );
  await assert.rejects(
    executeRun({ tier: 't', brief: 'Review', cwd: dir, policy: 'review', includeUntracked: true }, makeBaseConfig(), {
      claude: makeScriptRuntime('w1', 'process.exit(0)'),
    }),
    /--include-untracked requires --dirty/,
  );
});
