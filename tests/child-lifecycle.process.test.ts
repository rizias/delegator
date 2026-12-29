import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { createRuntimePorts, defaultSpawn } from '../src/default-ports.ts';
import { processAlive } from '../src/proc.ts';
import * as store from '../src/runstore.ts';
import { withChdir } from './helpers/batch-b.ts';
import { makeRunMeta } from './helpers/batch-c.ts';
import { createFakeWorkspace } from './helpers/in-memory-ports.ts';
import { idleChild, linger, liveRun, orphanPipe, stopWorker, watchGuardian } from './helpers/process.ts';
import { makeTempDir } from './helpers/temp.ts';

test('a killed owner loses only its own worker and the guardian records the reason', async () => {
  const dir = makeTempDir('dlg-owner-');
  const owner = idleChild();
  const worker = idleChild();
  const neighbor = idleChild();
  const guardian = watchGuardian(owner.pid, worker.pid, dir);
  expect(processAlive(worker.pid)).toBe(true);
  owner.kill();
  await owner.exited;
  await vi.waitFor(() => expect(processAlive(guardian)).toBe(false), { interval: 25, timeout: 10_000 });
  expect(processAlive(worker.pid)).toBe(false);
  expect(processAlive(neighbor.pid)).toBe(true);
  const marker = JSON.parse(fs.readFileSync(path.join(dir, 'kill-request.json'), 'utf8'));
  expect(marker.reason).toBe('owner-died');
  expect(marker.killed).toContain(worker.pid);
  expect(marker.killed).not.toContain(neighbor.pid);
  expect(marker.killed).not.toContain(owner.pid);
});

test('the live guardian releases its starting directory immediately', async () => {
  const started = makeTempDir('dlg-start-');
  const runDir = makeTempDir('dlg-guardian-');
  const worker = idleChild();
  const pid = withChdir(started, () => watchGuardian(process.pid, worker.pid, runDir));
  expect(processAlive(pid)).toBe(true);
  fs.rmSync(started, { recursive: true });
  expect(fs.existsSync(started)).toBe(false);
  expect(processAlive(pid)).toBe(true);
  worker.kill();
  await vi.waitFor(() => expect(processAlive(pid)).toBe(false), { interval: 20, timeout: 10_000 });
});

test('streaming drains on exit despite a detached grandchild holding stdout', { timeout: 15_000 }, async () => {
  const { child, lines, grandchild } = await orphanPipe(true);
  expect((await child.wait()).exitCode).toBe(0);
  expect(lines).toEqual([JSON.stringify({ type: 'text', data: 'done' })]);
  expect(processAlive(grandchild)).toBe(true);
});

test('tree termination settles inherited pipes within a bounded drain', { timeout: 15_000 }, async () => {
  const { child } = await orphanPipe(false);
  expect(await defaultSpawn.killTree(child.pid, { graceMs: 200 })).toEqual({ terminated: true });
  await child.wait();
  expect(processAlive(child.pid)).toBe(false);
});

test('kill request and SIGINT both preserve partial edits without a retry or signal listener leak', async () => {
  expect(await stopWorker('kill')).toBe('killed manually (dlg kill)');
  expect(await stopWorker('SIGINT')).toBe('delegator was stopped (SIGINT)');
});

test('the reaper finalizes an orphan without signaling a live worker PID', () => {
  const child = idleChild();
  const ports = createRuntimePorts({ configHome: makeTempDir('dlg-reap-'), workspace: createFakeWorkspace() });
  const meta = makeRunMeta({ state: 'running', ownerPid: 2147483646, pid: child.pid });
  store.createRun(meta, 'brief', store.newRunId, ports);
  expect(processAlive(child.pid)).toBe(true);
  store.listRuns(ports);
  expect(store.readMeta(meta.id, ports).state).toBe('done');
  expect(store.readEnvelope(meta.id, ports)?.status).toBe('failed');
  expect(processAlive(child.pid)).toBe(true);
});

test(
  'EOF, burst and long lines settle completely and a lingering final turn is stopped',
  { timeout: 15_000 },
  async () => {
    const lines: string[] = [];
    const script = [
      "const input = require('node:fs').readFileSync(0, 'utf8')",
      'console.log(input)',
      'for (let i=0;i<200;i++) console.log(i)',
      "console.log('x'.repeat(70000))",
      "process.stdout.write('final')",
    ].join(';');
    const child = defaultSpawn.spawnStreaming(
      { command: process.execPath, args: ['-e', script], cwd: process.cwd(), env: {}, stdinData: 'input' },
      (line) => lines.push(line),
      { exitDrainMs: 150 },
    );
    expect((await child.wait()).exitCode).toBe(0);
    expect(lines).toEqual(['input', ...Array.from({ length: 200 }, (_, i) => String(i)), 'x'.repeat(70_000), 'final']);
    const turn = 'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:1,output_tokens:2}}));';
    const { pending, pids } = liveRun(turn + linger);
    const env = await pending;
    expect(env.status).toBe('completed');
    expect(env.stopReason).toMatch(/after its final turn/);
    expect(env.usage.tokens?.total).toBe(3);
    expect(pids).toHaveLength(1);
    expect(processAlive(pids[0]!)).toBe(false);
  },
);

test('a post-spawn metadata failure leaves no live worker', async () => {
  const { pending, pids } = liveRun(linger, true);
  expect((await pending).stopReason).toContain('post-spawn metadata failure');
  expect(pids).toHaveLength(1);
  expect(processAlive(pids[0]!)).toBe(false);
});
