import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { processAlive } from '../dist/proc.js';

const pid = 4242;

async function withMocks({ platform, kill, spawnSync, readFileSync }, run) {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  const killDescriptor = Object.getOwnPropertyDescriptor(process, 'kill');
  const spawnSyncDescriptor = Object.getOwnPropertyDescriptor(childProcess, 'spawnSync');
  const readFileSyncDescriptor = Object.getOwnPropertyDescriptor(fs, 'readFileSync');

  try {
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: platform });
    Object.defineProperty(process, 'kill', { ...killDescriptor, value: kill });
    Object.defineProperty(childProcess, 'spawnSync', { ...spawnSyncDescriptor, value: spawnSync });
    if (readFileSync) {
      Object.defineProperty(fs, 'readFileSync', { ...readFileSyncDescriptor, value: readFileSync });
    }
    syncBuiltinESMExports();
    await run();
  } finally {
    Object.defineProperty(process, 'platform', platformDescriptor);
    Object.defineProperty(process, 'kill', killDescriptor);
    Object.defineProperty(childProcess, 'spawnSync', spawnSyncDescriptor);
    Object.defineProperty(fs, 'readFileSync', readFileSyncDescriptor);
    syncBuiltinESMExports();
  }
}

function successfulKill(calls) {
  return (target, signal) => calls.push([target, signal]);
}

function assertNoShellPsCall(call) {
  assert.equal(call.command, '/bin/ps');
  assert.deepEqual(call.args, ['-p', String(pid), '-o', 'state=']);
  assert.equal(call.options.shell, false);
}

test('Darwin treats Z from ps as a dead process', async () => {
  const killCalls = [];
  const psCalls = [];

  await withMocks({
    platform: 'darwin',
    kill: successfulKill(killCalls),
    spawnSync: (command, args, options) => {
      psCalls.push({ command, args, options });
      return { status: 0, stdout: 'Z\n', stderr: '' };
    },
  }, async () => {
    assert.equal(processAlive(pid), false);
  });

  assert.deepEqual(killCalls, [[pid, 0]]);
  assert.equal(psCalls.length, 1);
  assertNoShellPsCall(psCalls[0]);
});

test('Darwin treats Z+ from ps as a dead process', async () => {
  const killCalls = [];
  const psCalls = [];

  await withMocks({
    platform: 'darwin',
    kill: successfulKill(killCalls),
    spawnSync: (command, args, options) => {
      psCalls.push({ command, args, options });
      return { status: 0, stdout: 'Z+\n', stderr: '' };
    },
  }, async () => {
    assert.equal(processAlive(pid), false);
  });

  assert.deepEqual(killCalls, [[pid, 0]]);
  assert.equal(psCalls.length, 1);
  assertNoShellPsCall(psCalls[0]);
});

test('Darwin keeps R, S, and T processes alive', async () => {
  for (const state of ['R', 'S', 'T']) {
    const killCalls = [];
    const psCalls = [];

    await withMocks({
      platform: 'darwin',
      kill: successfulKill(killCalls),
      spawnSync: (command, args, options) => {
        psCalls.push({ command, args, options });
        return { status: 0, stdout: `${state}+\n`, stderr: '' };
      },
    }, async () => {
      assert.equal(processAlive(pid), true);
    });

    assert.deepEqual(killCalls, [[pid, 0]]);
    assert.equal(psCalls.length, 1);
    assertNoShellPsCall(psCalls[0]);
  }
});

test('Darwin treats a nonzero ps exit status as inconclusive', async () => {
  let psCalls = 0;

  await withMocks({
    platform: 'darwin',
    kill: successfulKill([]),
    spawnSync: () => {
      psCalls++;
      return { status: 1, stdout: 'Z', stderr: '' };
    },
  }, async () => {
    assert.equal(processAlive(pid), true);
  });

  assert.equal(psCalls, 1);
});

test('Darwin treats a null ps exit status as inconclusive', async () => {
  let psCalls = 0;

  await withMocks({
    platform: 'darwin',
    kill: successfulKill([]),
    spawnSync: () => {
      psCalls++;
      return { status: null, stdout: 'Z', stderr: '' };
    },
  }, async () => {
    assert.equal(processAlive(pid), true);
  });

  assert.equal(psCalls, 1);
});

