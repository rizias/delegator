import { test } from 'vitest';
import assert from 'node:assert/strict';
import type childProcess from 'node:child_process';
import { processAlive } from '../src/proc.ts';
import { requireDefined, withProcessMocks } from './helpers/batch-b.ts';

const pid = 4242;

interface PsCall {
  command: string;
  args: readonly string[] | undefined;
  options: childProcess.SpawnSyncOptions | undefined;
}

function successfulKill(calls: Array<[number, NodeJS.Signals | number | undefined]>) {
  return (target: number, signal?: NodeJS.Signals | number) => calls.push([target, signal]);
}

function assertNoShellPsCall(call: PsCall): void {
  assert.equal(call.command, '/bin/ps');
  assert.deepEqual(call.args, ['-p', String(pid), '-o', 'state=']);
  assert.equal(call.options?.shell, false);
}

test('Darwin treats Z from ps as a dead process', async () => {
  const killCalls: Array<[number, NodeJS.Signals | number | undefined]> = [];
  const psCalls: PsCall[] = [];

  await withProcessMocks(
    {
      platform: 'darwin',
      kill: successfulKill(killCalls),
      spawnSync: (command, args, options) => {
        psCalls.push({ command, args, options });
        return { status: 0, stdout: 'Z\n', stderr: '' };
      },
    },
    async () => {
      assert.equal(processAlive(pid), false);
    },
  );

  assert.deepEqual(killCalls, [[pid, 0]]);
  assert.equal(psCalls.length, 1);
  assertNoShellPsCall(requireDefined(psCalls[0], 'psCalls[0]'));
});

test('Darwin treats Z+ from ps as a dead process', async () => {
  const killCalls: Array<[number, NodeJS.Signals | number | undefined]> = [];
  const psCalls: PsCall[] = [];

  await withProcessMocks(
    {
      platform: 'darwin',
      kill: successfulKill(killCalls),
      spawnSync: (command, args, options) => {
        psCalls.push({ command, args, options });
        return { status: 0, stdout: 'Z+\n', stderr: '' };
      },
    },
    async () => {
      assert.equal(processAlive(pid), false);
    },
  );

  assert.deepEqual(killCalls, [[pid, 0]]);
  assert.equal(psCalls.length, 1);
  assertNoShellPsCall(requireDefined(psCalls[0], 'psCalls[0]'));
});

test.each(['R', 'S', 'T'])('Darwin keeps %s processes alive', async (state) => {
  const killCalls: Array<[number, NodeJS.Signals | number | undefined]> = [];
  const psCalls: PsCall[] = [];

  await withProcessMocks(
    {
      platform: 'darwin',
      kill: successfulKill(killCalls),
      spawnSync: (command, args, options) => {
        psCalls.push({ command, args, options });
        return { status: 0, stdout: `${state}+\n`, stderr: '' };
      },
    },
    async () => {
      assert.equal(processAlive(pid), true);
    },
  );

  assert.deepEqual(killCalls, [[pid, 0]]);
  assert.equal(psCalls.length, 1);
  assertNoShellPsCall(requireDefined(psCalls[0], 'psCalls[0]'));
});

test('Darwin treats a nonzero ps exit status as inconclusive', async () => {
  let psCalls = 0;

  await withProcessMocks(
    {
      platform: 'darwin',
      kill: successfulKill([]),
      spawnSync: () => {
        psCalls++;
        return { status: 1, stdout: 'Z', stderr: '' };
      },
    },
    async () => {
      assert.equal(processAlive(pid), true);
    },
  );

  assert.equal(psCalls, 1);
});

test('Darwin treats a null ps exit status as inconclusive', async () => {
  let psCalls = 0;

  await withProcessMocks(
    {
      platform: 'darwin',
      kill: successfulKill([]),
      spawnSync: () => {
        psCalls++;
        return { status: null, stdout: 'Z', stderr: '' };
      },
    },
    async () => {
      assert.equal(processAlive(pid), true);
    },
  );

  assert.equal(psCalls, 1);
});

test('Darwin treats a thrown ps error as inconclusive', async () => {
  let psCalls = 0;

  await withProcessMocks(
    {
      platform: 'darwin',
      kill: successfulKill([]),
      spawnSync: () => {
        psCalls++;
        throw new Error('spawn failed');
      },
    },
    async () => {
      assert.equal(processAlive(pid), true);
    },
  );

  assert.equal(psCalls, 1);
});

