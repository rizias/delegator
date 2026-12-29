import crypto from 'node:crypto';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { dirSizeBytes, gcStatePath, isRunId, parseProjectKey, parseRunId, projectKey, projectsRoot } from './paths.js';
import { hasLiveSlotHolder, peekLiveSlotHolder, pidAlive, tryAcquireSlot } from './semaphore.js';
import { ConfigError, loadConfig, mergedRuntimeDescriptors, normalizeRuntimeId, parseDuration } from './config.js';
import { getRuntimePorts } from './default-ports.js';
import { isFsErrorCode, type RuntimePorts } from './ports.js';
import {
  buildChainFromRecords,
  chainHead,
  chainHeadInProject,
  chainLockScope,
  currentProjectKey,
  listProjectKeys,
  listRuns,
  listRunsInProject,
  projectRunDir,
  readEnvelope,
  readEnvelopeInProject,
  readMeta,
  readMetaInProject,
  removeSessionConfigInProject,
  resolveRunDir,
  runChain,
  writeMetaInProject,
} from './runstore.js';
import type { CheckoutState, DelegatorConfig, Envelope, ProjectKey, ReclaimReason, RunId, RunMeta } from './types.js';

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

export interface CleanResult {
  readonly removed: string[];
  readonly skippedActive: string[];
  readonly skippedLocked: string[];
  readonly freedBytes: number;
  readonly pendingTrash: number;
}

export interface CleanFlagOptions {
  readonly chain?: boolean;
  readonly all?: boolean;
  readonly worktrees?: boolean;
  readonly allProjects?: boolean;
  readonly dryRun?: boolean;
}

