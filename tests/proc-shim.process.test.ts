import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { defaultSpawn } from '../src/default-ports.ts';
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
