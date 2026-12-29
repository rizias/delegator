import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-test-'));
const { touchesSensitive, DEFAULT_JUDGE_GLOBS } = await import('../src/runner.ts');

const isJudge = (file: string): string | null => touchesSensitive([file], DEFAULT_JUDGE_GLOBS);

test('source files for tests are judge files (root and nested)', () => {
  [
    'foo.test.ts',
    'src/foo.test.ts',
    'a/b/bar.spec.js',
    'pkg/widget_test.go',
    'test_thing.py',
    'tests/sensitive-paths.test.mjs',
    'src/__tests__/x.ts',
    'spec/models/user.rb',
  ].forEach((f) => {
    assert.equal(isJudge(f), f, `${f} should be a judge file`);
  });
});

test('test/CI runner config is a judge file', () => {
  [
    'jest.config.js',
    'vitest.config.ts',
    'playwright.config.ts',
    '.mocharc.json',
    'pytest.ini',
    'tox.ini',
    'conftest.py',
    '.github/workflows/ci.yml',
    'pkg/.github/workflows/ci.yml',
    '.gitlab-ci.yml',
    'Jenkinsfile',
  ].forEach((f) => {
    assert.equal(isJudge(f), f, `${f} should be a judge file`);
  });
});

test('snapshot/fixture oracles are judge files', () => {
  [
    'src/__snapshots__/App.test.js.snap',
    'component.snap',
    'fixtures/data.json',
    'test/fixtures/in.txt',
    'testdata/golden.bin',
  ].forEach((f) => {
    assert.equal(isJudge(f), f, `${f} should be a judge file`);
  });
});

test('ordinary source and docs are NOT judge files', () => {
  ['src/index.ts', 'src/runner.ts', 'lib/util.js', 'README.md', 'docs/x.md'].forEach((f) => {
    assert.equal(isJudge(f), null, `${f} must not be flagged as a judge file`);
  });
});

test('package manifests + lockfiles ARE judged (build/test scripts + dependency oracle)', () => {
  [
    'package.json',
    'package-lock.json',
    'pnpm-lock.yaml',
    'requirements.txt',
    'Cargo.toml',
    'go.mod',
    'Gemfile.lock',
    'pom.xml',
    'Makefile',
  ].forEach((f) => {
    assert.equal(isJudge(f), f, `${f} must be flagged as a judge file`);
  });
});

test('backslash (Windows) judge paths are detected', () => {
  assert.equal(isJudge('src\\foo.test.ts'), 'src\\foo.test.ts');
  assert.equal(isJudge('.github\\workflows\\ci.yml'), '.github\\workflows\\ci.yml');
});
