import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { adoptLegacySkills, installSingleHarness, installSkills, maybeRefreshSkills } from '../src/skills/updater.ts';
import { basesFor, placeSkill, scanSkills, resolveTemplate } from '../src/skills/updaterFiles.ts';
import { currentSkill, legacySkill, skillFixture } from './helpers/skill-fixture.ts';

test('adoption recognizes both stamps once and refreshes only the registered files', () => {
  const { options, fs, target, doc, read, registry, warn } = skillFixture();
  const top = target('claude');
  const nested = target('codex');
  const own = target('agents');
  fs.writeFileSync(doc(top), '\uFEFF---\r\ndelegator-skill-version: 1\r\n---\r\nold');
  fs.writeFileSync(doc(nested), legacySkill);
  fs.writeFileSync(doc(own), '---\nname: personal\n---\ndelegator-skill-version: 1');
  fs.writeFileSync(path.join(top, 'notes'), 'keep');
  expect(adoptLegacySkills(options)).toEqual([top, nested]);
  expect(adoptLegacySkills(options)).toEqual([]);
  expect(registry()?.skills.delegator).toEqual([
    { path: top, files: ['SKILL.md'] },
    { path: nested, files: ['SKILL.md'] },
  ]);
  expect(maybeRefreshSkills(options)).toEqual({ refreshed: [top, nested], skipped: [] });
  expect(read(doc(nested))).toBe(currentSkill);
  expect(read(doc(top))).toBe(currentSkill);
  expect(read(path.join(top, 'notes'))).toBe('keep');
  expect(read(doc(own))).toContain('personal');
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('refreshed 2 skill(s)'));
  expect(maybeRefreshSkills(options)).toEqual({ refreshed: [], skipped: [] });
});

test.each([
  ['{bad', 'corrupt JSON'],
  ['[]', 'expected a JSON object'],
  ['null', 'expected a JSON object'],
])('invalid registry %s blocks writes and preserves the original copy', (raw, reason) => {
  const { options, fs, target, doc, read, warn } = skillFixture();
  const registry = path.join(options.stateDir, 'skills-registry.json');
  fs.writeFileSync(registry, raw);
  fs.writeFileSync(doc(target('codex')), legacySkill);
  expect(adoptLegacySkills(options)).toEqual([]);
  expect(installSingleHarness({ ...options, kind: 'codex' })).toMatchObject({
    installed: false,
    reason: 'failed',
    message: expect.stringContaining(reason),
  });
  expect(maybeRefreshSkills(options).refreshed).toEqual([]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('skipped skill refresh'));
  expect(read(registry)).toBe(raw);
  expect(read(doc(target('codex')))).toBe(legacySkill);
});

test('a newly shipped asset cannot overwrite an unregistered user file even on quiet refresh', () => {
  const { fs, doc, target, options, read, warn } = skillFixture();
  const dest = target('agents');
  const personal = path.join(dest, 'rules', 'guide');
  fs.writeFileSync(doc(dest), legacySkill);
  fs.writeFileSync(personal, 'mine');
  adoptLegacySkills(options);
  fs.writeFileSync(path.join(options.templates, 'delegator', 'rules', 'guide'), 'theirs');
  const result = maybeRefreshSkills({ ...options, quiet: true });
  expect(result.skipped).toMatchObject([{ reason: 'foreign-files', path: dest, files: ['rules/guide'] }]);
  expect(warn).not.toHaveBeenCalled();
  expect(read(personal)).toBe('mine');
  expect(read(doc(dest))).toBe(legacySkill);
});

