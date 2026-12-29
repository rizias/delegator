import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { promoteChangelog, promoteChangelogFile } from '../scripts/changelog-release.mjs';
import { stampSkillVersion, stampSkillFile } from '../scripts/skill-version.mjs';
import { makeTempDir } from './helpers/temp.ts';

test.each(['## [Unreleased]', '## [Не выпущено]'])('promotes only the real release heading %s', (heading) => {
  const text = 'Example ' + heading + '\n' + heading + '\n- change';
  const out = promoteChangelog(text, '2.1.0', '2026-02-01');
  expect(out).toBe('Example ' + heading + '\n' + heading + '\n\n## [2.1.0] — 2026-02-01\n- change');
});

test('version stamping quotes the skill name and preserves the rest of the text', () => {
  const text = 'a+b-skill-version: 0.1.0\nbody';
  expect(stampSkillVersion(text, 'a+b', '2.1.0')).toBe('a+b-skill-version: 2.1.0\nbody');
});

test('missing headings leave both files untouched', () => {
  const dir = makeTempDir('dlg-release-');
  const log = path.join(dir, 'CHANGELOG.md');
  const skill = path.join(dir, 'SKILL.md');
  fs.writeFileSync(log, '# Changelog');
  fs.writeFileSync(skill, 'no version');
  expect(() => promoteChangelogFile(log, '1', 'today')).toThrow(/heading .*not found/);
  expect(() => stampSkillFile(skill, '1')).toThrow(/skill-version not found/);
  expect(fs.readFileSync(log, 'utf8')).toBe('# Changelog');
  expect(fs.readFileSync(skill, 'utf8')).toBe('no version');
});

test('missing files fail without creating new ones', () => {
  const dir = makeTempDir('dlg-release-');
  expect(() => promoteChangelogFile(path.join(dir, 'CHANGELOG.md'), '1', 'today')).toThrow(/ENOENT/);
  expect(() => stampSkillFile(path.join(dir, 'SKILL.md'), '1')).toThrow(/ENOENT/);
  expect(fs.readdirSync(dir)).toEqual([]);
});
