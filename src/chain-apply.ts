import { pidAlive, tryAcquireSlot } from './semaphore.js';
import { getRuntimePorts } from './default-ports.js';
import { type RuntimePorts } from './ports.js';
import * as store from './runstore.js';
import type { DelegatorConfig, Envelope, ErrorEntry, RunMeta } from './types.js';

export type PatchKind = NonNullable<Envelope['changes']['appliedPatchKind']>;

export type PatchApplyState =
  | { readonly kind: 'idle-unapplied' }
  | { readonly kind: 'idle-applied'; readonly patchKind: PatchKind }
  | { readonly kind: 'pending-applying'; readonly patchKind: PatchKind }
  | { readonly kind: 'pending-undoing'; readonly patchKind: PatchKind };

export function readPatchApplyState(changes: Envelope['changes']): PatchApplyState {
  const patchKind: PatchKind = changes.appliedPatchKind ?? 'cumulative';
  if (changes.pendingOp === 'applying') return { kind: 'pending-applying', patchKind };
  if (changes.pendingOp === 'undoing') return { kind: 'pending-undoing', patchKind };
  if (changes.applied) return { kind: 'idle-applied', patchKind };
  return { kind: 'idle-unapplied' };
}

export function resolvePatchFileForKind(changes: Envelope['changes'], kind: PatchKind): string | undefined {
  switch (kind) {
    case 'cumulative':
      return changes.patchFile;
    case 'incremental':
      return changes.incrementalPatchFile;
    default: {
      const _exhaustive: never = kind;
      throw new Error(`unexpected patch kind: ${String(_exhaustive)}`);
    }
  }
}

export class ContinueError extends Error {
  constructor(
    readonly type: ErrorEntry['type'],
    message: string,
  ) {
    super(message);
  }
}

export function formatReverseUndoOrder(ids: string[]): string {
  return [...ids]
    .reverse()
    .map((id) => `dlg undo ${id}`)
    .join(', ');
}

export interface PendingOpInfo {
  runId: string;
  op: NonNullable<Envelope['changes']['pendingOp']>;
  patchFile?: string;
}

export class ChainEnvelopeError extends Error {}

export function readChainEnvelope(member: RunMeta, ports: RuntimePorts): Envelope | null {
  const res = store.readEnvelopeStrict(member.id, ports);
  switch (res.kind) {
    case 'ok':
      return res.envelope;
    case 'missing':
      if (member.state !== 'done') return null;
      throw new ChainEnvelopeError(`missing envelope for completed run ${member.id}`);
    case 'corrupt':
      throw new ChainEnvelopeError(`unreadable envelope for run ${res.runId}: ${res.reason}`);
    default: {
      const _exhaustive: never = res;
      throw new Error(`unexpected envelope result: ${String(_exhaustive)}`);
    }
  }
}

export function readChainReceipts(chain: RunMeta[], ports: RuntimePorts) {
  return new Map(chain.map((member) => [member.id, readChainEnvelope(member, ports)]));
}

export function appliedChainMembers(chain: RunMeta[], currentId: string, ports: RuntimePorts): RunMeta[] {
  const receipts = readChainReceipts(chain, ports);
  return chain.filter((member) => member.id !== currentId && receipts.get(member.id)?.changes.applied);
}

export function findPendingOpInChain(chain: RunMeta[], ports: RuntimePorts = getRuntimePorts()): PendingOpInfo | null {
  const receipts = readChainReceipts(chain, ports);
  for (const member of chain) {
    const env = receipts.get(member.id);
    if (!env) continue;
    const state = readPatchApplyState(env.changes);
    switch (state.kind) {
      case 'pending-applying':
        return { runId: member.id, op: 'applying', patchFile: resolvePatchFileForKind(env.changes, state.patchKind) };
      case 'pending-undoing':
        return { runId: member.id, op: 'undoing', patchFile: resolvePatchFileForKind(env.changes, state.patchKind) };
      case 'idle-unapplied':
      case 'idle-applied':
        break;
      default: {
        const _exhaustive: never = state;
        throw new Error(`unexpected patch state: ${String(_exhaustive)}`);
      }
    }
  }
  return null;
}

export function formatPendingOpMessage(pending: PendingOpInfo): string {
  const patchNote = pending.patchFile ? ` (patch: ${pending.patchFile})` : '';
  return (
    `interrupted ${pending.op} operation on run ${pending.runId}${patchNote}; ` +
    'inspect `git status` and resolve manually before retrying apply/undo'
  );
}

