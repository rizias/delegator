// Claim paths are immutable identities, so a dead-owner check cannot delete another live claim.

import fs from 'node:fs';
import path from 'node:path';
import { configHome, ensureDir } from './paths.js';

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

// Ticket numbers may outgrow the display padding and must still be visible to other contenders.
const TICKET_RE = /^ticket-(\d+)-(\d+)-(\d+)-(.+)$/;
const CHOOSING_RE = /^choosing-(\d+)-(\d+)-(.+)$/;
const HELD_RE = /^held-(\d+)-(\d+)-(.+)$/;

function locksDir(scope: string): string {
  const safe = scope.replace(/[^a-zA-Z0-9_-]+/g, '_');
  return path.join(configHome(), 'locks', safe);
}

function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]+/g, '_');
}

export function pidAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM still identifies a live process, even when it cannot be signalled.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function rmQuiet(p: string): void {
  try { fs.rmSync(p, { force: true }); } catch {  }
}

function touchNew(p: string): void {
  fs.closeSync(fs.openSync(p, 'wx'));
}

interface Ticket { name: string; num: number; pid: number; seq: number; runId: string; }

// Repeated acquisitions with the same run id still need distinct claim identities.
let seqCounter = 0;

// Immutable filenames make dead-owner removal safe while another process acquires concurrently.
function gcAndList(dir: string): { choosing: string[]; tickets: Ticket[] } {
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return { choosing: [], tickets: [] }; }
  const choosing: string[] = [];
  const tickets: Ticket[] = [];
  for (const f of names) {
    let m = CHOOSING_RE.exec(f);
    if (m) {
      if (pidAlive(Number(m[1]))) choosing.push(f);
      else rmQuiet(path.join(dir, f));
      continue;
    }
    m = TICKET_RE.exec(f);
    if (m) {
      const t: Ticket = { name: f, num: Number(m[1]), pid: Number(m[2]), seq: Number(m[3]), runId: m[4] ?? '' };
      if (pidAlive(t.pid)) tickets.push(t);
      else rmQuiet(path.join(dir, f));
      continue;
    }
    m = HELD_RE.exec(f);
    if (m && !pidAlive(Number(m[1]))) rmQuiet(path.join(dir, f));
  }
  // Include the unique filename in the order so all processes break ticket ties identically.
  tickets.sort((a, b) => (a.num - b.num) || (a.name < b.name ? -1 : 1));
  return { choosing, tickets };
}

// Wait for choosing peers before ranking tickets; simultaneous contenders may choose the same number.
function chooseTicket(dir: string, runId: string): Ticket {
  const seq = ++seqCounter;
  const choosingPath = path.join(dir, `choosing-${process.pid}-${seq}-${runId}`);
  touchNew(choosingPath);
  try {
    const { tickets } = gcAndList(dir);
    const num = 1 + tickets.reduce((m, t) => Math.max(m, t.num), 0);
    const name = `ticket-${String(num).padStart(10, '0')}-${process.pid}-${seq}-${runId}`;
    touchNew(path.join(dir, name));
    return { name, num, pid: process.pid, seq, runId };
  } finally {
    rmQuiet(choosingPath);
  }
}

export interface AcquireOpts {
  limit: number;
  runId: string;
  queueTimeoutMs: number;
  pollMs: number;
  onWait?: (waitedMs: number) => void;
}

