import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-wt-deps-home-'));
process.env.DELEGATOR_HOME = home;
const { createWorktree, removeWorktree, extractPatch, diffHash } = await import('../dist/worktree.js');
const { copyNodeModules, depsPathspec } = await import('../dist/deps.js');

function git(cwd, ...args) { execFileSync('git', args, { cwd, stdio: 'pipe' }); }

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-wt-deps-repo-'));
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.excludesFile', path.join(dir, '.git', 'info', 'exclude'));
  fs.writeFileSync(path.join(dir, 'seed.txt'), 'seed\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'seed');
  return dir;
}

test('createWorktree leaves dependencies absent until copyNodeModules supplies an independent copy', async () => {
  const repo = makeRepo();
  const sentinel = path.join(repo, 'node_modules', 'pkg', 'index.js');
  fs.mkdirSync(path.dirname(sentinel), { recursive: true });
  fs.writeFileSync(sentinel, 'module.exports = 1;\n');

  const { dir, baseCommit } = createWorktree(repo, 'dlg_depscopy');
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(), baseCommit);
  assert.equal(fs.existsSync(path.join(dir, 'node_modules')), false);
  assert.deepEqual(await copyNodeModules(repo, dir), { copied: true, externalLinks: [] });
  assert.ok(fs.existsSync(path.join(dir, 'node_modules', 'pkg', 'index.js')), 'deps visible in worktree');
  assert.equal(fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink(), false);
  assert.deepEqual(depsPathspec(dir), [':(exclude)node_modules']);
  assert.equal(fs.existsSync(path.join(dir, 'deps-copied')), false);

  removeWorktree(repo, dir);
  assert.ok(fs.existsSync(sentinel), 'the real node_modules survives worktree removal');
  assert.ok(!fs.existsSync(dir), 'worktree dir is gone');
});

test('copyNodeModules resolves a relative repo path against the current directory', async () => {
  const repo = makeRepo();
  const sentinel = path.join(repo, 'node_modules', 'pkg', 'index.js');
  fs.mkdirSync(path.dirname(sentinel), { recursive: true });
  fs.writeFileSync(sentinel, 'module.exports = 1;\n');

  const prev = process.cwd();
  process.chdir(repo);
  try {
    const { dir } = createWorktree('.', 'dlg_relrepo');
    assert.deepEqual(await copyNodeModules('.', dir), { copied: true, externalLinks: [] });
    assert.ok(fs.existsSync(path.join(dir, 'node_modules', 'pkg', 'index.js')),
      'a relative repo must copy its installed dependencies');
    assert.equal(fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink(), false);
    removeWorktree('.', dir);
    assert.ok(fs.existsSync(sentinel), 'real node_modules survives');
  } finally {
    process.chdir(prev);
  }
});

test('absent root dependencies produce no copy or marker and nested dependencies are not copied', async () => {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'packages', 'ws', 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'packages', 'ws', 'node_modules', 'pkg', 'index.js'), 'nested\n');
  const { dir } = createWorktree(repo, 'dlg_absent');
  assert.deepEqual(await copyNodeModules(repo, dir), { copied: false, externalLinks: [] });
  assert.deepEqual(depsPathspec(dir), []);
  assert.equal(fs.existsSync(path.join(dir, 'packages', 'ws', 'node_modules')), false);
  removeWorktree(repo, dir);
});

