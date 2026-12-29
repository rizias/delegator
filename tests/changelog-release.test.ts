import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { cleanNpmEnv, npmExecOptions } from './helpers/batch-a.ts';

const root = path.resolve('.');

function runPromoter(file: string, version: string) {
  return spawnSync(process.execPath, ['scripts/changelog-release.mjs'], {
    cwd: root,
    env: cleanNpmEnv({ npm_package_version: version, CHANGELOG_FILE: file }),
    encoding: 'utf8',
  });
}

function runSkillVersion(file: string, version: string) {
  return spawnSync(process.execPath, ['scripts/skill-version.mjs'], {
    cwd: root,
    env: cleanNpmEnv({ npm_package_version: version, SKILL_FILE: file }),
    encoding: 'utf8',
  });
}

test('promotes [Unreleased] to a dated version section, keeps a fresh [Unreleased]', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-changelog-')), 'CHANGELOG.md');
  fs.writeFileSync(
    file,
    '# Changelog\n\n## [Unreleased]\n\n### Added\n- a new thing\n\n## [0.3.22] — 2026-06-22\n\n### Fixed\n- old\n',
    'utf8',
  );

  const res = runPromoter(file, '0.3.23');
  assert.equal(res.status, 0, res.stderr);
  const out = fs.readFileSync(file, 'utf8');

  assert.match(out, /## \[Unreleased\]\s+## \[0\.3\.23\] — \d{4}-\d{2}-\d{2}\s+### Added\s+- a new thing/);
  assert.equal((out.match(/^## \[Unreleased\]$/gm) || []).length, 1);
  assert.match(out, /## \[0\.3\.22\] — 2026-06-22/);
});

test('changelog-release exits 1 when there is no [Unreleased] heading', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-changelog-missing-')), 'CHANGELOG.md');
  fs.writeFileSync(file, '# Changelog\n\n## [0.3.22] — 2026-06-22\n\n### Fixed\n- old\n', 'utf8');
  const before = fs.readFileSync(file, 'utf8');

  const res = runPromoter(file, '0.3.23');
  assert.equal(res.status, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('changelog-release exits 1 when CHANGELOG file is missing', () => {
  const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-changelog-nofile-')), 'CHANGELOG.md');
  const res = runPromoter(missing, '0.3.23');
  assert.equal(res.status, 1);
});

test('skill-version updates delegator-skill-version and exits 1 when missing', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-skill-ver-')), 'skills', 'delegator');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, '---\nname: delegator\ndescription: d\ndelegator-skill-version: 0.0.0\n---\nbody\n', 'utf8');

  const ok = runSkillVersion(file, '9.9.9');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(fs.readFileSync(file, 'utf8'), /^delegator-skill-version: 9\.9\.9$/m);

  fs.writeFileSync(file, '---\nname: delegator\ndescription: d\n---\nbody\n', 'utf8');
  const bad = runSkillVersion(file, '9.9.9');
  assert.equal(bad.status, 1);
});

function initRepo(name: string): { dir: string; git: (...args: string[]) => Buffer } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.mkdirSync(path.join(dir, 'skills', 'delegator'), { recursive: true });
  fs.copyFileSync(path.join(root, 'scripts/changelog-release.mjs'), path.join(dir, 'scripts/changelog-release.mjs'));
  fs.copyFileSync(path.join(root, 'scripts/skill-version.mjs'), path.join(dir, 'scripts/skill-version.mjs'));
  fs.copyFileSync(path.join(root, 'skills/delegator/SKILL.md'), path.join(dir, 'skills/delegator/SKILL.md'));
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'tmp-changelog-test',
        version: '0.0.1',
        private: true,
        scripts: { version: 'node scripts/changelog-release.mjs && node scripts/skill-version.mjs' },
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

test('npm version includes both promoted CHANGELOG and stamped SKILL.md in the version commit', () => {
  const { dir, git } = initRepo('dlg-changelog-int-');
  fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n### Added\n- x\n', 'utf8');
  git('add', '.');
  git('commit', '-qm', 'init');

  npmVersionPatch(dir);

  const committed = execFileSync('git', ['show', 'HEAD:CHANGELOG.md'], { cwd: dir, stdio: 'pipe' }).toString();
  const committedSkill = execFileSync('git', ['show', 'HEAD:skills/delegator/SKILL.md'], {
    cwd: dir,
    stdio: 'pipe',
  }).toString();
  assert.match(committed, /## \[Unreleased\]/);
  assert.match(committed, /## \[0\.0\.2\] — \d{4}-\d{2}-\d{2}\s+### Added\s+- x/);
  assert.match(committedSkill, /^delegator-skill-version: 0\.0\.2$/m);
  assert.equal(
    (JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version: string }).version,
    '0.0.2',
  );
});

test('npm version fails loudly when CHANGELOG.md is missing', () => {
  const { dir, git } = initRepo('dlg-changelog-nocl-');
  git('add', '.');
  git('commit', '-qm', 'init');

  assert.throws(() => npmVersionPatch(dir));
});
