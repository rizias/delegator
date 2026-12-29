import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  ensureDir,
  projectsRoot,
  projectKey,
  runsRoot,
  runsJournalPath,
  gcStatePath,
  dirSizeBytes,
} from './paths.js';
import { removeWorktree, removeReclaimingTrash } from './worktree.js';
import { pidAlive, tryAcquireSlot, hasLiveSlotHolder, peekLiveSlotHolder } from './semaphore.js';
import { loadConfig, mergedRuntimeDescriptors, normalizeRuntimeId, parseDuration } from './config.js';
import type { RunMeta, WorkerEvent, Envelope, DelegatorConfig, CheckoutState, ReclaimReason } from './types.js';


let activeProjectKey = 'default';

export function setRunsProject(cwd: string): void {
  activeProjectKey = projectKey(cwd);
}

export function currentProjectKey(): string {
  return activeProjectKey;
}

export function chainLockScope(projKey: string, rootId: string): string {
  return `continue-${projKey}-${rootId}`;
}

// A run id must be one path segment so cleanup cannot escape the run store.
function assertSafeRunId(id: string): void {
  if (!id || id !== path.basename(id) || id.includes('..')) {
    throw new Error(`invalid run id: ${JSON.stringify(id)}`);
  }
}

function assertSafeProjectKey(key: string): void {
  if (!key || key !== path.basename(key) || key.includes('..')) {
    throw new Error(`invalid project key: ${JSON.stringify(key)}`);
  }
}

function resolveRunDir(id: string): string {
  assertSafeRunId(id);
  const proj = path.join(projectsRoot(), activeProjectKey, id);
  if (fs.existsSync(proj)) return proj;
  const legacyGrouped = path.join(runsRoot(), activeProjectKey, id);
  if (fs.existsSync(legacyGrouped)) return legacyGrouped;
  const legacy = path.join(runsRoot(), id);
  if (fs.existsSync(legacy)) return legacy;
  return proj;
}

function projectRunDir(projKey: string, id: string): string {
  assertSafeProjectKey(projKey);
  assertSafeRunId(id);
  return path.join(projectsRoot(), projKey, id);
}


export const eventsPath = (id: string): string =>
  path.join(resolveRunDir(id), 'events.jsonl');

const briefPath = (id: string): string =>
  path.join(resolveRunDir(id), 'brief.md');

const metaPath = (id: string): string =>
  path.join(resolveRunDir(id), 'meta.json');

const envelopePath = (id: string): string =>
  path.join(resolveRunDir(id), 'envelope.json');

const patchFilePath = (id: string): string =>
  path.join(resolveRunDir(id), 'patch.diff');


export function newRunId(): string {
  return 'dlg_' + crypto.randomBytes(4).toString('hex');
}


function writeRunRecord(file: string, record: RunMeta | Envelope): void {
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function createRun(meta: RunMeta, brief: string, gen: () => string = newRunId): RunMeta {
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = attempt === 0 ? meta.id : gen();
    const runMeta: RunMeta = { ...meta, id, ownerPid: meta.ownerPid ?? process.pid };
    const dir = resolveRunDir(id);
    try {
      ensureDir(path.dirname(dir));
      fs.mkdirSync(dir);
      writeRunRecord(metaPath(id), runMeta);
      fs.writeFileSync(briefPath(id), brief, 'utf8');
      return runMeta;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error('could not allocate unique run id after 5 attempts');
}

export function readMeta(id: string): RunMeta {
  try {
    return JSON.parse(fs.readFileSync(metaPath(id), 'utf8')) as RunMeta;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`run not found: ${id}`);
    }
    throw err;
  }
}

export function updateMeta(id: string, patch: Partial<RunMeta>): RunMeta {
  const current = readMeta(id);
  const updated: RunMeta = { ...current, ...patch };
  writeRunRecord(metaPath(id), updated);
  return updated;
}

const killRequestPath = (id: string): string =>
  path.join(resolveRunDir(id), 'kill-request.json');

export function requestKill(id: string): void {
  fs.writeFileSync(killRequestPath(id), JSON.stringify({ requestedAt: new Date().toISOString() }), 'utf8');
}

export function killRequested(id: string): boolean {
  return fs.existsSync(killRequestPath(id));
}


export function appendEvent(id: string, ev: WorkerEvent): void {
  fs.appendFileSync(eventsPath(id), JSON.stringify(ev) + '\n');
}

export function readEventsTail(id: string, n: number): string[] {
  let content: string;
  try {
    content = fs.readFileSync(eventsPath(id), 'utf8');
  } catch {
    return [];
  }
  const lines = content.split('\n').filter(l => l.length > 0);
  return lines.slice(-n);
}


export function writeEnvelope(id: string, env: Envelope): void {
  writeRunRecord(envelopePath(id), env);
}

export function readEnvelope(id: string): Envelope | null {
  try {
    return JSON.parse(fs.readFileSync(envelopePath(id), 'utf8')) as Envelope;
  } catch {
    return null;
  }
}

function readEnvelopeInProject(projKey: string, id: string): Envelope | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(projectRunDir(projKey, id), 'envelope.json'), 'utf8')) as Envelope;
  } catch {
    return null;
  }
}

function readMetaInProject(projKey: string, id: string): RunMeta | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(projectRunDir(projKey, id), 'meta.json'), 'utf8')) as RunMeta;
  } catch {
    return null;
  }
}

function writeMetaInProject(projKey: string, meta: RunMeta): void {
  writeRunRecord(path.join(projectRunDir(projKey, meta.id), 'meta.json'), meta);
}


