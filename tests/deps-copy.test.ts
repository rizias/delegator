import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { copyFileProbe } from './helpers/batch-c.ts';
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
import { copyTree, makeTempDir } from './helpers/temp.ts';
import { integration, jsonLine } from './helpers/integration.ts';
import { captureCli } from './helpers/in-memory-ports.ts';
import { copyNodeModules, provisionNodeModules } from '../src/deps.ts';
import { executeRun } from '../src/runner.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

function write(file: string, content = "module.exports = 'ok';\n"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function makeRepo() {
  const repo = makeTempDir('dlg-deps-copy-repo-');
  write(path.join(repo, 'seed.txt'), 'seed\n');
  return repo;
}

function checkout() {
  const dir = path.join(makeTempDir('dlg-copy-'), 'worktree');
  fs.mkdirSync(dir);
  return dir;
}

function fixture() {
  const repo = makeRepo();
  const source = path.join(repo, 'node_modules', 'pkg', 'index.js');
  write(source);
  const dir = checkout();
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
  write(path.join(repo, 'node_modules', 'pkg', 'a.js'));
  write(path.join(repo, 'node_modules', 'pkg', 'b.js'));
  const probe = copyFileProbe();
  const result = await provisionNodeModules({
    repo,
    worktree: dir,
    baseDir: repo,
    mode: 'copy',
    copyConcurrency: 2,
    copyFile: probe.copyFile,
  });
  assert.deepEqual(result, { kind: 'copied', fileCount: 3, externalLinks: [] });
  assert.equal(probe.getMaxInFlight(), 2);
  assert.equal(probe.getSawFiclone(), 3);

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
  const dir = checkout();
  copyTree(workspace, path.join(dir, 'packages', 'ws'));
  write(path.join(workspace, 'node_modules', 'nested', 'index.js'));
  fs.mkdirSync(path.join(repo, 'node_modules'));
  createDirectoryLink(workspace, path.join(repo, 'node_modules', 'ws'));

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
  const outside = makeTempDir('dlg-deps-outside-');
  write(path.join(outside, 'index.js'));
  const sourceLink = path.join(repo, 'node_modules', 'external');
  createExternalDirLink(outside, sourceLink);
  const result = await copyNodeModules(repo, dir);
  assert.deepEqual(result, { copied: true, externalLinks: ['external -> ' + outside] });
  const copiedLink = path.join(dest, 'external');
  assert.equal(fs.readlinkSync(copiedLink), fs.readlinkSync(sourceLink));
  assert.equal(fs.realpathSync(copiedLink), fs.realpathSync(outside));
  fs.rmSync(dir, { recursive: true });
  assert.equal(fs.readFileSync(path.join(outside, 'index.js'), 'utf8'), "module.exports = 'ok';\n");
});

test('a linked source node_modules is materialized and its internal links target the copy', async () => {
  const repo = makeRepo();
  const realRoot = makeTempDir('dlg-deps-real-root-');
  write(path.join(realRoot, '.store', 'a', 'index.js'));
  createDirectoryLink(path.join(realRoot, '.store', 'a'), path.join(realRoot, 'a'));
  createDirectoryLink(realRoot, path.join(repo, 'node_modules'));
  const dir = checkout();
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
  assert.equal(fs.existsSync(path.resolve(missing, '..', 'deps-copied')), false);
  assert.equal(fs.readFileSync(source, 'utf8'), "module.exports = 'ok';\n");
});

function runnerFixture() {
  let value: unknown;
  const {
    request,
    workspace,
    spawn,
    cwd: repo,
    home,
  } = integration({
    customRuntimesOnly: true,
    realDirs: true,
    worker: ({ cwd }) => {
      const pkg = path.join(cwd, 'node_modules', 'pkg', 'index.js');
      assert.equal(value, 'ok');
      fs.appendFileSync(pkg, 'worker mutation\n');
      fs.appendFileSync(path.join(cwd, 'seed.txt'), 'worker edit\n');
      return [jsonLine({ type: 'text', data: value })];
    },
  });
  const ports = { ...request.ports, workspace: { ...workspace, provisionDeps: provisionNodeModules } };
  const run = (copyFile?: typeof fs.promises.copyFile) => {
    const provisionDeps = async (opts: Parameters<typeof provisionNodeModules>[0]) => {
      const result = await provisionNodeModules({ ...opts, copyFile });
      const pkg = path.join(opts.worktree, 'node_modules', 'pkg', 'index.js');
      value = (await import(pathToFileURL(pkg).href)).default;
      return result;
    };
    const runPorts = { ...ports, workspace: { ...workspace, provisionDeps } };
    return executeRun({ ...request, ports: runPorts, workerId: 'simmer', brief: 'use dependencies' }, config());
  };
  return { repo, run, spawn, workspace, ports, home };
}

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
        command: 'deps-sim',
        prompt: { mode: 'stdin' },
        parser: 'builtin:grok-streaming-json-events',
      },
    },
    providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'deps-sim' } },
  });
}

