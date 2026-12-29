import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { DelegatorConfig, WorkerEvent } from '../src/types.ts';
import {
  assertFileDoesNotMatchIfExists,
  assertIfPosix,
  createDirectoryLink,
  createExternalDirLink,
  makeDefaultConfig,
  makeFailingCopyFile,
  mustExist,
} from './helpers/batch-a.ts';
import { gitExec } from './helpers/git.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-deps-copy-home-'));
const { copyNodeModules, depsPathspec } = await import('../src/deps.ts');
const { createWorktree, removeWorktree } = await import('../src/worktree.ts');
const { executeRun } = await import('../src/runner.ts');
const { worktreeDir } = await import('../src/paths.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');
_assumeBinariesForTest(['node']);

const worktreesToClean: Array<{ repo: string; dir: string }> = [];

afterEach(() => {
  vi.restoreAllMocks();
  const pending = worktreesToClean.splice(0);
  pending.forEach(({ repo, dir }) => removeWorktree(repo, dir));
});

function write(file: string, content = "module.exports = 'ok';\n"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function makeRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-deps-copy-repo-'));
  gitExec(repo, 'init', '-q');
  gitExec(repo, 'config', 'user.email', 'test@example.com');
  gitExec(repo, 'config', 'user.name', 'test');
  gitExec(repo, 'config', 'commit.gpgsign', 'false');
  gitExec(repo, 'config', 'core.excludesFile', path.join(repo, '.git', 'info', 'exclude'));
  write(path.join(repo, 'seed.txt'), 'seed\n');
  gitExec(repo, 'add', '-A');
  gitExec(repo, 'commit', '-q', '-m', 'seed');
  return repo;
}

function fixture() {
  const repo = makeRepo();
  const source = path.join(repo, 'node_modules', 'pkg', 'index.js');
  write(source);
  const { dir } = createWorktree(repo, 'dlg_copy');
  worktreesToClean.push({ repo, dir });
  return {
    repo,
    source,
    dir,
    dest: path.join(dir, 'node_modules'),
    file: path.join(dir, 'node_modules', 'pkg', 'index.js'),
  };
}

test('dependency copy creates a real directory and copies package contents and file mode', async () => {
  const { repo, source, dir, dest, file } = fixture();
  fs.chmodSync(source, 0o755);
  assert.deepEqual(await copyNodeModules(repo, dir), { copied: true, externalLinks: [] });
  const stat = fs.lstatSync(dest);
  assert.equal(stat.isSymbolicLink(), false);
  assert.equal(stat.isDirectory(), true);
  assert.equal(fs.readFileSync(file, 'utf8'), fs.readFileSync(source, 'utf8'));
  assert.equal(fs.statSync(file).mode & 0o777, fs.statSync(source).mode & 0o777);
});

test('removing all copied node_modules leaves the project package intact', async () => {
  const { repo, source, dir, dest } = fixture();
  await copyNodeModules(repo, dir);
  fs.rmSync(dest, { recursive: true });
  assert.equal(fs.existsSync(dest), false);
  assert.equal(fs.readFileSync(source, 'utf8'), "module.exports = 'ok';\n");
});

test('appending to a copied package does not change the project package', async () => {
  const { repo, source, dir, file } = fixture();
  await copyNodeModules(repo, dir);
  fs.appendFileSync(file, 'worker mutation\n');
  assert.match(fs.readFileSync(file, 'utf8'), /worker mutation/);
  assert.equal(fs.readFileSync(source, 'utf8'), "module.exports = 'ok';\n");
});

test('internal dependency links resolve in the copy after the original target is deleted', async () => {
  const { repo, dir, dest } = fixture();
  const target = path.join(repo, 'node_modules', '.store', 'a');
  write(path.join(target, 'index.js'));
  createDirectoryLink(target, path.join(repo, 'node_modules', 'a'));
  await copyNodeModules(repo, dir);
  const copiedLink = path.join(dest, 'a');
  assert.equal(fs.lstatSync(copiedLink).isSymbolicLink(), true);
  assert.equal(fs.realpathSync(copiedLink), fs.realpathSync(path.join(dest, '.store', 'a')));
  assertIfPosix(() => {
    assert.equal(fs.readlinkSync(copiedLink), path.join('.store', 'a'));
  });
  fs.rmSync(target, { recursive: true });
  assert.equal(fs.readFileSync(path.join(copiedLink, 'index.js'), 'utf8'), "module.exports = 'ok';\n");
});

test('repository dependency links resolve to committed workspace sources inside the worktree', async () => {
  const repo = makeRepo();
  const workspace = path.join(repo, 'packages', 'ws');
  write(path.join(workspace, 'index.js'));
  gitExec(repo, 'add', '--', 'packages');
  gitExec(repo, 'commit', '-q', '-m', 'workspace source');
  write(path.join(workspace, 'node_modules', 'nested', 'index.js'));
  fs.mkdirSync(path.join(repo, 'node_modules'));
  createDirectoryLink(workspace, path.join(repo, 'node_modules', 'ws'));
  const { dir } = createWorktree(repo, 'dlg_workspace_link');
  worktreesToClean.push({ repo, dir });
  assert.deepEqual(await copyNodeModules(repo, dir), { copied: true, externalLinks: [] });
  const copiedLink = path.join(dir, 'node_modules', 'ws');
  assert.equal(fs.realpathSync(copiedLink), fs.realpathSync(path.join(dir, 'packages', 'ws')));
  assert.equal(fs.existsSync(path.join(copiedLink, 'node_modules')), false);
  assertIfPosix(() => {
    assert.equal(fs.readlinkSync(copiedLink), path.join('..', 'packages', 'ws'));
  });
  fs.appendFileSync(path.join(copiedLink, 'index.js'), 'worker mutation\n');
  assert.equal(fs.readFileSync(path.join(workspace, 'index.js'), 'utf8'), "module.exports = 'ok';\n");
});