test('Darwin treats a ps command error as inconclusive', async () => {
  let psCalls = 0;

  await withProcessMocks(
    {
      platform: 'darwin',
      kill: successfulKill([]),
      spawnSync: () => {
        psCalls++;
        return { status: 0, stdout: 'Z', stderr: '', error: new Error('ps failed') };
      },
    },
    async () => {
      assert.equal(processAlive(pid), true);
    },
  );

  assert.equal(psCalls, 1);
});

test.each(['', '   \n', 'garbage', null])('Darwin treats unusable ps output %j as inconclusive', async (stdout) => {
  let psCalls = 0;

  await withProcessMocks(
    {
      platform: 'darwin',
      kill: successfulKill([]),
      spawnSync: () => {
        psCalls++;
        return { status: 0, stdout, stderr: '' };
      },
    },
    async () => {
      assert.equal(processAlive(pid), true);
    },
  );

  assert.equal(psCalls, 1);
});

test('Darwin reports ESRCH as dead without running ps', async () => {
  let psCalls = 0;

  await withProcessMocks(
    {
      platform: 'darwin',
      kill: () => {
        throw Object.assign(new Error('missing'), { code: 'ESRCH' });
      },
      spawnSync: () => {
        psCalls++;
        return { status: 0, stdout: 'Z', stderr: '' };
      },
    },
    async () => {
      assert.equal(processAlive(pid), false);
    },
  );

  assert.equal(psCalls, 0);
});

test('Darwin reports EPERM as alive without running ps', async () => {
  let psCalls = 0;

  await withProcessMocks(
    {
      platform: 'darwin',
      kill: () => {
        throw Object.assign(new Error('denied'), { code: 'EPERM' });
      },
      spawnSync: () => {
        psCalls++;
        return { status: 0, stdout: 'Z', stderr: '' };
      },
    },
    async () => {
      assert.equal(processAlive(pid), true);
    },
  );

  assert.equal(psCalls, 0);
});

test('Linux treats a Z stat state as dead without running ps', async () => {
  const fsCalls: Array<[unknown, BufferEncoding | undefined]> = [];
  let psCalls = 0;

  await withProcessMocks(
    {
      platform: 'linux',
      kill: successfulKill([]),
      spawnSync: () => {
        psCalls++;
        return { status: 0, stdout: 'Z', stderr: '' };
      },
      readFileSync: (file, encoding) => {
        fsCalls.push([file, encoding]);
        return `${pid} (worker) Z 1 0 0`;
      },
    },
    async () => {
      assert.equal(processAlive(pid), false);
    },
  );

  assert.deepEqual(fsCalls, [[`/proc/${pid}/stat`, 'utf8']]);
  assert.equal(psCalls, 0);
});

test('Linux keeps an R stat state alive without running ps', async () => {
  let psCalls = 0;

  await withProcessMocks(
    {
      platform: 'linux',
      kill: successfulKill([]),
      spawnSync: () => {
        psCalls++;
        return { status: 0, stdout: 'Z', stderr: '' };
      },
      readFileSync: () => `${pid} (worker) R 1 0 0`,
    },
    async () => {
      assert.equal(processAlive(pid), true);
    },
  );

  assert.equal(psCalls, 0);
});

test('Linux treats a stat read failure as alive without running ps', async () => {
  let psCalls = 0;

  await withProcessMocks(
    {
      platform: 'linux',
      kill: successfulKill([]),
      spawnSync: () => {
        psCalls++;
        return { status: 0, stdout: 'Z', stderr: '' };
      },
      readFileSync: () => {
        throw new Error('stat unavailable');
      },
    },
    async () => {
      assert.equal(processAlive(pid), true);
    },
  );

  assert.equal(psCalls, 0);
});

test('Windows leaves signal-zero success alive without running ps', async () => {
  let psCalls = 0;

  await withProcessMocks(
    {
      platform: 'win32',
      kill: successfulKill([]),
      spawnSync: () => {
        psCalls++;
        return { status: 0, stdout: 'Z', stderr: '' };
      },
    },
    async () => {
      assert.equal(processAlive(pid), true);
    },
  );

  assert.equal(psCalls, 0);
});

test('other platforms leave signal-zero success alive without running ps', async () => {
  let psCalls = 0;

  await withProcessMocks(
    {
      platform: 'freebsd',
      kill: successfulKill([]),
      spawnSync: () => {
        psCalls++;
        return { status: 0, stdout: 'Z', stderr: '' };
      },
    },
    async () => {
      assert.equal(processAlive(pid), true);
    },
  );

  assert.equal(psCalls, 0);
});
