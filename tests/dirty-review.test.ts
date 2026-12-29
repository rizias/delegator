import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeBaseConfig, requireDefined } from './helpers/batch-b.ts';
import { integration, plainRuntime, codexTurn } from './helpers/integration.ts';
import { executeRun } from '../src/runner.ts';
import { reapWorktrees, readMeta, currentProjectKey } from '../src/runstore.ts';
import { removeReclaimingTrash } from '../src/worktree.ts';
import { placeholderValues } from '../src/runtimes/factory.ts';

const DIRTY_SEED = {
  'tracked.txt': 'HEAD\n',
  'deleted.txt': 'delete me\n',
  '.env.test': 'test-secret\n',
  '.gitignore': '.env\nignored/\n',
};

test('dirty snapshots copy current tracked bytes and omit deleted, symlinked, and ignored files', () => {
  const { cwd, workspace } = integration({ seed: DIRTY_SEED });
  workspace.writeFile(cwd, 'tracked.txt', 'WORKING TREE\n');
  workspace.deleteFile(cwd, 'deleted.txt');
  workspace.writeFile(cwd, '.env', 'ignored');
  workspace.writeFile(cwd, 'nested/.gitignore', 'ignored.txt\n');
  workspace.writeFile(cwd, 'nested/ignored.txt', 'ignored');
  workspace.writeFile(cwd, 'untracked.txt', 'untracked\n');
  workspace.symlink(cwd, 'linked.txt', '../outside.txt');
  const snapshot = workspace.createDirtySnapshot(cwd, 'tracked', { includeUntracked: false });
  const files = workspace.files(snapshot.dir);
  assert.equal(files.get('tracked.txt'), 'WORKING TREE\n');
  assert.equal(files.get('.env.test'), 'test-secret\n');
  assert.deepEqual([...files.keys()].sort(), ['.env.test', '.gitignore', 'tracked.txt']);
  workspace.removeDirtySnapshot(cwd, snapshot.dir);

  const full = workspace.createDirtySnapshot(cwd, 'all', { includeUntracked: true });
  const visible = workspace.files(full.dir);
  assert.equal(visible.get('untracked.txt'), 'untracked\n');
  assert.equal(visible.has('.env'), false);
  assert.equal(visible.has('nested/ignored.txt'), false);
  assert.equal(visible.has('linked.txt'), false);
  workspace.removeDirtySnapshot(cwd, full.dir);
});

test('dirty run reviews the snapshot, skips patch and verification, and cleans it up', async () => {
  const { cwd, workspace, request, ports } = integration({
    seed: DIRTY_SEED,
    realDirs: true,
    worker: ({ cwd: dir }, wt) => {
      const files = wt.files(dir);
      wt.writeFile(dir, 'tracked.txt', 'worker mutation');
      const line = JSON.stringify({ tracked: files.get('tracked.txt'), untracked: files.has('untracked.txt') });
      return [{ type: 'stdout', line }];
    },
  });
  workspace.writeFile(cwd, 'tracked.txt', 'DIRTY CONTENT\n');
  workspace.writeFile(cwd, 'untracked.txt', 'VISIBLE\n');
  const env = await executeRun(
    { ...request, tier: 't', brief: 'Review the files', dirty: true, includeUntracked: true },
    makeBaseConfig(),
    { claude: plainRuntime('claude') },
  );
  const runRoot = path.dirname(env.logsPath);
  assert.equal(env.status, 'completed', env.stopReason);
  assert.match(env.summary, /DIRTY CONTENT/);
  assert.match(env.summary, /"untracked":true/);
  assert.equal(env.changes.patchFile, undefined);
  assert.equal(env.changes.applied, false);
  assert.equal(fs.existsSync(path.join(runRoot, 'patch.diff')), false);
  assert.equal(fs.existsSync(path.join(runRoot, 'worktree')), false);
  assert.equal(workspace.files(cwd).get('tracked.txt'), 'DIRTY CONTENT\n');
  assert.equal(workspace.applyPatch.mock.calls.length, 0);
  assert.equal(env.verification.test.status, 'skipped');
  assert.deepEqual(ports.unexpectedCalls, []);
});

test('a session temporarily protects a dirty snapshot until its continuation TTL expires', async () => {
  const { clock, ports, request, workspace } = integration({
    home: process.env.DELEGATOR_HOME,
    seed: DIRTY_SEED,
    realDirs: true,
    worker: () => codexTurn('dirty', 'review'),
  });
  const cfg = makeBaseConfig();
  cfg.defaults.continue.keepWorktreeMs = 100;
  const env = await executeRun({ ...request, tier: 't', brief: 'review', dirty: true }, cfg);
  const dir = readMeta(env.runId, ports).worktree;
  const gcPorts = {
    ...ports,
    projectKey: currentProjectKey(ports),
    workspace: { ...workspace, removeReclaimingTrash: (trash: string) => removeReclaimingTrash(trash) },
  };
  assert.ok(fs.existsSync(dir));
  await clock.advanceByAsync(99);
  assert.equal(reapWorktrees(cfg, gcPorts).dropped, 0);
  assert.ok(fs.existsSync(dir));
  await clock.advanceByAsync(1);
  assert.equal(reapWorktrees(cfg, gcPorts).dropped, 1);
  assert.equal(fs.existsSync(dir), false);
});

test('clean run still uses a HEAD worktree', async () => {
  const { cwd, workspace, request } = integration({
    seed: DIRTY_SEED,
    worker: ({ cwd: dir }, wt) => {
      const line = wt.files(dir).get('tracked.txt')!;
      wt.writeFile(dir, 'out.txt', line);
      return [{ type: 'stdout', line }];
    },
  });
  workspace.writeFile(cwd, 'tracked.txt', 'WORKING TREE\n');
  const env = await executeRun({ ...request, tier: 't', brief: 'Read the file' }, makeBaseConfig(), {
    claude: plainRuntime('claude'),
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
  const { request } = integration({ classify: 'none' });
  const run = (opts: { dirty?: boolean; includeUntracked?: boolean }) =>
    executeRun(
      {
        ...request,
        ...opts,
        tier: 't',
        brief: 'Review',
      },
      makeBaseConfig(),
      { claude: plainRuntime('claude') },
    );
  await assert.rejects(run({ dirty: true }), /--dirty requires a git repository/);
  await assert.rejects(run({ includeUntracked: true }), /--include-untracked requires --dirty/);
});