test('executeRun loads copied deps, excludes them from its patch, and reports external links', async () => {
  const { repo, run } = runnerFixture();
  const source = path.join(repo, 'node_modules', 'pkg', 'index.js');
  write(source);
  const outside = makeTempDir('dlg-deps-run-outside-');
  write(path.join(outside, 'index.js'));
  createExternalDirLink(outside, path.join(repo, 'node_modules', 'external'));
  assert.equal(fs.existsSync(path.join(repo, '.gitignore')), false);
  const env = await run();
  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(env.summary, 'ok');
  assert.deepEqual(env.changes.filesTouched, ['seed.txt']);
  const patchFile = mustExist(env.changes.patchFile, 'env.changes.patchFile');
  const patch = fs.readFileSync(patchFile, 'utf8');
  assert.match(patch, /worker edit/);
  assert.doesNotMatch(patch, /node_modules/);
  assert.equal(fs.readFileSync(source, 'utf8'), "module.exports = 'ok';\n");
  assert.equal(fs.readFileSync(path.join(outside, 'index.js'), 'utf8'), "module.exports = 'ok';\n");
  assert.equal(fs.existsSync(path.join(path.dirname(env.logsPath), 'worktree')), false);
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
  const { repo, run, workspace, spawn } = runnerFixture();
  const source = path.join(repo, 'node_modules', 'pkg', 'index.js');
  write(source);
  const original = fs.promises.copyFile;
  let partialDirectory: string | undefined;
  const env = await run(
    makeFailingCopyFile(original, source, (destDir) => {
      partialDirectory = destDir;
      assert.equal(fs.statSync(destDir).isDirectory(), true);
    }),
  );
  const partialDir = mustExist(partialDirectory, 'partialDirectory');
  assert.equal(env.status, 'rejected');
  assert.equal(env.stopReason, 'dependency copy failed: injected dependency read failure');
  assert.deepEqual(env.errors, [
    { type: 'internal', message: 'dependency copy failed', detail: 'Error: injected dependency read failure' },
  ]);
  assert.equal(fs.existsSync(path.join(path.dirname(env.logsPath), 'worktree')), false);
  assert.equal(fs.existsSync(partialDir), false);
  assert.equal(fs.existsSync(path.join(path.dirname(env.logsPath), 'deps-copied')), false);
  assert.equal(workspace.cleanup.includes(path.join(path.dirname(env.logsPath), 'worktree')), true);
  assert.equal(spawn.spawnStreaming.mock.calls.length, 0);
  assert.equal(fs.readFileSync(source, 'utf8'), "module.exports = 'ok';\n");
  assert.deepEqual(env.changes.filesTouched, []);
  assert.equal(env.changes.patchFile, undefined);
  assertFileDoesNotMatchIfExists(env.logsPath, /spawn: /);
});

test('--no-deps skips copying even with installed packages', async () => {
  const { home, repo, ports, spawn } = runnerFixture();
  write(path.join(repo, 'node_modules', 'pkg', 'index.js'));
  const { version, providers, workers, runtimes } = config();
  fs.writeFileSync(path.join(home, 'providers.yaml'), JSON.stringify({ version, providers, workers, runtimes }));
  const provision = vi.spyOn(ports.workspace, 'provisionDeps');
  spawn.spawnStreaming.mockImplementationOnce((spec) => {
    assert.equal(fs.existsSync(path.join(spec.cwd, 'node_modules')), false);
    return { pid: 0, killed: false, wait: async () => ({ exitCode: 0, signal: null }) };
  });
  const result = await captureCli(['run', '-w', 'simmer', '-m', 'skip', '--no-deps', '--json'], { cwd: repo, ports });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(provision.mock.calls[0]?.[0].mode, 'none');
  const logs = JSON.parse(result.stdout).logsPath;
  assert.equal(fs.existsSync(path.join(path.dirname(logs), 'deps-copied')), false);
  assert.match(fs.readFileSync(logs, 'utf8'), /dependencies skipped/);
});
