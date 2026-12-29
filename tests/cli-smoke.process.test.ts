import { expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createEnvWithoutCi } from './helpers/batch-a.ts';
import { makeTempDir } from './helpers/temp.ts';

const { bin } = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { bin: Record<'dlg' | 'delegator', string> };
const stale = '---\nname: delegator\nmetadata:\n  delegator-skill-version: "0.6.0"\n---\nold\n';

function fixture() {
  const cwd = makeTempDir('dlg-bin-');
  const env = createEnvWithoutCi(cwd, makeTempDir('dlg-store-'));
  const file = path.join(cwd, '.claude/skills/delegator/SKILL.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, stale);
  const run = (name: keyof typeof bin, ...args: string[]) => {
    expect(bin[name]).toBe('./dist/cli.js');
    const res = spawnSync(process.execPath, [path.resolve(bin[name]), ...args], { cwd, env, encoding: 'utf8' });
    expect(res.status).toBe(0);
    return res;
  };
  return { env, run, file };
}

test('dlg status and dry-run cleanup emit only JSON and leave stale skills alone in CI', () => {
  const { env, run, file } = fixture();
  env.CI = '1';
  const status = run('dlg', 'status', '--json');
  expect(status.stderr).toBe('');
  expect(JSON.parse(status.stdout)).toEqual([]);
  const clean = run('dlg', 'clean', '--worktrees', '--dry-run', '--json');
  expect(clean.stderr).toBe('');
  expect(JSON.parse(clean.stdout)).toMatchObject({ dryRun: true, dropped: 0 });
  expect(fs.readFileSync(file, 'utf8')).toBe(stale);
});

test('delegator refreshes a legacy skill without a non-TTY update notification outside CI', () => {
  const { run, file } = fixture();
  const result = run('delegator', 'status');
  expect(result.stderr.trim()).toMatch(/^@rizias\/delegator: refreshed 1 skill\(s\) \([^)]+\)$/);
  expect(result.stdout).not.toMatch(/update available|npm install/i);
  expect(fs.readFileSync(file, 'utf8')).toBe(fs.readFileSync('skills/delegator/SKILL.md', 'utf8'));
});
