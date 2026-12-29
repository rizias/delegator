import { expect, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { captureCli } from './helpers/in-memory-ports.ts';
import { integration } from './helpers/integration.ts';
import { readRegistry, type SkillFsPorts } from '../src/skills/updaterState.ts';
import { makeTempDir } from './helpers/temp.ts';

const pkgName = '@rizias/delegator';
const templates = path.resolve('skills');

function harness() {
  const { home: dlgHome, ports, clock } = integration();
  const home = makeTempDir('dlg-harness-');
  const skillPorts: SkillFsPorts = { fs: ports.fs, clock, proc: ports.proc, configHome: dlgHome, homeDir: home };
  const run = (args: string[], env: NodeJS.ProcessEnv = { CI: '1' }) =>
    captureCli(args, {
      ports,
      cwd: home,
      isTTY: false,
      env: { ...env, HOME: home, USERPROFILE: home, DELEGATOR_HOME: dlgHome },
    });
  const registry = () => readRegistry(dlgHome, skillPorts)[pkgName]?.skills.delegator;
  return { home, run, registry, ports };
}

test('dlg init --json does not hang on non-TTY stdin and preserves exact JSON fields', async () => {
  const { run } = harness();
  const res = await run(['init', '--json']);
  assert.equal(res.exitCode, 0, res.stderr);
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
  async (host, rel, others) => {
    const { home, run, registry } = harness();
    const res = await run(['skill', 'install', host, '--json']);
    assert.equal(res.exitCode, 0, res.stderr);
    expect(fs.existsSync(path.join(home, rel))).toBe(true);
    expect(others.map((dir) => fs.existsSync(path.join(home, dir)))).toEqual([false, false]);
    expect(registry()).toHaveLength(1);
  },
);

test('CI=1 dlg skill install claude-code upgrades a 0.6.x stamped copy and preserves user files', async () => {
  const { home, run, registry } = harness();
  const destDir = path.join(home, '.claude', 'skills', 'delegator');
  fs.mkdirSync(destDir, { recursive: true });
  const oldSkill =
    '---\nname: delegator\ndescription: old\nmetadata:\n  delegator-skill-version: "2026-01-01T00:00:00Z"\n---\nold\n';
  fs.writeFileSync(path.join(destDir, 'SKILL.md'), oldSkill, 'utf8');
  fs.writeFileSync(path.join(destDir, 'my-rules.md'), 'keep my rule', 'utf8');

  const res = await run(['skill', 'install', 'claude-code', '--json']);
  assert.equal(res.exitCode, 0, res.stderr);
  const bundled = fs.readFileSync(path.join(templates, 'delegator', 'SKILL.md'), 'utf8');
  expect(fs.readFileSync(path.join(destDir, 'SKILL.md'), 'utf8')).toBe(bundled);
  expect(fs.readFileSync(path.join(destDir, 'my-rules.md'), 'utf8')).toBe('keep my rule');
  expect(registry()).toHaveLength(1);
});

test('update-notifier stays silent under CI and non-TTY stdout', async () => {
  const { run, ports } = harness();
  const ci = await run(['status', '--json']);
  const nonTty = await run(['status'], {});
  expect([ci.exitCode, nonTty.exitCode]).toEqual([0, 0]);
  expect([ci.stderr, nonTty.stderr]).toEqual(['', '']);
  expect(ports.unexpectedCalls).toEqual([]);
});
