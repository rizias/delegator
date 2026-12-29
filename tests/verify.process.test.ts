import fs from 'node:fs';
import path from 'node:path';
import { expect, onTestFailed, test, vi } from 'vitest';
import { defaultVerifier, defaultVerifyPorts } from '../src/default-ports.ts';
import { processAlive } from '../src/proc.ts';
import { createVerifier } from '../src/verify.ts';
import { killPidSafe } from './helpers/batch-b.ts';
import { createManualTimeoutClock } from './helpers/ports.ts';
import { makeTempDir } from './helpers/temp.ts';

test('defaultVerifier captures real shell output and exit status in the log file', async () => {
  const dir = makeTempDir('dlg-verify-');
  const command = "printf 'verify-ok'; exit 0";
  const win = "[Console]::Write('verify-ok'); exit 0";
  const { build, test: tests, lint } = await defaultVerifier.runVerification({ build: { command, win } }, dir, dir);
  expect(build).toMatchObject({
    status: 'passed',
    exitCode: 0,
    outputFile: path.join(dir, 'verify-build.log'),
    outputTail: 'verify-ok',
  });
  expect(fs.readFileSync(build.outputFile!, 'utf8')).toBe('verify-ok');
  expect([tests.status, lint.status]).toEqual(['skipped', 'skipped']);
});

test('timeout kills a live grandchild process tree once ready without blind sleeps', { timeout: 15_000 }, async () => {
  const dir = makeTempDir('dlg-interrupted-');
  const pidFile = path.join(dir, 'grandchild.pid');
  const tmpFile = path.join(dir, 'grandchild.pid.tmp');
  const lingerScript = [
    "const fs = require('node:fs');",
    `fs.writeFileSync(${JSON.stringify(tmpFile)}, String(process.pid));`,
    `fs.renameSync(${JSON.stringify(tmpFile)}, ${JSON.stringify(pidFile)});`,
    'setInterval(() => {}, 60000);',
  ].join(' ');
  fs.writeFileSync(path.join(dir, 'linger.cjs'), lingerScript);
  const { clock, fireTimeout } = createManualTimeoutClock();
  const verifier = createVerifier({ ...defaultVerifyPorts, clock });
  const lint = { command: 'node linger.cjs & wait', win: 'node linger.cjs' };
  const pending = verifier.runVerification({ lint, timeoutMs: 30_000 }, dir, dir);
  const pid = await vi.waitFor(
    () => {
      const value = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(value).toBeGreaterThan(0);
      return value;
    },
    { interval: 15, timeout: 10_000 },
  );
  onTestFailed(() => killPidSafe(pid));
  expect(processAlive(pid)).toBe(true);
  fireTimeout();
  const result = await pending;
  expect(processAlive(pid)).toBe(false);
  expect(result.lint).toMatchObject({
    status: 'failed',
    exitCode: 1,
    outputTail: 'verification timed out after 30000ms',
  });
});