export function writePatch(id: string, patch: string): string {
  const p = patchFilePath(id);
  fs.writeFileSync(p, patch, 'utf8');
  return path.resolve(p);
}

export function writeIncrementalPatch(id: string, patch: string): string {
  const file = path.join(resolveRunDir(id), 'patch.incremental.diff');
  fs.writeFileSync(file, patch, 'utf8');
  return path.resolve(file);
}


// Owner liveness detects in-process orphans; never signal a stored worker PID that may have been reused.
function reapIfOrphanedInProject(projKey: string, m: RunMeta): void {
  if (m.state === 'done') return;
  if (m.ownerPid === undefined) return;   // A receipt without an owner PID has no reliable liveness signal.
  if (pidAlive(m.ownerPid)) return;
  const skip = { status: 'skipped' as const, outputTail: 'run orphaned before verification' };
  const endedAt = new Date().toISOString();
  const dir = projectRunDir(projKey, m.id);
  const env: Envelope = {
    envelopeVersion: 1,
    runId: m.id,
    status: 'failed',
    workerId: m.workerId,
    model: m.model,
    runtime: m.runtime,
    summary: 'run orphaned: the delegator process that owned this run exited before it finished',
    changes: { diffStat: '', filesTouched: [], applied: false },
    verification: { build: skip, test: skip, lint: skip },
    usage: { wallClockMs: 0 },
    stopReason: `orphaned: owner process ${m.ownerPid} is no longer alive`,
    errors: [{ type: 'internal', message: 'run orphaned (owner process exited before finalize)' }],
    logsPath: path.join(dir, 'events.jsonl'),
    worktree: m.worktree,
  };
  try {
    // Re-read before reaping so a completed real result is not overwritten by an orphan result.
    const fresh = readMetaInProject(projKey, m.id);
    if (!fresh) return;
    if (fresh.state === 'done') { m.state = 'done'; m.endedAt = fresh.endedAt; return; }
    if (readEnvelopeInProject(projKey, m.id)) {
      writeMetaInProject(projKey, { ...fresh, state: 'done' });
      m.state = 'done';
      return;
    }
    writeRunRecord(path.join(dir, 'envelope.json'), env);
    journalAppend(env, projKey);
    writeMetaInProject(projKey, { ...fresh, state: 'done', endedAt });
    m.state = 'done';
    m.endedAt = endedAt;
  } catch {
    // Concurrent finalization or an unreadable store must not break listing.
  }
}

export function listRunsInProject(
  projKey: string,
  opts?: { readonly?: boolean },
): { metas: RunMeta[]; unreadableIds: string[] } {
  const metas: RunMeta[] = [];
  const unreadableIds: string[] = [];
  const seen = new Set<string>();
  const base = path.join(projectsRoot(), projKey);
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(base);
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (!entry.startsWith('dlg_') || seen.has(entry)) continue;
    seen.add(entry);
    const parsed = readMetaInProject(projKey, entry);
    if (parsed) metas.push(parsed);
    else unreadableIds.push(entry);
  }

  if (!opts?.readonly) {
    for (const m of metas) reapIfOrphanedInProject(projKey, m);
  }

  metas.sort((a, b) => {
    const ta = new Date(a.createdAt).getTime();
    const tb = new Date(b.createdAt).getTime();
    return tb - ta;
  });

  return { metas, unreadableIds };
}

export function listRuns(): RunMeta[] {
  return listRunsInProject(activeProjectKey).metas;
}

export function listProjectKeys(): string[] {
  const root = projectsRoot();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort();
}


function buildChainFromRecords(records: RunMeta[], id: string): RunMeta[] {
  const meta = records.find((r) => r.id === id);
  if (!meta) return [];
  const rootId = meta.rootRunId ?? meta.id;
  const members = records.filter((m) => m.id === rootId || m.rootRunId === rootId);
  const byId = new Map(members.map((m) => [m.id, m]));
  const depth = (m: RunMeta): number => {
    let n = 0;
    let parent = m.parentRunId;
    while (parent && n < members.length) { n++; parent = byId.get(parent)?.parentRunId; }
    return n;
  };
  return members.sort((a, b) => depth(a) - depth(b) || a.createdAt.localeCompare(b.createdAt));
}

export function runChain(id: string): RunMeta[] {
  const meta = readMeta(id);
  const rootId = meta.rootRunId ?? meta.id;
  const members = listRuns().filter((m) => m.id === rootId || m.rootRunId === rootId);
  if (!members.some((m) => m.id === rootId)) members.push(readMeta(rootId));
  const byId = new Map(members.map((m) => [m.id, m]));
  const depth = (m: RunMeta): number => {
    let n = 0;
    let parent = m.parentRunId;
    while (parent && n < members.length) { n++; parent = byId.get(parent)?.parentRunId; }
    return n;
  };
  return members.sort((a, b) => depth(a) - depth(b) || a.createdAt.localeCompare(b.createdAt));
}

export function chainHead(id: string): RunMeta {
  const chain = runChain(id).filter((m) => readEnvelope(m.id)?.status !== 'rejected');
  return chain[chain.length - 1] ?? readMeta(id);
}

function chainHeadInProject(projKey: string, records: RunMeta[], rootId: string): RunMeta | undefined {
  const chain = buildChainFromRecords(records, rootId);
  const nonRejected = chain.filter((m) => readEnvelopeInProject(projKey, m.id)?.status !== 'rejected');
  return nonRejected[nonRejected.length - 1] ?? chain[chain.length - 1];
}

