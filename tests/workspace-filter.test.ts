import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { workspaceFilter } from '../src/workspace-filter.ts';
import { createWorkspace, patchDeletesBaseFile } from '../src/worktree.ts';
import { pristineDir } from '../src/paths.ts';
import { memoryFiles } from './helpers/memory-files.ts';
import { makeTempDir } from './helpers/temp.ts';

const root = path.resolve('example');
const at = (name: string) => path.join(root, name);

test('in-memory workspace honors inherited, anchored and negated ignore rules and excluded directories', () => {
  const { fs } = memoryFiles(
    {
      [at('.gitignore')]: '*.tmp\n/root-only\nout/\n',
      [at('lib/.gitignore')]: '!keep.tmp\n/only-here\n',
    },
    [at('lib/out')],
  );
  const accept = workspaceFilter(root, ['**/*.pem'], fs);
  const names = [
    '.gitignore',
    '.git/config',
    'node_modules/a',
    'lib/.delegator/state.json',
    'lib/out/keep.tmp',
    'lib/a.tmp',
    'lib/only-here',
    'root-only',
    'lib/s.pem',
    'lib/root-only',
    'lib/keep.tmp',
    'lib/sub/only-here',
    'ok',
  ];
  expect(names.filter((name) => accept(at(name)))).toEqual([
    '.gitignore',
    'lib/root-only',
    'lib/keep.tmp',
    'lib/sub/only-here',
    'ok',
  ]);
  expect(accept(root)).toBe(true);
  expect(accept(at('../elsewhere'))).toBe(false);
});

test.each([
  { patterns: undefined, included: false },
  { patterns: [], included: true },
])('sensitivePaths $patterns preserves the requested env file policy', ({ patterns, included }) => {
  const { fs } = memoryFiles({});
  const accept = workspaceFilter(root, patterns, fs);
  expect(accept(at('.env'))).toBe(included);
  expect(accept(at('pkg/.env.local'))).toBe(included);
  expect(accept(at('pkg/env.ts'))).toBe(true);
});

test('the no-git workspace and pristine baseline use the same filter', () => {
  const src = makeTempDir('dlg-source-');
  process.env.DELEGATOR_HOME = makeTempDir('dlg-workspace-');
  fs.writeFileSync(path.join(src, '.gitignore'), '*.tmp\n');
  fs.writeFileSync(path.join(src, 'x.tmp'), 'tmp');
  fs.writeFileSync(path.join(src, '.env'), 'test');
  fs.writeFileSync(path.join(src, 'file'), 'ok');
  const { dir } = createWorkspace(src, 'dlg_filter', []);
  expect(fs.readdirSync(dir).sort()).toEqual(['.env', '.gitignore', 'file']);
  expect(fs.readdirSync(pristineDir(src, 'dlg_filter')).sort()).toEqual(['.env', '.gitignore', 'file']);
});

const header = 'diff --git a/a b/a\n';
test.each([
  ['deleted file mode 100644\n', true],
  ['--- a/a\n+++ /dev/null\n', true],
  ['@@ -1 +1 @@\n+deleted file mode 100644\n+++ /dev/null\n', false],
  ['GIT binary patch\ndeleted file mode 100644\n', false],
  ['@@ -1 +1 @@\n+safe\n' + header + '+++ /dev/null\n', true],
] as const)('checks only deletion headers in %s', (body, expected) => {
  expect(patchDeletesBaseFile(header + body)).toBe(expected);
  expect(patchDeletesBaseFile('+++ /dev/null\n')).toBe(false);
});
