import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { countDirEntries, dirSymlinkType } from './helpers/batch-c.ts';
import { canCreateFileSymlink } from './helpers/cli.ts';
import { makeTempGitRepo } from './helpers/git.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-wt-scrub-home-'));
process.env.DELEGATOR_HOME = home;
const { createWorktree, removeWorktree } = await import('../src/worktree.ts');

const adminEntries = (repo: string): number => countDirEntries(path.join(repo, '.git', 'worktrees'));

test('removeWorktree never follows a nested directory junction into the real repo (pnpm workspace link)', () => {
  const repo = makeTempGitRepo('dlg-wt-scrub-repo-');
  const realSrc = path.join(repo, 'packages', 'ui');
  fs.mkdirSync(realSrc, { recursive: true });
  const sentinel = path.join(realSrc, 'tokens.css');
  fs.writeFileSync(sentinel, 'body{}\n');

  const { dir } = createWorktree(repo, 'dlg_scrub');

  const nm = path.join(dir, 'node_modules');
  fs.rmSync(nm, { recursive: true, force: true });
  fs.mkdirSync(path.join(nm, '@x'), { recursive: true });
  fs.symlinkSync(realSrc, path.join(nm, '@x', 'ui'), dirSymlinkType());

  removeWorktree(repo, dir);

  assert.ok(fs.existsSync(sentinel), 'real repo source MUST survive worktree teardown');
  assert.ok(!fs.existsSync(dir), 'worktree dir is gone');
  assert.equal(adminEntries(repo), 0, 'git worktree admin entry is pruned');
});

test.skipIf(!canCreateFileSymlink())(
  'removeWorktree never follows a FILE symlink pointing outside the worktree',
  () => {
    const repo = makeTempGitRepo('dlg-wt-scrub-repo-');
    const realFile = path.join(repo, 'packages', 'ui', 'tokens.css');
    fs.mkdirSync(path.dirname(realFile), { recursive: true });
    fs.writeFileSync(realFile, 'body{}\n');

    const { dir } = createWorktree(repo, 'dlg_filelink');
    const link = path.join(dir, 'evil-link.css');
    fs.symlinkSync(realFile, link, 'file');

    removeWorktree(repo, dir);

    assert.ok(fs.existsSync(realFile), 'the real file a worktree symlink pointed at MUST survive teardown');
    assert.ok(!fs.existsSync(dir), 'worktree dir is gone');
  },
);

test('removeWorktree refuses a path that is not a delegator worktree', () => {
  const repo = makeTempGitRepo('dlg-wt-scrub-repo-');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-not-a-worktree-'));
  const sentinel = path.join(outside, 'keep.txt');
  fs.writeFileSync(sentinel, 'keep\n');

  assert.throws(() => removeWorktree(repo, outside), /not a delegator worktree/);
  assert.ok(fs.existsSync(sentinel), 'a non-worktree path is left completely untouched');

  fs.rmSync(outside, { recursive: true, force: true });
});
