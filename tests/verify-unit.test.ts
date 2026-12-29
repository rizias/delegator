import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import type { LoggedCommandExit, VerifyPorts } from '../src/ports.ts';
import {
  createVerifier,
  readFileTail,
  shellInvocation,
  skippedBecause,
  verificationOutputTail,
} from '../src/verify.ts';
import { createFakeClock } from './helpers/ports.ts';
import { makeTempDir } from './helpers/temp.ts';

function fakeVerifyPorts(overrides: Partial<VerifyPorts> = {}) {
  const clock = createFakeClock(1000);
  const spawnLogged = vi.fn<VerifyPorts['spawnLogged']>();
  const killTree = vi.fn<VerifyPorts['killTree']>(async () => ({ terminated: true }));
  const readLogTail = vi.fn<VerifyPorts['readLogTail']>(() => '');
  const ports: VerifyPorts = {
    clock,
    platform: 'linux',
    spawnLogged,
    killTree,
    readLogTail,
    ...overrides,
  };
  return { clock, ports, spawnLogged, killTree, readLogTail };
}

function deferredExit() {
  let resolve!: (value: LoggedCommandExit) => void;
  const exited = new Promise<LoggedCommandExit>((res) => {
    resolve = res;
  });
  return { exited, resolve };
}

test('skippedBecause carries the reason in outputTail (never a bare skip)', () => {
  const r = skippedBecause('no patch produced');
  assert.equal(r.status, 'skipped');
  assert.equal(r.outputTail, 'no patch produced');
});

test.each(['build', 'test', 'lint'] as const)(
  'no verify config -> %s slot skipped WITH a reason, never passed',
  async (slot) => {
    const { ports, spawnLogged } = fakeVerifyPorts();
    const v = await createVerifier(ports).runVerification(undefined, '.', '.');
    assert.equal(v[slot].status, 'skipped', `${slot} must be skipped, not passed`);
    assert.ok(v[slot].outputTail && v[slot].outputTail.length > 0, `${slot} skip must state why`);
    assert.match(v[slot].outputTail, /configured/i, `${slot} reason names the missing config`);
    expect(spawnLogged).not.toHaveBeenCalled();
  },
);

test.each([
  ['linux', undefined, 'sh', ['-c']],
  ['linux', 'bash', 'bash', ['-c']],
  ['win32', undefined, 'powershell', ['-NoProfile', '-Command']],
  ['win32', 'C:/Tools/pwsh.exe', 'C:/Tools/pwsh.exe', ['-NoProfile', '-Command']],
  ['win32', 'bash', 'bash', ['-c']],
] as const)('verification command on %s using %s', (platform, shell, file, flags) => {
  const command = 'echo "hello world"';
  assert.deepEqual(shellInvocation(command, shell, platform), { file, args: [...flags, command] });
});

test.each([
  [{ timedOutAfterMs: 250, signal: 'SIGTERM' }, 'verification timed out after 250ms'],
  [{ signal: 'SIGTERM' }, 'terminated by signal SIGTERM'],
  [{ spawnError: new Error('missing shell') }, 'missing shell'],
  [{}, 'verification exited with code 3'],
] as const)('empty verification log reports %s', (failure, message) => {
  assert.equal(verificationOutputTail(' \n', { exitCode: 3, ...failure }), message);
  assert.equal(verificationOutputTail('details\n', { exitCode: 3, ...failure }), 'details\n');
});

test('verification preserves short output and only trims the start of long output', () => {
  const tail = 'x'.repeat(1991) + 'TAIL-MARK';
  assert.equal(verificationOutputTail('short'), 'short');
  assert.equal(verificationOutputTail(tail), tail);
  assert.equal(verificationOutputTail('HEAD-MARK' + 'x'.repeat(58009) + tail), tail);
});

test.each([
  ['empty', '', ''],
  ['short', 'short output', 'short output'],
  ['large ascii', 'H'.repeat(32_000) + 'T'.repeat(1991) + 'TAIL-MARK', 'T'.repeat(1991) + 'TAIL-MARK'],
  ['large cyrillic mid-char', 'a' + 'я'.repeat(5000), 'я'.repeat(2000)],
  ['large emoji mid-char', 'a' + '🚀'.repeat(2500), '🚀'.repeat(1000)],
] as const)('readFileTail handles %s log files without replacement chars', (_name, content, expected) => {
  const dir = makeTempDir('dlg-tail-');
  const file = path.join(dir, 'verify.log');
  fs.writeFileSync(file, content, 'utf8');
  const actual = readFileTail(file, 2000);
  assert.equal(actual, expected);
  assert.equal(actual.includes('\uFFFD'), false);
});

test.each([
  [
    'win32',
    { command: 'cmd-all', win: 'cmd-win', posix: 'cmd-posix' },
    'powershell',
    ['-NoProfile', '-Command', 'cmd-win'],
  ],
  ['linux', { command: 'cmd-all', win: 'cmd-win', posix: 'cmd-posix' }, 'sh', ['-c', 'cmd-posix']],
  ['linux', { command: 'cmd-fallback' }, 'sh', ['-c', 'cmd-fallback']],
] as const)('exit 0 resolves %s command, records FakeClock duration and tail', async (platform, build, file, args) => {
  const full = 'HEAD' + '0'.repeat(2500) + 'TAIL';
  const { clock, ports, spawnLogged, killTree } = fakeVerifyPorts({
    platform,
    readLogTail: () => full,
  });
  const pending = deferredExit();
  const forceKill = vi.fn<() => void>();
  spawnLogged.mockReturnValue({ pid: 42, exited: pending.exited, forceKill });
  const run = createVerifier(ports).runVerification({ build }, '/wt', '/logs');
  await clock.advanceByAsync(125);
  pending.resolve({ status: 0, signal: null });
  const result = await run;
  expect(spawnLogged).toHaveBeenCalledWith(file, args, '/wt', path.join('/logs', 'verify-build.log'));
  expect(result.build).toMatchObject({
    status: 'passed',
    exitCode: 0,
    outputTail: full.slice(-2000),
    outputFile: path.join('/logs', 'verify-build.log'),
    durationMs: 125,
  });
  expect([result.test.status, result.lint.status]).toEqual(['skipped', 'skipped']);
  expect(killTree).not.toHaveBeenCalled();
  expect(forceKill).not.toHaveBeenCalled();
});