test('a partial refresh keeps the old stamp, claims copied assets and can finish on the next run', () => {
  const { fs, options, target, doc, read, warn, registry } = skillFixture();
  const dest = target('codex');
  fs.writeFileSync(doc(dest), legacySkill);
  adoptLegacySkills(options);
  fs.writeFileSync(path.join(options.templates, 'delegator', 'assets', 'guide'), 'new guide');
  const copyFileSync = vi
    .fn<typeof fs.copyFileSync>(fs.copyFileSync)
    .mockImplementationOnce(fs.copyFileSync)
    .mockImplementationOnce(() => {
      throw new Error('device full');
    });
  const ports = { ...options.ports, fs: { ...fs, copyFileSync } };
  expect(maybeRefreshSkills({ ...options, ports }).skipped).toEqual([
    { path: dest, reason: 'failed', message: 'device full' },
  ]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not refresh'));
  expect(read(doc(dest))).toBe(legacySkill);
  expect(read(path.join(dest, 'assets', 'guide'))).toBe('new guide');
  expect(registry()?.skills.delegator?.[0]?.files).toEqual(['SKILL.md', 'assets/guide']);
  expect(maybeRefreshSkills(options).refreshed).toEqual([dest]);
  expect(read(doc(dest))).toBe(currentSkill);
});

test('unavailable copies warn once, then an install prunes stale paths and their warning history', async () => {
  const { fs, target, options, doc, registry, warn } = skillFixture();
  const dest = target('claude');
  fs.writeFileSync(doc(dest), legacySkill);
  adoptLegacySkills(options);
  fs.rmSync(path.dirname(dest), { recursive: true });
  expect(maybeRefreshSkills(options).skipped).toEqual([{ path: dest, reason: 'unavailable' }]);
  maybeRefreshSkills(options);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('path unavailable'));
  const ask = { chooseTargets: async () => [], confirm: vi.fn<() => Promise<boolean>>() };
  expect((await installSkills({ ...options, ask })).pruned).toEqual([dest]);
  expect(ask.confirm).not.toHaveBeenCalled();
  expect(registry()?.skills).toEqual({});
  expect(registry()?.unavailable).toBeUndefined();
});

test('stale asset cleanup removes empty folders, keeps user siblings and rejects unsafe registry paths', () => {
  const { fs, target, options, read, ports } = skillFixture();
  const dest = target('agents');
  const source = path.join(options.templates, 'delegator');
  fs.writeFileSync(path.join(dest, 'old', 'a'), 'retired');
  fs.writeFileSync(path.join(dest, 'shared', 'b'), 'retired');
  fs.writeFileSync(path.join(dest, 'shared', 'notes'), 'user');
  const outside = path.join(dest, '..', 'other');
  fs.writeFileSync(outside, 'sibling');
  placeSkill(source, dest, ['old/a', 'shared/b', '../other', 'C:/unsafe'], ports);
  expect(fs.existsSync(path.join(dest, 'old'))).toBe(false);
  expect(fs.existsSync(path.join(dest, 'shared', 'b'))).toBe(false);
  expect(read(path.join(dest, 'shared', 'notes'))).toBe('user');
  expect(read(outside)).toBe('sibling');
  expect(() => placeSkill(source, source, [], ports)).toThrow('same directory');
  expect(() => placeSkill('missing', dest, [], ports)).toThrow('template not found');
});

test('host templates win over shared defaults and only real skill directories are discovered', () => {
  const { options, fs, ports, doc, cwd } = skillFixture();
  const codex = path.join(cwd, 'codex');
  const templates = { common: options.templates, codex };
  const override = path.join(codex, 'delegator');
  fs.writeFileSync(doc(override), 'codex instructions');
  fs.writeFileSync(doc(path.join(codex, 'extra')), 'extra instructions');
  fs.writeFileSync(path.join(codex, 'notes', 'README.md'), 'not a skill');
  expect(scanSkills(templates, ports)).toEqual(['delegator', 'extra']);
  expect(resolveTemplate(templates, 'codex', 'delegator', ports)).toBe(override);
  expect(resolveTemplate(templates, 'agents', 'delegator', ports)).toBe(path.join(options.templates, 'delegator'));
  expect(installSingleHarness({ ...options, templates, kind: 'claude', skill: 'extra' })).toMatchObject({
    installed: false,
    reason: 'failed',
    message: 'no template for extra',
  });
  const root = path.join(cwd, '.codex', 'skills');
  expect(basesFor({ id: 'custom', root: cwd, agents: ['codex'] }, cwd)).toEqual([root]);
  expect(basesFor({ id: 'custom', root, agents: ['codex'] }, cwd)).toEqual([root]);
});
