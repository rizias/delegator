import { randomUUID } from 'node:crypto';
import { isFsErrorCode, type ClockPort, type FsPort, type ProcessPort } from './ports.js';
import { defaultProcessPort } from './proc.js';

const retryDelays = [10, 25, 50, 100];
const lockDelays = [...retryDelays, 100, 200, 300, 500, 500];
const emptyLockGraceMs = 250;

export function retryFileOperation<T>(clock: ClockPort, operation: () => T, acquiring = false): T {
  const delays = acquiring ? lockDelays : retryDelays;
  for (let attempt = 0; ; attempt++) {
    try {
      return operation();
    } catch (error) {
      const delay = delays[attempt];
      const transient =
        isFsErrorCode(error, 'EBUSY', 'EPERM', 'EACCES') || (acquiring && isFsErrorCode(error, 'EEXIST'));
      if (delay === undefined || !transient) throw error;
      clock.sleepSync(delay);
    }
  }
}

function removeFile(file: string, fs: FsPort, clock: ClockPort): void {
  retryFileOperation(clock, () => fs.rmSync(file, { force: true }));
}

function stage(file: string, content: string, fs: FsPort, clock: ClockPort, mode?: number): string {
  return retryFileOperation(clock, () => {
    const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`;
    try {
      fs.writeFileSync(tmp, content, { encoding: 'utf8', mode, flag: 'wx' });
      return tmp;
    } catch (error) {
      if (!isFsErrorCode(error, 'EEXIST')) removeFile(tmp, fs, clock);
      throw error;
    }
  });
}

export function writeAtomic(file: string, content: string, fs: FsPort, clock: ClockPort, mode?: number): void {
  const tmp = stage(file, content, fs, clock, mode);
  try {
    if (mode !== undefined && process.platform !== 'win32') {
      retryFileOperation(clock, () => fs.chmodSync(tmp, mode));
    }
    retryFileOperation(clock, () => fs.renameSync(tmp, file));
  } catch (error) {
    removeFile(tmp, fs, clock);
    throw error;
  }
}

interface LockContext {
  marker: string;
  fs: FsPort;
  clock: ClockPort;
  proc: ProcessPort;
}

function staleOwner(file: string, { fs, clock, proc }: LockContext): number | undefined {
  const text = fs.readFileSync(file, 'utf8').trim();
  if (!text) return clock.now() - fs.statSync(file).mtimeMs >= emptyLockGraceMs ? 0 : undefined;
  const pid = Number(text);
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    proc.kill(pid, 0);
  } catch (error) {
    if (isFsErrorCode(error, 'ESRCH')) return pid;
  }
  return undefined;
}

function publishOwner(file: string, { fs, marker, clock }: LockContext): void {
  try {
    fs.linkSync(marker, file);
    return;
  } catch (error) {
    if (!isFsErrorCode(error, 'EPERM', 'ENOTSUP', 'ENOSYS', 'EOPNOTSUPP')) throw error;
  }
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, String(process.pid), 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    removeFile(file, fs, clock);
    throw error;
  }
}

function reapOwner(lock: string, ctx: LockContext): void {
  const { fs, clock } = ctx;
  const owner = staleOwner(lock, ctx);
  if (owner === undefined) return;
  const guard = `${lock}.reap.${owner}`;
  try {
    publishOwner(guard, ctx);
  } catch (error) {
    if (!isFsErrorCode(error, 'EEXIST')) throw error;
    const reaper = staleOwner(guard, ctx);
    if (reaper !== undefined && staleOwner(guard, ctx) === reaper) fs.unlinkSync(guard);
    return;
  }
  try {
    if (staleOwner(lock, ctx) === owner) fs.unlinkSync(lock);
  } finally {
    removeFile(guard, fs, clock);
  }
}

function claimLock(lock: string, ctx: LockContext): void {
  try {
    publishOwner(lock, ctx);
  } catch (error) {
    if (!isFsErrorCode(error, 'EEXIST')) throw error;
    try {
      reapOwner(lock, ctx);
    } catch (recoveryError) {
      if (!isFsErrorCode(recoveryError, 'ENOENT')) throw recoveryError;
    }
    throw error;
  }
}

export function withFileLock<T>(
  file: string,
  fs: FsPort,
  clock: ClockPort,
  update: () => T,
  proc: ProcessPort = defaultProcessPort,
): T {
  const lock = file + '.lock';
  const marker = stage(lock, String(process.pid), fs, clock, 0o600);
  try {
    retryFileOperation(clock, () => claimLock(lock, { marker, fs, clock, proc }), true);
    try {
      return update();
    } finally {
      removeFile(lock, fs, clock);
    }
  } finally {
    removeFile(marker, fs, clock);
  }
}