test('exit 3 preserves exact exit code and uses log tail when present', async () => {
  const { ports, spawnLogged } = fakeVerifyPorts();
  spawnLogged.mockReturnValue({
    pid: 10,
    exited: Promise.resolve({ status: 3, signal: null }),
    forceKill: vi.fn<() => void>(),
  });
  const empty = await createVerifier(ports).runVerification({ test: 'exit 3' }, '/wt', '/logs');
  expect(empty.test).toMatchObject({ status: 'failed', exitCode: 3, outputTail: 'verification exited with code 3' });

  const withLog = fakeVerifyPorts({ readLogTail: () => 'boom details' });
  withLog.spawnLogged.mockReturnValue({
    pid: 11,
    exited: Promise.resolve({ status: 3, signal: null }),
    forceKill: vi.fn<() => void>(),
  });
  const logged = await createVerifier(withLog.ports).runVerification({ test: 'exit 3' }, '/wt', '/logs');
  expect(logged.test).toMatchObject({ status: 'failed', exitCode: 3, outputTail: 'boom details' });
});

test.each([
  ['missing shell', { status: null, signal: null, spawnError: new Error('ENOENT missing-shell') }, 'missing-shell'],
  ['null bytes', { status: null, signal: null, spawnError: new Error('argument contains null bytes') }, 'null bytes'],
  ['POSIX signal', { status: null, signal: 'SIGTERM' as const }, 'terminated by signal SIGTERM'],
])('failed launch or %s returns exitCode 1 with diagnostic', async (_label, exit, expected) => {
  const { ports, spawnLogged } = fakeVerifyPorts();
  spawnLogged.mockReturnValue({ exited: Promise.resolve(exit), forceKill: vi.fn<() => void>() });
  const result = await createVerifier(ports).runVerification({ test: 'run' }, '/wt', '/logs');
  expect(result.test.status).toBe('failed');
  expect(result.test.exitCode).toBe(1);
  expect(result.test.outputTail).toContain(expected);
});

test('timeout triggers killTree via ClockPort and skips forceKill when terminated', async () => {
  const { clock, ports, spawnLogged, killTree } = fakeVerifyPorts();
  const pending = deferredExit();
  const forceKill = vi.fn<() => void>();
  killTree.mockImplementation(async () => {
    pending.resolve({ status: null, signal: 'SIGTERM' });
    return { terminated: true };
  });
  spawnLogged.mockReturnValue({ pid: 77, exited: pending.exited, forceKill });
  const run = createVerifier(ports).runVerification({ lint: 'lint-cmd', timeoutMs: 500 }, '/wt', '/logs');
  await clock.advanceByAsync(500);
  const result = await run;
  expect(killTree).toHaveBeenCalledWith(77);
  expect(forceKill).not.toHaveBeenCalled();
  expect(result.lint).toMatchObject({
    status: 'failed',
    exitCode: 1,
    outputTail: 'verification timed out after 500ms',
    durationMs: 500,
  });
});

test('timeout calls forceKill when killTree reports not terminated', async () => {
  const { clock, ports, spawnLogged, killTree } = fakeVerifyPorts();
  const pending = deferredExit();
  const forceKill = vi.fn<() => void>(() => {
    pending.resolve({ status: null, signal: 'SIGKILL' });
  });
  killTree.mockResolvedValue({ terminated: false });
  spawnLogged.mockReturnValue({ pid: 88, exited: pending.exited, forceKill });
  const run = createVerifier(ports).runVerification({ lint: 'lint-cmd', timeoutMs: 500 }, '/wt', '/logs');
  await clock.advanceByAsync(500);
  const result = await run;
  expect(killTree).toHaveBeenCalledWith(88);
  expect(forceKill).toHaveBeenCalledTimes(1);
  expect(result.lint).toMatchObject({
    status: 'failed',
    exitCode: 1,
    outputTail: 'verification timed out after 500ms',
  });
});

test('completion before timeout clears the timer and never calls killTree', async () => {
  const baseClock = createFakeClock(1000);
  const clearTimeout = vi.spyOn(baseClock, 'clearTimeout');
  const { ports, spawnLogged, killTree } = fakeVerifyPorts({ clock: baseClock });
  const pending = deferredExit();
  spawnLogged.mockReturnValue({ pid: 99, exited: pending.exited, forceKill: vi.fn<() => void>() });
  const run = createVerifier(ports).runVerification({ build: 'ok', timeoutMs: 500 }, '/wt', '/logs');
  await baseClock.advanceByAsync(10);
  pending.resolve({ status: 0, signal: null });
  const result = await run;
  expect(clearTimeout).toHaveBeenCalledTimes(1);
  await baseClock.advanceByAsync(1000);
  expect(killTree).not.toHaveBeenCalled();
  expect(result.build.status).toBe('passed');
});