export async function acquireSlot(scope: string, opts: AcquireOpts): Promise<SlotHandle | null> {
  if (opts.limit <= 0) {
    return { release: () => {}, slot: -1, waitedMs: 0 };
  }
  const dir = locksDir(scope);
  ensureDir(dir);
  const runId = safeId(opts.runId);
  const started = Date.now();
  let mine = chooseTicket(dir, runId);
  const minePath = () => path.join(dir, mine.name);
  let notifiedWait = false;

  for (;;) {
    const { choosing, tickets } = gcAndList(dir);
    if (!choosing.some((c) => c !== `choosing-${process.pid}-${mine.seq}-${runId}`)) {
      const idx = tickets.findIndex((t) => t.name === mine.name);
      if (idx === -1) {
        // External removal can erase our ticket; live peers only reclaim dead owners.
        mine = chooseTicket(dir, runId);
        continue;
      }
      if (idx < opts.limit) {
        // Held markers are diagnostic only; losing one must not change admission.
        const heldPath = path.join(dir, `held-${process.pid}-${mine.seq}-${runId}`);
        try { touchNew(heldPath); } catch {  }
        return {
          slot: mine.num,
          waitedMs: Date.now() - started,
          release: () => {
            rmQuiet(heldPath);
            rmQuiet(minePath());
          },
        };
      }
    }
    if (Date.now() - started > opts.queueTimeoutMs) {
      rmQuiet(minePath());
      return null;
    }
    if (!notifiedWait) {
      notifiedWait = true;
      opts.onWait?.(Date.now() - started);
    }
    await new Promise((r) => setTimeout(r, opts.pollMs));
  }
}

export function tryAcquireSlot(
  scope: string,
  opts: { limit: number; runId: string },
): SlotHandle | null {
  if (opts.limit <= 0) {
    return { release: () => {}, slot: -1, waitedMs: 0 };
  }
  const dir = locksDir(scope);
  ensureDir(dir);
  const runId = safeId(opts.runId);
  const mine = chooseTicket(dir, runId);
  const minePath = path.join(dir, mine.name);
  const { choosing, tickets } = gcAndList(dir);
  const otherChoosing = choosing.some((c) => c !== `choosing-${process.pid}-${mine.seq}-${runId}`);
  const idx = tickets.findIndex((t) => t.name === mine.name);
  if (otherChoosing || idx === -1 || idx >= opts.limit) {
    rmQuiet(minePath);
    return null;
  }
  const heldPath = path.join(dir, `held-${process.pid}-${mine.seq}-${runId}`);
  try { touchNew(heldPath); } catch {  }
  return {
    slot: mine.num,
    waitedMs: 0,
    release: () => {
      rmQuiet(heldPath);
      rmQuiet(minePath);
    },
  };
}

export function hasLiveSlotHolder(scope: string): boolean {
  const { choosing, tickets } = gcAndList(locksDir(scope));
  return choosing.length > 0 || tickets.length > 0;
}

// Read-only liveness check for dry-run paths; never removes stale lock files.
export function peekLiveSlotHolder(scope: string): boolean {
  let names: string[] = [];
  try { names = fs.readdirSync(locksDir(scope)); } catch { return false; }
  for (const f of names) {
    let m = CHOOSING_RE.exec(f);
    if (m && pidAlive(Number(m[1]))) return true;
    m = TICKET_RE.exec(f);
    if (m && pidAlive(Number(m[2]))) return true;
  }
  return false;
}

export function scopeOccupancy(scope: string): { held: number; holders: SlotInfo[] } {
  const dir = locksDir(scope);
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return { held: 0, holders: [] }; }
  // A marker without a live ticket is stale display data rather than occupied capacity.
  const liveTickets = new Set<string>();
  for (const f of names) {
    const t = TICKET_RE.exec(f);
    if (t && pidAlive(Number(t[2]))) liveTickets.add(`${t[2]}-${t[3]}-${t[4]}`);
  }
  const holders: SlotInfo[] = [];
  for (const f of names) {
    const m = HELD_RE.exec(f);
    if (!m) continue;
    const pid = Number(m[1]);
    if (!pidAlive(pid)) continue;
    if (!liveTickets.has(`${m[1]}-${m[2]}-${m[3]}`)) continue;
    let ts = 0;
    try { ts = Math.round(fs.statSync(path.join(dir, f)).mtimeMs); } catch {  }
    holders.push({ pid, ts, runId: m[3] ?? '' });
  }
  return { held: holders.length, holders };
}
