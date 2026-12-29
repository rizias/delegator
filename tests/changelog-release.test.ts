import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { cleanNpmEnv, npmExecOptions } from './helpers/batch-a.ts';

const root = path.resolve('.');

function runPromoter(file: string, version: string): void {
  execFileSync(process.execPath, ['scripts/changelog-release.mjs'], {
    cwd: root,
    env: cleanNpmEnv({ npm_package_version: version, CHANGELOG_FILE: file }),
    stdio: 'pipe',
  });
}

test('promotes [Unreleased] to a dated version section, keeps a fresh [Unreleased]', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-changelog-')), 'CHANGELOG.md');
  fs.writeFileSync(
    file,
    '# Changelog\n\n## [Unreleased]\n\n### Added\n- a new thing\n\n## [0.3.22] — 2026-06-22\n\n### Fixed\n- old\n',
    'utf8',
  );

  runPromoter(file, '0.3.23');
  const out = fs.readFileSync(file, 'utf8');

  assert.match(out, /## \[Unreleased\]\s+## \[0\.3\.23\] — \d{4}-\d{2}-\d{2}\s+### Added\s+- a new thing/);
  assert.equal((out.match(/^## \[Unreleased\]$/gm) || []).length, 1);
  assert.match(out, /## \[0\.3\.22\] — 2026-06-22/);
});

test('is a no-op (exit 0, file unchanged) when there is no [Unreleased] section', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-changelog-noop-')), 'CHANGELOG.md');
  fs.writeFileSync(file, '# Changelog\n\n## [0.3.22] — 2026-06-22\n\n### Fixed\n- old\n', 'utf8');
  const before = fs.readFileSync(file, 'utf8');

  runPromoter(file, '0.3.23');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

function initRepo(name: string): { dir: string; git: (...args: string[]) => Buffer } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.copyFileSync(path.join(root, 'scripts/changelog-release.mjs'), path.join(dir, 'scripts/changelog-release.mjs'));
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'tmp-changelog-test',
        version: '0.0.1',
        private: true,
        scripts: { version: 'node scripts/changelog-release.mjs' },
      },
      null,
      2,
    ),
  );
  return { dir, git };
}

function npmVersionPatch(dir: string): Buffer {
  const { command, shell } = npmExecOptions();
  return execFileSync(command, ['version', 'patch'], { cwd: dir, stdio: 'pipe', shell, env: cleanNpmEnv() });
}

test('npm version includes the promoted CHANGELOG in the version commit', () => {
  const { dir, git } = initRepo('dlg-changelog-int-');
  fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n### Added\n- x\n', 'utf8');
  git('add', '.');
  git('commit', '-qm', 'init');

  npmVersionPatch(dir);

  const committed = execFileSync('git', ['show', 'HEAD:CHANGELOG.md'], { cwd: dir, stdio: 'pipe' }).toString();
  assert.match(committed, /## \[Unreleased\]/);
  assert.match(committed, /## \[0\.0\.2\] — \d{4}-\d{2}-\d{2}\s+### Added\s+- x/);
  assert.equal(
    (JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version: string }).version,
    '0.0.2',
  );
});

test('npm version still succeeds when there is no CHANGELOG (release is never broken)', () => {
  const { dir, git } = initRepo('dlg-changelog-nocl-');
  git('add', '.');
  git('commit', '-qm', 'init');

  npmVersionPatch(dir);

  assert.equal(
    (JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version: string }).version,
    '0.0.2',
  );
});
