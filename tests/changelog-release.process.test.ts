import { expect, test } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cleanNpmEnv, npmExecOptions } from './helpers/batch-a.ts';
import { cloneTemplateGitRepo, gitExec, makeTempDir } from './helpers/git.ts';

test('npm version patch tags the commit containing both promoted changelog and stamped skill', () => {
  const cwd = cloneTemplateGitRepo('dlg-release-');
  fs.mkdirSync(path.join(cwd, 'scripts'));
  fs.mkdirSync(path.join(cwd, 'skills/delegator'), { recursive: true });
  ['scripts/changelog-release.mjs', 'scripts/skill-version.mjs', 'skills/delegator/SKILL.md'].forEach((file) =>
    fs.copyFileSync(file, path.join(cwd, file)),
  );
  const { scripts } = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { scripts: { version: string } };
  const pkg = { name: 'tmp-release', version: '0.0.1', private: true, scripts: { version: scripts.version } };
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify(pkg));
  fs.writeFileSync(path.join(cwd, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n### Added\n- x\n');
  const previous = gitExec(cwd, 'rev-parse', 'HEAD');
  const { command, shell } = npmExecOptions();
  execFileSync(command, ['version', 'patch'], { cwd, shell, stdio: 'pipe', env: cleanNpmEnv() });
  expect(gitExec(cwd, 'rev-parse', 'HEAD^')).toBe(previous);
  expect(gitExec(cwd, 'rev-parse', 'v0.0.2^{commit}')).toBe(gitExec(cwd, 'rev-parse', 'HEAD'));
  expect(JSON.parse(gitExec(cwd, 'show', 'HEAD:package.json'))).toMatchObject({ version: '0.0.2' });
  expect(gitExec(cwd, 'show', 'HEAD:CHANGELOG.md')).toMatch(
    /## \[Unreleased\]\s+## \[0\.0\.2\] — \d{4}-\d{2}-\d{2}\s+### Added\s+- x/,
  );
  expect(gitExec(cwd, 'show', 'HEAD:skills/delegator/SKILL.md')).toMatch(/^delegator-skill-version: 0\.0\.2$/m);
});

test('the release script exits nonzero for a missing CHANGELOG.md', () => {
  const res = spawnSync(process.execPath, [path.resolve('scripts/changelog-release.mjs')], {
    cwd: makeTempDir('dlg-no-changelog-'),
    env: cleanNpmEnv({ npm_package_version: '0.0.2' }),
    encoding: 'utf8',
  });
  expect(res.status).toBe(1);
  expect(res.stderr).toContain('CHANGELOG.md not found');
});
