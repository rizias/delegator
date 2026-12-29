import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const { executeRun } = await import('../dist/runner.js');
const { _assumeBinariesForTest } = await import('../dist/registry.js');
const { processAlive } = await import('../dist/proc.js');

_assumeBinariesForTest(['node']);

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-orphan-repo-'));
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

// The grandchild outlives the worker and keeps its stdout and stderr open, like codex-windows-sandbox-setup.exe.
function workerScript(pidFile, { exitAfterOutput }) {
  const orphan = 'const c=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},60000)"],'
    + '{detached:true,stdio:["ignore","inherit","inherit"],windowsHide:true});'
    + `require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(c.pid));c.unref();`;
  const output = `process.stdout.write(${JSON.stringify(JSON.stringify({ type: 'text', data: 'done' }) + '\n')});`;
  return orphan + output + (exitAfterOutput ? '' : 'setInterval(()=>{},1000);');
}

function config(script, wallClockMs) {
  return {
    version: 1,
    defaults: {
      policy: 'review',
      budget: { wallClockMs },
      checkpointSeconds: 90, stallSeconds: 120, silenceKillSeconds: 300,
      keepRuns: 50, queueTimeoutSeconds: 5, queuePollSeconds: 1,
      autoApply: { maxFiles: 10, maxLines: 400 },
      retries: { rateLimit: 2, server: 2 },
      breaker: { failures: 3, cooldownMs: 600_000 },
      keyCooldownMs: 900_000,
    },
    privacy: { sensitivePaths: [] },
    runtimes: {
      sim: {
        mode: 'command',
        command: 'node',
        args: ['-e', script],
        prompt: { mode: 'stdin' },
        parser: 'builtin:grok-streaming-json-events',
      },
    },
    providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'sim' } },
    tiers: {},
  };
}

function killOrphan(pidFile) {
  try { process.kill(Number(fs.readFileSync(pidFile, 'utf8'))); } catch {}
}

test('a worker that exits while an orphan holds its output still completes promptly', { timeout: 60_000 }, async () => {
  const repo = makeRepo();
  const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-orphan-pid-')), 'pid');
  try {
    const started = Date.now();
    const env = await executeRun({ workerId: 'simmer', brief: 'finish', cwd: repo, policy: 'review' },
      config(workerScript(pidFile, { exitAfterOutput: true }), 120_000));
    const elapsed = Date.now() - started;
    assert.equal(env.status, 'completed', env.stopReason);
    assert.match(env.summary, /done/);
    assert.ok(elapsed < 20_000, `run took ${elapsed}ms`);
    assert.ok(processAlive(Number(fs.readFileSync(pidFile, 'utf8'))), 'the orphan was still holding the output');
  } finally {
    killOrphan(pidFile);
  }
});

test('the wall-clock budget stops a worker on time between checkpoints, even with an orphan on its output', { timeout: 60_000 }, async () => {
  const repo = makeRepo();
  const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-orphan-pid-')), 'pid');
  try {
    const started = Date.now();
    const env = await executeRun({ workerId: 'simmer', brief: 'work forever', cwd: repo, policy: 'review' },
      config(workerScript(pidFile, { exitAfterOutput: false }), 2_000));
    const elapsed = Date.now() - started;
    assert.equal(env.status, 'killed-timeout', env.stopReason);
    assert.ok(elapsed < 20_000, `run took ${elapsed}ms`);
  } finally {
    killOrphan(pidFile);
  }
});