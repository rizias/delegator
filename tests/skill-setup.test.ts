import path from 'node:path';
import { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { expect, test, vi } from 'vitest';
import { runInteractiveSkillInstall, runUpdate } from '../src/skills/setup.ts';
import { toSlash } from '../src/skills/updaterState.ts';
import { skillFixture, legacySkill, currentSkill } from './helpers/skill-fixture.ts';

const terminal = vi.hoisted(() => vi.fn<typeof import('node:readline').createInterface>());
vi.mock('node:readline', async (original) => {
  const actual = await original<typeof import('node:readline')>();
  return { ...actual, default: { ...actual, createInterface: terminal } };
});

function answers(...lines: string[]) {
  terminal.mockImplementationOnce(() => createInterface({ input: Readable.from([lines.join('\n') + '\n']) }));
}

test('global setup normalizes and deduplicates selected harnesses and displays the install plan', async () => {
  const { cwd, ports, stdout, target, doc, read, registry } = skillFixture();
  answers('1', ' Codex, unknown, CLAUDE, codex ', 'YES');
  const report = await runInteractiveSkillInstall(cwd, ports);
  expect(report.installed).toEqual([target('codex'), target('claude')]);
  expect(read(doc(target('codex')))).toBe(currentSkill);
  expect(registry()?.skills.delegator).toHaveLength(2);
  expect(stdout.mock.calls.flat().join('')).toContain('install 1 skill(s) into 2 path(s)');
});

test.each([
  ['blank scope', ['']],
  ['outside menu', ['9']],
  ['unknown harness', ['1', 'invalid']],
  ['blank custom directory', ['3', '  ']],
  ['declined plan', ['2', '', 'agents', 'no']],
])('setup makes no changes for %s', async (_, input) => {
  const { cwd, ports, registry } = skillFixture();
  answers(...input);
  expect(await runInteractiveSkillInstall(cwd, ports)).toMatchObject({ installed: [], skipped: [] });
  expect(registry()).toBeUndefined();
});

test('project setup leaves conflicting files alone when overwrite is declined', async () => {
  const { fs, cwd, ports, target, doc, read, stdout } = skillFixture();
  const dest = target('agents', cwd);
  fs.writeFileSync(doc(dest), 'personal instructions');
  answers('2', '', 'agents', 'y', '');
  const result = await runInteractiveSkillInstall(cwd, ports);
  expect(result.installed).toEqual([]);
  expect(result.skipped).toMatchObject([{ path: dest, reason: 'foreign-files', files: ['SKILL.md'] }]);
  expect(read(doc(dest))).toBe('personal instructions');
  expect(stdout.mock.calls.flat().join('')).toContain('overwrite?');
});

test('a custom install overwrites only the explicitly approved collision', async () => {
  const { cwd, ports, fs, doc, read } = skillFixture();
  const root = path.resolve('custom skills');
  const dest = path.join(root, 'delegator');
  fs.writeFileSync(doc(dest), 'previous');
  fs.writeFileSync(path.join(dest, 'notes'), 'preserve');
  answers('3', root, 'y', 'yes');
  expect((await runInteractiveSkillInstall(cwd, ports)).installed).toEqual([toSlash(dest)]);
  expect(read(doc(dest))).toBe(currentSkill);
  expect(read(path.join(dest, 'notes'))).toBe('preserve');
});

test('an install reports a failed target and still installs into the other project harness', async () => {
  const { cwd, ports, fs, target, warn } = skillFixture();
  const root = path.resolve('another project');
  const failCopy = vi.fn<typeof fs.copyFileSync>(fs.copyFileSync).mockImplementationOnce(() => {
    throw new Error('device full');
  });
  answers('2', root, 'claude,agents', 'yes');
  const result = await runInteractiveSkillInstall(cwd, { ...ports, fs: { ...fs, copyFileSync: failCopy } });
  expect(result.installed).toEqual([target('agents', root)]);
  expect(result.skipped).toEqual([{ path: target('claude', root), reason: 'failed', message: 'device full' }]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('device full'));
});

test('init bypasses prompts for interactive JSON and for noninteractive text output', async () => {
  const { run, notify } = skillFixture();
  terminal.mockClear();
  const first = await run(['init', '--json']);
  expect(JSON.parse(first.stdout)).toMatchObject({ created: true, secretsCreated: true, runtimesCreated: true });
  const second = await run(['init'], false);
  expect(second.stdout).toContain('already existed');
  expect(second.stdout).toContain('next steps');
  expect(terminal).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

test('CI skips both startup tasks while JSON quietly refreshes stale skills without notification', async () => {
  const { run, fs, doc, target, read, warn, notify } = skillFixture();
  const file = doc(target('codex'));
  fs.writeFileSync(file, legacySkill);
  expect((await run(['--help'], true, true)).exitCode).toBe(0);
  expect(read(file)).toBe(legacySkill);
  expect((await run(['skill', 'show', '--json'])).exitCode).toBe(0);
  expect(read(file)).toBe(currentSkill);
  expect(warn).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
  await run(['--help']);
  expect(notify).toHaveBeenCalledWith({
    pkg: { name: '@rizias/delegator', version: '2.0.0' },
    updateCheckInterval: 86400000,
  });
});

test('self-update uses the Windows npm shim and keeps installer output out of JSON', () => {
  const { ports, warn } = skillFixture();
  const spawnSync = vi
    .fn<typeof ports.proc.spawnSync>()
    .mockReturnValue({ status: 7, stdout: null, stderr: ' denied\n' });
  const proc = { ...ports.proc, platform: 'win32' as const, spawnSync };
  expect(runUpdate({ json: true, ports: { ...ports, proc } })).toBe(7);
  expect(spawnSync).toHaveBeenCalledWith(
    'npm.cmd',
    ['i', '-g', '@rizias/delegator@latest'],
    expect.objectContaining({ shell: true, stdio: ['inherit', 'ignore', 'pipe'] }),
  );
  expect(warn).toHaveBeenCalledWith('denied');
});