test('Darwin treats a thrown ps error as inconclusive', async () => {
  let psCalls = 0;

  await withMocks({
    platform: 'darwin',
    kill: successfulKill([]),
    spawnSync: () => {
      psCalls++;
      throw new Error('spawn failed');
    },
  }, async () => {
    assert.equal(processAlive(pid), true);
  });

  assert.equal(psCalls, 1);
});

test('Darwin treats a ps command error as inconclusive', async () => {
  let psCalls = 0;

  await withMocks({
    platform: 'darwin',
    kill: successfulKill([]),
    spawnSync: () => {
      psCalls++;
      return { status: 0, stdout: 'Z', stderr: '', error: new Error('ps failed') };
    },
  }, async () => {
    assert.equal(processAlive(pid), true);
  });

  assert.equal(psCalls, 1);
});

test('Darwin treats empty or unusable ps output as inconclusive', async () => {
  for (const stdout of ['', '   \n', 'garbage', null]) {
    let psCalls = 0;

    await withMocks({
      platform: 'darwin',
      kill: successfulKill([]),
      spawnSync: () => {
        psCalls++;
        return { status: 0, stdout, stderr: '' };
      },
    }, async () => {
      assert.equal(processAlive(pid), true);
    });

    assert.equal(psCalls, 1);
  }
});

test('Darwin reports ESRCH as dead without running ps', async () => {
  let psCalls = 0;

  await withMocks({
    platform: 'darwin',
    kill: () => { throw Object.assign(new Error('missing'), { code: 'ESRCH' }); },
    spawnSync: () => { psCalls++; return { status: 0, stdout: 'Z', stderr: '' }; },
  }, async () => {
    assert.equal(processAlive(pid), false);
  });

  assert.equal(psCalls, 0);
});

test('Darwin reports EPERM as alive without running ps', async () => {
  let psCalls = 0;

  await withMocks({
    platform: 'darwin',
    kill: () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); },
    spawnSync: () => { psCalls++; return { status: 0, stdout: 'Z', stderr: '' }; },
  }, async () => {
    assert.equal(processAlive(pid), true);
  });

  assert.equal(psCalls, 0);
});

test('Linux treats a Z stat state as dead without running ps', async () => {
  const fsCalls = [];
  let psCalls = 0;

  await withMocks({
    platform: 'linux',
    kill: successfulKill([]),
    spawnSync: () => { psCalls++; return { status: 0, stdout: 'Z', stderr: '' }; },
    readFileSync: (file, encoding) => {
      fsCalls.push([file, encoding]);
      return `${pid} (worker) Z 1 0 0`;
    },
  }, async () => {
    assert.equal(processAlive(pid), false);
  });

  assert.deepEqual(fsCalls, [[`/proc/${pid}/stat`, 'utf8']]);
  assert.equal(psCalls, 0);
});

test('Linux keeps an R stat state alive without running ps', async () => {
  let psCalls = 0;

  await withMocks({
    platform: 'linux',
    kill: successfulKill([]),
    spawnSync: () => { psCalls++; return { status: 0, stdout: 'Z', stderr: '' }; },
    readFileSync: () => `${pid} (worker) R 1 0 0`,
  }, async () => {
    assert.equal(processAlive(pid), true);
  });

  assert.equal(psCalls, 0);
});

test('Linux treats a stat read failure as alive without running ps', async () => {
  let psCalls = 0;

  await withMocks({
    platform: 'linux',
    kill: successfulKill([]),
    spawnSync: () => { psCalls++; return { status: 0, stdout: 'Z', stderr: '' }; },
    readFileSync: () => { throw new Error('stat unavailable'); },
  }, async () => {
    assert.equal(processAlive(pid), true);
  });

  assert.equal(psCalls, 0);
});

test('Windows leaves signal-zero success alive without running ps', async () => {
  let psCalls = 0;

  await withMocks({
    platform: 'win32',
    kill: successfulKill([]),
    spawnSync: () => { psCalls++; return { status: 0, stdout: 'Z', stderr: '' }; },
  }, async () => {
    assert.equal(processAlive(pid), true);
  });

  assert.equal(psCalls, 0);
});

test('other platforms leave signal-zero success alive without running ps', async () => {
  let psCalls = 0;

  await withMocks({
    platform: 'freebsd',
    kill: successfulKill([]),
    spawnSync: () => { psCalls++; return { status: 0, stdout: 'Z', stderr: '' }; },
  }, async () => {
    assert.equal(processAlive(pid), true);
  });

  assert.equal(psCalls, 0);
});
