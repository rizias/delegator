import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-deps-copy-home-'));
const { copyNodeModules, depsPathspec } = await import('../dist/deps.js');
const { createWorktree, removeWorktree } = await import('../dist/worktree.js');
const { executeRun } = await import('../dist/runner.js');
const { worktreeDir } = await import('../dist/paths.js');
const { _assumeBinariesForTest } = await import('../dist/registry.js');
_assumeBinariesForTest(['node']);

function git(cwd, ...args) { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }); }

function write(file, content = "module.exports = 'ok';\n") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-deps-copy-repo-'));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.excludesFile', path.join(repo, '.git', 'info', 'exclude'));
  write(path.join(repo, 'seed.txt'), 'seed\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'seed');
  return repo;
}

function fixture(t) {
  const repo = makeRepo();
  const source = path.join(repo, 'node_modules', 'pkg', 'index.js');
  write(source);
  const { dir } = createWorktree(repo, 'dlg_copy');
  t.after(() => removeWorktree(repo, dir));
  return { repo, source, dir, dest: path.join(dir, 'node_modules'), file: path.join(dir, 'node_modules', 'pkg', 'index.js') };
}

function directoryLink(target, link) {
  fs.symlinkSync(process.platform === 'win32' ? target : path.relative(path.dirname(link), target),
    link, process.platform === 'win32' ? 'junction' : 'dir');
}

test('dependency copy creates a real directory and copies package contents and file mode', async (t) => {
  const { repo, source, dir, dest, file } = fixture(t);
  fs.chmodSync(source, 0o755);
  assert.deepEqual(await copyNodeModules(repo, dir), { copied: true, externalLinks: [] });
  const stat = fs.lstatSync(dest);
  assert.equal(stat.isSymbolicLink(), false);
  assert.equal(stat.isDirectory(), true);
  assert.equal(fs.readFileSync(file, 'utf8'), fs.readFileSync(source, 'utf8'));
  assert.equal(fs.statSync(file).mode & 0o777, fs.statSync(source).mode & 0o777);
});

test('removing all copied node_modules leaves the project package intact', async (t) => {
  const { repo, source, dir, dest } = fixture(t);
  await copyNodeModules(repo, dir);
  fs.rmSync(dest, { recursive: true });
  assert.equal(fs.existsSync(dest), false);
  assert.equal(fs.readFileSync(source, 'utf8'), "module.exports = 'ok';\n");
});

test('appending to a copied package does not change the project package', async (t) => {
  const { repo, source, dir, file } = fixture(t);
  await copyNodeModules(repo, dir);
  fs.appendFileSync(file, 'worker mutation\n');
  assert.match(fs.readFileSync(file, 'utf8'), /worker mutation/);
  assert.equal(fs.readFileSync(source, 'utf8'), "module.exports = 'ok';\n");
});

test('internal dependency links resolve in the copy after the original target is deleted', async (t) => {
  const { repo, dir, dest } = fixture(t);
  const target = path.join(repo, 'node_modules', '.store', 'a');
  write(path.join(target, 'index.js'));
  directoryLink(target, path.join(repo, 'node_modules', 'a'));
  await copyNodeModules(repo, dir);
  const copiedLink = path.join(dest, 'a');
  assert.equal(fs.lstatSync(copiedLink).isSymbolicLink(), true);
  assert.equal(fs.realpathSync(copiedLink), fs.realpathSync(path.join(dest, '.store', 'a')));
  if (process.platform !== 'win32') assert.equal(fs.readlinkSync(copiedLink), path.join('.store', 'a'));
  fs.rmSync(target, { recursive: true });
  assert.equal(fs.readFileSync(path.join(copiedLink, 'index.js'), 'utf8'), "module.exports = 'ok';\n");
});