test('external dependency directory links keep their original link text and are reported', async () => {
  const { repo, dir, dest } = fixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-deps-outside-'));
  write(path.join(outside, 'index.js'));
  const sourceLink = path.join(repo, 'node_modules', 'external');
  createExternalDirLink(outside, sourceLink);
  const result = await copyNodeModules(repo, dir);
  assert.deepEqual(result, { copied: true, externalLinks: ['external -> ' + outside] });
  const copiedLink = path.join(dest, 'external');
  assert.equal(fs.readlinkSync(copiedLink), fs.readlinkSync(sourceLink));
  assert.equal(fs.realpathSync(copiedLink), fs.realpathSync(outside));
  removeWorktree(repo, dir);
  assert.equal(fs.readFileSync(path.join(outside, 'index.js'), 'utf8'), "module.exports = 'ok';\n");
});

test('a linked source node_modules is materialized and its internal links target the copy', async () => {
  const repo = makeRepo();
  const realRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-deps-real-root-'));
  write(path.join(realRoot, '.store', 'a', 'index.js'));
  createDirectoryLink(path.join(realRoot, '.store', 'a'), path.join(realRoot, 'a'));
  createDirectoryLink(realRoot, path.join(repo, 'node_modules'));
  const { dir } = createWorktree(repo, 'dlg_root_link');
  worktreesToClean.push({ repo, dir });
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

function config(): DelegatorConfig {
  const defaults = makeDefaultConfig().defaults;
  return makeDefaultConfig({
    defaults: {
      ...defaults,
      budget: { wallClockMs: 60_000 },
    },
    runtimes: {
      'deps-sim': {
        mode: 'command',
        command: 'node',
        args: ['-e', script],
        prompt: { mode: 'stdin' },
        parser: 'builtin:grok-streaming-json-events',
      },
    },
    providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'deps-sim' } },
  });
}

test('executeRun loads copied deps, excludes them from its patch, and reports external links', async () => {
  const repo = makeRepo();
  const source = path.join(repo, 'node_modules', 'pkg', 'index.js');
  write(source);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-deps-run-outside-'));
  write(path.join(outside, 'index.js'));
  createExternalDirLink(outside, path.join(repo, 'node_modules', 'external'));
  assert.equal(fs.existsSync(path.join(repo, '.gitignore')), false);
  const env = await executeRun(
    { workerId: 'simmer', brief: 'use dependencies', cwd: repo, policy: 'review' },
    config(),
  );
  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(env.summary, 'ok');
  assert.deepEqual(env.changes.filesTouched, ['seed.txt']);
  const patchFile = mustExist(env.changes.patchFile, 'env.changes.patchFile');
  const patch = fs.readFileSync(patchFile, 'utf8');
  assert.match(patch, /worker edit/);
  assert.doesNotMatch(patch, /node_modules/);
  assert.equal(fs.readFileSync(source, 'utf8'), "module.exports = 'ok';\n");
  assert.equal(fs.readFileSync(path.join(outside, 'index.js'), 'utf8'), "module.exports = 'ok';\n");
  assert.equal(fs.existsSync(worktreeDir(repo, env.runId)), false);
  const warning = 'dependency link points outside the repository: external -> ' + outside;
  assert.deepEqual(env.errors, [{ type: 'internal', message: warning }]);
  const events = fs
    .readFileSync(env.logsPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as WorkerEvent);
  const warningIndex = events.findIndex((e) => e.stream === 'system' && e.kind === 'output' && e.raw === warning);
  assert.ok(warningIndex >= 0);
  assert.ok(warningIndex < events.findIndex((e) => e.raw.startsWith('spawn: ')));
});

test('executeRun rejects a dependency copy I/O failure and removes the partial worktree before spawn', async () => {
  const repo = makeRepo();
  const source = path.join(repo, 'node_modules', 'pkg', 'index.js');
  write(source);
  const original = fs.promises.copyFile;
  let partialDirectory: string | undefined;
  vi.spyOn(fs.promises, 'copyFile').mockImplementation(
    makeFailingCopyFile(original, source, (destDir) => {
      partialDirectory = destDir;
      assert.equal(fs.statSync(destDir).isDirectory(), true);
    }),
  );
  const env = await executeRun(
    { workerId: 'simmer', brief: 'use dependencies', cwd: repo, policy: 'review' },
    config(),
  );
  const partialDir = mustExist(partialDirectory, 'partialDirectory');
  assert.equal(env.status, 'rejected');
  assert.equal(env.stopReason, 'dependency copy failed: injected dependency read failure');
  assert.deepEqual(env.errors, [
    { type: 'internal', message: 'dependency copy failed', detail: 'Error: injected dependency read failure' },
  ]);
  assert.equal(fs.existsSync(worktreeDir(repo, env.runId)), false);
  assert.equal(fs.existsSync(partialDir), false);
  assert.deepEqual(depsPathspec(worktreeDir(repo, env.runId)), []);
  assert.equal(
    gitExec(repo, 'worktree', 'list', '--porcelain')
      .split('\n')
      .filter((line) => line.startsWith('worktree ')).length,
    1,
  );
  assert.equal(fs.readFileSync(source, 'utf8'), "module.exports = 'ok';\n");
  assert.deepEqual(env.changes.filesTouched, []);
  assert.equal(env.changes.patchFile, undefined);
  assertFileDoesNotMatchIfExists(env.logsPath, /spawn: /);
});
