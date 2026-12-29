import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { defaultWorkspace as workspace } from '../src/default-ports.ts';
import { depsPathspec } from '../src/deps.ts';
import { pristineDir } from '../src/paths.ts';
import { cloneTemplateGitRepo, gitExec, makeTempDir } from './helpers/git.ts';
import { countDirEntries, dirSymlinkType } from './helpers/batch-c.ts';
import { canCreateFileSymlink } from './helpers/cli.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-worktrees-');
const dependency = 'node_modules/pkg/index.js';

function checkout() {
  const repo = cloneTemplateGitRepo();
  fs.appendFileSync(path.join(repo, '.git/config'), '\n[core]\n\texcludesFile = .git/info/exclude\n');
  const { dir, baseCommit } = workspace.createWorktree(repo, 'dlg_checkout');
  const provision = () => workspace.provisionDeps({ repo, worktree: dir, mode: 'copy', copyConcurrency: 2 });
  const remove = () => workspace.removeWorktree(repo, dir);
  return { repo, dir, baseCommit, provision, remove };
}

function put(root: string, file: string, text: string) {
  const dest = path.join(root, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, text);
  return dest;
}

test('classifyRepo distinguishes none, unborn, bare, normal, linked and invalid worktrees', () => {
  const plain = makeTempDir('dlg-plain-');
  expect(workspace.classifyRepo(plain)).toBe('none');
  gitExec(plain, 'init', '-q');
  expect(workspace.classifyRepo(plain)).toBe('unborn');
  const bare = makeTempDir('dlg-bare-');
  gitExec(bare, 'init', '--bare', '-q');
  expect(workspace.classifyRepo(bare)).toBe('bare');
  const { repo, dir, remove } = checkout();
  expect(workspace.classifyRepo(repo)).toBe('git');
  expect(workspace.classifyRepo(dir)).toBe('linked');
  expect(workspace.classifyRepo(path.join(repo, '.git'))).toBe('error');
  remove();
});

test('dependencies are provisioned independently and workspace links point inside the checkout', async () => {
  const { repo, dir, baseCommit, provision, remove } = checkout();
  const original = put(repo, dependency, 'original');
  put(repo, 'packages/ui/source', 'source');
  put(dir, 'packages/ui/source', 'checkout');
  fs.symlinkSync(path.join(repo, 'packages/ui'), path.join(repo, 'node_modules/ui'), dirSymlinkType());
  expect(workspace.currentCommit(dir)).toBe(baseCommit);
  expect(fs.existsSync(path.join(dir, 'node_modules'))).toBe(false);
  expect(await provision()).toMatchObject({ kind: 'copied', externalLinks: [] });
  expect(fs.readFileSync(path.join(dir, 'node_modules/ui/source'), 'utf8')).toBe('checkout');
  expect(fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink()).toBe(false);
  expect(depsPathspec(dir)).toEqual([':(exclude)node_modules']);
  expect(fs.existsSync(path.join(dir, 'deps-copied'))).toBe(false);
  remove();
  expect(fs.existsSync(dir)).toBe(false);
  expect(fs.readFileSync(original, 'utf8')).toBe('original');
});

test('a dependency tracked by the index stays editable and appears in the patch and hash', async () => {
  const { repo, dir, provision, remove } = checkout();
  put(repo, dependency, 'upstream');
  const file = put(dir, dependency, 'original\n');
  const base = workspace.captureTree(dir);
  const before = workspace.diffHash(dir, base);
  fs.writeFileSync(file, 'worker edit\n');
  expect(await provision()).toEqual({ kind: 'absent' });
  expect(depsPathspec(dir)).toEqual([]);
  expect(workspace.diffHash(dir, base)).not.toBe(before);
  const result = workspace.extractPatch(dir, base);
  expect(result.filesTouched).toEqual([dependency]);
  expect(result.patch).toContain('+worker edit');
  remove();
});

test('staged, unstaged and untracked copies are excluded from both the patch and hash', async () => {
  const { repo, dir, provision, remove } = checkout();
  put(repo, dependency, 'original\n');
  const before = workspace.diffHash(dir);
  expect(await provision()).toMatchObject({ kind: 'copied' });
  put(dir, dependency, 'staged\n');
  gitExec(dir, 'add', '--', 'node_modules');
  put(dir, dependency, 'unstaged\n');
  put(dir, 'node_modules/new.js', 'untracked\n');
  expect(workspace.diffHash(dir)).toBe(before);
  expect(workspace.extractPatch(dir)).toEqual({ patch: '', diffStat: '', filesTouched: [] });
  fs.appendFileSync(path.join(dir, 'seed.txt'), 'source edit\n');
  expect(workspace.diffHash(dir)).not.toBe(before);
  expect(workspace.extractPatch(dir).filesTouched).toEqual(['seed.txt']);
  remove();
});

test('gitignored dependencies need no additional pathspec', async () => {
  const { repo, dir, provision, remove } = checkout();
  put(repo, dependency, 'original\n');
  put(dir, '.gitignore', 'node_modules\n');
  const base = workspace.captureTree(dir);
  const before = workspace.diffHash(dir, base);
  expect(await provision()).toMatchObject({ kind: 'copied' });
  expect(depsPathspec(dir)).toEqual([]);
  put(dir, dependency, 'ignored edit\n');
  expect(workspace.diffHash(dir, base)).toBe(before);
  fs.appendFileSync(path.join(dir, 'seed.txt'), 'source edit\n');
  expect(workspace.extractPatch(dir, base).filesTouched).toEqual(['seed.txt']);
  remove();
});

