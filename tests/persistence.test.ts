import { expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { withFileLock, writeAtomic } from '../src/persistence.ts';
import { mutateState, readState, readStateStrict } from '../src/state.ts';
import { defaultFs } from '../src/ports.ts';
import { updateProviderDisabled } from '../src/config.ts';
import { tryAcquireSlot, scopeOccupancy } from '../src/semaphore.ts';
import { memoryFiles } from './helpers/memory-files.ts';
import { createFakeClock, createFaultFs, createFsError } from './helpers/ports.ts';
import { makeTempDir } from './helpers/temp.ts';

const abandoned: { lock: string; guard: string; initial: Record<string, string> }[] = [
  { lock: '', guard: 'state.lock.reap.0', initial: { 'state.lock': '' } },
  { lock: '17', guard: 'state.lock.reap.17', initial: { 'state.lock': '17', 'state.lock.reap.17': '18' } },
  { lock: '19', guard: 'state.lock.reap.19', initial: { 'state.lock': '19', 'state.lock.reap.19': '' } },
];
test.each(abandoned)('recovers abandoned lock $lock and publishes both PIDs before use', ({ guard, initial }) => {
  const { fs, clock, proc, links, files } = memoryFiles(initial);
  const own = String(process.pid);
  const update = vi.fn<() => string | undefined>(() => files.get('state.lock'));
  expect(withFileLock('state', fs, clock, update, proc)).toBe(own);
  expect(update).toHaveBeenCalledOnce();
  expect(links).toEqual([
    [guard, own],
    ['state.lock', own],
  ]);
  expect(files.size).toBe(0);
});

test('a fresh empty lock is allowed to finish publishing a live owner', () => {
  const { fs, clock, proc, files } = memoryFiles({ 'state.lock': '' });
  clock.currentMs = 0;
  const advance = clock.sleepSync;
  clock.sleepSync = (ms) => {
    advance(ms);
    files.set('state.lock', String(process.pid));
  };
  const update = vi.fn<() => void>();
  expect(() => withFileLock('state', fs, clock, update, proc)).toThrow('already owned');
  expect(update).not.toHaveBeenCalled();
  expect([...files.keys()]).toEqual(['state.lock']);
});

test('an active reaper cannot be displaced', () => {
  const { fs, clock, proc, files } = memoryFiles({ 'state.lock': '27', 'state.lock.reap.27': String(process.pid) });
  const update = vi.fn<() => void>();
  expect(() => withFileLock('state', fs, clock, update, proc)).toThrow('already owned');
  expect(update).not.toHaveBeenCalled();
  expect(files.size).toBe(2);
});

test('without hard links, failure after open releases the lock and a retry publishes the PID', () => {
  const file = path.join(makeTempDir('dlg-no-links-'), 'data');
  const clock = createFakeClock();
  const storage = createFaultFs({
    openSync(file, flags, mode) {
      const fd = defaultFs.openSync(file, flags, mode);
      storage.openSync = defaultFs.openSync;
      storage.writeFileSync = () => {
        storage.writeFileSync = defaultFs.writeFileSync;
        throw createFsError('EBUSY', 'interrupted');
      };
      return fd;
    },
    linkSync() {
      throw createFsError('EPERM', 'no hard links');
    },
  });
  const update = vi.fn<() => string>(() => fs.readFileSync(file + '.lock', 'utf8'));
  expect(withFileLock(file, storage, clock, update)).toBe(String(process.pid));
  expect(clock.sleepCalls).toEqual([10]);
  expect(fs.readdirSync(path.dirname(file))).toEqual([]);
});

test('state discovery tolerates damaged data while locked mutation leaves it unchanged', () => {
  const home = makeTempDir('dlg-state-lock-');
  process.env.DELEGATOR_HOME = home;
  const file = path.join(home, 'state.json');
  fs.writeFileSync(file, '{"keyCursor":{"p":"oops"}}');
  expect(readState()).toEqual({});
  expect(() => readStateStrict()).toThrow(/keyCursor/);
  expect(() => mutateState(() => 1)).toThrow(/keyCursor/);
  expect(fs.readFileSync(file, 'utf8')).toBe('{"keyCursor":{"p":"oops"}}');
  expect(fs.readdirSync(home)).toEqual(['state.json']);
});

test('exhausting atomic rename retries preserves prior content and removes the temporary file', () => {
  const home = makeTempDir('dlg-atomic-');
  const file = path.join(home, 'data');
  fs.writeFileSync(file, 'before');
  const clock = createFakeClock();
  const storage = createFaultFs({
    renameSync() {
      throw createFsError('EBUSY', 'locked');
    },
  });
  expect(() => writeAtomic(file, 'after', storage, clock)).toThrow('locked');
  expect(clock.sleepCalls).toEqual([10, 25, 50, 100]);
  expect(fs.readdirSync(home)).toEqual(['data']);
  expect(fs.readFileSync(file, 'utf8')).toBe('before');
});

test('provider edit holds the lock through atomic publication', () => {
  const home = makeTempDir('dlg-provider-lock-');
  process.env.DELEGATOR_HOME = home;
  const file = path.join(home, 'providers.yaml');
  fs.writeFileSync(file, 'providers:\n  p:\n    auth: none\n');
  const storage = createFaultFs({
    renameSync(from, to) {
      expect(fs.readFileSync(file + '.lock', 'utf8')).toBe(String(process.pid));
      defaultFs.renameSync(from, to);
    },
  });
  expect(updateProviderDisabled('p', undefined, true, { fs: storage, clock: createFakeClock() })).toBe(file);
  expect(fs.readFileSync(file, 'utf8')).toContain('disabled: true');
  expect(fs.readdirSync(home)).toEqual(['providers.yaml']);
});

test('semaphore removal retries transient faults against the supplied clock', () => {
  process.env.DELEGATOR_HOME = makeTempDir('dlg-slot-lock-');
  const clock = createFakeClock();
  const storage = createFaultFs({
    rmSync() {
      storage.rmSync = defaultFs.rmSync;
      throw createFsError('EBUSY', 'busy');
    },
  });
  const slot = tryAcquireSlot('scope', { limit: 1, runId: 'owner' }, { fs: storage, clock });
  expect(slot).not.toBeNull();
  slot?.release();
  expect(scopeOccupancy('scope').held).toBe(0);
  expect(clock.sleepCalls).toEqual([10]);
});