export function assertChainIdleAndConsistent(
  chain: RunMeta[],
  rootId: string,
  ports: RuntimePorts = getRuntimePorts(),
): void {
  const active = chain.find(
    (m) => m.state !== 'done' && (m.ownerPid === undefined || pidAlive(m.ownerPid, ports.proc, ports.pid)),
  );
  if (active) {
    throw new ContinueError('continue-locked', `chain ${rootId} has an active run (${active.id})`);
  }
  const pending = findPendingOpInChain(chain, ports);
  if (pending) throw new Error(formatPendingOpMessage(pending));
}

export function isContiguousAppliedPrefix(
  chain: RunMeta[],
  applied: RunMeta[],
  parentRunId: string | undefined,
  ports: RuntimePorts = getRuntimePorts(),
): boolean {
  const receipts = readChainReceipts(chain, ports);
  if (!parentRunId || applied.length === 0) return false;
  if (applied[applied.length - 1]!.id !== parentRunId) return false;
  if (receipts.get(applied[0]!.id)?.changes.appliedPatchKind === 'incremental') return false;
  const appliedIds = new Set(applied.map((m) => m.id));
  const byId = new Map(chain.map((m) => [m.id, m]));
  let cur: string | undefined = parentRunId;
  let visited = 0;
  while (cur && visited <= chain.length) {
    if (!appliedIds.has(cur)) return false;
    visited += 1;
    if (cur === applied[0]!.id) return visited === applied.length;
    cur = byId.get(cur)?.parentRunId;
  }
  return false;
}

export function selectChainPatch(
  meta: RunMeta,
  cumulative?: string,
  incremental?: string,
  ports: RuntimePorts = getRuntimePorts(),
): { file: string; kind: PatchKind } {
  const chain = store.runChain(meta.id, ports);
  const applied = appliedChainMembers(chain, meta.id, ports);
  if (applied.length > 0) {
    if (!isContiguousAppliedPrefix(chain, applied, meta.parentRunId, ports)) {
      const order = formatReverseUndoOrder(applied.map((m) => m.id));
      throw new ContinueError(
        'apply-chain-conflict',
        `apply-chain-conflict: undo applied runs in this order: ${order} before dlg apply ${meta.id}`,
      );
    }
    if (!incremental) throw new Error('run ' + meta.id + ' has no incremental patch to apply');
    return { file: incremental, kind: 'incremental' };
  }
  if (!cumulative) throw new Error('run ' + meta.id + ' has no patch to apply');
  return { file: cumulative, kind: 'cumulative' };
}

function applyPatchFileWithPendingOp(
  id: string,
  meta: RunMeta,
  env: Envelope,
  chosen: { file: string; kind: PatchKind },
  ports: RuntimePorts,
): void {
  const prevAppliedPatchKind = env.changes.appliedPatchKind;
  env.changes.pendingOp = 'applying';
  env.changes.appliedPatchKind = chosen.kind;
  store.writeEnvelope(id, env, ports);
  try {
    if (ports.fs.readFileSync(chosen.file, 'utf8').trim()) {
      if (meta.baseCommit === 'no-git') ports.workspace.applyWorkspacePatch(meta.request.cwd, chosen.file);
      else ports.workspace.applyPatch(meta.request.cwd, chosen.file);
    }
  } catch (e) {
    delete env.changes.pendingOp;
    if (prevAppliedPatchKind === undefined) delete env.changes.appliedPatchKind;
    else env.changes.appliedPatchKind = prevAppliedPatchKind;
    store.writeEnvelope(id, env, ports);
    throw e;
  }
  delete env.changes.pendingOp;
  env.changes.applied = true;
  store.writeEnvelope(id, env, ports);
}

