import path from 'node:path';
import { configHome } from './paths.js';
import { isFsErrorCode, defaultClock, defaultFs, type FsPort, type ClockPort, type ProcessPort } from './ports.js';
import { defaultProcessPort } from './proc.js';
import { retryFileOperation } from './persistence.js';

type SlotPorts = {
  fs: FsPort;
  clock: ClockPort;
  proc?: ProcessPort;
  pid?: number;
  configHome?: string;
  warn?: (message: string) => void;
};

export interface SlotHandle {
  release(): void;
  slot: number;
  waitedMs: number;
}

interface SlotInfo {
  pid: number;
  ts: number;
  runId: string;
}

const TICKET_RE = /^ticket-(\d+)-(\d+)-(\d+)-(.+)$/;
const CHOOSING_RE = /^choosing-(\d+)-(\d+)-(.+)$/;
const HELD_RE = /^held-(\d+)-(\d+)-(.+)$/;

function locksDir(scope: string, home = configHome()): string {
  const safe = scope.replace(/[^a-zA-Z0-9_-]+/g, '_');
  return path.join(home, 'locks', safe);
}

function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]+/g, '_');
}

export function pidAlive(
  pid: number,
  proc: Pick<ProcessPort, 'kill'> = defaultProcessPort,
  ownPid = process.pid,
): boolean {
  if (pid === ownPid) return true;
  try {
    proc.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

let trashSeq = 0;

function rmQuiet(p: string, { fs, clock, warn, pid = process.pid }: SlotPorts): void {
  try {
    retryFileOperation(clock, () => fs.rmSync(p, { force: true }));
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT')) return;
    if (!isFsErrorCode(err, 'EBUSY', 'EPERM', 'EACCES')) throw err;
    const base = path.basename(p);
    if (!TICKET_RE.test(base) && !CHOOSING_RE.test(base) && !HELD_RE.test(base)) throw err;
    try {
      fs.renameSync(p, path.join(path.dirname(p), `.trash-${pid}-${++trashSeq}-${base}`));
    } catch (renameError) {
      if (isFsErrorCode(renameError, 'ENOENT')) return;
      if (!isFsErrorCode(renameError, 'EBUSY', 'EPERM', 'EACCES')) throw renameError;
      (warn ?? console.error)(`warning: could not remove semaphore file ${p} after retries`);
    }
  }
}

function touchNew(p: string, { fs, clock }: SlotPorts): void {
  const fd = retryFileOperation(clock, () => fs.openSync(p, 'wx'));
  fs.closeSync(fd);
}

interface Ticket {
  name: string;
  num: number;
  pid: number;
  seq: number;
  runId: string;
}

let seqCounter = 0;

function removeTrash(file: string, fs: FsPort): void {
  try {
    fs.rmSync(file, { force: true });
  } catch (err) {
    if (!isFsErrorCode(err, 'ENOENT', 'EBUSY', 'EPERM', 'EACCES')) throw err;
  }
}

function gcAndList(dir: string, ports: SlotPorts): { choosing: string[]; tickets: Ticket[] } {
  let names: string[] = [];
  try {
    names = ports.fs.readdirSync(dir);
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR')) return { choosing: [], tickets: [] };
    throw err;
  }
  const choosing: string[] = [];
  const tickets: Ticket[] = [];
  for (const f of names) {
    if (f.startsWith('.trash-')) {
      removeTrash(path.join(dir, f), ports.fs);
      continue;
    }
    let m = CHOOSING_RE.exec(f);
    if (m) {
      if (pidAlive(Number(m[1]), ports.proc, ports.pid)) choosing.push(f);
      else rmQuiet(path.join(dir, f), ports);
      continue;
    }
    m = TICKET_RE.exec(f);
    if (m) {
      const t: Ticket = { name: f, num: Number(m[1]), pid: Number(m[2]), seq: Number(m[3]), runId: m[4] ?? '' };
      if (pidAlive(t.pid, ports.proc, ports.pid)) tickets.push(t);
      else rmQuiet(path.join(dir, f), ports);
      continue;
    }
    m = HELD_RE.exec(f);
    if (m && !pidAlive(Number(m[1]), ports.proc, ports.pid)) rmQuiet(path.join(dir, f), ports);
  }
  tickets.sort((a, b) => a.num - b.num || (a.name < b.name ? -1 : 1));
  return { choosing, tickets };
}

function chooseTicket(dir: string, runId: string, ports: SlotPorts): Ticket {
  const seq = ++seqCounter;
  const pid = ports.pid ?? process.pid;
  const choosingPath = path.join(dir, `choosing-${pid}-${seq}-${runId}`);
  touchNew(choosingPath, ports);
  try {
    const { tickets } = gcAndList(dir, ports);
    const num = 1 + tickets.reduce((m, t) => Math.max(m, t.num), 0);
    const name = `ticket-${String(num).padStart(10, '0')}-${pid}-${seq}-${runId}`;
    touchNew(path.join(dir, name), ports);
    return { name, num, pid, seq, runId };
  } finally {
    rmQuiet(choosingPath, ports);
  }
}

export interface AcquireOpts {
  limit: number;
  runId: string;
  queueTimeoutMs: number;
  pollMs: number;
  onWait?: (waitedMs: number) => void;
}

export async function acquireSlot(
  scope: string,
  opts: AcquireOpts,
  overrides: Partial<SlotPorts> = {},
): Promise<SlotHandle | null> {
  if (opts.limit <= 0) {
    return { release: () => {}, slot: -1, waitedMs: 0 };
  }
  const ports = { clock: defaultClock, fs: defaultFs, ...overrides };
  const { fs } = ports;
  const dir = locksDir(scope, ports.configHome);
  fs.mkdirSync(dir, { recursive: true });
  const runId = safeId(opts.runId);
  const clock = ports.clock;
  const started = clock.now();
  let mine = chooseTicket(dir, runId, ports);
  const minePath = () => path.join(dir, mine.name);
  let notifiedWait = false;

  for (;;) {
    const { choosing, tickets } = gcAndList(dir, ports);
    if (!choosing.some((c) => c !== `choosing-${mine.pid}-${mine.seq}-${runId}`)) {
      const idx = tickets.findIndex((t) => t.name === mine.name);
      if (idx === -1) {
        mine = chooseTicket(dir, runId, ports);
        continue;
      }
      if (idx < opts.limit) {
        const heldPath = path.join(dir, `held-${mine.pid}-${mine.seq}-${runId}`);
        try {
          touchNew(heldPath, ports);
        } catch (err) {
          if (!isFsErrorCode(err, 'EEXIST')) throw err;
        }
        return {
          slot: mine.num,
          waitedMs: clock.now() - started,
          release: () => {
            rmQuiet(heldPath, ports);
            rmQuiet(minePath(), ports);
          },
        };
      }
    }
    if (clock.now() - started >= opts.queueTimeoutMs) {
      rmQuiet(minePath(), ports);
      return null;
    }
    if (!notifiedWait) {
      notifiedWait = true;
      opts.onWait?.(clock.now() - started);
    }
    await new Promise<void>((r) =>
      clock.setTimeout(r, Math.min(opts.pollMs, opts.queueTimeoutMs - (clock.now() - started))),
    );
  }
}

export function tryAcquireSlot(
  scope: string,
  opts: { limit: number; runId: string },
  overrides: Partial<SlotPorts> = {},
): SlotHandle | null {
  if (opts.limit <= 0) {
    return { release: () => {}, slot: -1, waitedMs: 0 };
  }
  const ports = { clock: defaultClock, fs: defaultFs, ...overrides };
  const { fs } = ports;
  const dir = locksDir(scope, ports.configHome);
  fs.mkdirSync(dir, { recursive: true });
  const runId = safeId(opts.runId);
  const mine = chooseTicket(dir, runId, ports);
  const minePath = path.join(dir, mine.name);
  const { choosing, tickets } = gcAndList(dir, ports);
  const otherChoosing = choosing.some((c) => c !== `choosing-${mine.pid}-${mine.seq}-${runId}`);
  const idx = tickets.findIndex((t) => t.name === mine.name);
  if (otherChoosing || idx === -1 || idx >= opts.limit) {
    rmQuiet(minePath, ports);
    return null;
  }
  const heldPath = path.join(dir, `held-${mine.pid}-${mine.seq}-${runId}`);
  try {
    touchNew(heldPath, ports);
  } catch (err) {
    if (!isFsErrorCode(err, 'EEXIST')) throw err;
  }
  return {
    slot: mine.num,
    waitedMs: 0,
    release: () => {
      rmQuiet(heldPath, ports);
      rmQuiet(minePath, ports);
    },
  };
}

export function hasLiveSlotHolder(scope: string, ports: SlotPorts = { fs: defaultFs, clock: defaultClock }): boolean {
  const { choosing, tickets } = gcAndList(locksDir(scope, ports.configHome), ports);
  return choosing.length > 0 || tickets.length > 0;
}

export function peekLiveSlotHolder(scope: string, ports: SlotPorts = { fs: defaultFs, clock: defaultClock }): boolean {
  let names: string[] = [];
  try {
    names = ports.fs.readdirSync(locksDir(scope, ports.configHome));
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR')) return false;
    throw err;
  }
  for (const f of names) {
    let m = CHOOSING_RE.exec(f);
    if (m && pidAlive(Number(m[1]), ports.proc, ports.pid)) return true;
    m = TICKET_RE.exec(f);
    if (m && pidAlive(Number(m[2]), ports.proc, ports.pid)) return true;
  }
  return false;
}

export function scopeOccupancy(
  scope: string,
  ports: SlotPorts = { fs: defaultFs, clock: defaultClock },
): { held: number; holders: SlotInfo[] } {
  const dir = locksDir(scope, ports.configHome);
  let names: string[] = [];
  try {
    names = ports.fs.readdirSync(dir);
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR')) return { held: 0, holders: [] };
    throw err;
  }
  const liveTickets = new Set<string>();
  for (const f of names) {
    const t = TICKET_RE.exec(f);
    if (t && pidAlive(Number(t[2]), ports.proc, ports.pid)) liveTickets.add(`${t[2]}-${t[3]}-${t[4]}`);
  }
  const holders: SlotInfo[] = [];
  for (const f of names) {
    const m = HELD_RE.exec(f);
    if (!m) continue;
    const pid = Number(m[1]);
    if (!pidAlive(pid, ports.proc, ports.pid)) continue;
    if (!liveTickets.has(`${m[1]}-${m[2]}-${m[3]}`)) continue;
    let ts = 0;
    try {
      ts = Math.round(ports.fs.statSync(path.join(dir, f)).mtimeMs);
    } catch (err) {
      if (!isFsErrorCode(err, 'ENOENT', 'EACCES', 'EPERM')) throw err;
    }
    holders.push({ pid, ts, runId: m[3] ?? '' });
  }
  return { held: holders.length, holders };
}
