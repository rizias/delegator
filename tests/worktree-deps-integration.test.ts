import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { copyNodeModules, depsPathspec, provisionNodeModules } from '../src/deps.ts';
import { executeRun } from '../src/runner.ts';
import { createDependencyPackages, copyFileProbe } from './helpers/batch-c.ts';
import { makeBaseConfig } from './helpers/batch-b.ts';
import { integration, plainRuntime } from './helpers/integration.ts';
import { makeTempDir } from './helpers/temp.ts';

function fixture(repo = makeTempDir('dlg-deps-source-')) {
  const root = makeTempDir('dlg-deps-target-');
  const dir = path.join(root, 'worktree');
  fs.mkdirSync(dir);
  return { repo, dir, marker: path.join(root, 'deps-copied') };
}

test('copyNodeModules resolves relative paths and uses a bounded FICLONE pool', async () => {
  const source = makeTempDir('dlg-relative-repo-', process.cwd());
  const { repo, dir, marker } = fixture(source);
  createDependencyPackages(repo, 12);
  const probe = copyFileProbe();
  const relative = path.relative(process.cwd(), repo);
  expect(path.isAbsolute(relative)).toBe(false);
  expect(await copyNodeModules(relative, dir, { concurrency: 3, copyFile: probe.copyFile })).toEqual({
    copied: true,
    externalLinks: [],
  });
  expect(probe.getSawFiclone()).toBe(12);
  expect(probe.getMaxInFlight()).toBe(3);
  const file = path.join('node_modules', 'pkg-0', 'index.js');
  expect(fs.readFileSync(path.join(dir, file), 'utf8')).toBe('module.exports = 0;\n');
  expect(fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink()).toBe(false);
  expect(fs.existsSync(marker)).toBe(true);
  fs.rmSync(dir, { recursive: true });
  expect(fs.existsSync(path.join(repo, file))).toBe(true);
});

test('missing root dependencies do not copy nested packages or leave a marker', async () => {
  const { repo, dir, marker } = fixture();
  createDependencyPackages(path.join(repo, 'packages', 'ws'), 1);
  expect(await copyNodeModules(repo, dir)).toEqual({ copied: false, externalLinks: [] });
  expect(depsPathspec(dir)).toEqual([]);
  expect(fs.existsSync(marker)).toBe(false);
  expect(fs.existsSync(path.join(dir, 'packages', 'ws', 'node_modules'))).toBe(false);
});

test('mode none skips installed dependencies and leaves the checkout unmarked', async () => {
  const { repo, dir, marker } = fixture();
  createDependencyPackages(repo, 1);
  expect(await provisionNodeModules({ repo, worktree: dir, mode: 'none', copyConcurrency: 16 })).toEqual({
    kind: 'skipped',
  });
  expect(fs.existsSync(path.join(dir, 'node_modules'))).toBe(false);
  expect(depsPathspec(dir)).toEqual([]);
  expect(fs.existsSync(marker)).toBe(false);
});

test('review provisions dependencies by default and honors a per-run opt-out', async () => {
  const { request, cwd, workspace } = integration({
    realDirs: true,
    worker: ({ cwd: dir }) => {
      const present = fs.existsSync(path.join(dir, 'node_modules', 'pkg-0', 'index.js'));
      return [{ type: 'stdout', line: 'hasDeps=' + String(present) }];
    },
  });
  createDependencyPackages(cwd, 1);
  const ports = { ...request.ports, workspace: { ...workspace, provisionDeps: provisionNodeModules } };
  const run = (deps?: 'none') =>
    executeRun({ ...request, ports, workerId: 'w1', brief: 'check deps', deps }, makeBaseConfig(), {
      claude: plainRuntime('claude'),
    });
  expect(await run()).toMatchObject({ status: 'completed', summary: 'hasDeps=true' });
  const skipped = await run('none');
  expect(skipped).toMatchObject({ status: 'completed', summary: 'hasDeps=false' });
  expect(fs.existsSync(path.join(path.dirname(skipped.logsPath), 'worktree'))).toBe(false);
});
