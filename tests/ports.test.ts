import { expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_EVENT_COOLDOWN_MS,
  DEFAULT_TURN_DONE_GRACE_MS,
  DEFAULT_KILL_TREE_GRACE_MS,
  type ProcessPort,
} from '../src/ports.ts';
import { classifyRepo } from '../src/worktree.ts';
import { makeTempDir } from './helpers/temp.ts';
import { createRuntimePorts, defaultRuntimePorts, getRuntimePorts } from '../src/default-ports.ts';
import { createFakeClock, createFaultFs, createFsError } from './helpers/ports.ts';

test('runtime ports default to 15s turn-done grace and 1.5s event cooldown', async () => {
  const ports = getRuntimePorts();
  expect(ports).toBe(defaultRuntimePorts);
  expect(ports.turnDoneGraceMs).toBe(DEFAULT_TURN_DONE_GRACE_MS);
  expect(ports.eventCooldownMs).toBe(DEFAULT_EVENT_COOLDOWN_MS);
  expect(DEFAULT_TURN_DONE_GRACE_MS).toBe(15_000);
  expect(DEFAULT_EVENT_COOLDOWN_MS).toBe(1_500);
  expect(ports.exitDrainMs).toBe(3000);
  expect(ports.killTreeGraceMs).toBe(DEFAULT_KILL_TREE_GRACE_MS);
  expect(ports.workspace.classifyRepo).toBe(classifyRepo);
  expect((await ports.verifier.runVerification(undefined, '.', '.')).test.status).toBe('skipped');
});

test('fake intervals repeat until cancelled', () => {
  const clock = createFakeClock();
  const tick = vi.fn<() => void>();
  const handle = clock.setInterval(tick, 10);
  clock.advanceBy(30);
  clock.clearInterval(handle);
  clock.advanceBy(20);
  expect(tick).toHaveBeenCalledTimes(3);
});

test('dependency provisioning resolves relative paths against the explicit base', async () => {
  const baseDir = makeTempDir('dlg-deps-port-');
  fs.mkdirSync(path.join(baseDir, 'repo', 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(baseDir, 'worker'));
  fs.writeFileSync(path.join(baseDir, 'repo', 'node_modules', 'item'), 'ok');
  const result = await defaultRuntimePorts.workspace.provisionDeps({
    repo: 'repo',
    worktree: 'worker',
    mode: 'copy',
    copyConcurrency: 1,
    baseDir,
  });
  expect(result).toEqual({ kind: 'copied', fileCount: 1, externalLinks: [] });
  expect(fs.readFileSync(path.join(baseDir, 'worker', 'node_modules', 'item'), 'utf8')).toBe('ok');
});

const ordinary = { status: 0, stdout: 'false\n.git\n.git\ntrue\n' };
test.each([
  { result: { status: 128, stdout: '', stderr: 'fatal: not a git repository' }, kind: 'none' },
  { result: { status: null, stdout: null, error: createFsError('ENOENT', 'missing') }, kind: 'none' },
  { result: { status: 128, stdout: '', stderr: 'fatal: permission denied' }, kind: 'error' },
  { result: { status: null, stdout: null, error: createFsError('EACCES', 'denied') }, kind: 'error' },
  { result: { status: 0, stdout: 'true\n.\n.\nfalse\n' }, kind: 'bare' },
  { result: { status: 0, stdout: 'false\n.git/worktrees/a\n.git\ntrue\n' }, kind: 'linked' },
  { result: ordinary, kind: 'git' },
])('repository classification returns $kind for $result', ({ result, kind }) => {
  const spawnSync = vi
    .fn<ProcessPort['spawnSync']>()
    .mockReturnValueOnce(result)
    .mockReturnValue({ status: 0, stdout: 'HEAD' });
  expect(classifyRepo('.', { spawnSync })).toBe(kind);
});

test('only an absent symbolic branch qualifies as an unborn repository', () => {
  const spawnSync = vi
    .fn<ProcessPort['spawnSync']>()
    .mockReturnValueOnce(ordinary)
    .mockReturnValueOnce({ status: 1, stdout: '' })
    .mockReturnValueOnce({ status: 0, stdout: 'refs/heads/main' })
    .mockReturnValueOnce({ status: 1, stdout: '' });
  expect(classifyRepo('.', { spawnSync })).toBe('unborn');
});

test('fake clock advances timers deterministically and records sleepSync calls', () => {
  const clock = createFakeClock(1_000);
  const fired: number[] = [];
  clock.setTimeout(() => fired.push(clock.now()), 500);
  const cancelled = clock.setTimeout(() => fired.push(-1), 600);
  clock.clearTimeout(cancelled);

  clock.sleepSync(250);
  expect(clock.sleepCalls).toEqual([250]);
  expect(clock.now()).toBe(1_250);
  expect(fired).toEqual([]);

  clock.advanceBy(500);
  expect(fired).toEqual([1_750]);
});

test('createRuntimePorts injects clock and fault fs without mutating global defaults', () => {
  const clock = createFakeClock(42);
  const err = createFsError('EBUSY', 'busy');
  const fs = createFaultFs({
    appendFileSync: () => {
      throw err;
    },
  });
  const ports = createRuntimePorts({ clock, fs, turnDoneGraceMs: 250, eventCooldownMs: 300 });
  expect(ports.clock.now()).toBe(42);
  expect(ports.turnDoneGraceMs).toBe(250);
  expect(ports.eventCooldownMs).toBe(300);
  expect(() => ports.fs.appendFileSync('x', 'y')).toThrow('busy');

  expect(getRuntimePorts().turnDoneGraceMs).toBe(DEFAULT_TURN_DONE_GRACE_MS);
  expect(getRuntimePorts().eventCooldownMs).toBe(DEFAULT_EVENT_COOLDOWN_MS);
});