function isRuntimeContinuable(runtime: string, cfg?: DelegatorConfig): boolean {
  try {
    const descriptor = mergedRuntimeDescriptors(cfg ?? {})[normalizeRuntimeId(runtime)];
    return Boolean(descriptor && descriptor.mode !== 'direct-api' && descriptor.session?.resumeArgs);
  } catch {
    return false;
  }
}

export type CheckoutDecision =
  | { readonly kind: 'pin-hard'; readonly reason: 'active' | 'keep' | 'unfinished' }
  | { readonly kind: 'pin-soft'; readonly reason: 'continuation'; readonly expiresAtMs: number }
  | { readonly kind: 'reclaim'; readonly reason: 'applied' | 'on-finish' | 'clean-finish' | 'ttl' | 'abandoned' | 'dirty' | 'no-git' };

export interface CheckoutRetentionInput {
  readonly meta: RunMeta;
  readonly retention: 'keep-unfinished' | 'on-finish' | 'keep';
  readonly continueTtlMs: number;
  readonly continuable: boolean;
  readonly applied: boolean;
  readonly cleanlyDone: boolean;
  readonly chainActive: boolean;
  readonly chainHeadEndedAtMs: number | null;
  readonly nowMs: number;
  readonly abandonedUnfinishedMs: number;
}

export function decideCheckoutRetention(input: CheckoutRetentionInput): CheckoutDecision {
  if (input.chainActive) return { kind: 'pin-hard', reason: 'active' };
  if (input.meta.request?.dirty) return { kind: 'reclaim', reason: 'dirty' };
  if (input.meta.baseCommit === 'no-git') return { kind: 'reclaim', reason: 'no-git' };
  if (input.retention === 'on-finish') return { kind: 'reclaim', reason: 'on-finish' };
  if (input.retention === 'keep' && !input.applied) return { kind: 'pin-hard', reason: 'keep' };

  const endedAtMs = input.chainHeadEndedAtMs ?? new Date(input.meta.endedAt ?? input.meta.createdAt).getTime();
  if (!input.cleanlyDone && !input.applied) {
    if (input.nowMs - endedAtMs >= input.abandonedUnfinishedMs) {
      return { kind: 'reclaim', reason: 'abandoned' };
    }
    return { kind: 'pin-hard', reason: 'unfinished' };
  }

  if (input.continuable && input.continueTtlMs > 0) {
    const expiresAtMs = endedAtMs + input.continueTtlMs;
    if (input.nowMs < expiresAtMs) {
      return { kind: 'pin-soft', reason: 'continuation', expiresAtMs };
    }
    return { kind: 'reclaim', reason: 'ttl' };
  }

  if (input.applied) return { kind: 'reclaim', reason: 'applied' };
  return { kind: 'reclaim', reason: 'clean-finish' };
}

export function keepContinuationWorktree(meta: RunMeta, config?: DelegatorConfig): boolean {
  if (!meta.request?.cwd) return false;
  let cfg = config;
  if (!cfg) {
    try { cfg = loadConfig(meta.request.cwd); } catch { return false; }
  }
  if (meta.request.dirty || meta.baseCommit === 'no-git' || !meta.session?.id
    || readEnvelope(meta.id)?.status === 'rejected' || cfg.defaults.worktreeRetention === 'on-finish') return false;
  if (!isRuntimeContinuable(meta.runtime, cfg)) return false;
  const root = readMeta(meta.rootRunId ?? meta.id);
  if (!root.worktree || !fs.existsSync(root.worktree)) return false;
  const ttl = cfg.defaults.continue?.keepWorktreeMs ?? parseDuration('1h');
  if (ttl === 0) return false;
  const head = chainHead(meta.id);
  return head.state !== 'done' || Date.now() - new Date(head.endedAt ?? head.createdAt).getTime() < ttl;
}

function removeSessionConfigInProject(projKey: string, root: RunMeta): void {
  const dir = root.session?.configDir;
  const base = projectRunDir(projKey, root.id);
  if (dir && path.dirname(path.resolve(dir)) === path.resolve(base) && path.basename(dir).startsWith('claude-config-')) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {  }
  }
}

export function removeSessionConfig(meta: RunMeta): void {
  const root = readMeta(meta.rootRunId ?? meta.id);
  const dir = root.session?.configDir;
  const base = path.dirname(eventsPath(root.id));
  if (dir && path.dirname(path.resolve(dir)) === path.resolve(base) && path.basename(dir).startsWith('claude-config-')) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {  }
  }
}

export function removeRun(id: string): void {
  const dir = resolveRunDir(id);
  fs.rmSync(dir, { recursive: true, force: true });
}

export function pruneRuns(keep: number): string[] {
  if (keep <= 0) return [];
  const groups = new Map<string, RunMeta[]>();
  for (const m of listRuns()) {
    const key = m.rootRunId ?? m.id;
    const group = groups.get(key) ?? [];
    group.push(m);
    groups.set(key, group);
  }
  const done = [...groups.values()].filter((group) => group.every((m) => m.state === 'done'));
  const removed: string[] = [];
  for (const group of done.slice(keep)) {
    const root = group.find((m) => !m.rootRunId);
    const slot = root
      ? tryAcquireSlot(chainLockScope(activeProjectKey, root.id), { limit: 1, runId: `prune-${root.id}` })
      : null;
    if (root && !slot) continue;
    try {
      // Re-check under the chain slot so a concurrently started continuation is never pruned.
      if (root) {
        const freshChain = runChain(root.id);
        if (freshChain.some((m) => m.state !== 'done')) continue;
        const freshRoot = freshChain.find((m) => !m.rootRunId) ?? root;
        if (freshRoot.worktree && fs.existsSync(freshRoot.worktree)) {
          try { removeWorktree(freshRoot.request.cwd, freshRoot.worktree); }
          catch { fs.rmSync(freshRoot.worktree, { recursive: true, force: true }); }
        }
      }
      for (const m of group.filter((m) => m.rootRunId)) { removeRun(m.id); removed.push(m.id); }
      if (root) { removeRun(root.id); removed.push(root.id); }
    } catch {
    } finally {
      slot?.release();
    }
  }
  return removed;
}

