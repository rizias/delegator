import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { ensureDir, projectsRoot, projectKey, runsRoot, runsJournalPath, gcStatePath, dirSizeBytes } from './paths.js';
import { removeWorktree, removeReclaimingTrash } from './worktree.js';
import { pidAlive, tryAcquireSlot, hasLiveSlotHolder, peekLiveSlotHolder } from './semaphore.js';
import { loadConfig, mergedRuntimeDescriptors, normalizeRuntimeId, parseDuration } from './config.js';
import { getRuntimePorts } from './ports.js';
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
  const f = getRuntimePorts().fs;
  const proj = path.join(projectsRoot(), activeProjectKey, id);
  if (f.existsSync(proj)) return proj;
  const legacyGrouped = path.join(runsRoot(), activeProjectKey, id);
  if (f.existsSync(legacyGrouped)) return legacyGrouped;
  const legacy = path.join(runsRoot(), id);
  if (f.existsSync(legacy)) return legacy;
  return proj;
}

function projectRunDir(projKey: string, id: string): string {
  assertSafeProjectKey(projKey);
  assertSafeRunId(id);
  return path.join(projectsRoot(), projKey, id);
}

export const eventsPath = (id: string): string => path.join(resolveRunDir(id), 'events.jsonl');

const briefPath = (id: string): string => path.join(resolveRunDir(id), 'brief.md');

const metaPath = (id: string): string => path.join(resolveRunDir(id), 'meta.json');

const envelopePath = (id: string): string => path.join(resolveRunDir(id), 'envelope.json');

const patchFilePath = (id: string): string => path.join(resolveRunDir(id), 'patch.diff');

export function newRunId(): string {
  return 'dlg_' + crypto.randomBytes(4).toString('hex');
}

function writeRunRecord(file: string, record: RunMeta | Envelope): void {
  const f = getRuntimePorts().fs;
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  f.writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf8');
  f.renameSync(tmp, file);
}

