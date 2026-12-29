import { expect, onTestFinished, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { adoptLegacySkills, installSingleHarness, maybeRefreshSkills } from '../src/skills/updater.ts';
import { readRegistry, writeRegistry } from '../src/skills/updaterState.ts';
import { placeSkill, readStamp } from '../src/skills/updaterFiles.ts';
import { tryAcquireSlot } from '../src/semaphore.ts';
import { makeTempDir } from './helpers/temp.ts';
import { repoRoot } from './helpers/cli.ts';
import { createRuntimePorts } from '../src/default-ports.ts';
import { createFakeClock } from './helpers/ports.ts';
import { createRenameAfterCallsFault, createRenameFailFirstNFault, createRenameFault } from './helpers/wave4.ts';

const pkgName = '@rizias/delegator';
const templates = path.join(repoRoot, 'skills');

test('adoptLegacySkills adopts 0.6.x copy with metadata stamp and keeps sibling user files', () => {
  const home = makeTempDir('dlg-legacy-home-');
  const stateDir = makeTempDir('dlg-legacy-state-');
  const legacyDir = path.join(home, '.claude', 'skills', 'delegator');
  const unrelatedDir = path.join(home, '.codex', 'skills', 'delegator');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.mkdirSync(unrelatedDir, { recursive: true });

  const oldSkill =
    '---\nname: delegator\ndescription: old\nmetadata:\n  delegator-skill-version: "2026-01-01T00:00:00Z"\n---\nold\n';
  const unrelatedSkill = '---\nname: delegator\ndescription: user own\n---\ncustom notes\n';
  const userNote = 'keep my rule';
  fs.writeFileSync(path.join(legacyDir, 'SKILL.md'), oldSkill, 'utf8');
  fs.writeFileSync(path.join(legacyDir, 'my-rules.md'), userNote, 'utf8');
  fs.writeFileSync(path.join(unrelatedDir, 'SKILL.md'), unrelatedSkill, 'utf8');

  const adopted = adoptLegacySkills({ pkgName, version: '0.7.0', skill: 'delegator', stateDir, homeDir: home });
  expect(adopted.length).toBe(1);
  expect(readRegistry(stateDir)[pkgName]?.skills.delegator?.[0]?.files).toEqual(['SKILL.md']);

  const refresh = maybeRefreshSkills({ pkgName, version: '0.7.0', templates, stateDir, quiet: true });
  expect(refresh.refreshed.length).toBe(1);
  const bundled = fs.readFileSync(path.join(templates, 'delegator', 'SKILL.md'), 'utf8');
  expect(fs.readFileSync(path.join(legacyDir, 'SKILL.md'), 'utf8')).toBe(bundled);
  expect(fs.readFileSync(path.join(legacyDir, 'my-rules.md'), 'utf8')).toBe(userNote);
  expect(fs.readFileSync(path.join(unrelatedDir, 'SKILL.md'), 'utf8')).toBe(unrelatedSkill);
});

test('installSingleHarness upgrades 0.6.x stamped copy and skips unstamped foreign SKILL.md', () => {
  const home = makeTempDir('dlg-single-home-');
  const stateDir = makeTempDir('dlg-single-state-');
  const claudeDir = path.join(home, '.claude', 'skills', 'delegator');
  fs.mkdirSync(claudeDir, { recursive: true });
  const oldSkill =
    '---\nname: delegator\ndescription: old\nmetadata:\n  delegator-skill-version: "2026-01-01T00:00:00Z"\n---\nold\n';
  fs.writeFileSync(path.join(claudeDir, 'SKILL.md'), oldSkill, 'utf8');
  fs.writeFileSync(path.join(claudeDir, 'my-rules.md'), 'keep', 'utf8');

  const upgraded = installSingleHarness({
    pkgName,
    version: '0.7.0',
    templates,
    stateDir,
    skill: 'delegator',
    kind: 'claude',
    homeDir: home,
  });
  expect(upgraded.installed).toBe(true);
  const bundled = fs.readFileSync(path.join(templates, 'delegator', 'SKILL.md'), 'utf8');
  expect(fs.readFileSync(path.join(claudeDir, 'SKILL.md'), 'utf8')).toBe(bundled);
  expect(fs.readFileSync(path.join(claudeDir, 'my-rules.md'), 'utf8')).toBe('keep');

  const agentsDir = path.join(home, '.agents', 'skills', 'delegator');
  fs.mkdirSync(agentsDir, { recursive: true });
  const foreignContent = '---\nname: delegator\ndescription: user file\n---\nuser body\n';
  fs.writeFileSync(path.join(agentsDir, 'SKILL.md'), foreignContent, 'utf8');
  const skipped = installSingleHarness({
    pkgName,
    version: '0.7.0',
    templates,
    stateDir,
    skill: 'delegator',
    kind: 'agents',
    homeDir: home,
  });
  expect(skipped.installed).toBe(false);
  expect(fs.readFileSync(path.join(agentsDir, 'SKILL.md'), 'utf8')).toBe(foreignContent);
});

test('readStamp accepts both top-level and legacy nested metadata stamps and ignores body', () => {
  expect(readStamp('---\nname: delegator\ndelegator-skill-version: 0.7.0\n---\nbody\n', 'delegator')).toBe('0.7.0');
  expect(
    readStamp('---\nname: delegator\nmetadata:\n  delegator-skill-version: "2026-12-23T21:00:00Z"\n---\n', 'delegator'),
  ).toBe('2026-12-23T21:00:00Z');
  expect(readStamp('---\nname: delegator\n---\ndelegator-skill-version: 9.9.9\n', 'delegator')).toBeUndefined();
});

test.each(['{broken', '[]', '"text"', '42'])(
  'readRegistry throws on corrupt payload %s and updaters never overwrite it',
  (corrupt) => {
    const home = makeTempDir('dlg-corrupt-home-');
    const stateDir = makeTempDir('dlg-corrupt-state-');
    const regFile = path.join(stateDir, 'skills-registry.json');
    fs.writeFileSync(regFile, corrupt, 'utf8');

    expect(() => readRegistry(stateDir)).toThrow(/skills-registry\.json/);
    const installRes = installSingleHarness({
      pkgName,
      version: '0.7.0',
      templates,
      stateDir,
      skill: 'delegator',
      kind: 'claude',
      homeDir: home,
    });
    expect(installRes.installed).toBe(false);
    expect(adoptLegacySkills({ pkgName, version: '0.7.0', skill: 'delegator', stateDir, homeDir: home })).toEqual([]);
    expect(maybeRefreshSkills({ pkgName, version: '0.7.0', templates, stateDir, quiet: true })).toEqual({
      refreshed: [],
      skipped: [],
    });
    expect(fs.readFileSync(regFile, 'utf8')).toBe(corrupt);
  },
);

test('readRegistry returns empty object when skills-registry.json does not exist', () => {
  const stateDir = makeTempDir('dlg-missing-reg-');
  expect(readRegistry(stateDir)).toEqual({});
});

test('writeRegistry and placeSkill retry on transient EBUSY and clean up .tmp on persistent failure', () => {
  const stateDir = makeTempDir('dlg-reg-retry-');
  const recoverFault = createRenameFailFirstNFault('skills-registry.json', 2, 'EBUSY', 'transient busy');
  const recoverPorts = createRuntimePorts({ clock: createFakeClock(), fs: recoverFault.fs });
  writeRegistry(stateDir, { [pkgName]: { version: '0.6.9', skills: {} } }, recoverPorts);
  expect(recoverFault.calls()).toBe(3);
  expect(readRegistry(stateDir, recoverPorts)[pkgName]?.version).toBe('0.6.9');
  expect(fs.readdirSync(stateDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);

  const clock = createFakeClock();
  const failFirst = createRenameAfterCallsFault('skills-registry.json', 2, 'EBUSY', 'busy');
  const failPorts = createRuntimePorts({ clock, fs: failFirst.fs });
  writeRegistry(stateDir, { [pkgName]: { version: '0.7.0', skills: {} } }, failPorts);
  expect(() => writeRegistry(stateDir, { [pkgName]: { version: '0.7.1', skills: {} } }, failPorts)).toThrow(/busy/);
  expect(failFirst.calls()).toBeGreaterThan(2);
  expect(fs.readdirSync(stateDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);

  const dest = makeTempDir('dlg-place-retry-');
  const tmpl = path.join(templates, 'delegator');
  const placeFault = createRenameFault('SKILL.md', 'EACCES', 'locked');
  const placePorts = createRuntimePorts({ clock: createFakeClock(), fs: placeFault.fs });
  expect(() => placeSkill(tmpl, dest, [], placePorts)).toThrow(/locked/);
  expect(placeFault.calls()).toBeGreaterThan(1);
  expect(fs.readdirSync(dest).filter((f) => f.endsWith('.tmp'))).toEqual([]);
});

test('held skills-registry lock prevents concurrent writes from clobbering registry', () => {
  const home = makeTempDir('dlg-lock-home-');
  const stateDir = makeTempDir('dlg-lock-state-');
  process.env.DELEGATOR_HOME = stateDir;
  const reg = { [pkgName]: { version: '0.7.0', skills: { delegator: [] } } };
  writeRegistry(stateDir, reg);
  const clock = createFakeClock();
  const ports = createRuntimePorts({ clock });
  const slot = tryAcquireSlot('skills-registry', { limit: 1, runId: 'other' });
  onTestFinished(() => slot?.release());
  expect(slot).not.toBeNull();

  const installRes = installSingleHarness({
    pkgName,
    version: '0.7.0',
    templates,
    stateDir,
    skill: 'delegator',
    kind: 'claude',
    homeDir: home,
    ports,
  });
  expect(installRes.installed).toBe(false);
  expect(readRegistry(stateDir)).toEqual(reg);
});