export type GcScope =
  | { readonly kind: 'project'; readonly projectKey: string }
  | { readonly kind: 'global' };

export type GcMode = 'policy' | 'manual-all-inactive';

export type SkipReason =
  | 'active'
  | 'continuation-ttl'
  | 'pinned-keep'
  | 'pinned-unfinished'
  | 'unreadable-meta'
  | 'legacy-unreadable-guard'
  | 'locked';

export interface GcReport {
  readonly scannedProjects: number;
  readonly dropped: number;
  readonly reclaimedCheckouts: number;
  readonly pendingTrash: number;
  readonly freedBytes: number;
  readonly skipped: Record<SkipReason, number>;
  readonly budget: {
    readonly usedBytes: number;
    readonly maxBytes: number | null;
    readonly unmeetable: boolean;
  };
  readonly dryRun: boolean;
  readonly busy: boolean;
}

function emptySkipped(): Record<SkipReason, number> {
  return {
    active: 0,
    'continuation-ttl': 0,
    'pinned-keep': 0,
    'pinned-unfinished': 0,
    'unreadable-meta': 0,
    'legacy-unreadable-guard': 0,
    locked: 0,
  };
}

// Derive heavy checkout paths strictly from validated project keys + run id under ~/.delegator/projects
// so corrupted metadata can never redirect rename/delete outside the run store.
function heavyDirsForRoot(
  projKey: string,
  rootId: string,
  cwd?: string,
): Array<{ name: 'worktree' | 'workspace' | 'pristine'; fullPath: string }> {
  const runtimeRoot = path.resolve(projectsRoot());
  const candidateRunDirs = [path.resolve(projectRunDir(projKey, rootId))];
  if (cwd) {
    const cwdKey = projectKey(cwd);
    if (cwdKey !== projKey) {
      candidateRunDirs.push(path.resolve(projectRunDir(cwdKey, rootId)));
    }
  }
  const seen = new Set<string>();
  const dirs: Array<{ name: 'worktree' | 'workspace' | 'pristine'; fullPath: string }> = [];
  for (const runDir of candidateRunDirs) {
    const relRun = path.relative(runtimeRoot, runDir);
    if (!relRun || relRun.startsWith('..') || path.isAbsolute(relRun)) continue;
    try {
      if (fs.lstatSync(runDir).isSymbolicLink()) continue;
    } catch {
      continue;
    }
    for (const name of ['worktree', 'workspace', 'pristine'] as const) {
      const fullPath = path.join(runDir, name);
      if (seen.has(fullPath)) continue;
      try {
        const st = fs.lstatSync(fullPath);
        if (!st.isSymbolicLink() && st.isDirectory()) {
          seen.add(fullPath);
          dirs.push({ name, fullPath });
        }
      } catch {
      }
    }
  }
  return dirs;
}

function updateCheckoutUnderLock(
  projKey: string,
  rootId: string,
  updater: (fresh: RunMeta) => CheckoutState | null,
): void {
  const slot = tryAcquireSlot(chainLockScope(projKey, rootId), { limit: 1, runId: `meta-${rootId}` });
  if (!slot) return;
  try {
    const fresh = readMetaInProject(projKey, rootId);
    if (!fresh) return;
    const next = updater(fresh);
    if (next) writeMetaInProject(projKey, { ...fresh, checkout: next });
  } catch {
  } finally {
    slot.release();
  }
}

function retryPendingTrashInProject(
  projKey: string,
  records: RunMeta[],
  dryRun: boolean,
): { dropped: number; freedBytes: number; pendingTrash: number; pendingTrashBytes: number; locked: number } {
  let dropped = 0;
  let freedBytes = 0;
  let pendingTrash = 0;
  let pendingTrashBytes = 0;
  let locked = 0;
  const base = path.join(projectsRoot(), projKey);
  const byId = new Map(records.map((r) => [r.id, r]));
  let runEntries: fs.Dirent[];
  try {
    runEntries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return { dropped, freedBytes, pendingTrash, pendingTrashBytes, locked };
  }
  for (const ent of runEntries) {
    if (!ent.isDirectory() || !ent.name.startsWith('dlg_')) continue;
    const runDir = path.join(base, ent.name);
    let children: fs.Dirent[];
    try { children = fs.readdirSync(runDir, { withFileTypes: true }); }
    catch { continue; }
    for (const child of children) {
      if (!child.isDirectory() || !child.name.startsWith('.reclaiming-')) continue;
      const trashPath = path.join(runDir, child.name);
      const sz = dirSizeBytes(trashPath);
      if (dryRun) {
        dropped += 1;
        freedBytes += sz;
        continue;
      }
      const root = byId.get(ent.name);
      const removed = removeReclaimingTrash(trashPath, root?.request?.cwd);
      if (removed) {
        dropped += 1;
        freedBytes += sz;
        if (root) {
          const remaining = heavyDirsForRoot(projKey, root.id, root.request?.cwd);
          if (remaining.length === 0) {
            removeSessionConfigInProject(projKey, root);
            updateCheckoutUnderLock(projKey, root.id, (fresh) => {
              if (fresh.checkout?.kind === 'reclaiming' && fresh.checkout.trashPath === trashPath) {
                return {
                  kind: 'reclaimed',
                  rootRunId: fresh.id,
                  reclaimedAt: new Date().toISOString(),
                  reason: fresh.checkout.reason,
                  freedBytes: sz,
                };
              }
              return null;
            });
          }
        }
      } else {
        pendingTrash += 1;
        pendingTrashBytes += sz;
        locked += 1;
      }
    }
  }
  return { dropped, freedBytes, pendingTrash, pendingTrashBytes, locked };
}

