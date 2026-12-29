import { makeTempDir } from './helpers/temp.ts';
import { test } from 'vitest';
import assert from 'node:assert/strict';

process.env.DELEGATOR_HOME = makeTempDir('dlg-test-');
const { touchesSensitive } = await import('../src/runner.ts');

test('**/<file> matches the file at the repo ROOT, not only nested', () => {
  assert.equal(touchesSensitive(['package.json'], ['**/package.json']), 'package.json');
  assert.equal(touchesSensitive(['sub/package.json'], ['**/package.json']), 'sub/package.json');
  assert.equal(touchesSensitive(['a/b/package.json'], ['**/package.json']), 'a/b/package.json');
});

test('**/<dir>/** matches workflow files at root and nested', () => {
  assert.equal(touchesSensitive(['.github/workflows/ci.yml'], ['**/.github/workflows/**']), '.github/workflows/ci.yml');
  assert.equal(
    touchesSensitive(['pkg/.github/workflows/ci.yml'], ['**/.github/workflows/**']),
    'pkg/.github/workflows/ci.yml',
  );
});

test('lockfile pattern matches at root', () => {
  assert.equal(touchesSensitive(['package-lock.json'], ['**/*.lock', '**/package-lock.json']), 'package-lock.json');
});

test('non-matching files return null', () => {
  assert.equal(touchesSensitive(['src/index.ts'], ['**/package.json']), null);
  assert.equal(touchesSensitive(['readme.md'], ['**/.github/workflows/**']), null);
});

test('backslash (Windows) paths are normalized before matching', () => {
  assert.equal(touchesSensitive(['sub\\package.json'], ['**/package.json']), 'sub\\package.json');
});
