import { onTestFinished, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  collectKillRequests,
  isPidAlive,
  killPidSafe,
  makeFakeWorkerBinary,
  makeRepo,
  readPidsFromFiles,
  requireDefined,
  sleep,
  waitForPidFile,
  waitForPidGone,
  withChdir,
} from './helpers/batch-b.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function startOwner(label: string): { owner: ChildProcess; home: string; pidFile: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `dlg-guardian-${label}-`));
  const home = path.join(base, 'home');
  const binDir = path.join(base, 'bin');
  fs.mkdirSync(home);
  fs.mkdirSync(binDir);
  const pidFile = path.join(base, 'worker.pid');
  makeFakeWorkerBinary(binDir, pidFile);
  const repo = makeRepo('dlg-guardian-repo-');
  const ownerScript = path.join(base, 'owner.mjs');
  const runnerUrl = JSON.stringify(pathToFileURL(path.join(root, 'dist', 'runner.js')).href);
  const registryUrl = JSON.stringify(pathToFileURL(path.join(root, 'dist', 'registry.js')).href);
  const runtimeCfg = JSON.stringify({
    sim: {
      mode: 'command',
      command: 'fakeworker',
      args: [],
      prompt: { mode: 'stdin' },
      parser: 'builtin:grok-streaming-json-events',
    },
  });
  fs.writeFileSync(
    ownerScript,
    [
      `const { executeRun } = await import(${runnerUrl});`,
      `const { _assumeBinariesForTest } = await import(${registryUrl});`,
      `_assumeBinariesForTest(['fakeworker']);`,
      `await executeRun({ workerId: 'simmer', brief: 'work forever', cwd: ${JSON.stringify(repo)},`,
      `  policy: 'review' }, {`,
      `  version: 1,`,
      `  defaults: {`,
      `    policy: 'review', budget: { wallClockMs: 600000 },`,
      `    checkpointSeconds: 90, stallSeconds: 600, silenceKillSeconds: 600,`,
      `    keepRuns: 0, queueTimeoutSeconds: 5, queuePollSeconds: 1,`,
      `    autoApply: { maxFiles: 10, maxLines: 400 },`,
      `    retries: { rateLimit: 0, server: 0 },`,
      `    breaker: { failures: 3, cooldownMs: 600000 },`,
      `    keyCooldownMs: 900000,`,
      `  },`,
      `  privacy: { sensitivePaths: [] },`,
      `  runtimes: ${runtimeCfg},`,
      `  providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },`,
      `  workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'sim' } },`,
      `  tiers: {},`,
      `});`,
    ].join('\n'),
  );
  const owner = spawn(process.execPath, [ownerScript], {
    stdio: 'ignore',
    detached: true,
    windowsHide: true,
    env: { ...process.env, CI: '1', DELEGATOR_HOME: home, PATH: binDir + path.delimiter + process.env.PATH },
  });
  owner.unref();
  return { owner, home, pidFile };
}

test('a force-killed delegator leaves no worker behind, and a neighbouring run is untouched', async () => {
  const a = startOwner('a');
  const b = startOwner('b');
  onTestFinished(() => {
    const workers = readPidsFromFiles([a.pidFile, b.pidFile]);
    [a.owner.pid, b.owner.pid, ...workers].forEach((pid) => killPidSafe(pid));
  });
  const ownerAPid = requireDefined(a.owner.pid, 'a.owner.pid');
  const ownerBPid = requireDefined(b.owner.pid, 'b.owner.pid');
  const pidA = await waitForPidFile(a.pidFile);
  const pidB = await waitForPidFile(b.pidFile);
  assert.ok(isPidAlive(pidA) && isPidAlive(pidB), 'both workers are running');

  process.kill(ownerAPid, 'SIGKILL');
  assert.ok(await waitForPidGone(pidA, 60), 'the worker of the killed delegator is stopped by its guardian');
  assert.ok(isPidAlive(pidB), 'the neighbouring run keeps its worker');
  assert.ok(
    collectKillRequests(a.home).every((k) => k.reason === 'owner-died'),
    'a marker, when the guardian had something to kill, names the cause',
  );
  assert.deepEqual(collectKillRequests(b.home), []);

  process.kill(ownerBPid, 'SIGKILL');
  assert.ok(await waitForPidGone(pidB, 60), 'the second worker is stopped once its own delegator dies');
});

test('a running guardian does not hold the directory it was started from', async () => {
  const { startGuardian } = await import('../src/guardian.ts');
  const started = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-guardian-cwd-'));
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-guardian-run-'));
  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  onTestFinished(() => killPidSafe(worker.pid));
  const workerPid = requireDefined(worker.pid, 'worker.pid');

  withChdir(started, () => {
    startGuardian(process.pid, workerPid, runDir);
  });
  await sleep(1500);

  fs.rmSync(started, { recursive: true });
  assert.equal(fs.existsSync(started), false, 'the start directory can be deleted while the guardian is alive');
});