function resolveProjectConfigForGc(
  projKey: string,
  cwd: string | undefined,
  callerConfig: DelegatorConfig | undefined,
  cache: Map<string, { ok: true; cfg: DelegatorConfig } | { ok: false; missingRepo: boolean }>,
): { ok: true; cfg: DelegatorConfig } | { ok: false; missingRepo: boolean } {
  // Never let another project's caller config override this project's own .delegator.yaml.
  if (projKey === activeProjectKey && callerConfig) {
    return { ok: true, cfg: callerConfig };
  }
  if (!cwd) return { ok: false, missingRepo: true };
  const cached = cache.get(cwd);
  if (cached) return cached;
  if (!fs.existsSync(cwd)) {
    const res = { ok: false as const, missingRepo: true };
    cache.set(cwd, res);
    return res;
  }
  try {
    const res = { ok: true as const, cfg: loadConfig(cwd) };
    cache.set(cwd, res);
    return res;
  } catch {
    const res = { ok: false as const, missingRepo: false };
    cache.set(cwd, res);
    return res;
  }
}

interface PolicyEvalContext {
  readonly projCfg: DelegatorConfig | undefined;
  readonly configUnreadableOnDisk: boolean;
  readonly nowMs: number;
  readonly abandonedUnfinishedMs: number;
}

function evaluateChainPolicy(
  projKey: string,
  metas: RunMeta[],
  root: RunMeta,
  ctx: PolicyEvalContext,
): { decision: CheckoutDecision; head: RunMeta; headEndedAtMs: number } {
  const head = chainHeadInProject(projKey, metas, root.id) ?? root;
  const headEnv = readEnvelopeInProject(projKey, head.id);
  const headEndedAtMs = new Date(head.endedAt ?? head.createdAt).getTime();
  // Use the effective chain head's applied status so a failed continuation after an applied parent stays protected.
  const applied = headEnv?.changes.applied === true;
  // Require a readable envelope with status === 'completed'; missing/corrupt envelopes are retained conservatively.
  const cleanlyDone = headEnv?.status === 'completed';
  const persisted = root.checkout?.kind === 'present' ? root.checkout : null;

  // Dirty snapshots and no-git workspaces are never pinned by worktreeRetention regardless of config readability.
  if (root.request?.dirty) return { decision: { kind: 'reclaim', reason: 'dirty' }, head, headEndedAtMs };
  if (root.baseCommit === 'no-git') return { decision: { kind: 'reclaim', reason: 'no-git' }, head, headEndedAtMs };

  // If the repo exists on disk, has no persisted policy snapshot, and its config failed to load, retain conservatively.
  if (!persisted && ctx.configUnreadableOnDisk) {
    return { decision: { kind: 'pin-hard', reason: 'keep' }, head, headEndedAtMs };
  }

  const retention = persisted?.retention ?? ctx.projCfg?.defaults.worktreeRetention ?? 'keep-unfinished';
  const continueTtlMs = persisted?.continueTtlMs ?? ctx.projCfg?.defaults.continue?.keepWorktreeMs ?? parseDuration('1h');
  const continuable = Boolean(
    head.session?.id
    && !head.request?.dirty
    && head.baseCommit !== 'no-git'
    && headEnv?.status !== 'rejected'
    && isRuntimeContinuable(head.runtime, ctx.projCfg),
  );

  const decision = decideCheckoutRetention({
    meta: root,
    retention,
    continueTtlMs,
    continuable,
    applied,
    cleanlyDone,
    chainActive: false,
    chainHeadEndedAtMs: headEndedAtMs,
    nowMs: ctx.nowMs,
    abandonedUnfinishedMs: ctx.abandonedUnfinishedMs,
  });
  return { decision, head, headEndedAtMs };
}

interface EvictableCandidate {
  projKey: string;
  rootId: string;
  expectedHeadId: string;
  expectedLastUsedMs: number;
  sizeBytes: number;
  policyCtx: PolicyEvalContext;
}

