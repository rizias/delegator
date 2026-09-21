import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-guardian-repo-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'seed.txt'), 'seed\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'seed');
  return dir;
}

function makeFakeWorker(binDir, pidFile) {
  fs.writeFileSync(
    path.join(binDir, 'worker.cjs'),
    `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n`
    + `process.stdout.write(JSON.stringify({ type: 'text', data: 'working' }) + '\\n');\nsetInterval(() => {}, 1000);\n`,
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'fakeworker.cmd'), '@node "%~dp0worker.cjs"\r\n');
  } else {
    fs.writeFileSync(path.join(binDir, 'fakeworker'), '#!/bin/sh\nexec node "$(dirname "$0")/worker.cjs"\n', { mode: 0o755 });
  }
}

function startOwner(label) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `dlg-guardian-${label}-`));
  const home = path.join(base, 'home');
  const binDir = path.join(base, 'bin');
  fs.mkdirSync(home);
  fs.mkdirSync(binDir);
  const pidFile = path.join(base, 'worker.pid');
  makeFakeWorker(binDir, pidFile);
  const repo = makeRepo();
  const ownerScript = path.join(base, 'owner.mjs');
  fs.writeFileSync(ownerScript, `
const { executeRun } = await import(${JSON.stringify(pathToFileURL(path.join(root, 'dist', 'runner.js')).href)});
const { _assumeBinariesForTest } = await import(${JSON.stringify(pathToFileURL(path.join(root, 'dist', 'registry.js')).href)});
_assumeBinariesForTest(['fakeworker']);
await executeRun({ workerId: 'simmer', brief: 'work forever', cwd: ${JSON.stringify(repo)}, policy: 'review' }, {
  version: 1,
  defaults: {
    policy: 'review', budget: { wallClockMs: 600000 },
    checkpointSeconds: 90, stallSeconds: 600, silenceKillSeconds: 600,
    keepRuns: 0, queueTimeoutSeconds: 5, queuePollSeconds: 1,
    autoApply: { maxFiles: 10, maxLines: 400 },
    retries: { rateLimit: 0, server: 0 },
    breaker: { failures: 3, cooldownMs: 600000 },
    keyCooldownMs: 900000,
  },
  privacy: { sensitivePaths: [] },
  runtimes: { sim: { mode: 'command', command: 'fakeworker', args: [], prompt: { mode: 'stdin' }, parser: 'builtin:grok-streaming-json-events' } },
  providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
  workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'sim' } },
  tiers: {},
});
`);
  const owner = spawn(process.execPath, [ownerScript], {
    stdio: 'ignore',
    detached: true,
    windowsHide: true,
    env: { ...process.env, CI: '1', DELEGATOR_HOME: home, PATH: binDir + path.delimiter + process.env.PATH },
  });
  owner.unref();
  return { owner, home, pidFile };
}

async function workerPid(pidFile) {
  for (let i = 0; i < 1200 && !fs.existsSync(pidFile); i++) await sleep(100);
  assert.ok(fs.existsSync(pidFile), 'the worker started within 120 s');
  return Number(fs.readFileSync(pidFile, 'utf8'));
}

async function waitGone(pid, seconds) {
  for (let i = 0; i < seconds * 10 && alive(pid); i++) await sleep(100);
  return !alive(pid);
}

function killRequests(home) {
  const found = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name === 'kill-request.json') found.push(JSON.parse(fs.readFileSync(full, 'utf8')));
    }
  };
  walk(home);
  return found;
}

test('a force-killed delegator leaves no worker behind, and a neighbouring run is untouched', async (t) => {
  const a = startOwner('a');
  const b = startOwner('b');
  t.after(() => {
    const workers = [a.pidFile, b.pidFile].filter((f) => fs.existsSync(f)).map((f) => Number(fs.readFileSync(f, 'utf8')));
    for (const pid of [a.owner.pid, b.owner.pid, ...workers]) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  });
  const pidA = await workerPid(a.pidFile);
  const pidB = await workerPid(b.pidFile);
  assert.ok(alive(pidA) && alive(pidB), 'both workers are running');

  process.kill(a.owner.pid, 'SIGKILL');
  assert.ok(await waitGone(pidA, 60), 'the worker of the killed delegator is stopped by its guardian');
  assert.ok(alive(pidB), 'the neighbouring run keeps its worker');
  assert.ok(killRequests(a.home).every((k) => k.reason === 'owner-died'), 'a marker, when the guardian had something to kill, names the cause');
  assert.deepEqual(killRequests(b.home), []);

  process.kill(b.owner.pid, 'SIGKILL');
  assert.ok(await waitGone(pidB, 60), 'the second worker is stopped once its own delegator dies');
});

test('a running guardian does not hold the directory it was started from', async (t) => {
  const { startGuardian } = await import('../dist/guardian.js');
  const started = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-guardian-cwd-'));
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-guardian-run-'));
  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { process.kill(worker.pid, 'SIGKILL'); } catch {} });

  const previous = process.cwd();
  process.chdir(started);
  try {
    startGuardian(process.pid, worker.pid, runDir);
  } finally {
    process.chdir(previous);
  }
  await sleep(1500);

  fs.rmSync(started, { recursive: true });
  assert.equal(fs.existsSync(started), false, 'the start directory can be deleted while the guardian is alive');
});