test('dirty snapshots include tracked ignored files and optionally untracked nonignored files', () => {
  const repo = cloneTemplateGitRepo();
  put(repo, '.gitignore', 'seed.txt\nignored.txt\n');
  put(repo, 'seed.txt', 'modified');
  put(repo, 'ignored.txt', 'ignored');
  put(repo, 'extra.txt', 'extra');
  const tracked = workspace.createDirtySnapshot(repo, 'dlg_tracked');
  expect(fs.readdirSync(tracked.dir)).toEqual(['seed.txt']);
  expect(fs.readFileSync(path.join(tracked.dir, 'seed.txt'), 'utf8')).toBe('modified');
  const all = workspace.createDirtySnapshot(repo, 'dlg_all', { includeUntracked: true });
  expect(fs.readdirSync(all.dir).sort()).toEqual(['.gitignore', 'extra.txt', 'seed.txt']);
  workspace.removeDirtySnapshot(repo, tracked.dir);
  workspace.removeDirtySnapshot(repo, all.dir);
});

test('no-git patches round-trip CRLF, spaces, quotes, backslashes, additions, deletions and no final newline', () => {
  const repo = makeTempDir('dlg-no-git-');
  const name = "folder with spaces/it's here.txt";
  const before = 'first\r\n-- keep C:\\Users\\x\r\n';
  const after = 'first\r\nraw.replace("\\\\", "/")';
  const file = put(repo, name, before);
  const deleted = put(repo, 'delete.txt', 'remove\n');
  const { dir, baseCommit } = workspace.createWorkspace(repo, 'dlg_plain');
  expect(baseCommit).toBe('no-git');
  const pristine = pristineDir(repo, 'dlg_plain');
  put(dir, name, after);
  put(dir, 'add.txt', 'added\n');
  fs.unlinkSync(path.join(dir, 'delete.txt'));
  const { patch, filesTouched, diffStat } = workspace.extractWorkspacePatch(pristine, dir);
  expect(filesTouched.sort()).toEqual(['add.txt', 'delete.txt', name]);
  expect(diffStat).toBeTruthy();
  expect(patch).not.toMatch(/[ab]\/(?:pristine|workspace)\//);
  expect(patch).toContain('\\ No newline at end of file');
  const patchFile = put(path.dirname(dir), 'change.patch', patch);
  workspace.applyWorkspacePatch(repo, patchFile);
  expect(fs.readFileSync(file, 'utf8')).toBe(after);
  expect(fs.readFileSync(path.join(repo, 'add.txt'), 'utf8')).toBe('added\n');
  expect(fs.existsSync(deleted)).toBe(false);
  workspace.reverseApplyWorkspacePatch(repo, patchFile);
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
  expect(fs.readFileSync(deleted, 'utf8')).toBe('remove\n');
  expect(fs.existsSync(path.join(repo, 'add.txt'))).toBe(false);
  workspace.removeWorkspace(pristine, dir);
});

test('apply and reverse preserve the original staged blob and restore a clean working tree', () => {
  const { repo, dir, remove } = checkout();
  put(repo, 'mine.txt', 'mine\n');
  gitExec(repo, 'add', 'mine.txt');
  const index = gitExec(repo, 'write-tree');
  put(dir, 'worker.txt', 'theirs\n');
  const file = put(path.dirname(dir), 'worker.patch', workspace.extractPatch(dir).patch);
  workspace.applyPatch(repo, file);
  expect(fs.readFileSync(path.join(repo, 'worker.txt'), 'utf8').trim()).toBe('theirs');
  expect(gitExec(repo, 'write-tree')).toBe(index);
  workspace.reverseApplyPatch(repo, file);
  expect(gitExec(repo, 'write-tree')).toBe(index);
  expect(gitExec(repo, 'status', '--porcelain').trim()).toBe('A  mine.txt');
  gitExec(repo, 'restore', '--staged', 'mine.txt');
  fs.unlinkSync(path.join(repo, 'mine.txt'));
  expect(gitExec(repo, 'status', '--porcelain')).toBe('');
  remove();
});

test('scrubbing a nested junction preserves the original and prunes the worktree registration', () => {
  const { repo, dir, remove } = checkout();
  const target = put(repo, 'packages/ui/tokens.css', 'body{}');
  const parent = path.join(dir, 'node_modules/@x');
  fs.mkdirSync(parent, { recursive: true });
  fs.symlinkSync(path.dirname(target), path.join(parent, 'ui'), dirSymlinkType());
  remove();
  expect(fs.existsSync(target)).toBe(true);
  expect(fs.existsSync(dir)).toBe(false);
  expect(countDirEntries(path.join(repo, '.git/worktrees'))).toBe(0);
});

test.skipIf(!canCreateFileSymlink())('scrubbing a file symlink leaves its external target intact', () => {
  const { repo, dir, remove } = checkout();
  const target = put(repo, 'original.css', 'body{}');
  fs.symlinkSync(target, path.join(dir, 'link.css'), 'file');
  remove();
  expect(fs.readFileSync(target, 'utf8')).toBe('body{}');
  expect(fs.existsSync(dir)).toBe(false);
});