test('tracked node_modules is left alone and dependency edits remain in the patch and diff hash', async () => {
  const repo = makeRepo();
  const dependency = path.join('node_modules', 'pkg', 'index.js');
  fs.mkdirSync(path.dirname(path.join(repo, dependency)), { recursive: true });
  fs.writeFileSync(path.join(repo, dependency), 'original\n');
  git(repo, 'add', '--', 'node_modules');
  git(repo, 'commit', '-q', '-m', 'track dependencies');
  const { dir } = createWorktree(repo, 'dlg_tracked');
  const before = diffHash(dir);
  fs.writeFileSync(path.join(dir, dependency), 'worker edit\n');
  assert.deepEqual(await copyNodeModules(repo, dir), { copied: false, externalLinks: [] });
  assert.deepEqual(depsPathspec(dir), []);
  assert.equal(fs.readFileSync(path.join(dir, dependency), 'utf8'), 'worker edit\n');
  assert.notEqual(diffHash(dir), before);
  const result = extractPatch(dir);
  assert.deepEqual(result.filesTouched, ['node_modules/pkg/index.js']);
  assert.match(result.patch, /worker edit/);
  removeWorktree(repo, dir);
});

test('copied dependencies stay out of patches and diff hashes even when unignored or staged by the worker', async () => {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'original\n');
  const { dir } = createWorktree(repo, 'dlg_excluded');
  const before = diffHash(dir);
  await copyNodeModules(repo, dir);
  assert.equal(diffHash(dir), before);
  fs.appendFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'worker edit\n');
  assert.equal(diffHash(dir), before);
  git(dir, 'add', '--', 'node_modules');
  fs.appendFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'unstaged edit\n');
  fs.writeFileSync(path.join(dir, 'node_modules', 'new.js'), 'untracked\n');
  assert.equal(diffHash(dir), before);
  assert.deepEqual(extractPatch(dir), { patch: '', diffStat: '', filesTouched: [] });
  fs.appendFileSync(path.join(dir, 'seed.txt'), 'source edit\n');
  assert.notEqual(diffHash(dir), before);
  const result = extractPatch(dir);
  assert.deepEqual(result.filesTouched, ['seed.txt']);
  assert.doesNotMatch(result.patch, /node_modules/);
  assert.match(result.diffStat, /^1 file changed, 1 insertion\(\+\)$/);
  removeWorktree(repo, dir);
});

test('a gitignored node_modules copy needs no exclusion and the source patch still extracts', async () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'ignore dependencies');
  fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'original\n');
  const { dir } = createWorktree(repo, 'dlg_ignored');
  const before = diffHash(dir);
  assert.deepEqual(await copyNodeModules(repo, dir), { copied: true, externalLinks: [] });
  assert.deepEqual(depsPathspec(dir), []);
  assert.equal(diffHash(dir), before);
  fs.appendFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'worker edit\n');
  fs.appendFileSync(path.join(dir, 'seed.txt'), 'source edit\n');
  assert.doesNotMatch(diffHash(dir), /^err:/);
  const result = extractPatch(dir);
  assert.deepEqual(result.filesTouched, ['seed.txt']);
  assert.doesNotMatch(result.patch, /node_modules/);
  removeWorktree(repo, dir);
});

test('parallel worktree add/remove leaves only the main tree registered', async () => {
  const repo = makeRepo();
  const created = await Promise.all(
    Array.from({ length: 4 }, (_, i) => Promise.resolve().then(() => createWorktree(repo, `dlg_parallel_${i}`))),
  );

  await Promise.all(created.map(({ dir }) => Promise.resolve().then(() => removeWorktree(repo, dir))));

  const list = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' });
  const worktrees = list
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.replace(/\\/g, '/'));
  // Assert the INVARIANT, not the path string: only the main worktree remains and every parallel one
  // was removed. Comparing against the repo path is unreliable across OSes — git canonicalizes its
  // output (macOS /var -> /private/var symlink; Windows 8.3 RUNNER~1 -> runneradmin) while os.tmpdir()
  // does not, so a string deep-equal fails on the CI runners even when the behavior is correct.
  assert.equal(worktrees.length, 1, `only the main worktree should remain, got: ${worktrees.join(', ')}`);
  assert.ok(!worktrees.some((w) => w.includes('dlg_parallel_')), 'no parallel worktree left registered');
  const adminDir = path.join(repo, '.git', 'worktrees');
  assert.equal(fs.existsSync(adminDir) ? fs.readdirSync(adminDir).length : 0, 0);
});
