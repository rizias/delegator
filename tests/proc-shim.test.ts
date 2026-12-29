import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { envWithPath } from './helpers/batch-c.ts';

const { preferExecutableSibling } = await import('../src/proc.ts');

interface ProbeResult {
  resolved: string | null;
  available?: boolean;
  missing?: boolean;
  directory?: boolean;
  lines?: string[];
  exitCode?: number | null;
}

function probe(body: string, searchPath: string): ProbeResult {
  const env = envWithPath(searchPath);
  const procUrl = JSON.stringify(new URL('../dist/proc.js', import.meta.url).href);
  const regUrl = JSON.stringify(new URL('../dist/registry.js', import.meta.url).href);
  const script = [
    `import { resolveBinary, spawnStreaming } from ${procUrl};`,
    `import { binaryOnPath } from ${regUrl};`,
    body,
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    env,
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as ProbeResult;
}

test('a .ps1 shim resolves to its runnable .cmd sibling when present', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-shim-'));
  const ps1 = path.join(dir, 'codex.ps1');
  const cmd = path.join(dir, 'codex.cmd');
  fs.writeFileSync(ps1, '# powershell shim');
  fs.writeFileSync(cmd, '@echo off');
  assert.equal(preferExecutableSibling(ps1), cmd, 'should hand back the .cmd, not the unspawnable .ps1');
});

test('a lone .ps1 shim with no runnable sibling is returned unchanged (PowerShell fallback handles it)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-shim-'));
  const ps1 = path.join(dir, 'tool.ps1');
  fs.writeFileSync(ps1, '# powershell shim');
  assert.equal(preferExecutableSibling(ps1), ps1);
});

test('non-.ps1 paths and null pass through untouched', () => {
  assert.equal(preferExecutableSibling('C:\\bin\\git.exe'), 'C:\\bin\\git.exe');
  assert.equal(preferExecutableSibling('/usr/bin/codex'), '/usr/bin/codex');
  assert.equal(preferExecutableSibling(null), null);
});

test('absolute command paths are available and runnable without a PATH lookup command', () => {
  const result = probe(
    [
      'const lines = [];',
      'const command = process.execPath;',
      'const spec = { command, args: ["-e", "console.log(\\"absolute\\")"], cwd: process.cwd(), env: {} };',
      'const child = spawnStreaming(spec, (line) => lines.push(line));',
      'const exit = await child.wait();',
      'console.log(JSON.stringify({',
      '  resolved: resolveBinary(command),',
      '  available: binaryOnPath(command),',
      '  missing: binaryOnPath(command + ".missing"),',
      '  directory: binaryOnPath(process.cwd()),',
      '  lines,',
      '  exitCode: exit.exitCode,',
      '}));',
    ].join('\n'),
    '',
  );
  assert.equal(result.resolved, process.execPath);
  assert.equal(result.available, true);
  assert.equal(result.missing, false);
  assert.equal(result.directory, false);
  assert.deepEqual(result.lines, ['absolute']);
  assert.equal(result.exitCode, 0);
});

test(
  'Windows runs an earlier PATH cmd shim before a later exe and ignores extensionless shims',
  { skip: process.platform !== 'win32' },
  () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-path-order-'));
    const first = path.join(dir, 'first');
    const second = path.join(dir, 'second');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    const name = 'dlg-path-worker';
    const command = path.join(first, `${name}.cmd`);
    fs.writeFileSync(path.join(first, name), '#!/bin/sh\nexit 1\n');
    fs.writeFileSync(command, '@echo off\r\necho first-path-command\r\n');
    fs.writeFileSync(path.join(second, `${name}.exe`), '');
    const result = probe(
      [
        'const lines = [];',
        `const command = ${JSON.stringify(name)};`,
        'const child = spawnStreaming({ command, args: [], cwd: process.cwd(), env: {} }, (line) => lines.push(line));',
        'const exit = await child.wait();',
        'console.log(JSON.stringify({',
        '  resolved: resolveBinary(command),',
        '  available: binaryOnPath(command),',
        '  lines,',
        '  exitCode: exit.exitCode,',
        '}));',
      ].join('\n'),
      [first, second, process.env.PATH ?? process.env.Path ?? ''].join(path.delimiter),
    );
    assert.equal(result.resolved, command);
    assert.equal(result.available, true);
    assert.deepEqual(result.lines, ['first-path-command']);
    assert.equal(result.exitCode, 0);
  },
);

test('Windows recognizes a COM executable before a later PATH exe', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-path-com-'));
  const first = path.join(dir, 'first');
  const second = path.join(dir, 'second');
  fs.mkdirSync(first);
  fs.mkdirSync(second);
  const name = 'dlg-com-worker';
  const command = path.join(first, `${name}.com`);
  fs.writeFileSync(command, '');
  fs.writeFileSync(path.join(second, `${name}.exe`), '');
  const result = probe(
    `console.log(JSON.stringify({ resolved: resolveBinary(${JSON.stringify(name)}) }));`,
    [first, second, process.env.PATH ?? process.env.Path ?? ''].join(path.delimiter),
  );
  assert.equal(result.resolved, command);
});
