import { expect, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readRegistry } from '../src/skills/updaterState.ts';
import { makeTempDir } from './helpers/git.ts';
import { repoRoot } from './helpers/cli.ts';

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
  assert.equal(res.status, 0, res.stderr);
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
    assert.equal(res.status, 0, res.stderr);
    expect(fs.existsSync(path.join(home, rel))).toBe(true);
    expect(others.map((dir) => fs.existsSync(path.join(home, dir)))).toEqual([false, false]);
    const registry = readRegistry(dlgHome);
    expect(registry[pkgName]?.skills.delegator?.length).toBe(1);
  },
);

test('CI=1 dlg skill install claude-code upgrades a 0.6.x stamped copy and preserves user files', () => {
  const home = makeTempDir('dlg-ci-legacy-home-');
  const dlgHome = makeTempDir('dlg-ci-legacy-dlg-');
  const destDir = path.join(home, '.claude', 'skills', 'delegator');
  fs.mkdirSync(destDir, { recursive: true });
  const oldSkill =
    '---\nname: delegator\ndescription: old\nmetadata:\n  delegator-skill-version: "2026-01-01T00:00:00Z"\n---\nold\n';
  fs.writeFileSync(path.join(destDir, 'SKILL.md'), oldSkill, 'utf8');
  fs.writeFileSync(path.join(destDir, 'my-rules.md'), 'keep my rule', 'utf8');

  const res = spawnSync(
    process.execPath,
    [path.join(repoRoot, 'dist', 'cli.js'), 'skill', 'install', 'claude-code', '--json'],
    {
      cwd: home,
      encoding: 'utf8',
      env: { ...process.env, CI: '1', HOME: home, USERPROFILE: home, DELEGATOR_HOME: dlgHome },
    },
  );
  assert.equal(res.status, 0, res.stderr);
  const bundled = fs.readFileSync(path.join(templates, 'delegator', 'SKILL.md'), 'utf8');
  expect(fs.readFileSync(path.join(destDir, 'SKILL.md'), 'utf8')).toBe(bundled);
  expect(fs.readFileSync(path.join(destDir, 'my-rules.md'), 'utf8')).toBe('keep my rule');
  expect(readRegistry(dlgHome)[pkgName]?.skills.delegator?.length).toBe(1);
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
