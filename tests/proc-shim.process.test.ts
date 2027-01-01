import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { defaultSpawn } from '../src/default-ports.ts';
import { WINDOWS_SAFE_PATH_LIMIT } from '../src/proc.ts';
import { envWithPath } from './helpers/batch-c.ts';
import { makeTempDir } from './helpers/temp.ts';

async function run(command: string, args: string[], searchPath: string) {
  const lines: string[] = [];
  const child = defaultSpawn.spawnStreaming({ command, args, cwd: process.cwd(), env: { PATH: searchPath } }, (line) =>
    lines.push(line),
  );
  expect((await child.wait()).exitCode).toBe(0);
  return lines;
}

test('absolute executables resolve and run with empty PATH', async () => {
  const opts = { env: envWithPath(''), bypassCache: true };
  const binary = defaultSpawn.resolveBinary(process.execPath, opts);
  expect(binary).toBe(process.execPath);
  expect(defaultSpawn.resolveBinary(process.execPath + '.missing', opts)).toBeNull();
  expect(defaultSpawn.resolveBinary(process.cwd(), opts)).toBeNull();
  expect(await run(binary!, ['--version'], '')).toEqual([process.version]);
});

test.skipIf(process.platform !== 'win32')('earlier cmd beats later exe and ignores extensionless shim', async () => {
  const first = makeTempDir('dlg-first-');
  const second = makeTempDir('dlg-second-');
  const name = 'dlg-path-worker';
  const cmd = path.join(first, name + '.cmd');
  fs.writeFileSync(path.join(first, name), '#!/bin/sh\nexit 1\n');
  fs.writeFileSync(cmd, '@echo off\r\necho first-path-command\r\n');
  fs.writeFileSync(path.join(second, name + '.exe'), '');
  const search = [first, second, process.env.PATH].join(path.delimiter);
  const binary = defaultSpawn.resolveBinary(name, { env: envWithPath(search), bypassCache: true });
  expect(fs.realpathSync.native(binary!)).toBe(fs.realpathSync.native(cmd));
  expect(await run(binary!, [], search)).toEqual(['first-path-command']);
});

test('spawnStreaming compresses a bloated duplicated PATH so nested command lookups succeed', async () => {
  const toolDir = makeTempDir('dlg-long-path-tool-');
  const dupEntries = Array.from({ length: 18 }, (_, i) => path.join(toolDir, `dup-entry-${i}`));
  const repeated = Array.from({ length: 12 }, () => dupEntries.join(path.delimiter)).join(path.delimiter);
  const rawPath = [toolDir, repeated, process.env.PATH ?? process.env.Path ?? ''].join(path.delimiter);
  expect(rawPath.length).toBeGreaterThan(8191);
  const lines = await run(
    process.execPath,
    [
      '-e',
      [
        'const keys = Object.keys(process.env).filter((k) => k.toLowerCase() === "path");',
        'const value = process.env.PATH ?? "";',
        'console.log(JSON.stringify({ keys, len: value.length, hasTool: value.includes(process.argv[1]) }));',
      ].join(' '),
      toolDir,
    ],
    rawPath,
  );
  const parsed = JSON.parse(lines[0]!) as { keys: string[]; len: number; hasTool: boolean };
  expect(parsed.hasTool).toBe(true);
  expect(parsed.len).toBeLessThan(WINDOWS_SAFE_PATH_LIMIT);
  expect(parsed.len).toBeLessThan(rawPath.length);
  expect(parsed.keys).toEqual(['PATH']);
});

test.skipIf(process.platform !== 'win32')('nested cmd invocation succeeds with a bloated duplicated PATH', async () => {
  const toolDir = makeTempDir('dlg-nested-cmd-');
  const outer = path.join(toolDir, 'outer.cmd');
  const inner = path.join(toolDir, 'inner.cmd');
  fs.writeFileSync(inner, '@echo off\r\necho nested-ok\r\n');
  fs.writeFileSync(outer, '@echo off\r\ncmd /d /c inner.cmd\r\n');
  const dupEntries = Array.from({ length: 18 }, (_, i) => path.join(toolDir, `dup-entry-${i}`));
  const repeated = Array.from({ length: 12 }, () => dupEntries.join(path.delimiter)).join(path.delimiter);
  const rawPath = [toolDir, repeated, process.env.PATH ?? process.env.Path ?? ''].join(path.delimiter);
  expect(rawPath.length).toBeGreaterThan(8191);
  expect(await run(outer, [], rawPath)).toEqual(['nested-ok']);
});