function reclaimWorktreeAfterApply(
  meta: RunMeta,
  rootId: string,
  config: DelegatorConfig | undefined,
  ports: RuntimePorts,
): void {
  if (!meta.worktree || meta.baseCommit === 'no-git' || store.keepContinuationWorktree(meta, config, ports)) return;
  ports.workspace.removeWorktree(meta.request.cwd, meta.worktree);
  store.removeSessionConfig(meta, ports);
  try {
    store.updateMeta(
      rootId,
      {
        checkout: {
          kind: 'reclaimed',
          rootRunId: rootId,
          reclaimedAt: new Date(ports.clock.now()).toISOString(),
          reason: 'applied',
          freedBytes: 0,
        },
      },
      ports,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    (ports.warn ?? console.error)(`warning: failed to update checkout state for ${rootId} after apply (${msg})`);
  }
}

export function applyRun(id: string, config?: DelegatorConfig, ports: RuntimePorts = getRuntimePorts()): Envelope {
  const meta = store.readMeta(id, ports);
  const rootId = meta.rootRunId ?? meta.id;
  readChainReceipts(store.runChain(id, ports), ports);
  const slot = tryAcquireSlot(
    store.chainLockScope(store.currentProjectKey(ports), rootId),
    {
      limit: 1,
      runId: `apply-${id}`,
    },
    ports,
  );
  if (!slot) {
    throw new ContinueError(
      'continue-locked',
      `chain ${rootId} is busy; retry apply after the active operation finishes`,
    );
  }
  let env: Envelope;
  try {
    assertChainIdleAndConsistent(store.runChain(id, ports), rootId, ports);
    const loaded = readChainEnvelope(meta, ports);
    if (!loaded) throw new Error('run ' + id + ' has no envelope yet');
    env = loaded;
    const chosen = selectChainPatch(meta, env.changes.patchFile, env.changes.incrementalPatchFile, ports);
    if (env.changes.applied) throw new Error('run ' + id + ' is already applied');
    applyPatchFileWithPendingOp(id, meta, env, chosen, ports);
    reclaimWorktreeAfterApply(meta, rootId, config, ports);
  } finally {
    slot.release();
  }
  if (config) store.autoGcIfDue(config, ports.clock.now(), ports);
  return env;
}

export function findAppliedDescendants(
  chain: RunMeta[],
  id: string,
  ports: RuntimePorts = getRuntimePorts(),
): string[] {
  const receipts = readChainReceipts(chain, ports);
  const descendantIds = new Set([id]);
  const appliedDescendants: string[] = [];
  for (const member of chain) {
    if (!member.parentRunId || !descendantIds.has(member.parentRunId)) continue;
    descendantIds.add(member.id);
    if (receipts.get(member.id)?.changes.applied) appliedDescendants.push(member.id);
  }
  return appliedDescendants;
}

export function resolveUndoPatchFile(id: string, env: Envelope, ports: RuntimePorts = getRuntimePorts()): string {
  const patchKind: PatchKind = env.changes.appliedPatchKind ?? 'cumulative';
  const patchFile = resolvePatchFileForKind(env.changes, patchKind);
  if (!patchFile) throw new Error('run ' + id + ' has no patch on record to reverse');
  if (!ports.fs.existsSync(patchFile)) throw new Error('run ' + id + ' patch file is missing on disk: ' + patchFile);
  return patchFile;
}

function reversePatchFileWithPendingOp(
  id: string,
  meta: RunMeta,
  env: Envelope,
  patchFile: string,
  ports: RuntimePorts,
): void {
  if (!ports.fs.readFileSync(patchFile, 'utf8').trim()) return;
  env.changes.pendingOp = 'undoing';
  store.writeEnvelope(id, env, ports);
  try {
    if (meta.baseCommit === 'no-git') ports.workspace.reverseApplyWorkspacePatch(meta.request.cwd, patchFile);
    else ports.workspace.reverseApplyPatch(meta.request.cwd, patchFile);
  } catch (e) {
    delete env.changes.pendingOp;
    store.writeEnvelope(id, env, ports);
    throw new Error(
      'could not cleanly reverse run ' +
        id +
        ' — the tree likely changed since it was applied; nothing was modified. ' +
        'Resolve by hand if needed (patch: ' +
        patchFile +
        '). ' +
        String(e instanceof Error ? e.message : e),
    );
  }
  delete env.changes.pendingOp;
}

export function undoRun(id: string, ports: RuntimePorts = getRuntimePorts()): Envelope {
  const meta = store.readMeta(id, ports);
  const rootId = meta.rootRunId ?? meta.id;
  readChainReceipts(store.runChain(id, ports), ports);
  const slot = tryAcquireSlot(
    store.chainLockScope(store.currentProjectKey(ports), rootId),
    {
      limit: 1,
      runId: `undo-${id}`,
    },
    ports,
  );
  if (!slot) {
    throw new ContinueError(
      'continue-locked',
      `chain ${rootId} is busy; retry undo after the active operation finishes`,
    );
  }
  try {
    const chain = store.runChain(id, ports);
    assertChainIdleAndConsistent(chain, rootId, ports);
    const env = readChainEnvelope(meta, ports);
    if (!env) throw new Error('run ' + id + ' has no envelope yet');
    if (!env.changes.applied) throw new Error('run ' + id + ' was not applied — nothing to undo');
    const appliedDescendants = findAppliedDescendants(chain, id, ports);
    if (appliedDescendants.length > 0) {
      throw new ContinueError(
        'apply-chain-conflict',
        `apply-chain-conflict: cannot undo run ${id}; first undo applied continuations in this order: ` +
          formatReverseUndoOrder(appliedDescendants),
      );
    }
    const patchFile = resolveUndoPatchFile(id, env, ports);
    reversePatchFileWithPendingOp(id, meta, env, patchFile, ports);
    env.changes.applied = false;
    store.writeEnvelope(id, env, ports);
    return env;
  } finally {
    slot.release();
  }
}
