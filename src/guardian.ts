import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { spawnChild, spawnChildSync } from './node-spawn.js';
import { defaultClock } from './ports.js';
import { processAlive } from './proc.js';

const POLL_MS = 500;

function windowsDescendants(root: number): number[] {
  const listing = spawnChildSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      'Get-CimInstance Win32_Process | ' + 'ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }',
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  const children = new Map<number, number[]>();
  for (const line of (listing.stdout ?? '').split(/\r?\n/)) {
    const m = /^(\d+) (\d+)$/.exec(line.trim());
    if (!m) continue;
    const parent = Number(m[2]);
    children.set(parent, [...(children.get(parent) ?? []), Number(m[1])]);
  }
  const found: number[] = [];
  const queue = [root];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

function killOrphanedTree(workerPid: number): number[] {
  if (process.platform === 'win32') {
    const victims = [workerPid, ...windowsDescendants(workerPid)].filter((pid) => processAlive(pid));
    for (const pid of victims) spawnChildSync('taskkill', ['/F', '/PID', String(pid)], { windowsHide: true });
    return victims;
  }
  try {
    process.kill(-workerPid, 'SIGKILL');
    return [workerPid];
  } catch {
    try {
      process.kill(workerPid, 'SIGKILL');
      return [workerPid];
    } catch {
      return [];
    }
  }
}

function validInterval(value: string | number | undefined): number | undefined {
  if (typeof value === 'string' && !/^\d+$/.test(value)) return undefined;
  const ms = Number(value);
  return Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647 ? ms : undefined;
}

function pollInterval(value?: string | number): number {
  return validInterval(value) ?? validInterval(process.env.DELEGATOR_GUARDIAN_POLL_MS) ?? POLL_MS;
}

export function startGuardian(
  ownerPid: number,
  workerPid: number,
  runDir: string,
  opts?: { pollMs?: number },
): number | undefined {
  const args = [
    fileURLToPath(import.meta.url),
    String(ownerPid),
    String(workerPid),
    runDir,
    String(pollInterval(opts?.pollMs)),
  ];
  const child = spawnChild(process.execPath, args, {
    cwd: os.tmpdir(),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return child.pid;
}

function watch(ownerPid: number, workerPid: number, runDir: string, pollMs?: string): void {
  defaultClock.setInterval(() => {
    if (processAlive(ownerPid)) {
      if (!processAlive(workerPid)) process.exit(0);
      return;
    }
    const killed = killOrphanedTree(workerPid);
    if (killed.length === 0) process.exit(0);
    fs.writeFileSync(
      path.join(runDir, 'kill-request.json'),
      JSON.stringify({ requestedAt: new Date().toISOString(), reason: 'owner-died', killed }),
      'utf8',
    );
    process.exit(0);
  }, pollInterval(pollMs));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  watch(Number(process.argv[2]), Number(process.argv[3]), process.argv[4]!, process.argv[5]);
}