test('repository dependency links resolve to committed workspace sources inside the worktree', async (t) => {
  const repo = makeRepo();
  const workspace = path.join(repo, 'packages', 'ws');
  write(path.join(workspace, 'index.js'));
  git(repo, 'add', '--', 'packages');
  git(repo, 'commit', '-q', '-m', 'workspace source');
  write(path.join(workspace, 'node_modules', 'nested', 'index.js'));
  fs.mkdirSync(path.join(repo, 'node_modules'));
  directoryLink(workspace, path.join(repo, 'node_modules', 'ws'));
  const { dir } = createWorktree(repo, 'dlg_workspace_link');
  t.after(() => removeWorktree(repo, dir));
  assert.deepEqual(await copyNodeModules(repo, dir), { copied: true, externalLinks: [] });
  const copiedLink = path.join(dir, 'node_modules', 'ws');
  assert.equal(fs.realpathSync(copiedLink), fs.realpathSync(path.join(dir, 'packages', 'ws')));
  assert.equal(fs.existsSync(path.join(copiedLink, 'node_modules')), false);
  if (process.platform !== 'win32') assert.equal(fs.readlinkSync(copiedLink), path.join('..', 'packages', 'ws'));
  fs.appendFileSync(path.join(copiedLink, 'index.js'), 'worker mutation\n');
  assert.equal(fs.readFileSync(path.join(workspace, 'index.js'), 'utf8'), "module.exports = 'ok';\n");
});

test('external dependency directory links keep their original link text and are reported', async (t) => {
  const { repo, dir, dest } = fixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-deps-outside-'));
  write(path.join(outside, 'index.js'));
  const sourceLink = path.join(repo, 'node_modules', 'external');
  fs.symlinkSync(outside, sourceLink, process.platform === 'win32' ? 'junction' : 'dir');
  const result = await copyNodeModules(repo, dir);
  assert.deepEqual(result, { copied: true, externalLinks: ['external -> ' + outside] });
  const copiedLink = path.join(dest, 'external');
  assert.equal(fs.readlinkSync(copiedLink), fs.readlinkSync(sourceLink));
  assert.equal(fs.realpathSync(copiedLink), fs.realpathSync(outside));
  removeWorktree(repo, dir);
  assert.equal(fs.readFileSync(path.join(outside, 'index.js'), 'utf8'), "module.exports = 'ok';\n");
});

test('a linked source node_modules is materialized and its internal links target the copy', async (t) => {
  const repo = makeRepo();
  const realRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-deps-real-root-'));
  write(path.join(realRoot, '.store', 'a', 'index.js'));
  directoryLink(path.join(realRoot, '.store', 'a'), path.join(realRoot, 'a'));
  directoryLink(realRoot, path.join(repo, 'node_modules'));
  const { dir } = createWorktree(repo, 'dlg_root_link');
  t.after(() => removeWorktree(repo, dir));
  assert.deepEqual(await copyNodeModules(repo, dir), { copied: true, externalLinks: [] });
  const dest = path.join(dir, 'node_modules');
  assert.equal(fs.lstatSync(dest).isSymbolicLink(), false);
  assert.equal(fs.realpathSync(path.join(dest, 'a')), fs.realpathSync(path.join(dest, '.store', 'a')));
  assert.equal(fs.readFileSync(path.join(dest, 'a', 'index.js'), 'utf8'), "module.exports = 'ok';\n");
});

test('copy rejects a worktree with a nonexistent parent without writing a marker', async () => {
  const repo = makeRepo();
  const source = path.join(repo, 'node_modules', 'pkg', 'index.js');
  write(source);
  const missing = path.join(repo, 'missing', 'worktree');
  await assert.rejects(copyNodeModules(repo, missing), { code: 'ENOENT' });
  assert.deepEqual(depsPathspec(missing), []);
  assert.equal(fs.readFileSync(source, 'utf8'), "module.exports = 'ok';\n");
});

const script = [
  "const fs = require('node:fs')",
  "const value = require('./node_modules/pkg/index.js')",
  "if (value !== 'ok') throw new Error('dependency unavailable')",
  "fs.appendFileSync('./node_modules/pkg/index.js', 'worker mutation\\n')",
  "fs.appendFileSync('./seed.txt', 'worker edit\\n')",
  "process.stdout.write(JSON.stringify({ type: 'text', data: value }) + '\\n')",
].join(';');