function reclaimCheckoutTwoPhase(opts: {
  projKey: string;
  rootId: string;
  mode: GcMode;
  reason: ReclaimReason;
  dryRun: boolean;
  expectedHeadId?: string;
  expectedLastUsedMs?: number;
  policyCtx?: PolicyEvalContext;
  allowSoftBudgetEvict?: boolean;
}): { outcome: 'reclaimed' | 'pending' | 'active' | 'locked' | 'changed'; dirsDropped: number; freedBytes: number; remainingBytes: number } {
  const { projKey, rootId, dryRun } = opts;
  const scope = chainLockScope(projKey, rootId);
  if (dryRun) {
    if (peekLiveSlotHolder(scope)) return { outcome: 'active', dirsDropped: 0, freedBytes: 0, remainingBytes: 0 };
    const snap = readMetaInProject(projKey, rootId);
    const heavyDirs = heavyDirsForRoot(projKey, rootId, snap?.request?.cwd);
    const sz = heavyDirs.reduce((acc, d) => acc + dirSizeBytes(d.fullPath), 0);
    return { outcome: 'reclaimed', dirsDropped: heavyDirs.length, freedBytes: sz, remainingBytes: 0 };
  }

  const slot = tryAcquireSlot(scope, { limit: 1, runId: `gc-${rootId}` });
  if (!slot) return { outcome: 'active', dirsDropped: 0, freedBytes: 0, remainingBytes: 0 };

  let trashPath = '';
  let movedCount = 0;
  let failedMoves = 0;
  let rootCwd: string | undefined;
  const runDir = projectRunDir(projKey, rootId);
  try {
    // Re-read fresh metadata and chain state inside the chain lock to eliminate TOCTOU races.
    const { metas } = listRunsInProject(projKey);
    const freshRoot = metas.find((m) => m.id === rootId) ?? readMetaInProject(projKey, rootId);
    if (!freshRoot) return { outcome: 'changed', dirsDropped: 0, freedBytes: 0, remainingBytes: 0 };
    rootCwd = freshRoot.request?.cwd;

    const chain = buildChainFromRecords(metas, rootId);
    if (chain.some((m) => m.state !== 'done' && m.ownerPid !== undefined && pidAlive(m.ownerPid))) {
      return { outcome: 'active', dirsDropped: 0, freedBytes: 0, remainingBytes: 0 };
    }

    if (opts.mode === 'policy' && opts.policyCtx) {
      const freshEval = evaluateChainPolicy(projKey, metas, freshRoot, opts.policyCtx);
      if (opts.expectedHeadId !== undefined && freshEval.head.id !== opts.expectedHeadId) {
        return { outcome: 'changed', dirsDropped: 0, freedBytes: 0, remainingBytes: 0 };
      }
      if (opts.expectedLastUsedMs !== undefined && freshEval.headEndedAtMs !== opts.expectedLastUsedMs) {
        return { outcome: 'changed', dirsDropped: 0, freedBytes: 0, remainingBytes: 0 };
      }
      const eligible = freshEval.decision.kind === 'reclaim'
        || (opts.allowSoftBudgetEvict && freshEval.decision.kind === 'pin-soft');
      if (!eligible) {
        return { outcome: 'changed', dirsDropped: 0, freedBytes: 0, remainingBytes: 0 };
      }
    }

    const existingDirs = heavyDirsForRoot(projKey, rootId, rootCwd);
    if (existingDirs.length === 0) {
      return { outcome: 'reclaimed', dirsDropped: 0, freedBytes: 0, remainingBytes: 0 };
    }

    trashPath = path.join(runDir, `.reclaiming-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(trashPath, { recursive: true });
    let idx = 0;
    for (const d of existingDirs) {
      const target = path.join(trashPath, `${idx++}-${d.name}`);
      try {
        fs.renameSync(d.fullPath, target);
        movedCount += 1;
      } catch {
        failedMoves += 1;
      }
    }
    if (movedCount === 0) {
      try { fs.rmSync(trashPath, { recursive: true, force: true }); } catch {  }
      const remSz = heavyDirsForRoot(projKey, rootId, rootCwd).reduce((a, d) => a + dirSizeBytes(d.fullPath), 0);
      return { outcome: 'locked', dirsDropped: 0, freedBytes: 0, remainingBytes: remSz };
    }
    if (failedMoves === 0) {
      const reclaimingState: CheckoutState = {
        kind: 'reclaiming',
        rootRunId: freshRoot.id,
        trashPath,
        reason: opts.reason,
        startedAt: new Date().toISOString(),
      };
      try { writeMetaInProject(projKey, { ...freshRoot, checkout: reclaimingState }); } catch {  }
    }
  } finally {
    slot.release();
  }

  // Delete outside the chain lock so long filesystem removals do not stall other commands.
  const trashBytes = dirSizeBytes(trashPath);
  const removed = removeReclaimingTrash(trashPath, rootCwd);
  const remainingDirs = heavyDirsForRoot(projKey, rootId, rootCwd);
  const remainingBytes = remainingDirs.reduce((a, d) => a + dirSizeBytes(d.fullPath), 0)
    + (removed ? 0 : dirSizeBytes(trashPath));

  if (removed && failedMoves === 0 && remainingDirs.length === 0) {
    updateCheckoutUnderLock(projKey, rootId, (fresh) => {
      if (fresh.checkout?.kind === 'reclaiming' && fresh.checkout.trashPath === trashPath) {
        removeSessionConfigInProject(projKey, fresh);
        return {
          kind: 'reclaimed',
          rootRunId: fresh.id,
          reclaimedAt: new Date().toISOString(),
          reason: opts.reason,
          freedBytes: trashBytes,
        };
      }
      return null;
    });
    return { outcome: 'reclaimed', dirsDropped: movedCount, freedBytes: trashBytes, remainingBytes: 0 };
  }

  return {
    outcome: removed ? 'locked' : 'pending',
    dirsDropped: removed ? movedCount : 0,
    freedBytes: removed ? trashBytes : 0,
    remainingBytes,
  };
}

export function gcWorktrees(opts: {
  readonly scope: GcScope;
  readonly mode: GcMode;
  readonly dryRun?: boolean;
  readonly config?: DelegatorConfig;
  readonly nowMs?: number;
}): GcReport {
  const dryRun = Boolean(opts.dryRun);
  const nowMs = opts.nowMs ?? Date.now();
  const skipped = emptySkipped();
  const maxBytes = opts.config?.defaults.worktrees?.maxBytes !== undefined
    ? opts.config.defaults.worktrees.maxBytes
    : 20 * 1024 ** 3;
  const abandonedUnfinishedMs = opts.config?.defaults.worktrees?.abandonedUnfinishedMs ?? parseDuration('72h');

  const globalLock = dryRun ? null : tryAcquireSlot('gc-global', { limit: 1, runId: `gc-${process.pid}` });
  if (!dryRun && !globalLock) {
    return {
      scannedProjects: 0,
      dropped: 0,
      reclaimedCheckouts: 0,
      pendingTrash: 0,
      freedBytes: 0,
      skipped,
      budget: { usedBytes: 0, maxBytes, unmeetable: false },
      dryRun,
      busy: true,
    };
  }

  let dropped = 0;
  let reclaimedCheckouts = 0;
  let pendingTrash = 0;
  let freedBytes = 0;
  let usedBytes = 0;
  const softEvictable: EvictableCandidate[] = [];
  const projectConfigCache = new Map<string, { ok: true; cfg: DelegatorConfig } | { ok: false; missingRepo: boolean }>();

  try {
    const projectKeys = opts.scope.kind === 'global'
      ? listProjectKeys()
      : [opts.scope.projectKey];

    for (const projKey of projectKeys) {
      const { metas, unreadableIds } = listRunsInProject(projKey, { readonly: dryRun });
      if (unreadableIds.length > 0) skipped['unreadable-meta'] += unreadableIds.length;

      const trashRes = retryPendingTrashInProject(projKey, metas, dryRun);
      dropped += trashRes.dropped;
      freedBytes += trashRes.freedBytes;
      pendingTrash += trashRes.pendingTrash;
      usedBytes += trashRes.pendingTrashBytes;
      skipped.locked += trashRes.locked;

      const seenRoots = new Set<string>();
      for (const record of metas) {
        const rootId = record.rootRunId ?? record.id;
        if (seenRoots.has(rootId)) continue;
        seenRoots.add(rootId);

        const root = metas.find((m) => m.id === rootId) ?? readMetaInProject(projKey, rootId);
        if (!root) continue;

        const heavyDirs = heavyDirsForRoot(projKey, root.id, root.request?.cwd);
        if (heavyDirs.length === 0) continue;

        const measureHeavy = (): number => heavyDirs.reduce((a, d) => a + dirSizeBytes(d.fullPath), 0);

        // Legacy roots (written before chain-slot protocol v2) cannot rely on the root lock
        // when an unreadable sibling may belong to a live continuation child.
        const isModernProtocol = root.checkout?.kind === 'present' && root.checkout.protocolVersion === 2;
        if (unreadableIds.length > 0 && !isModernProtocol) {
          skipped['legacy-unreadable-guard'] += 1;
          usedBytes += measureHeavy();
          continue;
        }

        const chain = buildChainFromRecords(metas, rootId);
        const slotHeld = dryRun
          ? peekLiveSlotHolder(chainLockScope(projKey, rootId))
          : hasLiveSlotHolder(chainLockScope(projKey, rootId));
        const pidActive = chain.some((member) => member.state !== 'done' && member.ownerPid !== undefined && pidAlive(member.ownerPid));
        if (slotHeld || pidActive) {
          skipped.active += 1;
          usedBytes += root.checkout?.kind === 'present' && root.checkout.sizeBytes !== null
            ? root.checkout.sizeBytes
            : measureHeavy();
          continue;
        }

        if (opts.mode === 'manual-all-inactive') {
          const res = reclaimCheckoutTwoPhase({
            projKey,
            rootId: root.id,
            mode: 'manual-all-inactive',
            reason: 'manual',
            dryRun,
          });
          if (res.outcome === 'reclaimed') {
            dropped += res.dirsDropped;
            reclaimedCheckouts += 1;
            freedBytes += res.freedBytes;
          } else if (res.outcome === 'active' || res.outcome === 'changed') {
            skipped.active += 1;
            usedBytes += measureHeavy();
          } else {
            skipped.locked += 1;
            if (res.outcome === 'pending') pendingTrash += 1;
            usedBytes += res.remainingBytes;
            dropped += res.dirsDropped;
            freedBytes += res.freedBytes;
          }
          continue;
        }

        // Policy mode: load this project's own config (cached per cwd) instead of caller's config.
        const cfgRes = resolveProjectConfigForGc(projKey, root.request?.cwd, opts.config, projectConfigCache);
        const policyCtx: PolicyEvalContext = {
          projCfg: cfgRes.ok ? cfgRes.cfg : undefined,
          configUnreadableOnDisk: !cfgRes.ok && !cfgRes.missingRepo,
          nowMs,
          abandonedUnfinishedMs,
        };
        const evalRes = evaluateChainPolicy(projKey, metas, root, policyCtx);

        if (evalRes.decision.kind === 'reclaim') {
          const res = reclaimCheckoutTwoPhase({
            projKey,
            rootId: root.id,
            mode: 'policy',
            reason: evalRes.decision.reason,
            dryRun,
            expectedHeadId: evalRes.head.id,
            expectedLastUsedMs: evalRes.headEndedAtMs,
            policyCtx,
          });
          if (res.outcome === 'reclaimed') {
            dropped += res.dirsDropped;
            reclaimedCheckouts += 1;
            freedBytes += res.freedBytes;
          } else if (res.outcome === 'active' || res.outcome === 'changed') {
            skipped.active += 1;
            usedBytes += measureHeavy();
          } else {
            skipped.locked += 1;
            if (res.outcome === 'pending') pendingTrash += 1;
            usedBytes += res.remainingBytes;
            dropped += res.dirsDropped;
            freedBytes += res.freedBytes;
          }
          continue;
        }

        // Retained checkout: measure and cache size lazily under the chain lock.
        const persisted = root.checkout?.kind === 'present' ? root.checkout : null;
        let sz = persisted?.sizeBytes ?? null;
        if (sz === null) {
          sz = measureHeavy();
          if (!dryRun && persisted) {
            const measured = sz;
            updateCheckoutUnderLock(projKey, root.id, (fresh) =>
              fresh.checkout?.kind === 'present' && fresh.checkout.sizeBytes === null
                ? { ...fresh.checkout, sizeBytes: measured }
                : null,
            );
          }
        }
        usedBytes += sz;

        if (evalRes.decision.kind === 'pin-soft') {
          softEvictable.push({
            projKey,
            rootId: root.id,
            expectedHeadId: evalRes.head.id,
            expectedLastUsedMs: evalRes.headEndedAtMs,
            sizeBytes: sz,
            policyCtx,
          });
        } else if (evalRes.decision.reason === 'keep') {
          skipped['pinned-keep'] += 1;
        } else {
          skipped['pinned-unfinished'] += 1;
        }
      }
    }

    // Pass 2 (policy mode only): if usage still exceeds maxBytes, evict soft-pinned
    // continuation checkouts oldest-first until within budget.
    if (opts.mode === 'policy' && maxBytes !== null && usedBytes > maxBytes) {
      softEvictable.sort((a, b) => a.expectedLastUsedMs - b.expectedLastUsedMs);
      for (const cand of softEvictable) {
        if (usedBytes <= maxBytes) {
          skipped['continuation-ttl'] += 1;
          continue;
        }
        const res = reclaimCheckoutTwoPhase({
          projKey: cand.projKey,
          rootId: cand.rootId,
          mode: 'policy',
          reason: 'budget',
          dryRun,
          expectedHeadId: cand.expectedHeadId,
          expectedLastUsedMs: cand.expectedLastUsedMs,
          policyCtx: cand.policyCtx,
          allowSoftBudgetEvict: true,
        });
        if (res.outcome === 'reclaimed') {
          dropped += res.dirsDropped;
          reclaimedCheckouts += 1;
          freedBytes += res.freedBytes;
          usedBytes = Math.max(0, usedBytes - cand.sizeBytes);
        } else if (res.outcome === 'active' || res.outcome === 'changed') {
          skipped.active += 1;
        } else {
          skipped.locked += 1;
          if (res.outcome === 'pending') pendingTrash += 1;
          dropped += res.dirsDropped;
          freedBytes += res.freedBytes;
          usedBytes = Math.max(0, usedBytes - cand.sizeBytes + res.remainingBytes);
        }
      }
    } else {
      skipped['continuation-ttl'] += softEvictable.length;
    }

    return {
      scannedProjects: projectKeys.length,
      dropped,
      reclaimedCheckouts,
      pendingTrash,
      freedBytes,
      skipped,
      budget: {
        usedBytes,
        maxBytes,
        unmeetable: maxBytes !== null && usedBytes > maxBytes,
      },
      dryRun,
      busy: false,
    };
  } finally {
    globalLock?.release();
  }
}

export function autoGcIfDue(config: DelegatorConfig, nowMs: number = Date.now()): GcReport | null {
  try {
    const wtCfg = config.defaults.worktrees;
    if (wtCfg?.autoGc === false) return null;
    const intervalMs = wtCfg?.gcIntervalMs ?? parseDuration('1h');
    const stateFile = gcStatePath();
    if (intervalMs > 0) {
      try {
        const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { lastRunAt?: number };
        if (typeof parsed.lastRunAt === 'number' && nowMs - parsed.lastRunAt < intervalMs) {
          return null;
        }
      } catch {
        // Missing or unreadable state file means GC is due.
      }
    }
    const report = gcWorktrees({
      scope: { kind: 'global' },
      mode: 'policy',
      dryRun: false,
      config,
      nowMs,
    });
    if (!report.busy) {
      try {
        ensureDir(path.dirname(stateFile));
        const tmp = `${stateFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ lastRunAt: nowMs }), 'utf8');
        fs.renameSync(tmp, stateFile);
      } catch {  }
    }
    return report;
  } catch {
    return null;
  }
}

export function reapWorktrees(config?: DelegatorConfig): { dropped: number; freedBytes: number; skippedActive: number } {
  const report = gcWorktrees({
    scope: { kind: 'project', projectKey: activeProjectKey },
    mode: 'policy',
    dryRun: false,
    config,
  });
  return {
    dropped: report.dropped,
    freedBytes: report.freedBytes,
    skippedActive: report.skipped.active,
  };
}


export function journalAppend(env: Envelope, projKey: string = activeProjectKey): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    runId: env.runId,
    project: projKey,
    workerId: env.workerId,
    status: env.status,
    wallClockMs: env.usage.wallClockMs,
    tokens: env.usage.tokens?.total ?? null,
    tokensReasoning: env.usage.tokens?.reasoning ?? null,
  });
  fs.appendFileSync(runsJournalPath(), line + '\n');
}
