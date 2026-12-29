import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, onTestFinished, vi } from 'vitest';
import { createRuntimePorts, defaultSpawn } from '../../src/default-ports.ts';
import { defaultFs } from '../../src/ports.ts';
import { processAlive } from '../../src/proc.ts';
import { executeRun } from '../../src/runner.ts';
import * as store from '../../src/runstore.ts';
import { integration } from './integration.ts';
import { killPidSafe, requireDefined } from './batch-b.ts';
import { killQuietly, makeBatchConfig, rejectSpawnMetadata } from './batch-c.ts';
import { makeTempDir } from './temp.ts';

const built: typeof import('../../src/guardian.ts') = await import(
  new URL('../../dist/guardian.js', import.meta.url).href
);
export const startGuardian = built.startGuardian;

export function idleChild() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  onTestFinished(async () => {
    killQuietly(child);
    await exited;
  });
  return { pid: requireDefined(child.pid), kill: () => child.kill('SIGKILL'), exited };
}

export function watchGuardian(owner: number, worker: number, dir: string) {
  const pid = requireDefined(startGuardian(owner, worker, dir, { pollMs: 50 }));
  onTestFinished(() => {
    if (processAlive(pid)) killPidSafe(pid);
  });
  return pid;
}

function buildOrphanWorkerScript(pidFile: string, exitAfterOutput: boolean): string {
  const orphan =
    'const c=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},60000)"],' +
    '{detached:true,stdio:["ignore","inherit","inherit"],windowsHide:true});' +
    `require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(c.pid));c.unref();`;
  const output = `process.stdout.write(${JSON.stringify(JSON.stringify({ type: 'text', data: 'done' }) + '\n')});`;
  return orphan + output + (exitAfterOutput ? '' : 'setInterval(()=>{},1000);');
}

export async function orphanPipe(exitAfterOutput: boolean) {
  const cwd = makeTempDir('dlg-pipes-');
  const pidFile = path.join(cwd, 'grandchild.pid');
  const lines: string[] = [];
  const child = defaultSpawn.spawnStreaming(
    { command: process.execPath, cwd, env: {}, args: ['-e', buildOrphanWorkerScript(pidFile, exitAfterOutput)] },
    (line) => lines.push(line),
    { exitDrainMs: 150 },
  );
  onTestFinished(() => {
    if (processAlive(child.pid)) killPidSafe(child.pid);
    if (fs.existsSync(pidFile)) killPidSafe(Number(fs.readFileSync(pidFile, 'utf8')));
  });
  await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true), { interval: 10, timeout: 10_000 });
  const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
  expect(processAlive(grandchild)).toBe(true);
  return { child, lines, grandchild };
}

export const linger = 'setInterval(() => {}, 60000)';
const waitingWorker = [
  "require('node:fs').writeFileSync('partial.txt','working')",
  "console.log('ready')",
  linger,
].join(';');

export function liveRun(script = waitingWorker, fault = false) {
  const { cwd, home, workspace } = integration({ realDirs: true });
  const pids: number[] = [];
  const ports = store.setRunsProject(
    cwd,
    createRuntimePorts({
      workspace,
      configHome: home,
      fs: fault ? rejectSpawnMetadata(defaultFs) : defaultFs,
      turnDoneGraceMs: 150,
      exitDrainMs: 150,
      killTreeGraceMs: 250,
      spawn: {
        ...defaultSpawn,
        startGuardian,
        spawnStreaming(...params) {
          const child = defaultSpawn.spawnStreaming(...params);
          pids.push(child.pid);
          return child;
        },
      },
    }),
  );
  onTestFinished(() => {
    for (const pid of pids) if (processAlive(pid)) killPidSafe(pid);
  });
  const cfg = makeBatchConfig({
    defaults: { retries: { rateLimit: 2, server: 2 }, budget: { wallClockMs: 10_000 }, worktreeRetention: 'keep' },
    runtimes: {
      sim: {
        command: process.execPath,
        args: ['-e', script],
        prompt: { mode: 'stdin' },
        parser: 'builtin:codex-exec-json-events',
      },
    },
    workers: { worker: { provider: 'p', model: 'test', runtime: 'sim' } },
    providers: { p: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
  });
  const pending = executeRun({ cwd, ports, workerId: 'worker', policy: 'review', brief: 'test', skipPrune: true }, cfg);
  return { pending, pids, ports, cwd };
}

export async function stopWorker(mode: 'kill' | 'SIGINT') {
  const listeners = process.listenerCount('SIGINT');
  const { pending, pids, ports } = liveRun();
  const run = await vi.waitFor(
    () => {
      const meta = requireDefined(store.listRuns(ports)[0]);
      expect(meta.state).toBe('running');
      expect(fs.existsSync(path.join(meta.worktree, 'partial.txt'))).toBe(true);
      return meta;
    },
    { interval: 15, timeout: 10_000 },
  );
  expect(process.listenerCount('SIGINT')).toBe(listeners + 1);
  const pid = requireDefined(run.pid);
  if (mode === 'kill') {
    store.requestKill(run.id, ports);
    expect(store.killRequested(run.id, ports)).toBe(true);
    await ports.spawn.killTree(pid, { graceMs: ports.killTreeGraceMs });
  } else process.emit('SIGINT', 'SIGINT');
  const env = await pending;
  expect(env.status, env.stopReason).toBe('killed-manual');
  expect(env.errors.map((error) => error.type)).toEqual(['manual-kill']);
  expect(env.changes.filesTouched).toEqual(['partial.txt']);
  expect(pids).toEqual([pid]);
  expect(processAlive(pid)).toBe(false);
  expect(process.listenerCount('SIGINT')).toBe(listeners);
  return env.stopReason;
}