function config() {
  return {
    version: 1,
    defaults: {
      policy: 'review', budget: { wallClockMs: 60_000 },
      checkpointSeconds: 90, stallSeconds: 120, silenceKillSeconds: 300,
      keepRuns: 50, queueTimeoutSeconds: 5, queuePollSeconds: 1,
      autoApply: { maxFiles: 10, maxLines: 400 }, retries: { rateLimit: 0, server: 0 },
      breaker: { failures: 3, cooldownMs: 600_000 }, keyCooldownMs: 900_000,
    },
    privacy: { sensitivePaths: [] },
    runtimes: {
      'deps-sim': {
        mode: 'command', command: 'node', args: ['-e', script],
        prompt: { mode: 'stdin' }, parser: 'builtin:grok-streaming-json-events',
      },
    },
    providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'deps-sim' } },
    tiers: {},
  };
}

test('executeRun loads copied deps, excludes them from its patch, preserves the project, and reports external links', async () => {
  const repo = makeRepo();
  const source = path.join(repo, 'node_modules', 'pkg', 'index.js');
  write(source);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-deps-run-outside-'));
  write(path.join(outside, 'index.js'));
  fs.symlinkSync(outside, path.join(repo, 'node_modules', 'external'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(fs.existsSync(path.join(repo, '.gitignore')), false);
  const env = await executeRun({ workerId: 'simmer', brief: 'use dependencies', cwd: repo, policy: 'review' }, config());
  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(env.summary, 'ok');
  assert.deepEqual(env.changes.filesTouched, ['seed.txt']);
  assert.ok(env.changes.patchFile);
  const patch = fs.readFileSync(env.changes.patchFile, 'utf8');
  assert.match(patch, /worker edit/);
  assert.doesNotMatch(patch, /node_modules/);
  assert.equal(fs.readFileSync(source, 'utf8'), "module.exports = 'ok';\n");
  assert.equal(fs.readFileSync(path.join(outside, 'index.js'), 'utf8'), "module.exports = 'ok';\n");
  assert.equal(fs.existsSync(worktreeDir(repo, env.runId)), false);
  const warning = 'dependency link points outside the repository: external -> ' + outside;
  assert.deepEqual(env.errors, [{ type: 'internal', message: warning }]);
  const events = fs.readFileSync(env.logsPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const warningIndex = events.findIndex((e) => e.stream === 'system' && e.kind === 'output' && e.raw === warning);
  assert.ok(warningIndex >= 0);
  assert.ok(warningIndex < events.findIndex((e) => e.raw.startsWith('spawn: ')));
});

test('executeRun rejects a dependency copy I/O failure and removes the partial worktree before spawn', async (t) => {
  const repo = makeRepo();
  const source = path.join(repo, 'node_modules', 'pkg', 'index.js');
  write(source);
  const original = fs.promises.copyFile;
  let partialDirectory;
  t.mock.method(fs.promises, 'copyFile', async (from, to, ...args) => {
    if (from === source) {
      partialDirectory = path.dirname(to);
      assert.equal(fs.statSync(partialDirectory).isDirectory(), true);
      throw new Error('injected dependency read failure');
    }
    return original(from, to, ...args);
  });
  const env = await executeRun({ workerId: 'simmer', brief: 'use dependencies', cwd: repo, policy: 'review' }, config());
  assert.ok(partialDirectory);
  assert.equal(env.status, 'rejected');
  assert.equal(env.stopReason, 'dependency copy failed: injected dependency read failure');
  assert.deepEqual(env.errors, [{ type: 'internal', message: 'dependency copy failed', detail: 'Error: injected dependency read failure' }]);
  assert.equal(fs.existsSync(worktreeDir(repo, env.runId)), false);
  assert.equal(fs.existsSync(partialDirectory), false);
  assert.deepEqual(depsPathspec(worktreeDir(repo, env.runId)), []);
  assert.equal(git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length, 1);
  assert.equal(fs.readFileSync(source, 'utf8'), "module.exports = 'ok';\n");
  assert.deepEqual(env.changes.filesTouched, []);
  assert.equal(env.changes.patchFile, undefined);
  if (fs.existsSync(env.logsPath)) assert.doesNotMatch(fs.readFileSync(env.logsPath, 'utf8'), /spawn: /);
});
