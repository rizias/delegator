import { test } from 'vitest';
import assert from 'node:assert/strict';
import type childProcess from 'node:child_process';
import { processAlive, type ProcessPort } from '../src/proc.ts';
import { requireDefined } from './helpers/batch-b.ts';

const pid = 4242;

interface PsCall {
  command: string;
  args: readonly string[] | undefined;
  options: childProcess.SpawnSyncOptions | undefined;
}

function successfulKill(calls: Array<[number, NodeJS.Signals | number | undefined]>) {
  return (target: number, signal?: NodeJS.Signals | number) => calls.push([target, signal]);
}

function makePort(overrides: Partial<ProcessPort> & Pick<ProcessPort, 'platform'>): ProcessPort {
  return {
    kill: () => undefined,
    spawnSync: () => ({ status: 0, stdout: 'Z', stderr: '' }),
    readFileSync: () => '',
    ...overrides,
  };
}

function assertNoShellPsCall(call: PsCall): void {
  assert.equal(call.command, '/bin/ps');
  assert.deepEqual(call.args, ['-p', String(pid), '-o', 'state=']);
  assert.equal(call.options?.shell, false);
}

test('Darwin treats Z from ps as a dead process', () => {
  const killCalls: Array<[number, NodeJS.Signals | number | undefined]> = [];
  const psCalls: PsCall[] = [];
  const port = makePort({
    platform: 'darwin',
    kill: successfulKill(killCalls),
    spawnSync: (command, args, options) => {
      psCalls.push({ command, args, options });
      return { status: 0, stdout: 'Z\n', stderr: '' };
    },
  });

  assert.equal(processAlive(pid, port), false);
  assert.deepEqual(killCalls, [[pid, 0]]);
  assert.equal(psCalls.length, 1);
  assertNoShellPsCall(requireDefined(psCalls[0], 'psCalls[0]'));
});

test('Darwin treats Z+ from ps as a dead process', () => {
  const killCalls: Array<[number, NodeJS.Signals | number | undefined]> = [];
  const psCalls: PsCall[] = [];
  const port = makePort({
    platform: 'darwin',
    kill: successfulKill(killCalls),
    spawnSync: (command, args, options) => {
      psCalls.push({ command, args, options });
      return { status: 0, stdout: 'Z+\n', stderr: '' };
    },
  });

  assert.equal(processAlive(pid, port), false);
  assert.deepEqual(killCalls, [[pid, 0]]);
  assert.equal(psCalls.length, 1);
  assertNoShellPsCall(requireDefined(psCalls[0], 'psCalls[0]'));
});

test.each(['R', 'S', 'T'])('Darwin keeps %s processes alive', (state) => {
  const killCalls: Array<[number, NodeJS.Signals | number | undefined]> = [];
  const psCalls: PsCall[] = [];
  const port = makePort({
    platform: 'darwin',
    kill: successfulKill(killCalls),
    spawnSync: (command, args, options) => {
      psCalls.push({ command, args, options });
      return { status: 0, stdout: `${state}+\n`, stderr: '' };
    },
  });

  assert.equal(processAlive(pid, port), true);
  assert.deepEqual(killCalls, [[pid, 0]]);
  assert.equal(psCalls.length, 1);
  assertNoShellPsCall(requireDefined(psCalls[0], 'psCalls[0]'));
});

test('Darwin treats a nonzero ps exit status as inconclusive', () => {
  let psCalls = 0;
  const port = makePort({
    platform: 'darwin',
    spawnSync: () => {
      psCalls += 1;
      return { status: 1, stdout: 'Z', stderr: '' };
    },
  });

  assert.equal(processAlive(pid, port), true);
  assert.equal(psCalls, 1);
});

test('Darwin treats a null ps exit status as inconclusive', () => {
  let psCalls = 0;
  const port = makePort({
    platform: 'darwin',
    spawnSync: () => {
      psCalls += 1;
      return { status: null, stdout: 'Z', stderr: '' };
    },
  });

  assert.equal(processAlive(pid, port), true);
  assert.equal(psCalls, 1);
});