export function validateCleanOptions(id: string | undefined, opts: CleanFlagOptions): void {
  if (!id && !opts.all && !opts.worktrees) {
    throw new ConfigError('pass a run id, --all (remove done runs), or --worktrees (free disk, keep receipts)');
  }
  if (opts.chain && (!id || opts.all || opts.worktrees)) {
    throw new ConfigError('--chain requires a run id and cannot be combined with --all or --worktrees');
  }
  if ((opts.dryRun || opts.allProjects) && !opts.worktrees) {
    throw new ConfigError('--dry-run and --all-projects require --worktrees');
  }
  if ((id || opts.all) && opts.worktrees) {
    throw new ConfigError('--worktrees cannot be combined with a run id or --all');
  }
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

function isRuntimeContinuable(runtime: string, cfg: DelegatorConfig | undefined, ports: RuntimePorts): boolean {
  try {
    const descriptor = mergedRuntimeDescriptors(cfg ?? {}, ports)[normalizeRuntimeId(runtime)];
    return Boolean(descriptor && descriptor.mode !== 'direct-api' && descriptor.session?.resumeArgs);
  } catch (err) {
    if (err instanceof ConfigError) return false;
    throw err;
  }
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

function decideDirtyRetention(input: CheckoutRetentionInput, endedAtMs: number): CheckoutDecision {
  if (input.continuable && input.continueTtlMs > 0) {
    const expiresAtMs = endedAtMs + input.continueTtlMs;
    return input.nowMs < expiresAtMs
      ? { kind: 'pin-soft', reason: 'continuation', expiresAtMs }
      : { kind: 'reclaim', reason: 'ttl' };
  }
  return { kind: 'reclaim', reason: 'dirty' };
}

export function decideCheckoutRetention(input: CheckoutRetentionInput): CheckoutDecision {
  if (input.chainActive) return { kind: 'pin-hard', reason: 'active' };
  if (input.meta.baseCommit === 'no-git') return { kind: 'reclaim', reason: 'no-git' };
  if (input.retention === 'on-finish') return { kind: 'reclaim', reason: 'on-finish' };
  const refTime = input.meta.endedAt ?? input.meta.createdAt;
  const endedAtMs = input.chainHeadEndedAtMs ?? new Date(refTime).getTime();
  if (input.meta.request.dirty) return decideDirtyRetention(input, endedAtMs);
  if (input.retention === 'keep' && !input.applied) return { kind: 'pin-hard', reason: 'keep' };
  return decideTerminalRetention(input, endedAtMs);
}

function loadConfigQuiet(cwd: string, ports: RuntimePorts): DelegatorConfig | undefined {
  try {
    return loadConfig(cwd, ports);
  } catch (err) {
    if (err instanceof ConfigError) return undefined;
    throw err;
  }
}

function isContinuationEligible(meta: RunMeta, cfg: DelegatorConfig, ports: RuntimePorts): boolean {
  if (meta.baseCommit === 'no-git' || !meta.session?.id) return false;
  if (readEnvelope(meta.id, ports)?.status === 'rejected') return false;
  if (cfg.defaults.worktreeRetention === 'on-finish') return false;
  return isRuntimeContinuable(meta.runtime, cfg, ports);
}

function continuationKeepTtlMs(cfg: DelegatorConfig | undefined): number {
  return cfg?.defaults.continue?.keepWorktreeMs ?? parseDuration('1h');
}

export function keepContinuationWorktree(
  meta: RunMeta,
  config?: DelegatorConfig,
  ports: RuntimePorts = getRuntimePorts(),
): boolean {
  const cwd = meta.request?.cwd;
  if (!cwd) return false;
  const cfg = config ?? loadConfigQuiet(cwd, ports);
  if (!cfg || !isContinuationEligible(meta, cfg, ports)) return false;
  const root = readMeta(meta.rootRunId ?? meta.id, ports);
  if (!root.worktree || !ports.fs.existsSync(root.worktree)) return false;
  const ttl = continuationKeepTtlMs(cfg);
  if (ttl === 0) return false;
  const head = chainHead(meta.id, ports);
  if (head.state !== 'done') return true;
  return ports.clock.now() - new Date(head.endedAt ?? head.createdAt).getTime() < ttl;
}

function projectTrashPath(projKey: ProjectKey, rootId: RunId, ports: RuntimePorts): string {
  const token = crypto.randomBytes(4).toString('hex');
  return path.join(
    projectsRoot(ports.configHome),
    projKey,
    `.reclaiming-${rootId}-${ports.pid ?? process.pid}-${token}`,
  );
}

function chainHeadActivityMs(projKey: ProjectKey, group: RunMeta[], ports: RuntimePorts): number {
  const rootId = group.find((m) => !m.rootRunId)?.id ?? group[0]!.id;
  const head = chainHeadInProject(projKey, group, rootId, ports) ?? group[0]!;
  return new Date(head.endedAt ?? head.createdAt).getTime();
}

function isChainMemberActive(m: RunMeta, ports: RuntimePorts): boolean {
  return m.state !== 'done' && (m.ownerPid === undefined || pidAlive(m.ownerPid, ports.proc, ports.pid));
}

function removeTrashQuiet(trashPath: string, ports: RuntimePorts): void {
  try {
    ports.fs.rmSync(trashPath, { recursive: true, force: true });
  } catch (err) {
    if (!isFsErrorCode(err, 'ENOENT', 'EBUSY', 'EPERM', 'EACCES')) {
      const msg = err instanceof Error ? err.message : String(err);
      (ports.warn ?? console.error)(`warning: failed to remove staging trash ${trashPath} (${msg})`);
    }
  }
}

function isChainProtectedByPolicy(
  projKey: ProjectKey,
  metas: RunMeta[],
  freshRoot: RunMeta,
  opts: {
    config?: DelegatorConfig;
    nowMs?: number;
    projectConfigCache?: ProjectConfigCache;
    ports: RuntimePorts;
  },
): boolean {
  const cache = opts.projectConfigCache ?? new Map();
  const cfgRes = resolveProjectConfigForGc(projKey, freshRoot.request.cwd, opts.config, cache, opts.ports);
  const policyCtx: PolicyEvalContext = {
    projCfg: cfgRes.ok ? cfgRes.cfg : undefined,
    configUnreadableOnDisk: !cfgRes.ok && !cfgRes.missingRepo,
    nowMs: opts.nowMs ?? opts.ports.clock.now(),
    abandonedUnfinishedMs: opts.config?.defaults.worktrees?.abandonedUnfinishedMs ?? parseDuration('72h'),
    ports: opts.ports,
  };
  return evaluateChainPolicy(projKey, metas, freshRoot, policyCtx).decision.kind !== 'reclaim';
}

function moveHeavyDirsToTrash(
  projKey: ProjectKey,
  rootId: RunId,
  rootCwd: string | undefined,
  ports: RuntimePorts,
): { trashPath: string; movedCount: number; failedMoves: number } {
  const existingDirs = heavyDirsForRoot(projKey, rootId, rootCwd, ports);
  if (existingDirs.length === 0) return { trashPath: '', movedCount: 0, failedMoves: 0 };
  const moved = moveDirsToTrash(projKey, rootId, existingDirs, ports);
  if (moved.failedMoves > 0 && moved.movedCount === 0) {
    removeTrashQuiet(moved.trashPath, ports);
    return { trashPath: '', movedCount: 0, failedMoves: moved.failedMoves };
  }
  return moved;
}

function removeChainReceipts(
  projKey: ProjectKey,
  freshChain: RunMeta[],
  freshRoot: RunMeta,
  ports: RuntimePorts,
): string[] {
  const f = ports.fs;
  const removedIds: string[] = [];
  removeSessionConfigInProject(projKey, freshRoot, ports);
  for (const m of freshChain.filter((x) => x.rootRunId)) {
    f.rmSync(projectRunDir(projKey, parseRunId(m.id), ports), { recursive: true, force: true });
    removedIds.push(m.id);
  }
  f.rmSync(projectRunDir(projKey, parseRunId(freshRoot.id), ports), { recursive: true, force: true });
  removedIds.push(freshRoot.id);
  return removedIds;
}

type DeleteChainResult =
  | {
      readonly outcome: 'removed';
      readonly removedIds: string[];
      readonly freedBytes: number;
      readonly pendingTrash: number;
    }
  | { readonly outcome: 'active'; readonly activeId: string }
  | { readonly outcome: 'locked'; readonly pendingTrash: number }
  | { readonly outcome: 'protected' }
  | { readonly outcome: 'missing' };

interface FinalizeDeletedChainTrashContext {
  readonly failedMoves: number;
  readonly trashPath: string;
  readonly rootCwd: string | undefined;
  readonly removedIds: string[];
  readonly ports: RuntimePorts;
}

function finalizeDeletedChainTrash(ctx: FinalizeDeletedChainTrashContext): DeleteChainResult {
  if (ctx.failedMoves > 0) {
    const pendingTrash =
      ctx.trashPath && !ctx.ports.workspace.removeReclaimingTrash(ctx.trashPath, ctx.rootCwd) ? 1 : 0;
    return { outcome: 'locked', pendingTrash };
  }
  if (!ctx.trashPath) return { outcome: 'removed', removedIds: ctx.removedIds, freedBytes: 0, pendingTrash: 0 };
  const size = dirSizeBytes(ctx.trashPath, ctx.ports.fs);
  const removed = ctx.ports.workspace.removeReclaimingTrash(ctx.trashPath, ctx.rootCwd);
  return {
    outcome: 'removed',
    removedIds: ctx.removedIds,
    freedBytes: removed ? size : 0,
    pendingTrash: removed ? 0 : 1,
  };
}

function deleteChainUnderLock(opts: {
  projKey: ProjectKey;
  rootId: RunId;
  policyCheck?: boolean;
  config?: DelegatorConfig;
  nowMs?: number;
  projectConfigCache?: ProjectConfigCache;
  ports: RuntimePorts;
}): DeleteChainResult {
  const { projKey, rootId, ports } = opts;
  const slot = tryAcquireSlot(chainLockScope(projKey, rootId), { limit: 1, runId: `clean-${rootId}` }, ports);
  if (!slot) return { outcome: 'active', activeId: rootId };
  let trashPath = '';
  let failedMoves = 0;
  let rootCwd: string | undefined;
  let removedIds: string[] = [];
  try {
    const { metas } = listRunsInProject(projKey, { ports });
    const freshChain = buildChainFromRecords(metas, rootId);
    if (freshChain.length === 0) return { outcome: 'missing' };
    const activeMember = freshChain.find((m) => isChainMemberActive(m, ports));
    if (activeMember) return { outcome: 'active', activeId: activeMember.id };
    const freshRoot = freshChain.find((m) => !m.rootRunId) ?? freshChain[0]!;
    rootCwd = freshRoot.request?.cwd;
    if (opts.policyCheck && isChainProtectedByPolicy(projKey, metas, freshRoot, opts)) {
      return { outcome: 'protected' };
    }
    const moved = moveHeavyDirsToTrash(projKey, rootId, rootCwd, ports);
    trashPath = moved.trashPath;
    failedMoves = moved.failedMoves;
    if (failedMoves === 0) removedIds = removeChainReceipts(projKey, freshChain, freshRoot, ports);
  } finally {
    slot.release();
  }
  return finalizeDeletedChainTrash({ failedMoves, trashPath, rootCwd, removedIds, ports });
}

function formatCleanError(
  id: string,
  rootId: string,
  res: Extract<DeleteChainResult, { readonly outcome: 'active' | 'locked' }>,
): string {
  switch (res.outcome) {
    case 'active':
      return `cannot clean ${id}: chain ${rootId} is busy or has active run ${res.activeId}`;
    case 'locked':
      return (
        `cannot clean ${id}: checkout for chain ${rootId} is locked on disk; ` +
        'retry after closing processes using it'
      );
    default: {
      const _exhaustive: never = res;
      throw new Error(`unexpected clean error outcome: ${String(_exhaustive)}`);
    }
  }
}

function validateCleanChainTarget(id: string, rootId: string, chainMode: boolean, ports: RuntimePorts): void {
  const chain = runChain(id, ports);
  const activeMember = chain.find((m) => isChainMemberActive(m, ports));
  if (activeMember) {
    throw new Error(`cannot clean ${id}: chain ${rootId} has active run ${activeMember.id}`);
  }
  const nonRejected = chain.filter((m) => readEnvelope(m.id, ports)?.status !== 'rejected');
  if (!chainMode && nonRejected.length > 1) {
    throw new Error(
      `run ${id} belongs to multi-step chain ${rootId}; use \`dlg clean ${rootId} --chain\` to delete the entire ` +
        'chain, or `dlg clean --worktrees` to drop only the checkout while keeping receipts',
    );
  }
}

function mapDeleteChainResultToCleanResult(id: string, rootId: RunId, res: DeleteChainResult): CleanResult {
  switch (res.outcome) {
    case 'active':
    case 'locked':
      throw new Error(formatCleanError(id, rootId, res));
    case 'missing':
    case 'protected':
      return { removed: [], skippedActive: [], skippedLocked: [], freedBytes: 0, pendingTrash: 0 };
    case 'removed':
      return {
        removed: res.removedIds,
        skippedActive: [],
        skippedLocked: [],
        freedBytes: res.freedBytes,
        pendingTrash: res.pendingTrash,
      };
    default: {
      const _exhaustive: never = res;
      throw new Error(`unexpected delete chain outcome: ${String(_exhaustive)}`);
    }
  }
}

export function cleanRun(
  id: string,
  opts?: { chain?: boolean; config?: DelegatorConfig; ports?: RuntimePorts },
): CleanResult {
  const ports = opts?.ports ?? getRuntimePorts();
  const meta = readMeta(id, ports);
  const rootId = parseRunId(meta.rootRunId ?? meta.id);
  if (!opts?.chain && meta.rootRunId && readEnvelope(id, ports)?.status === 'rejected') {
    ports.fs.rmSync(resolveRunDir(id, ports), { recursive: true, force: true });
    return { removed: [id], skippedActive: [], skippedLocked: [], freedBytes: 0, pendingTrash: 0 };
  }
  validateCleanChainTarget(id, rootId, Boolean(opts?.chain), ports);
  const res = deleteChainUnderLock({ projKey: currentProjectKey(ports), rootId, config: opts?.config, ports });
  return mapDeleteChainResultToCleanResult(id, rootId, res);
}

export function cleanAllRuns(config?: DelegatorConfig, ports: RuntimePorts = getRuntimePorts()): CleanResult {
  const groups = new Map<string, RunMeta[]>();
  for (const m of listRuns(ports)) {
    const key = m.rootRunId ?? m.id;
    const group = groups.get(key) ?? [];
    group.push(m);
    groups.set(key, group);
  }
  const removed: string[] = [];
  const skippedActive: string[] = [];
  const skippedLocked: string[] = [];
  let freedBytes = 0;
  let pendingTrash = 0;
  for (const rawRootId of groups.keys()) {
    const rootId = parseRunId(rawRootId);
    const res = deleteChainUnderLock({ projKey: currentProjectKey(ports), rootId, config, ports });
    switch (res.outcome) {
      case 'active':
        skippedActive.push(rootId);
        break;
      case 'locked':
        skippedLocked.push(rootId);
        pendingTrash += res.pendingTrash;
        break;
      case 'removed':
        removed.push(...res.removedIds);
        freedBytes += res.freedBytes;
        pendingTrash += res.pendingTrash;
        break;
      case 'protected':
      case 'missing':
        break;
      default: {
        const _exhaustive: never = res;
        throw new Error(`unexpected delete chain outcome: ${String(_exhaustive)}`);
      }
    }
  }
  return { removed, skippedActive, skippedLocked, freedBytes, pendingTrash };
}

export function pruneRuns(keep: number, config?: DelegatorConfig, ports: RuntimePorts = getRuntimePorts()): string[] {
  if (keep <= 0) return [];
  const projKey = currentProjectKey(ports);
  const groups = new Map<string, RunMeta[]>();
  for (const m of listRuns(ports)) {
    const key = m.rootRunId ?? m.id;
    const group = groups.get(key) ?? [];
    group.push(m);
    groups.set(key, group);
  }
  const done = [...groups.entries()]
    .filter(([, group]) => group.every((m) => m.state === 'done'))
    .sort((a, b) => chainHeadActivityMs(projKey, b[1], ports) - chainHeadActivityMs(projKey, a[1], ports));
  const removed: string[] = [];
  const cache: ProjectConfigCache = new Map();
  for (const [rawRootId] of done.slice(keep)) {
    try {
      const res = deleteChainUnderLock({
        projKey,
        rootId: parseRunId(rawRootId),
        policyCheck: true,
        config,
        projectConfigCache: cache,
        ports,
      });
      if (res.outcome === 'removed') removed.push(...res.removedIds);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      (ports.warn ?? console.error)(`warning: failed to prune chain ${rawRootId} (${msg})`);
    }
  }
  return removed;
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

function isRealDirectory(fullPath: string, ports: RuntimePorts): boolean {
  try {
    const st = ports.fs.lstatSync(fullPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM')) return false;
    throw err;
  }
}

function collectHeavyDirsInRunDir(
  runDir: string,
  seen: Set<string>,
  ports: RuntimePorts,
): Array<{ name: 'worktree' | 'workspace' | 'pristine'; fullPath: string }> {
  if (!isRealDirectory(runDir, ports)) return [];
  const found: Array<{ name: 'worktree' | 'workspace' | 'pristine'; fullPath: string }> = [];
  for (const name of ['worktree', 'workspace', 'pristine'] as const) {
    const fullPath = path.join(runDir, name);
    if (seen.has(fullPath) || !isRealDirectory(fullPath, ports)) continue;
    seen.add(fullPath);
    found.push({ name, fullPath });
  }
  return found;
}

function heavyDirsForRoot(
  projKey: ProjectKey,
  rootId: RunId,
  cwd: string | undefined,
  ports: RuntimePorts,
): Array<{ name: 'worktree' | 'workspace' | 'pristine'; fullPath: string }> {
  const runtimeRoot = path.resolve(projectsRoot(ports.configHome));
  const candidateRunDirs = [path.resolve(projectRunDir(projKey, rootId, ports))];
  if (cwd) {
    const cwdKey = projectKey(cwd);
    if (cwdKey !== projKey) {
      candidateRunDirs.push(path.resolve(projectRunDir(cwdKey, rootId, ports)));
    }
  }
  const seen = new Set<string>();
  const dirs: Array<{ name: 'worktree' | 'workspace' | 'pristine'; fullPath: string }> = [];
  for (const runDir of candidateRunDirs) {
    const relRun = path.relative(runtimeRoot, runDir);
    if (!relRun || relRun.startsWith('..') || path.isAbsolute(relRun)) continue;
    dirs.push(...collectHeavyDirsInRunDir(runDir, seen, ports));
  }
  return dirs;
}

function updateCheckoutUnderLock(
  projKey: ProjectKey,
  rootId: RunId,
  updater: (fresh: RunMeta) => CheckoutState | null,
  ports: RuntimePorts,
): void {
  const slot = tryAcquireSlot(chainLockScope(projKey, rootId), { limit: 1, runId: `meta-${rootId}` }, ports);
  if (!slot) return;
  try {
    const fresh = readMetaInProject(projKey, rootId, ports);
    if (!fresh) return;
    const next = updater(fresh);
    if (next) writeMetaInProject(projKey, { ...fresh, checkout: next }, ports);
  } catch (err) {
    if (!isFsErrorCode(err, 'ENOENT', 'EBUSY', 'EPERM', 'EACCES')) {
      const msg = err instanceof Error ? err.message : String(err);
      (ports.warn ?? console.error)(`warning: failed to update checkout metadata for ${rootId} (${msg})`);
    }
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

function finalizePendingTrashRemoval(
  projKey: ProjectKey,
  root: RunMeta,
  trashPath: string,
  sizeBytes: number,
  ports: RuntimePorts,
): void {
  const rootId = parseRunId(root.id);
  const remaining = heavyDirsForRoot(projKey, rootId, root.request.cwd, ports);
  if (remaining.length > 0) return;
  removeSessionConfigInProject(projKey, root, ports);
  updateCheckoutUnderLock(
    projKey,
    rootId,
    (fresh) => {
      if (fresh.checkout?.kind !== 'reclaiming' || fresh.checkout.trashPath !== trashPath) return null;
      return {
        kind: 'reclaimed',
        rootRunId: fresh.id,
        reclaimedAt: new Date(ports.clock.now()).toISOString(),
        reason: fresh.checkout.reason,
        freedBytes: sizeBytes,
      };
    },
    ports,
  );
}

function handlePendingTrashDir(
  projKey: ProjectKey,
  root: RunMeta | undefined,
  trashPath: string,
  dryRun: boolean,
  totals: TrashRetryTotals,
  ports: RuntimePorts,
): void {
  const sz = dirSizeBytes(trashPath, ports.fs);
  if (dryRun) {
    totals.dropped += 1;
    totals.freedBytes += sz;
    return;
  }
  const removed = ports.workspace.removeReclaimingTrash(trashPath, root?.request.cwd);
  if (!removed) {
    totals.pendingTrash += 1;
    totals.pendingTrashBytes += sz;
    totals.locked += 1;
    return;
  }
  totals.dropped += 1;
  totals.freedBytes += sz;
  if (root) finalizePendingTrashRemoval(projKey, root, trashPath, sz, ports);
}

function retryPendingTrashInProject(
  projKey: ProjectKey,
  records: RunMeta[],
  dryRun: boolean,
  ports: RuntimePorts,
): TrashRetryTotals {
  const totals: TrashRetryTotals = { dropped: 0, freedBytes: 0, pendingTrash: 0, pendingTrashBytes: 0, locked: 0 };
  const base = path.join(projectsRoot(ports.configHome), projKey);
  const byId = new Map(records.map((r) => [r.id, r]));
  let runEntries: Dirent[];
  try {
    runEntries = ports.fs.readdirSync(base, { withFileTypes: true });
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR')) return totals;
    throw err;
  }
  for (const ent of runEntries) {
    if (!ent.isDirectory()) continue;
    if (ent.name.startsWith('.reclaiming-')) {
      const m = /^\.reclaiming-(dlg_[^-]+)-/.exec(ent.name);
      const root = m ? byId.get(m[1]!) : undefined;
      handlePendingTrashDir(projKey, root, path.join(base, ent.name), dryRun, totals, ports);
      continue;
    }
    if (!ent.name.startsWith('dlg_')) continue;
    const runDir = path.join(base, ent.name);
    let children: Dirent[];
    try {
      children = ports.fs.readdirSync(runDir, { withFileTypes: true });
    } catch (err) {
      if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR')) continue;
      throw err;
    }
    const root = byId.get(ent.name);
    for (const child of children) {
      if (!child.isDirectory() || !child.name.startsWith('.reclaiming-')) continue;
      handlePendingTrashDir(projKey, root, path.join(runDir, child.name), dryRun, totals, ports);
    }
  }
  return totals;
}

function resolveProjectConfigForGc(
  projKey: ProjectKey,
  cwd: string | undefined,
  callerConfig: DelegatorConfig | undefined,
  cache: ProjectConfigCache,
  ports: RuntimePorts,
): { ok: true; cfg: DelegatorConfig } | { ok: false; missingRepo: boolean } {
  if (projKey === currentProjectKey(ports) && callerConfig) {
    return { ok: true, cfg: callerConfig };
  }
  if (!cwd) return { ok: false, missingRepo: true };
  const cached = cache.get(cwd);
  if (cached) return cached;
  if (!ports.fs.existsSync(cwd)) {
    const res = { ok: false as const, missingRepo: true };
    cache.set(cwd, res);
    return res;
  }
  try {
    const res = { ok: true as const, cfg: loadConfig(cwd, ports) };
    cache.set(cwd, res);
    return res;
  } catch (err) {
    if (err instanceof ConfigError) {
      const res = { ok: false as const, missingRepo: false };
      cache.set(cwd, res);
      return res;
    }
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
  readonly ports: RuntimePorts;
}

function isHeadContinuable(
  head: RunMeta,
  headEnv: Envelope | null,
  projCfg: DelegatorConfig | undefined,
  ports: RuntimePorts,
): boolean {
  if (!head.session?.id || head.baseCommit === 'no-git') return false;
  if (headEnv?.status === 'rejected') return false;
  return isRuntimeContinuable(head.runtime, projCfg, ports);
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
  projKey: ProjectKey,
  metas: RunMeta[],
  root: RunMeta,
  ctx: PolicyEvalContext,
): { decision: CheckoutDecision; head: RunMeta; headEndedAtMs: number } {
  const head = chainHeadInProject(projKey, metas, root.id, ctx.ports) ?? root;
  const headEnv = isRunId(head.id) ? readEnvelopeInProject(projKey, head.id, ctx.ports) : null;
  const headEndedAtMs = new Date(head.endedAt ?? head.createdAt).getTime();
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
    continuable: isHeadContinuable(head, headEnv, ctx.projCfg, ctx.ports),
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
  projKey: ProjectKey;
  rootId: RunId;
  expectedHeadId: string;
  expectedLastUsedMs: number;
  sizeBytes: number;
  policyCtx: PolicyEvalContext;
}

interface ReclaimOpts {
  readonly projKey: ProjectKey;
  readonly rootId: RunId;
  readonly mode: GcMode;
  readonly reason: ReclaimReason;
  readonly dryRun: boolean;
  readonly expectedHeadId?: string;
  readonly expectedLastUsedMs?: number;
  readonly policyCtx?: PolicyEvalContext;
  readonly allowSoftBudgetEvict?: boolean;
  readonly ports: RuntimePorts;
}

type ReclaimResult =
  | { readonly outcome: 'reclaimed'; readonly dirsDropped: number; readonly freedBytes: number }
  | {
      readonly outcome: 'pending' | 'locked';
      readonly dirsDropped: number;
      readonly freedBytes: number;
      readonly remainingBytes: number;
    }
  | { readonly outcome: 'active' | 'changed' };

function dryRunReclaim(projKey: ProjectKey, rootId: RunId, scope: string, ports: RuntimePorts): ReclaimResult {
  if (peekLiveSlotHolder(scope, ports)) return { outcome: 'active' };
  const snap = readMetaInProject(projKey, rootId, ports);
  const heavyDirs = heavyDirsForRoot(projKey, rootId, snap?.request.cwd, ports);
  const sz = heavyDirs.reduce((acc, d) => acc + dirSizeBytes(d.fullPath, ports.fs), 0);
  return { outcome: 'reclaimed', dirsDropped: heavyDirs.length, freedBytes: sz };
}

function verifyReclaimEligibility(
  projKey: ProjectKey,
  metas: RunMeta[],
  freshRoot: RunMeta,
  opts: ReclaimOpts,
): 'ok' | 'active' | 'changed' {
  const chain = buildChainFromRecords(metas, opts.rootId);
  if (
    chain.some(
      (m) => m.state !== 'done' && m.ownerPid !== undefined && pidAlive(m.ownerPid, opts.ports.proc, opts.ports.pid),
    )
  ) {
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
  projKey: ProjectKey,
  rootId: RunId,
  existingDirs: Array<{ name: 'worktree' | 'workspace' | 'pristine'; fullPath: string }>,
  ports: RuntimePorts,
): { trashPath: string; movedCount: number; failedMoves: number } {
  const f = ports.fs;
  const trashPath = projectTrashPath(projKey, rootId, ports);
  f.mkdirSync(trashPath, { recursive: true });
  let idx = 0;
  let movedCount = 0;
  let failedMoves = 0;
  for (const d of existingDirs) {
    try {
      f.renameSync(d.fullPath, path.join(trashPath, `${idx++}-${d.name}`));
      movedCount += 1;
    } catch (err) {
      if (isFsErrorCode(err, 'EBUSY', 'EPERM', 'EACCES', 'ENOENT')) {
        failedMoves += 1;
      } else {
        throw err;
      }
    }
  }
  return { trashPath, movedCount, failedMoves };
}

interface FinalizeReclaimTrashContext {
  readonly projKey: ProjectKey;
  readonly rootId: RunId;
  readonly rootCwd: string | undefined;
  readonly trashPath: string;
  readonly movedCount: number;
  readonly failedMoves: number;
  readonly reason: ReclaimReason;
  readonly ports: RuntimePorts;
}

function finalizeReclaimTrash(ctx: FinalizeReclaimTrashContext): ReclaimResult {
  const { projKey, rootId, rootCwd, trashPath, movedCount, failedMoves, reason, ports } = ctx;
  const trashBytes = dirSizeBytes(trashPath, ports.fs);
  const removed = ports.workspace.removeReclaimingTrash(trashPath, rootCwd);
  const remainingDirs = heavyDirsForRoot(projKey, rootId, rootCwd, ports);
  const remainingBytes =
    remainingDirs.reduce((a, d) => a + dirSizeBytes(d.fullPath, ports.fs), 0) +
    (removed ? 0 : dirSizeBytes(trashPath, ports.fs));
  if (removed && failedMoves === 0 && remainingDirs.length === 0) {
    updateCheckoutUnderLock(
      projKey,
      rootId,
      (fresh) => {
        if (fresh.checkout?.kind !== 'reclaiming' || fresh.checkout.trashPath !== trashPath) return null;
        removeSessionConfigInProject(projKey, fresh, ports);
        return {
          kind: 'reclaimed',
          rootRunId: fresh.id,
          reclaimedAt: new Date(ports.clock.now()).toISOString(),
          reason,
          freedBytes: trashBytes,
        };
      },
      ports,
    );
    return { outcome: 'reclaimed', dirsDropped: movedCount, freedBytes: trashBytes };
  }
  return {
    outcome: removed ? 'locked' : 'pending',
    dirsDropped: removed ? movedCount : 0,
    freedBytes: removed ? trashBytes : 0,
    remainingBytes,
  };
}

function persistReclaimingCheckout(
  projKey: ProjectKey,
  freshRoot: RunMeta,
  trashPath: string,
  reason: ReclaimReason,
  ports: RuntimePorts,
): void {
  const checkout: CheckoutState = {
    kind: 'reclaiming',
    rootRunId: freshRoot.id,
    trashPath,
    reason,
    startedAt: new Date(ports.clock.now()).toISOString(),
  };
  try {
    writeMetaInProject(projKey, { ...freshRoot, checkout }, ports);
  } catch (err) {
    if (!isFsErrorCode(err, 'ENOENT', 'EBUSY', 'EPERM', 'EACCES')) {
      const msg = err instanceof Error ? err.message : String(err);
      (ports.warn ?? console.error)(`warning: failed to persist reclaiming checkout for ${freshRoot.id} (${msg})`);
    }
  }
}

function reclaimCheckoutTwoPhase(opts: ReclaimOpts): ReclaimResult {
  const { projKey, rootId, dryRun, ports } = opts;
  const scope = chainLockScope(projKey, rootId);
  if (dryRun) return dryRunReclaim(projKey, rootId, scope, ports);
  const slot = tryAcquireSlot(scope, { limit: 1, runId: `gc-${rootId}` }, ports);
  if (!slot) return { outcome: 'active' };
  let trashPath = '';
  let movedCount = 0;
  let failedMoves = 0;
  let rootCwd: string | undefined;
  try {
    const { metas } = listRunsInProject(projKey, { ports });
    const freshRoot = metas.find((m) => m.id === rootId) ?? readMetaInProject(projKey, rootId, ports);
    if (!freshRoot) return { outcome: 'changed' };
    rootCwd = freshRoot.request.cwd;
    const status = verifyReclaimEligibility(projKey, metas, freshRoot, opts);
    if (status !== 'ok') return { outcome: status };
    const existingDirs = heavyDirsForRoot(projKey, rootId, rootCwd, ports);
    if (existingDirs.length === 0) return { outcome: 'reclaimed', dirsDropped: 0, freedBytes: 0 };
    ({ trashPath, movedCount, failedMoves } = moveDirsToTrash(projKey, rootId, existingDirs, ports));
    if (movedCount === 0) {
      removeTrashQuiet(trashPath, ports);
      const remSz = heavyDirsForRoot(projKey, rootId, rootCwd, ports).reduce(
        (a, d) => a + dirSizeBytes(d.fullPath, ports.fs),
        0,
      );
      return { outcome: 'locked', dirsDropped: 0, freedBytes: 0, remainingBytes: remSz };
    }
    if (failedMoves === 0) persistReclaimingCheckout(projKey, freshRoot, trashPath, opts.reason, ports);
  } finally {
    slot.release();
  }
  return finalizeReclaimTrash({
    projKey,
    rootId,
    rootCwd,
    trashPath,
    movedCount,
    failedMoves,
    reason: opts.reason,
    ports,
  });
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
  switch (res.outcome) {
    case 'reclaimed':
      totals.dropped += res.dirsDropped;
      totals.reclaimedCheckouts += 1;
      totals.freedBytes += res.freedBytes;
      return;
    case 'active':
    case 'changed':
      totals.skipped.active += 1;
      totals.usedBytes += fallbackBytes;
      return;
    case 'pending':
    case 'locked':
      totals.skipped.locked += 1;
      if (res.outcome === 'pending') totals.pendingTrash += 1;
      totals.usedBytes += res.remainingBytes;
      totals.dropped += res.dirsDropped;
      totals.freedBytes += res.freedBytes;
      return;
    default: {
      const _exhaustive: never = res;
      throw new Error(`unexpected reclaim outcome: ${String(_exhaustive)}`);
    }
  }
}

function measureOrCacheCheckoutSize(
  projKey: ProjectKey,
  root: RunMeta,
  measureHeavy: () => number,
  dryRun: boolean,
  ports: RuntimePorts,
): number {
  const persisted = root.checkout?.kind === 'present' ? root.checkout : null;
  if (persisted?.sizeBytes !== null && persisted?.sizeBytes !== undefined) return persisted.sizeBytes;
  const sz = measureHeavy();
  if (!dryRun && persisted) {
    updateCheckoutUnderLock(
      projKey,
      parseRunId(root.id),
      (fresh) =>
        fresh.checkout?.kind === 'present' && fresh.checkout.sizeBytes === null
          ? { ...fresh.checkout, sizeBytes: sz }
          : null,
      ports,
    );
  }
  return sz;
}

function isChainActiveForGc(
  projKey: ProjectKey,
  rootId: RunId,
  metas: RunMeta[],
  dryRun: boolean,
  ports: RuntimePorts,
): boolean {
  const scope = chainLockScope(projKey, rootId);
  const slotHeld = dryRun ? peekLiveSlotHolder(scope, ports) : hasLiveSlotHolder(scope, ports);
  if (slotHeld) return true;
  const chain = buildChainFromRecords(metas, rootId);
  return chain.some(
    (member) =>
      member.state !== 'done' && member.ownerPid !== undefined && pidAlive(member.ownerPid, ports.proc, ports.pid),
  );
}

interface GcPolicyRootContext {
  readonly projKey: ProjectKey;
  readonly metas: RunMeta[];
  readonly root: RunMeta;
  readonly measureHeavy: () => number;
  readonly dryRun: boolean;
  readonly callerConfig: DelegatorConfig | undefined;
  readonly nowMs: number;
  readonly abandonedUnfinishedMs: number;
  readonly cache: ProjectConfigCache;
  readonly totals: GcTotals;
  readonly ports: RuntimePorts;
}

function gcPolicyRoot(ctx: GcPolicyRootContext): void {
  const {
    projKey,
    metas,
    root,
    measureHeavy,
    dryRun,
    callerConfig,
    nowMs,
    abandonedUnfinishedMs,
    cache,
    totals,
    ports,
  } = ctx;
  const rootId = parseRunId(root.id);
  const cfgRes = resolveProjectConfigForGc(projKey, root.request.cwd, callerConfig, cache, ports);
  const policyCtx: PolicyEvalContext = {
    projCfg: cfgRes.ok ? cfgRes.cfg : undefined,
    configUnreadableOnDisk: !cfgRes.ok && !cfgRes.missingRepo,
    nowMs,
    abandonedUnfinishedMs,
    ports,
  };
  const evalRes = evaluateChainPolicy(projKey, metas, root, policyCtx);
  const decision = evalRes.decision;
  switch (decision.kind) {
    case 'reclaim': {
      const res = reclaimCheckoutTwoPhase({
        projKey,
        rootId,
        mode: 'policy',
        reason: decision.reason,
        dryRun,
        expectedHeadId: evalRes.head.id,
        expectedLastUsedMs: evalRes.headEndedAtMs,
        policyCtx,
        ports,
      });
      applyReclaimResult(res, totals, measureHeavy());
      return;
    }
    case 'pin-soft': {
      const sz = measureOrCacheCheckoutSize(projKey, root, measureHeavy, dryRun, ports);
      totals.usedBytes += sz;
      totals.softEvictable.push({
        projKey,
        rootId,
        expectedHeadId: evalRes.head.id,
        expectedLastUsedMs: evalRes.headEndedAtMs,
        sizeBytes: sz,
        policyCtx,
      });
      return;
    }
    case 'pin-hard': {
      totals.usedBytes += measureOrCacheCheckoutSize(projKey, root, measureHeavy, dryRun, ports);
      if (decision.reason === 'keep') totals.skipped['pinned-keep'] += 1;
      else totals.skipped['pinned-unfinished'] += 1;
      return;
    }
    default: {
      const _exhaustive: never = decision;
      throw new Error(`unexpected checkout decision: ${String(_exhaustive)}`);
    }
  }
}

interface GcSingleRootContext {
  readonly projKey: ProjectKey;
  readonly metas: RunMeta[];
  readonly unreadableIds: string[];
  readonly root: RunMeta;
  readonly mode: GcMode;
  readonly dryRun: boolean;
  readonly callerConfig: DelegatorConfig | undefined;
  readonly nowMs: number;
  readonly abandonedUnfinishedMs: number;
  readonly cache: ProjectConfigCache;
  readonly totals: GcTotals;
  readonly ports: RuntimePorts;
}

function gcSingleRoot(ctx: GcSingleRootContext): void {
  const {
    projKey,
    metas,
    unreadableIds,
    root,
    mode,
    dryRun,
    callerConfig,
    nowMs,
    abandonedUnfinishedMs,
    cache,
    totals,
    ports,
  } = ctx;
  const rootId = parseRunId(root.id);
  const heavyDirs = heavyDirsForRoot(projKey, rootId, root.request.cwd, ports);
  if (heavyDirs.length === 0) return;
  const measureHeavy = (): number => heavyDirs.reduce((a, d) => a + dirSizeBytes(d.fullPath, ports.fs), 0);
  const isModernProtocol = root.checkout?.kind === 'present' && root.checkout.protocolVersion === 2;
  if (unreadableIds.length > 0 && !isModernProtocol) {
    totals.skipped['legacy-unreadable-guard'] += 1;
    totals.usedBytes += measureHeavy();
    return;
  }
  if (isChainActiveForGc(projKey, rootId, metas, dryRun, ports)) {
    totals.skipped.active += 1;
    const cachedSize = root.checkout?.kind === 'present' ? root.checkout.sizeBytes : null;
    totals.usedBytes += cachedSize ?? measureHeavy();
    return;
  }
  if (mode === 'manual-all-inactive') {
    const res = reclaimCheckoutTwoPhase({
      projKey,
      rootId,
      mode: 'manual-all-inactive',
      reason: 'manual',
      dryRun,
      ports,
    });
    applyReclaimResult(res, totals, measureHeavy());
    return;
  }
  gcPolicyRoot({
    projKey,
    metas,
    root,
    measureHeavy,
    dryRun,
    callerConfig,
    nowMs,
    abandonedUnfinishedMs,
    cache,
    totals,
    ports,
  });
}

interface GcProjectContext {
  readonly projKey: ProjectKey;
  readonly mode: GcMode;
  readonly dryRun: boolean;
  readonly callerConfig: DelegatorConfig | undefined;
  readonly nowMs: number;
  readonly abandonedUnfinishedMs: number;
  readonly cache: ProjectConfigCache;
  readonly totals: GcTotals;
  readonly ports: RuntimePorts;
}

function gcProject(ctx: GcProjectContext): void {
  const { projKey, mode, dryRun, callerConfig, nowMs, abandonedUnfinishedMs, cache, totals, ports } = ctx;
  const { metas, unreadableIds } = listRunsInProject(projKey, { readonly: dryRun, ports });
  if (unreadableIds.length > 0) totals.skipped['unreadable-meta'] += unreadableIds.length;
  const trashRes = retryPendingTrashInProject(projKey, metas, dryRun, ports);
  totals.dropped += trashRes.dropped;
  totals.freedBytes += trashRes.freedBytes;
  totals.pendingTrash += trashRes.pendingTrash;
  totals.usedBytes += trashRes.pendingTrashBytes;
  totals.skipped.locked += trashRes.locked;
  const seenRoots = new Set<string>();
  for (const record of metas) {
    const rawRootId = record.rootRunId ?? record.id;
    if (seenRoots.has(rawRootId)) continue;
    seenRoots.add(rawRootId);
    const rootId = parseRunId(rawRootId);
    const root = metas.find((m) => m.id === rootId) ?? readMetaInProject(projKey, rootId, ports);
    if (root) {
      gcSingleRoot({
        projKey,
        metas,
        unreadableIds,
        root,
        mode,
        dryRun,
        callerConfig,
        nowMs,
        abandonedUnfinishedMs,
        cache,
        totals,
        ports,
      });
    }
  }
}

function evictSoftCandidates(maxBytes: number | null, dryRun: boolean, totals: GcTotals, ports: RuntimePorts): void {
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
      ports,
    });
    switch (res.outcome) {
      case 'reclaimed':
        totals.dropped += res.dirsDropped;
        totals.reclaimedCheckouts += 1;
        totals.freedBytes += res.freedBytes;
        totals.usedBytes = Math.max(0, totals.usedBytes - cand.sizeBytes);
        break;
      case 'active':
      case 'changed':
        totals.skipped.active += 1;
        break;
      case 'pending':
      case 'locked':
        totals.skipped.locked += 1;
        if (res.outcome === 'pending') totals.pendingTrash += 1;
        totals.dropped += res.dirsDropped;
        totals.freedBytes += res.freedBytes;
        totals.usedBytes = Math.max(0, totals.usedBytes - cand.sizeBytes + res.remainingBytes);
        break;
      default: {
        const _exhaustive: never = res;
        throw new Error(`unexpected reclaim outcome: ${String(_exhaustive)}`);
      }
    }
  }
}

function buildGcReport(
  scannedProjects: number,
  totals: GcTotals,
  maxBytes: number | null,
  dryRun: boolean,
  busy: boolean,
): GcReport {
  return {
    scannedProjects,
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
    busy,
  };
}

function acquireGlobalGcLock(ports: RuntimePorts) {
  return tryAcquireSlot('gc-global', { limit: 1, runId: `gc-${ports.pid ?? process.pid}` }, ports);
}

export function gcWorktrees(opts: {
  readonly scope: GcScope;
  readonly mode: GcMode;
  readonly dryRun?: boolean;
  readonly config?: DelegatorConfig;
  readonly nowMs?: number;
  readonly ports?: RuntimePorts;
}): GcReport {
  const ports = opts.ports ?? getRuntimePorts();
  const dryRun = Boolean(opts.dryRun);
  const nowMs = opts.nowMs ?? ports.clock.now();
  const wtCfg = opts.config?.defaults.worktrees;
  const { maxBytes = 20 * 1024 ** 3 } = wtCfg ?? {};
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
  const globalLock = dryRun ? null : acquireGlobalGcLock(ports);
  if (!dryRun && !globalLock) return buildGcReport(0, totals, maxBytes, dryRun, true);
  const cache: ProjectConfigCache = new Map();
  try {
    const projectKeys =
      opts.scope.kind === 'global' ? listProjectKeys(ports) : [parseProjectKey(opts.scope.projectKey)];
    for (const projKey of projectKeys) {
      gcProject({
        projKey,
        mode: opts.mode,
        dryRun,
        callerConfig: opts.config,
        nowMs,
        abandonedUnfinishedMs,
        cache,
        totals,
        ports,
      });
    }
    if (opts.mode === 'policy') evictSoftCandidates(maxBytes, dryRun, totals, ports);
    else totals.skipped['continuation-ttl'] += totals.softEvictable.length;
    return buildGcReport(projectKeys.length, totals, maxBytes, dryRun, false);
  } finally {
    globalLock?.release();
  }
}

function isGcIntervalElapsed(
  stateFile: string,
  effectiveNowMs: number,
  intervalMs: number,
  ports: RuntimePorts,
): boolean {
  if (intervalMs <= 0) return true;
  try {
    const parsed = JSON.parse(ports.fs.readFileSync(stateFile, 'utf8')) as { lastRunAt?: number };
    return typeof parsed.lastRunAt !== 'number' || effectiveNowMs - parsed.lastRunAt >= intervalMs;
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT') || err instanceof SyntaxError) return true;
    throw err;
  }
}

function persistGcTimestamp(stateFile: string, effectiveNowMs: number, ports: RuntimePorts): void {
  try {
    ports.fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${ports.pid ?? process.pid}.${crypto.randomUUID()}.tmp`;
    ports.fs.writeFileSync(tmp, JSON.stringify({ lastRunAt: effectiveNowMs }), 'utf8');
    ports.fs.renameSync(tmp, stateFile);
  } catch (err) {
    if (!isFsErrorCode(err, 'EBUSY', 'EPERM', 'EACCES')) {
      const msg = err instanceof Error ? err.message : String(err);
      (ports.warn ?? console.error)(`warning: failed to persist gc state (${msg})`);
    }
  }
}

export function autoGcIfDue(
  config: DelegatorConfig,
  nowMs?: number,
  ports: RuntimePorts = getRuntimePorts(),
): GcReport | null {
  try {
    const effectiveNowMs = nowMs ?? ports.clock.now();
    const wtCfg = config.defaults.worktrees;
    if (wtCfg?.autoGc === false) return null;
    const intervalMs = wtCfg?.gcIntervalMs ?? parseDuration('1h');
    const stateFile = gcStatePath(ports.configHome);
    if (!isGcIntervalElapsed(stateFile, effectiveNowMs, intervalMs, ports)) return null;
    const report = gcWorktrees({
      scope: { kind: 'global' },
      mode: 'policy',
      dryRun: false,
      config,
      nowMs: effectiveNowMs,
      ports,
    });
    if (!report.busy) persistGcTimestamp(stateFile, effectiveNowMs, ports);
    return report;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    (ports.warn ?? console.error)(`warning: autoGcIfDue failed (${msg})`);
    return null;
  }
}

export function reapWorktrees(
  config?: DelegatorConfig,
  ports: RuntimePorts = getRuntimePorts(),
): {
  dropped: number;
  freedBytes: number;
  skippedActive: number;
} {
  const report = gcWorktrees({
    scope: { kind: 'project', projectKey: currentProjectKey(ports) },
    mode: 'policy',
    dryRun: false,
    config,
    ports,
  });
  return {
    dropped: report.dropped,
    freedBytes: report.freedBytes,
    skippedActive: report.skipped.active,
  };
}
