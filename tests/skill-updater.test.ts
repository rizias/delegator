import { afterAll, expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { adoptLegacySkills, installSingleHarness, maybeRefreshSkills } from '../src/skills/updater.ts';
import { readRegistry } from '../src/skills/updaterState.ts';
import { readStamp } from '../src/skills/updaterFiles.ts';
import { cleanupTempDirs, makeTempDir } from './helpers/git.ts';
import { repoRoot } from './helpers/cli.ts';

afterAll(() => cleanupTempDirs());

const pkgName = '@rizias/delegator';
const templates = path.join(repoRoot, 'skills');

test('dlg init --json does not hang on non-TTY stdin and preserves exact JSON fields', () => {
  const home = makeTempDir('dlg-init-home-');
  const dlgHome = makeTempDir('dlg-init-dlg-');
  const cwd = makeTempDir('dlg-init-cwd-');
  const res = spawnSync(process.execPath, [path.join(repoRoot, 'dist', 'cli.js'), 'init', '--json'], {
    cwd,
    input: '',
    encoding: 'utf8',
    env: { ...process.env, CI: '1', HOME: home, USERPROFILE: home, DELEGATOR_HOME: dlgHome },
  });
  expect(res.status, res.stderr).toBe(0);
  const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
  expect(Object.keys(parsed).sort()).toEqual([
    'configPath',
    'created',
    'runtimesCreated',
    'runtimesPath',
    'secretsCreated',
    'secretsPath',
  ]);
  expect(parsed.created).toBe(true);
  expect(parsed.runtimesCreated).toBe(true);
  expect(parsed.secretsCreated).toBe(true);
});

const harnessCases: ReadonlyArray<['claude-code' | 'codex' | 'agent-skills' | 'agents-skills', string, string[]]> = [
  ['claude-code', '.claude/skills/delegator/SKILL.md', ['.codex', '.agents']],
  ['codex', '.codex/skills/delegator/SKILL.md', ['.claude', '.agents']],
  ['agent-skills', '.agents/skills/delegator/SKILL.md', ['.claude', '.codex']],
  ['agents-skills', '.agents/skills/delegator/SKILL.md', ['.claude', '.codex']],
];

test.each(harnessCases)(
  'dlg skill install %s installs only into its own harness and updates registry',
  (host, rel, others) => {
    const home = makeTempDir('dlg-skill-home-');
    const dlgHome = makeTempDir('dlg-skill-dlg-');
    const res = spawnSync(
      process.execPath,
      [path.join(repoRoot, 'dist', 'cli.js'), 'skill', 'install', host, '--json'],
      {
        cwd: home,
        encoding: 'utf8',
        env: { ...process.env, CI: '1', HOME: home, USERPROFILE: home, DELEGATOR_HOME: dlgHome },
      },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(fs.existsSync(path.join(home, rel))).toBe(true);
    expect(others.map((dir) => fs.existsSync(path.join(home, dir)))).toEqual([false, false]);
    const registry = readRegistry(dlgHome);
    expect(registry[pkgName]?.skills.delegator?.length).toBe(1);
  },
);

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

test('installSingleHarness skips unrecorded foreign SKILL.md without overwriting it', () => {
  const home = makeTempDir('dlg-foreign-home-');
  const stateDir = makeTempDir('dlg-foreign-state-');
  const destDir = path.join(home, '.agents', 'skills', 'delegator');
  fs.mkdirSync(destDir, { recursive: true });
  const foreignContent = '---\nname: delegator\ndescription: user file\n---\nuser body\n';
  fs.writeFileSync(path.join(destDir, 'SKILL.md'), foreignContent, 'utf8');

  const outcome = installSingleHarness({
    pkgName,
    version: '0.7.0',
    templates,
    stateDir,
    skill: 'delegator',
    kind: 'agents',
    homeDir: home,
  });
  expect(outcome.installed).toBe(false);
  expect(fs.readFileSync(path.join(destDir, 'SKILL.md'), 'utf8')).toBe(foreignContent);
});

test('readStamp accepts both top-level and legacy nested metadata stamps and ignores body', () => {
  expect(readStamp('---\nname: delegator\ndelegator-skill-version: 0.7.0\n---\nbody\n', 'delegator')).toBe('0.7.0');
  expect(
    readStamp('---\nname: delegator\nmetadata:\n  delegator-skill-version: "2026-12-23T21:00:00Z"\n---\n', 'delegator'),
  ).toBe('2026-12-23T21:00:00Z');
  expect(readStamp('---\nname: delegator\n---\ndelegator-skill-version: 9.9.9\n', 'delegator')).toBeUndefined();
});

test('update-notifier stays silent under CI and non-TTY stdout', () => {
  const home = makeTempDir('dlg-notify-home-');
  const dlgHome = makeTempDir('dlg-notify-dlg-');
  const cacheDir = path.join(home, '.config', 'configstore', 'update-notifier-@rizias');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(
    path.join(cacheDir, 'delegator.json'),
    JSON.stringify({
      optOut: false,
      lastUpdateCheck: Date.now(),
      update: { latest: '99.0.0', current: '0.6.1', type: 'major', name: pkgName },
    }),
    'utf8',
  );
  const resCi = spawnSync(process.execPath, [path.join(repoRoot, 'dist', 'cli.js'), 'status', '--json'], {
    cwd: home,
    encoding: 'utf8',
    env: { ...process.env, CI: '1', HOME: home, USERPROFILE: home, DELEGATOR_HOME: dlgHome },
  });
  expect(resCi.status).toBe(0);
  expect(resCi.stderr).toBe('');

  const resNonTty = spawnSync(process.execPath, [path.join(repoRoot, 'dist', 'cli.js'), 'status'], {
    cwd: home,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, DELEGATOR_HOME: dlgHome },
  });
  expect(resNonTty.status).toBe(0);
  expect(resNonTty.stderr).toBe('');
});