test('Darwin treats a thrown ps error as inconclusive', () => {
  let psCalls = 0;
  const port = makePort({
    platform: 'darwin',
    spawnSync: () => {
      psCalls += 1;
      throw new Error('spawn failed');
    },
  });

  assert.equal(processAlive(pid, port), true);
  assert.equal(psCalls, 1);
});

test('Darwin treats a ps command error as inconclusive', () => {
  let psCalls = 0;
  const port = makePort({
    platform: 'darwin',
    spawnSync: () => {
      psCalls += 1;
      return { status: 0, stdout: 'Z', stderr: '', error: new Error('ps failed') };
    },
  });

  assert.equal(processAlive(pid, port), true);
  assert.equal(psCalls, 1);
});

test.each(['', '   \n', 'garbage', null])('Darwin treats unusable ps output %j as inconclusive', (stdout) => {
  let psCalls = 0;
  const port = makePort({
    platform: 'darwin',
    spawnSync: () => {
      psCalls += 1;
      return { status: 0, stdout, stderr: '' };
    },
  });

  assert.equal(processAlive(pid, port), true);
  assert.equal(psCalls, 1);
});

test('Darwin reports ESRCH as dead without running ps', () => {
  let psCalls = 0;
  const port = makePort({
    platform: 'darwin',
    kill: () => {
      throw Object.assign(new Error('missing'), { code: 'ESRCH' });
    },
    spawnSync: () => {
      psCalls += 1;
      return { status: 0, stdout: 'Z', stderr: '' };
    },
  });

  assert.equal(processAlive(pid, port), false);
  assert.equal(psCalls, 0);
});

test('Darwin reports EPERM as alive without running ps', () => {
  let psCalls = 0;
  const port = makePort({
    platform: 'darwin',
    kill: () => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' });
    },
    spawnSync: () => {
      psCalls += 1;
      return { status: 0, stdout: 'Z', stderr: '' };
    },
  });

  assert.equal(processAlive(pid, port), true);
  assert.equal(psCalls, 0);
});

test('Linux treats a Z stat state as dead without running ps', () => {
  const fsCalls: Array<[string, BufferEncoding]> = [];
  let psCalls = 0;
  const port = makePort({
    platform: 'linux',
    spawnSync: () => {
      psCalls += 1;
      return { status: 0, stdout: 'Z', stderr: '' };
    },
    readFileSync: (file, encoding) => {
      fsCalls.push([file, encoding]);
      return `${pid} (worker) Z 1 0 0`;
    },
  });

  assert.equal(processAlive(pid, port), false);
  assert.deepEqual(fsCalls, [[`/proc/${pid}/stat`, 'utf8']]);
  assert.equal(psCalls, 0);
});

test('Linux keeps an R stat state alive without running ps', () => {
  let psCalls = 0;
  const port = makePort({
    platform: 'linux',
    spawnSync: () => {
      psCalls += 1;
      return { status: 0, stdout: 'Z', stderr: '' };
    },
    readFileSync: () => `${pid} (worker) R 1 0 0`,
  });

  assert.equal(processAlive(pid, port), true);
  assert.equal(psCalls, 0);
});

test('Linux treats a stat read failure as alive without running ps', () => {
  let psCalls = 0;
  const port = makePort({
    platform: 'linux',
    spawnSync: () => {
      psCalls += 1;
      return { status: 0, stdout: 'Z', stderr: '' };
    },
    readFileSync: () => {
      throw new Error('stat unavailable');
    },
  });

  assert.equal(processAlive(pid, port), true);
  assert.equal(psCalls, 0);
});

test.each(['win32', 'freebsd'] as const)('%s leaves signal-zero success alive without running ps', (platform) => {
  let psCalls = 0;
  const port = makePort({
    platform,
    spawnSync: () => {
      psCalls += 1;
      return { status: 0, stdout: 'Z', stderr: '' };
    },
  });

  assert.equal(processAlive(pid, port), true);
  assert.equal(psCalls, 0);
});
