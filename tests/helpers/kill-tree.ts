import type { ProcessPort } from '../../src/proc.ts';
import { createFakeClock, createFsError } from './ports.ts';

export function killTreeFixture(platform: 'win32' | 'linux', exitAtMs: number, groupMissing = false) {
  const clock = createFakeClock(0);
  const schedule = clock.setTimeout;
  clock.setTimeout = (fn, ms) => {
    const handle = schedule(fn, ms);
    clock.advanceBy(ms);
    return handle;
  };

  const calls: Array<[number, ...Array<string | number>]> = [];
  const proc: ProcessPort = {
    platform,
    kill(target, signal = 0) {
      if (signal !== 0) calls.push([clock.now(), target, signal]);
      if (groupMissing && target < 0) throw createFsError('ESRCH', 'no process group');
      if (exitAtMs < 0 || (signal === 0 && clock.now() >= exitAtMs)) throw createFsError('ESRCH', 'no process');
    },
    spawnSync(command, args = []) {
      calls.push([clock.now(), command, ...args]);
      return { status: 0, stdout: '' };
    },
    readFileSync: () => '4242 (worker) R 1 0 0',
  };
  return { clock, proc, calls };
}

interface GroupSurvivorOptions {
  leaderZombie: boolean;
  groupAliveUntilMs: number;
  psOutput?: string;
}

export function groupSurvivorFixture(opts: GroupSurvivorOptions) {
  const clock = createFakeClock(0);
  const schedule = clock.setTimeout;
  clock.setTimeout = (fn, ms) => {
    const handle = schedule(fn, ms);
    clock.advanceBy(ms);
    return handle;
  };
  let killed = false;
  const calls: Array<[number, ...Array<string | number>]> = [];
  const proc: ProcessPort = {
    platform: 'linux',
    kill(target, signal = 0) {
      if (signal !== 0) {
        calls.push([clock.now(), target, signal]);
        if (signal === 'SIGKILL') killed = true;
        return;
      }
      if (target > 0) {
        if (opts.leaderZombie) return;
        throw createFsError('ESRCH', 'leader exited');
      }
      if (killed || clock.now() >= opts.groupAliveUntilMs) throw createFsError('ESRCH', 'group exited');
    },
    spawnSync(command, args = []) {
      calls.push([clock.now(), command, ...args]);
      if (killed || clock.now() >= opts.groupAliveUntilMs) return { status: 0, stdout: '4242 Z\n' };
      return { status: 0, stdout: opts.psOutput ?? '4242 Z\n4243 S\n' };
    },
    readFileSync: () => '4242 (worker) Z 1 0 0',
  };
  return { clock, proc, calls };
}