export function createRun(meta: RunMeta, brief: string, gen: () => string = newRunId): RunMeta {
  const f = getRuntimePorts().fs;
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = attempt === 0 ? meta.id : gen();
    const runMeta: RunMeta = { ...meta, id, ownerPid: meta.ownerPid ?? process.pid };
    const dir = resolveRunDir(id);
    try {
      ensureDir(path.dirname(dir));
      f.mkdirSync(dir);
      writeRunRecord(metaPath(id), runMeta);
      f.writeFileSync(briefPath(id), brief, 'utf8');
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
    return JSON.parse(getRuntimePorts().fs.readFileSync(metaPath(id), 'utf8')) as RunMeta;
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

const killRequestPath = (id: string): string => path.join(resolveRunDir(id), 'kill-request.json');

export function requestKill(id: string): void {
  fs.writeFileSync(killRequestPath(id), JSON.stringify({ requestedAt: new Date().toISOString() }), 'utf8');
}

export function killRequested(id: string): boolean {
  return fs.existsSync(killRequestPath(id));
}

export function appendEvent(id: string, ev: WorkerEvent): void {
  getRuntimePorts().fs.appendFileSync(eventsPath(id), JSON.stringify(ev) + '\n');
}

export function readEventsTail(id: string, n: number): string[] {
  let content: string;
  try {
    content = getRuntimePorts().fs.readFileSync(eventsPath(id), 'utf8');
  } catch {
    return [];
  }
  const lines = content.split('\n').filter((l) => l.length > 0);
  return lines.slice(-n);
}

export function writeEnvelope(id: string, env: Envelope): void {
  writeRunRecord(envelopePath(id), env);
}

export function readEnvelope(id: string): Envelope | null {
  try {
    return JSON.parse(getRuntimePorts().fs.readFileSync(envelopePath(id), 'utf8')) as Envelope;
  } catch {
    return null;
  }
}

function readEnvelopeInProject(projKey: string, id: string): Envelope | null {
  try {
    const raw = getRuntimePorts().fs.readFileSync(path.join(projectRunDir(projKey, id), 'envelope.json'), 'utf8');
    return JSON.parse(raw) as Envelope;
  } catch {
    return null;
  }
}

function readMetaInProject(projKey: string, id: string): RunMeta | null {
  try {
    const raw = getRuntimePorts().fs.readFileSync(path.join(projectRunDir(projKey, id), 'meta.json'), 'utf8');
    return JSON.parse(raw) as RunMeta;
  } catch {
    return null;
  }
}

function writeMetaInProject(projKey: string, meta: RunMeta): void {
  writeRunRecord(path.join(projectRunDir(projKey, meta.id), 'meta.json'), meta);
}

export function writePatch(id: string, patch: string): string {
  const p = patchFilePath(id);
  getRuntimePorts().fs.writeFileSync(p, patch, 'utf8');
  return path.resolve(p);
}

export function writeIncrementalPatch(id: string, patch: string): string {
  const file = path.join(resolveRunDir(id), 'patch.incremental.diff');
  getRuntimePorts().fs.writeFileSync(file, patch, 'utf8');
  return path.resolve(file);
}

function reapIfOrphanedInProject(projKey: string, m: RunMeta): void {
  if (m.state === 'done') return;
  if (m.ownerPid === undefined) return;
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
    const fresh = readMetaInProject(projKey, m.id);
    if (!fresh) return;
    if (fresh.state === 'done') {
      m.state = 'done';
      m.endedAt = fresh.endedAt;
      return;
    }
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
  } catch {}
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
    entries = getRuntimePorts().fs.readdirSync(base);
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
    entries = getRuntimePorts().fs.readdirSync(root, { withFileTypes: true });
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
    while (parent && n < members.length) {
      n++;
      parent = byId.get(parent)?.parentRunId;
    }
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
    while (parent && n < members.length) {
      n++;
      parent = byId.get(parent)?.parentRunId;
    }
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
  | {
      readonly kind: 'reclaim';
      readonly reason: 'applied' | 'on-finish' | 'clean-finish' | 'ttl' | 'abandoned' | 'dirty' | 'no-git';
    };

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

function decideTerminalRetention(input: CheckoutRetentionInput, endedAtMs: number): CheckoutDecision {
  if (!input.cleanlyDone && !input.applied) {
    return input.nowMs - endedAtMs >= input.abandonedUnfinishedMs
      ? { kind: 'reclaim', reason: 'abandoned' }
      : { kind: 'pin-hard', reason: 'unfinished' };
  }
  if (input.continuable && input.continueTtlMs > 0) {
    const expiresAtMs = endedAtMs + input.continueTtlMs;
    return input.nowMs < expiresAtMs
      ? { kind: 'pin-soft', reason: 'continuation', expiresAtMs }
      : { kind: 'reclaim', reason: 'ttl' };
  }
  return input.applied ? { kind: 'reclaim', reason: 'applied' } : { kind: 'reclaim', reason: 'clean-finish' };
}

export function decideCheckoutRetention(input: CheckoutRetentionInput): CheckoutDecision {
  if (input.chainActive) return { kind: 'pin-hard', reason: 'active' };
  if (input.meta.request.dirty) return { kind: 'reclaim', reason: 'dirty' };
  if (input.meta.baseCommit === 'no-git') return { kind: 'reclaim', reason: 'no-git' };
  if (input.retention === 'on-finish') return { kind: 'reclaim', reason: 'on-finish' };
  if (input.retention === 'keep' && !input.applied) return { kind: 'pin-hard', reason: 'keep' };
  const refTime = input.meta.endedAt ?? input.meta.createdAt;
  const endedAtMs = input.chainHeadEndedAtMs ?? new Date(refTime).getTime();
  return decideTerminalRetention(input, endedAtMs);
}

function loadConfigQuiet(cwd: string): DelegatorConfig | undefined {
  try {
    return loadConfig(cwd);
  } catch {
    return undefined;
  }
}

function isContinuationEligible(meta: RunMeta, cfg: DelegatorConfig): boolean {
  if (meta.request.dirty || meta.baseCommit === 'no-git' || !meta.session?.id) return false;
  if (readEnvelope(meta.id)?.status === 'rejected') return false;
  if (cfg.defaults.worktreeRetention === 'on-finish') return false;
  return isRuntimeContinuable(meta.runtime, cfg);
}

function continuationKeepTtlMs(cfg: DelegatorConfig | undefined): number {
  return cfg?.defaults.continue?.keepWorktreeMs ?? parseDuration('1h');
}

export function keepContinuationWorktree(meta: RunMeta, config?: DelegatorConfig): boolean {
  const cwd = meta.request?.cwd;
  if (!cwd) return false;
  const cfg = config ?? loadConfigQuiet(cwd);
  if (!cfg || !isContinuationEligible(meta, cfg)) return false;
  const root = readMeta(meta.rootRunId ?? meta.id);
  if (!root.worktree || !getRuntimePorts().fs.existsSync(root.worktree)) return false;
  const ttl = continuationKeepTtlMs(cfg);
  if (ttl === 0) return false;
  const head = chainHead(meta.id);
  if (head.state !== 'done') return true;
  return getRuntimePorts().clock.now() - new Date(head.endedAt ?? head.createdAt).getTime() < ttl;
}

function removeSessionConfigInProject(projKey: string, root: RunMeta): void {
  const dir = root.session?.configDir;
  const base = projectRunDir(projKey, root.id);
  if (
    dir &&
    path.dirname(path.resolve(dir)) === path.resolve(base) &&
    path.basename(dir).startsWith('claude-config-')
  ) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

export function removeSessionConfig(meta: RunMeta): void {
  const root = readMeta(meta.rootRunId ?? meta.id);
  const dir = root.session?.configDir;
  const base = path.dirname(eventsPath(root.id));
  if (
    dir &&
    path.dirname(path.resolve(dir)) === path.resolve(base) &&
    path.basename(dir).startsWith('claude-config-')
  ) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

export function removeRun(id: string): void {
  const dir = resolveRunDir(id);
  getRuntimePorts().fs.rmSync(dir, { recursive: true, force: true });
}

function removeRootWorktreeSafe(root: RunMeta): void {
  const f = getRuntimePorts().fs;
  if (!root.worktree || !f.existsSync(root.worktree)) return;
  try {
    removeWorktree(root.request.cwd, root.worktree);
  } catch {
    f.rmSync(root.worktree, { recursive: true, force: true });
  }
}

function pruneChainGroup(group: RunMeta[], removed: string[]): void {
  const root = group.find((m) => !m.rootRunId);
  const slot = root
    ? tryAcquireSlot(chainLockScope(activeProjectKey, root.id), { limit: 1, runId: `prune-${root.id}` })
    : null;
  if (root && !slot) return;
  try {
    if (root) {
      const freshChain = runChain(root.id);
      if (freshChain.some((m) => m.state !== 'done')) return;
      removeRootWorktreeSafe(freshChain.find((m) => !m.rootRunId) ?? root);
    }
    for (const m of group.filter((member) => member.rootRunId)) {
      removeRun(m.id);
      removed.push(m.id);
    }
    if (root) {
      removeRun(root.id);
      removed.push(root.id);
    }
  } catch {
  } finally {
    slot?.release();
  }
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
  for (const group of done.slice(keep)) pruneChainGroup(group, removed);
  return removed;
}

export type GcScope = { readonly kind: 'project'; readonly projectKey: string } | { readonly kind: 'global' };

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
      } catch {}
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

interface TrashRetryTotals {
  dropped: number;
  freedBytes: number;
  pendingTrash: number;
  pendingTrashBytes: number;
  locked: number;
}

function finalizePendingTrashRemoval(projKey: string, root: RunMeta, trashPath: string, sizeBytes: number): void {
  const remaining = heavyDirsForRoot(projKey, root.id, root.request.cwd);
  if (remaining.length > 0) return;
  removeSessionConfigInProject(projKey, root);
  updateCheckoutUnderLock(projKey, root.id, (fresh) => {
    if (fresh.checkout?.kind !== 'reclaiming' || fresh.checkout.trashPath !== trashPath) return null;
    return {
      kind: 'reclaimed',
      rootRunId: fresh.id,
      reclaimedAt: new Date().toISOString(),
      reason: fresh.checkout.reason,
      freedBytes: sizeBytes,
    };
  });
}

function handlePendingTrashDir(
  projKey: string,
  root: RunMeta | undefined,
  trashPath: string,
  dryRun: boolean,
  totals: TrashRetryTotals,
): void {
  const sz = dirSizeBytes(trashPath);
  if (dryRun) {
    totals.dropped += 1;
    totals.freedBytes += sz;
    return;
  }
  const removed = removeReclaimingTrash(trashPath, root?.request.cwd);
  if (!removed) {
    totals.pendingTrash += 1;
    totals.pendingTrashBytes += sz;
    totals.locked += 1;
    return;
  }
  totals.dropped += 1;
  totals.freedBytes += sz;
  if (root) finalizePendingTrashRemoval(projKey, root, trashPath, sz);
}

function retryPendingTrashInProject(projKey: string, records: RunMeta[], dryRun: boolean): TrashRetryTotals {
  const totals: TrashRetryTotals = { dropped: 0, freedBytes: 0, pendingTrash: 0, pendingTrashBytes: 0, locked: 0 };
  const base = path.join(projectsRoot(), projKey);
  const byId = new Map(records.map((r) => [r.id, r]));
  let runEntries: fs.Dirent[];
  try {
    runEntries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return totals;
  }
  for (const ent of runEntries) {
    if (!ent.isDirectory() || !ent.name.startsWith('dlg_')) continue;
    const runDir = path.join(base, ent.name);
    let children: fs.Dirent[];
    try {
      children = fs.readdirSync(runDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const root = byId.get(ent.name);
    for (const child of children) {
      if (!child.isDirectory() || !child.name.startsWith('.reclaiming-')) continue;
      handlePendingTrashDir(projKey, root, path.join(runDir, child.name), dryRun, totals);
    }
  }
  return totals;
}

function resolveProjectConfigForGc(
  projKey: string,
  cwd: string | undefined,
  callerConfig: DelegatorConfig | undefined,
  cache: Map<string, { ok: true; cfg: DelegatorConfig } | { ok: false; missingRepo: boolean }>,
): { ok: true; cfg: DelegatorConfig } | { ok: false; missingRepo: boolean } {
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

function isHeadContinuable(head: RunMeta, headEnv: Envelope | null, projCfg: DelegatorConfig | undefined): boolean {
  if (!head.session?.id || head.request.dirty || head.baseCommit === 'no-git') return false;
  if (headEnv?.status === 'rejected') return false;
  return isRuntimeContinuable(head.runtime, projCfg);
}

function resolvePolicyRetention(
  persisted: Extract<CheckoutState, { readonly kind: 'present' }> | null,
  projCfg: DelegatorConfig | undefined,
): { retention: 'keep-unfinished' | 'on-finish' | 'keep'; continueTtlMs: number } {
  if (persisted) return { retention: persisted.retention, continueTtlMs: persisted.continueTtlMs };
  return {
    retention: projCfg?.defaults.worktreeRetention ?? 'keep-unfinished',
    continueTtlMs: continuationKeepTtlMs(projCfg),
  };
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
  if (root.request.dirty) return { decision: { kind: 'reclaim', reason: 'dirty' }, head, headEndedAtMs };
  if (root.baseCommit === 'no-git') return { decision: { kind: 'reclaim', reason: 'no-git' }, head, headEndedAtMs };
  const persisted = root.checkout?.kind === 'present' ? root.checkout : null;
  if (!persisted && ctx.configUnreadableOnDisk) {
    return { decision: { kind: 'pin-hard', reason: 'keep' }, head, headEndedAtMs };
  }
  const { retention, continueTtlMs } = resolvePolicyRetention(persisted, ctx.projCfg);
  const decision = decideCheckoutRetention({
    meta: root,
    retention,
    continueTtlMs,
    continuable: isHeadContinuable(head, headEnv, ctx.projCfg),
    applied: headEnv?.changes.applied === true,
    cleanlyDone: headEnv?.status === 'completed',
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

interface ReclaimOpts {
  projKey: string;
  rootId: string;
  mode: GcMode;
  reason: ReclaimReason;
  dryRun: boolean;
  expectedHeadId?: string;
  expectedLastUsedMs?: number;
  policyCtx?: PolicyEvalContext;
  allowSoftBudgetEvict?: boolean;
}

interface ReclaimResult {
  outcome: 'reclaimed' | 'pending' | 'active' | 'locked' | 'changed';
  dirsDropped: number;
  freedBytes: number;
  remainingBytes: number;
}

function dryRunReclaim(projKey: string, rootId: string, scope: string): ReclaimResult {
  if (peekLiveSlotHolder(scope)) return { outcome: 'active', dirsDropped: 0, freedBytes: 0, remainingBytes: 0 };
  const snap = readMetaInProject(projKey, rootId);
  const heavyDirs = heavyDirsForRoot(projKey, rootId, snap?.request.cwd);
  const sz = heavyDirs.reduce((acc, d) => acc + dirSizeBytes(d.fullPath), 0);
  return { outcome: 'reclaimed', dirsDropped: heavyDirs.length, freedBytes: sz, remainingBytes: 0 };
}

function verifyReclaimEligibility(
  projKey: string,
  metas: RunMeta[],
  freshRoot: RunMeta,
  opts: ReclaimOpts,
): 'ok' | 'active' | 'changed' {
  const chain = buildChainFromRecords(metas, opts.rootId);
  if (chain.some((m) => m.state !== 'done' && m.ownerPid !== undefined && pidAlive(m.ownerPid))) {
    return 'active';
  }
  if (opts.mode !== 'policy' || !opts.policyCtx) return 'ok';
  const freshEval = evaluateChainPolicy(projKey, metas, freshRoot, opts.policyCtx);
  if (opts.expectedHeadId !== undefined && freshEval.head.id !== opts.expectedHeadId) return 'changed';
  if (opts.expectedLastUsedMs !== undefined && freshEval.headEndedAtMs !== opts.expectedLastUsedMs) return 'changed';
  const eligible =
    freshEval.decision.kind === 'reclaim' || (opts.allowSoftBudgetEvict && freshEval.decision.kind === 'pin-soft');
  return eligible ? 'ok' : 'changed';
}

function moveDirsToTrash(
  runDir: string,
  existingDirs: Array<{ name: 'worktree' | 'workspace' | 'pristine'; fullPath: string }>,
): { trashPath: string; movedCount: number; failedMoves: number } {
  const f = getRuntimePorts().fs;
  const trashPath = path.join(runDir, `.reclaiming-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  f.mkdirSync(trashPath, { recursive: true });
  let idx = 0;
  let movedCount = 0;
  let failedMoves = 0;
  for (const d of existingDirs) {
    try {
      f.renameSync(d.fullPath, path.join(trashPath, `${idx++}-${d.name}`));
      movedCount += 1;
    } catch {
      failedMoves += 1;
    }
  }
  return { trashPath, movedCount, failedMoves };
}

function finalizeReclaimTrash(
  projKey: string,
  rootId: string,
  rootCwd: string | undefined,
  trashPath: string,
  movedCount: number,
  failedMoves: number,
  reason: ReclaimReason,
): ReclaimResult {
  const trashBytes = dirSizeBytes(trashPath);
  const removed = removeReclaimingTrash(trashPath, rootCwd);
  const remainingDirs = heavyDirsForRoot(projKey, rootId, rootCwd);
  const remainingBytes =
    remainingDirs.reduce((a, d) => a + dirSizeBytes(d.fullPath), 0) + (removed ? 0 : dirSizeBytes(trashPath));
  if (removed && failedMoves === 0 && remainingDirs.length === 0) {
    updateCheckoutUnderLock(projKey, rootId, (fresh) => {
      if (fresh.checkout?.kind !== 'reclaiming' || fresh.checkout.trashPath !== trashPath) return null;
      removeSessionConfigInProject(projKey, fresh);
      return {
        kind: 'reclaimed',
        rootRunId: fresh.id,
        reclaimedAt: new Date().toISOString(),
        reason,
        freedBytes: trashBytes,
      };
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

function reclaimCheckoutTwoPhase(opts: ReclaimOpts): ReclaimResult {
  const { projKey, rootId, dryRun } = opts;
  const scope = chainLockScope(projKey, rootId);
  if (dryRun) return dryRunReclaim(projKey, rootId, scope);
  const slot = tryAcquireSlot(scope, { limit: 1, runId: `gc-${rootId}` });
  if (!slot) return { outcome: 'active', dirsDropped: 0, freedBytes: 0, remainingBytes: 0 };
  let trashPath = '';
  let movedCount = 0;
  let failedMoves = 0;
  let rootCwd: string | undefined;
  try {
    const { metas } = listRunsInProject(projKey);
    const freshRoot = metas.find((m) => m.id === rootId) ?? readMetaInProject(projKey, rootId);
    if (!freshRoot) return { outcome: 'changed', dirsDropped: 0, freedBytes: 0, remainingBytes: 0 };
    rootCwd = freshRoot.request.cwd;
    const status = verifyReclaimEligibility(projKey, metas, freshRoot, opts);
    if (status !== 'ok') return { outcome: status, dirsDropped: 0, freedBytes: 0, remainingBytes: 0 };
    const existingDirs = heavyDirsForRoot(projKey, rootId, rootCwd);
    if (existingDirs.length === 0) return { outcome: 'reclaimed', dirsDropped: 0, freedBytes: 0, remainingBytes: 0 };
    ({ trashPath, movedCount, failedMoves } = moveDirsToTrash(projectRunDir(projKey, rootId), existingDirs));
    if (movedCount === 0) {
      try {
        getRuntimePorts().fs.rmSync(trashPath, { recursive: true, force: true });
      } catch {}
      const remSz = heavyDirsForRoot(projKey, rootId, rootCwd).reduce((a, d) => a + dirSizeBytes(d.fullPath), 0);
      return { outcome: 'locked', dirsDropped: 0, freedBytes: 0, remainingBytes: remSz };
    }
    if (failedMoves === 0) {
      const checkout: CheckoutState = {
        kind: 'reclaiming',
        rootRunId: freshRoot.id,
        trashPath,
        reason: opts.reason,
        startedAt: new Date().toISOString(),
      };
      try {
        writeMetaInProject(projKey, { ...freshRoot, checkout });
      } catch {}
    }
  } finally {
    slot.release();
  }
  return finalizeReclaimTrash(projKey, rootId, rootCwd, trashPath, movedCount, failedMoves, opts.reason);
}

interface GcTotals {
  dropped: number;
  reclaimedCheckouts: number;
  pendingTrash: number;
  freedBytes: number;
  usedBytes: number;
  skipped: Record<SkipReason, number>;
  softEvictable: EvictableCandidate[];
}

type ProjectConfigCache = Map<string, { ok: true; cfg: DelegatorConfig } | { ok: false; missingRepo: boolean }>;

function applyReclaimResult(res: ReclaimResult, totals: GcTotals, fallbackBytes: number): void {
  if (res.outcome === 'reclaimed') {
    totals.dropped += res.dirsDropped;
    totals.reclaimedCheckouts += 1;
    totals.freedBytes += res.freedBytes;
    return;
  }
  if (res.outcome === 'active' || res.outcome === 'changed') {
    totals.skipped.active += 1;
    totals.usedBytes += fallbackBytes;
    return;
  }
  totals.skipped.locked += 1;
  if (res.outcome === 'pending') totals.pendingTrash += 1;
  totals.usedBytes += res.remainingBytes;
  totals.dropped += res.dirsDropped;
  totals.freedBytes += res.freedBytes;
}

function measureOrCacheCheckoutSize(
  projKey: string,
  root: RunMeta,
  measureHeavy: () => number,
  dryRun: boolean,
): number {
  const persisted = root.checkout?.kind === 'present' ? root.checkout : null;
  if (persisted?.sizeBytes !== null && persisted?.sizeBytes !== undefined) return persisted.sizeBytes;
  const sz = measureHeavy();
  if (!dryRun && persisted) {
    updateCheckoutUnderLock(projKey, root.id, (fresh) =>
      fresh.checkout?.kind === 'present' && fresh.checkout.sizeBytes === null
        ? { ...fresh.checkout, sizeBytes: sz }
        : null,
    );
  }
  return sz;
}

function isChainActiveForGc(projKey: string, rootId: string, metas: RunMeta[], dryRun: boolean): boolean {
  const scope = chainLockScope(projKey, rootId);
  const slotHeld = dryRun ? peekLiveSlotHolder(scope) : hasLiveSlotHolder(scope);
  if (slotHeld) return true;
  const chain = buildChainFromRecords(metas, rootId);
  return chain.some((member) => member.state !== 'done' && member.ownerPid !== undefined && pidAlive(member.ownerPid));
}

function gcPolicyRoot(
  projKey: string,
  metas: RunMeta[],
  root: RunMeta,
  measureHeavy: () => number,
  dryRun: boolean,
  callerConfig: DelegatorConfig | undefined,
  nowMs: number,
  abandonedUnfinishedMs: number,
  cache: ProjectConfigCache,
  totals: GcTotals,
): void {
  const cfgRes = resolveProjectConfigForGc(projKey, root.request.cwd, callerConfig, cache);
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
    applyReclaimResult(res, totals, measureHeavy());
    return;
  }
  const sz = measureOrCacheCheckoutSize(projKey, root, measureHeavy, dryRun);
  totals.usedBytes += sz;
  if (evalRes.decision.kind === 'pin-soft') {
    totals.softEvictable.push({
      projKey,
      rootId: root.id,
      expectedHeadId: evalRes.head.id,
      expectedLastUsedMs: evalRes.headEndedAtMs,
      sizeBytes: sz,
      policyCtx,
    });
  } else if (evalRes.decision.reason === 'keep') {
    totals.skipped['pinned-keep'] += 1;
  } else {
    totals.skipped['pinned-unfinished'] += 1;
  }
}

function gcSingleRoot(
  projKey: string,
  metas: RunMeta[],
  unreadableIds: string[],
  root: RunMeta,
  opts: { mode: GcMode; dryRun: boolean; config?: DelegatorConfig },
  nowMs: number,
  abandonedUnfinishedMs: number,
  cache: ProjectConfigCache,
  totals: GcTotals,
): void {
  const heavyDirs = heavyDirsForRoot(projKey, root.id, root.request.cwd);
  if (heavyDirs.length === 0) return;
  const measureHeavy = (): number => heavyDirs.reduce((a, d) => a + dirSizeBytes(d.fullPath), 0);
  const isModernProtocol = root.checkout?.kind === 'present' && root.checkout.protocolVersion === 2;
  if (unreadableIds.length > 0 && !isModernProtocol) {
    totals.skipped['legacy-unreadable-guard'] += 1;
    totals.usedBytes += measureHeavy();
    return;
  }
  if (isChainActiveForGc(projKey, root.id, metas, opts.dryRun)) {
    totals.skipped.active += 1;
    const cachedSize = root.checkout?.kind === 'present' ? root.checkout.sizeBytes : null;
    totals.usedBytes += cachedSize ?? measureHeavy();
    return;
  }
  if (opts.mode === 'manual-all-inactive') {
    const res = reclaimCheckoutTwoPhase({
      projKey,
      rootId: root.id,
      mode: 'manual-all-inactive',
      reason: 'manual',
      dryRun: opts.dryRun,
    });
    applyReclaimResult(res, totals, measureHeavy());
    return;
  }
  gcPolicyRoot(
    projKey,
    metas,
    root,
    measureHeavy,
    opts.dryRun,
    opts.config,
    nowMs,
    abandonedUnfinishedMs,
    cache,
    totals,
  );
}

function gcProject(
  projKey: string,
  opts: { mode: GcMode; dryRun: boolean; config?: DelegatorConfig },
  nowMs: number,
  abandonedUnfinishedMs: number,
  cache: ProjectConfigCache,
  totals: GcTotals,
): void {
  const { metas, unreadableIds } = listRunsInProject(projKey, { readonly: opts.dryRun });
  if (unreadableIds.length > 0) totals.skipped['unreadable-meta'] += unreadableIds.length;
  const trashRes = retryPendingTrashInProject(projKey, metas, opts.dryRun);
  totals.dropped += trashRes.dropped;
  totals.freedBytes += trashRes.freedBytes;
  totals.pendingTrash += trashRes.pendingTrash;
  totals.usedBytes += trashRes.pendingTrashBytes;
  totals.skipped.locked += trashRes.locked;
  const seenRoots = new Set<string>();
  for (const record of metas) {
    const rootId = record.rootRunId ?? record.id;
    if (seenRoots.has(rootId)) continue;
    seenRoots.add(rootId);
    const root = metas.find((m) => m.id === rootId) ?? readMetaInProject(projKey, rootId);
    if (root) gcSingleRoot(projKey, metas, unreadableIds, root, opts, nowMs, abandonedUnfinishedMs, cache, totals);
  }
}

function evictSoftCandidates(maxBytes: number | null, dryRun: boolean, totals: GcTotals): void {
  if (maxBytes === null || totals.usedBytes <= maxBytes) {
    totals.skipped['continuation-ttl'] += totals.softEvictable.length;
    return;
  }
  totals.softEvictable.sort((a, b) => a.expectedLastUsedMs - b.expectedLastUsedMs);
  for (const cand of totals.softEvictable) {
    if (totals.usedBytes <= maxBytes) {
      totals.skipped['continuation-ttl'] += 1;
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
      totals.dropped += res.dirsDropped;
      totals.reclaimedCheckouts += 1;
      totals.freedBytes += res.freedBytes;
      totals.usedBytes = Math.max(0, totals.usedBytes - cand.sizeBytes);
    } else if (res.outcome === 'active' || res.outcome === 'changed') {
      totals.skipped.active += 1;
    } else {
      totals.skipped.locked += 1;
      if (res.outcome === 'pending') totals.pendingTrash += 1;
      totals.dropped += res.dirsDropped;
      totals.freedBytes += res.freedBytes;
      totals.usedBytes = Math.max(0, totals.usedBytes - cand.sizeBytes + res.remainingBytes);
    }
  }
}

export function gcWorktrees(opts: {
  readonly scope: GcScope;
  readonly mode: GcMode;
  readonly dryRun?: boolean;
  readonly config?: DelegatorConfig;
  readonly nowMs?: number;
}): GcReport {
  const dryRun = Boolean(opts.dryRun);
  const nowMs = opts.nowMs ?? getRuntimePorts().clock.now();
  const wtCfg = opts.config?.defaults.worktrees;
  const maxBytes = wtCfg?.maxBytes !== undefined ? wtCfg.maxBytes : 20 * 1024 ** 3;
  const abandonedUnfinishedMs = wtCfg?.abandonedUnfinishedMs ?? parseDuration('72h');
  const totals: GcTotals = {
    dropped: 0,
    reclaimedCheckouts: 0,
    pendingTrash: 0,
    freedBytes: 0,
    usedBytes: 0,
    skipped: emptySkipped(),
    softEvictable: [],
  };
  const globalLock = dryRun ? null : tryAcquireSlot('gc-global', { limit: 1, runId: `gc-${process.pid}` });
  if (!dryRun && !globalLock) {
    return {
      scannedProjects: 0,
      dropped: 0,
      reclaimedCheckouts: 0,
      pendingTrash: 0,
      freedBytes: 0,
      skipped: totals.skipped,
      budget: { usedBytes: 0, maxBytes, unmeetable: false },
      dryRun,
      busy: true,
    };
  }
  const cache: ProjectConfigCache = new Map();
  try {
    const projectKeys = opts.scope.kind === 'global' ? listProjectKeys() : [opts.scope.projectKey];
    for (const projKey of projectKeys) {
      gcProject(projKey, { mode: opts.mode, dryRun, config: opts.config }, nowMs, abandonedUnfinishedMs, cache, totals);
    }
    if (opts.mode === 'policy') evictSoftCandidates(maxBytes, dryRun, totals);
    else totals.skipped['continuation-ttl'] += totals.softEvictable.length;
    return {
      scannedProjects: projectKeys.length,
      dropped: totals.dropped,
      reclaimedCheckouts: totals.reclaimedCheckouts,
      pendingTrash: totals.pendingTrash,
      freedBytes: totals.freedBytes,
      skipped: totals.skipped,
      budget: {
        usedBytes: totals.usedBytes,
        maxBytes,
        unmeetable: maxBytes !== null && totals.usedBytes > maxBytes,
      },
      dryRun,
      busy: false,
    };
  } finally {
    globalLock?.release();
  }
}

export function autoGcIfDue(config: DelegatorConfig, nowMs: number = getRuntimePorts().clock.now()): GcReport | null {
  try {
    const f = getRuntimePorts().fs;
    const wtCfg = config.defaults.worktrees;
    if (wtCfg?.autoGc === false) return null;
    const intervalMs = wtCfg?.gcIntervalMs ?? parseDuration('1h');
    const stateFile = gcStatePath();
    if (intervalMs > 0) {
      try {
        const parsed = JSON.parse(f.readFileSync(stateFile, 'utf8')) as { lastRunAt?: number };
        if (typeof parsed.lastRunAt === 'number' && nowMs - parsed.lastRunAt < intervalMs) {
          return null;
        }
      } catch {}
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
        f.writeFileSync(tmp, JSON.stringify({ lastRunAt: nowMs }), 'utf8');
        f.renameSync(tmp, stateFile);
      } catch {}
    }
    return report;
  } catch {
    return null;
  }
}

export function reapWorktrees(config?: DelegatorConfig): {
  dropped: number;
  freedBytes: number;
  skippedActive: number;
} {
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
  getRuntimePorts().fs.appendFileSync(runsJournalPath(), line + '\n');
}
