import crypto from 'node:crypto';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import {
  isProjectKey,
  isRunId,
  parseProjectKey,
  parseRunId,
  projectsRoot,
  projectKey,
  runsRoot,
  runsJournalPath,
} from './paths.js';
import { pidAlive } from './semaphore.js';
import { getRuntimePorts } from './default-ports.js';
import { isFsErrorCode, type RuntimePorts } from './ports.js';
import {
  ERROR_TYPES,
  type CmdStatus,
  type RunMeta,
  type WorkerEvent,
  type Envelope,
  type RunId,
  type ProjectKey,
} from './types.js';

export {
  decideCheckoutRetention,
  keepContinuationWorktree,
  cleanRun,
  cleanAllRuns,
  pruneRuns,
  gcWorktrees,
  autoGcIfDue,
  reapWorktrees,
  type CheckoutDecision,
  type CheckoutRetentionInput,
  type CleanResult,
  type GcScope,
  type GcMode,
  type SkipReason,
  type GcReport,
} from './worktree-gc.js';

let activeProjectKey: ProjectKey = parseProjectKey('default');

const projectKeys = new WeakMap<RuntimePorts, ProjectKey>();

export function setRunsProject(cwd: string, ports: RuntimePorts = getRuntimePorts()): RuntimePorts {
  const key = ports.projectKey === undefined ? projectKey(cwd) : parseProjectKey(ports.projectKey);
  if (ports.configHome === undefined && ports.projectKey === undefined) activeProjectKey = key;
  if (ports !== getRuntimePorts()) projectKeys.set(ports, key);
  return ports.projectKey === key ? ports : { ...ports, projectKey: key };
}

export function currentProjectKey(ports: RuntimePorts = getRuntimePorts()): ProjectKey {
  if (ports.projectKey !== undefined) return parseProjectKey(ports.projectKey);
  return projectKeys.get(ports) ?? activeProjectKey;
}

export function chainLockScope(projKey: string, rootId: string): string {
  return `continue-${projKey}-${rootId}`;
}

function resolveRunDirInternal(id: RunId, ports: RuntimePorts): string {
  const f = ports.fs;
  const proj = path.join(projectsRoot(ports.configHome), currentProjectKey(ports), id);
  if (f.existsSync(proj)) return proj;
  const legacyGrouped = path.join(runsRoot(ports.configHome), currentProjectKey(ports), id);
  if (f.existsSync(legacyGrouped)) return legacyGrouped;
  const legacy = path.join(runsRoot(ports.configHome), id);
  if (f.existsSync(legacy)) return legacy;
  return proj;
}

export function resolveRunDir(id: string, ports: RuntimePorts = getRuntimePorts()): string {
  return resolveRunDirInternal(parseRunId(id), ports);
}

export function projectRunDir(projKey: ProjectKey, id: RunId, ports: RuntimePorts = getRuntimePorts()): string {
  return path.join(projectsRoot(ports.configHome), projKey, id);
}

export const eventsPath = (id: string, ports: RuntimePorts = getRuntimePorts()): string =>
  path.join(resolveRunDirInternal(parseRunId(id), ports), 'events.jsonl');

const briefPath = (id: RunId, ports: RuntimePorts): string => path.join(resolveRunDirInternal(id, ports), 'brief.md');

const metaPath = (id: RunId, ports: RuntimePorts): string => path.join(resolveRunDirInternal(id, ports), 'meta.json');

const envelopePath = (id: RunId, ports: RuntimePorts): string =>
  path.join(resolveRunDirInternal(id, ports), 'envelope.json');

const patchFilePath = (id: RunId, ports: RuntimePorts): string =>
  path.join(resolveRunDirInternal(id, ports), 'patch.diff');

export function newRunId(): RunId {
  return parseRunId('dlg_' + crypto.randomBytes(4).toString('hex'));
}

const TRANSIENT_FS_CODES = ['EBUSY', 'EPERM', 'EACCES'] as const;
const RECORD_RETRY_MS = [20, 40, 80, 160, 320] as const;
const EVENT_RETRY_MS = [10, 25] as const;
const eventLogState = new Map<string, { dropped: number; cooldownUntil: number; warned: boolean }>();

function withTransientRetry<T>(fn: () => T, delaysMs: readonly number[], ports: RuntimePorts): T {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (err) {
      if (i >= delaysMs.length || !isFsErrorCode(err, ...TRANSIENT_FS_CODES)) throw err;
      ports.clock.sleepSync(delaysMs[i]!);
    }
  }
}

function unlinkQuiet(file: string, ports: RuntimePorts): void {
  try {
    ports.fs.unlinkSync(file);
  } catch (err) {
    if (!isFsErrorCode(err, 'ENOENT')) {
      const msg = err instanceof Error ? err.message : String(err);
      (ports.warn ?? console.error)(`warning: failed to remove temporary file ${file} (${msg})`);
    }
  }
}

function writeRunRecord(file: string, record: RunMeta | Envelope, ports: RuntimePorts): void {
  const f = ports.fs;
  const tmp = `${file}.${ports.pid ?? process.pid}.${crypto.randomUUID()}.tmp`;
  const payload = JSON.stringify(record, null, 2);
  try {
    withTransientRetry(() => f.writeFileSync(tmp, payload, 'utf8'), RECORD_RETRY_MS, ports);
    withTransientRetry(() => f.renameSync(tmp, file), RECORD_RETRY_MS, ports);
  } catch (err) {
    unlinkQuiet(tmp, ports);
    throw err;
  }
}

function removeDirQuiet(dir: string, ports: RuntimePorts): void {
  try {
    ports.fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    if (!isFsErrorCode(err, 'ENOENT')) {
      const msg = err instanceof Error ? err.message : String(err);
      (ports.warn ?? console.error)(`warning: failed to remove directory ${dir} (${msg})`);
    }
  }
}

export function createRun(
  meta: RunMeta,
  brief: string,
  gen: () => string = newRunId,
  ports: RuntimePorts = getRuntimePorts(),
): RunMeta {
  const f = ports.fs;
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = parseRunId(attempt === 0 ? meta.id : gen());
    const runMeta: RunMeta = { ...meta, id, ownerPid: meta.ownerPid ?? ports.pid ?? process.pid };
    const dir = resolveRunDirInternal(id, ports);
    let created = false;
    try {
      f.mkdirSync(path.dirname(dir), { recursive: true });
      f.mkdirSync(dir);
      created = true;
      writeRunRecord(metaPath(id, ports), runMeta, ports);
      f.writeFileSync(briefPath(id, ports), brief, 'utf8');
      return runMeta;
    } catch (err) {
      if (created) removeDirQuiet(dir, ports);
      if (isFsErrorCode(err, 'EEXIST')) continue;
      throw err;
    }
  }
  throw new Error('could not allocate unique run id after 5 attempts');
}

const RunStateSchema = z.enum([
  'queued',
  'preparing',
  'running',
  'collecting',
  'verifying',
  'awaiting-approval',
  'done',
]);

const TerminalStatusSchema = z.enum([
  'completed',
  'partial',
  'requires-review',
  'failed',
  'killed-timeout',
  'killed-no-progress',
  'killed-manual',
  'rejected',
]);

const RunMetaSchema = z
  .object({
    id: z.string().refine(isRunId, 'invalid run id'),
    createdAt: z.string().min(1),
    state: RunStateSchema,
    request: z
      .object({
        cwd: z.string(),
        policy: z.enum(['auto', 'review', 'plan-first']),
        budget: z.object({ wallClockMs: z.number() }).passthrough(),
      })
      .passthrough(),
    workerId: z.string(),
    providerId: z.string(),
    runtime: z.string(),
    worktree: z.string(),
    baseCommit: z.string(),
  })
  .passthrough();

const CmdResultSchema = z
  .object({
    status: z.enum(['passed', 'failed', 'skipped']) satisfies z.ZodType<CmdStatus>,
  })
  .passthrough();

const EnvelopeSchema = z
  .object({
    envelopeVersion: z.literal(1),
    runId: z.string().refine(isRunId, 'invalid run id'),
    status: TerminalStatusSchema,
    workerId: z.string(),
    runtime: z.string(),
    summary: z.string(),
    changes: z
      .object({
        diffStat: z.string(),
        filesTouched: z.array(z.string()),
        applied: z.boolean(),
        pendingOp: z.enum(['applying', 'undoing']).optional(),
        appliedPatchKind: z.enum(['cumulative', 'incremental']).optional(),
        patchFile: z.string().min(1).optional(),
        incrementalPatchFile: z.string().min(1).optional(),
        baseCommit: z.string().optional(),
        patchSha256: z.string().optional(),
      })
      .passthrough(),
    verification: z
      .object({
        build: CmdResultSchema,
        test: CmdResultSchema,
        lint: CmdResultSchema,
      })
      .passthrough(),
    usage: z
      .object({
        wallClockMs: z.number(),
      })
      .passthrough(),
    stopReason: z.string(),
    errors: z.array(
      z.object({ type: z.enum(ERROR_TYPES), message: z.string(), detail: z.string().optional() }).passthrough(),
    ),
    logsPath: z.string(),
  })
  .passthrough();

function parseRunMetaJson(raw: string): RunMeta | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
  const result = RunMetaSchema.safeParse(parsed);
  return result.success ? (result.data as unknown as RunMeta) : null;
}

export type EnvelopeReadResult =
  | { readonly kind: 'ok'; readonly envelope: Envelope }
  | { readonly kind: 'missing' }
  | { readonly kind: 'corrupt'; readonly runId: string; readonly reason: string };

function readEnvelopeFile(runId: RunId, read: () => string): EnvelopeReadResult {
  let raw: string;
  try {
    raw = read();
  } catch (error) {
    if (isFsErrorCode(error, 'ENOENT')) return { kind: 'missing' };
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'read failed';
    const message = error instanceof Error ? error.message : String(error);
    return { kind: 'corrupt', runId, reason: `${code}: ${message}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'corrupt', runId, reason: 'invalid JSON' };
  }
  const result = EnvelopeSchema.safeParse(parsed);
  if (!result.success) {
    const field = result.error.issues[0]?.path.join('.') || 'envelope';
    return { kind: 'corrupt', runId, reason: `invalid ${field}` };
  }
  if (result.data.runId !== runId) return { kind: 'corrupt', runId, reason: 'mismatched runId' };
  return { kind: 'ok', envelope: result.data };
}

export function readMeta(id: string, ports: RuntimePorts = getRuntimePorts()): RunMeta {
  const runId = parseRunId(id);
  let raw: string;
  try {
    raw = ports.fs.readFileSync(metaPath(runId, ports), 'utf8');
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT')) {
      throw new Error(`run not found: ${id}`);
    }
    throw err;
  }
  const parsed = parseRunMetaJson(raw);
  if (!parsed) throw new Error(`invalid run metadata for ${id}`);
  return parsed;
}

export function updateMeta(id: string, patch: Partial<RunMeta>, ports: RuntimePorts = getRuntimePorts()): RunMeta {
  const runId = parseRunId(id);
  const current = readMeta(runId, ports);
  const updated: RunMeta = { ...current, ...patch };
  writeRunRecord(metaPath(runId, ports), updated, ports);
  return updated;
}

const killRequestPath = (id: RunId, ports: RuntimePorts): string =>
  path.join(resolveRunDirInternal(id, ports), 'kill-request.json');

export function requestKill(id: string, ports: RuntimePorts = getRuntimePorts()): void {
  const runId = parseRunId(id);
  ports.fs.writeFileSync(
    killRequestPath(runId, ports),
    JSON.stringify({ requestedAt: new Date(ports.clock.now()).toISOString() }),
    'utf8',
  );
}

export function killRequested(id: string, ports: RuntimePorts = getRuntimePorts()): boolean {
  return ports.fs.existsSync(killRequestPath(parseRunId(id), ports));
}

function recordEventLogFailure(id: string, now: number, err: unknown, ports: RuntimePorts): void {
  let state = eventLogState.get(id);
  if (!state) {
    state = { dropped: 0, cooldownUntil: 0, warned: false };
    eventLogState.set(id, state);
  }
  state.dropped += 1;
  state.cooldownUntil = now + ports.eventCooldownMs;
  if (!state.warned) {
    state.warned = true;
    const msg = err instanceof Error ? err.message : String(err);
    (ports.warn ?? console.error)(
      `warning: failed to append event log for ${id} (${msg}); continuing without blocking`,
    );
  }
}

export function appendEvent(id: string, ev: WorkerEvent, ports: RuntimePorts = getRuntimePorts()): void {
  const runId = parseRunId(id);
  const now = ports.clock.now();
  const state = eventLogState.get(runId);
  if (state && now < state.cooldownUntil) {
    state.dropped += 1;
    return;
  }
  try {
    withTransientRetry(
      () =>
        ports.fs.appendFileSync(
          path.join(resolveRunDirInternal(runId, ports), 'events.jsonl'),
          JSON.stringify(ev) + '\n',
        ),
      EVENT_RETRY_MS,
      ports,
    );
  } catch (err) {
    recordEventLogFailure(runId, now, err, ports);
  }
}

export function consumeDroppedEvents(id: string): number {
  const state = eventLogState.get(id);
  if (!state) return 0;
  eventLogState.delete(id);
  return state.dropped;
}

export function readEventsTail(id: string, n: number, ports: RuntimePorts = getRuntimePorts()): string[] {
  const runId = parseRunId(id);
  let content: string;
  try {
    content = ports.fs.readFileSync(path.join(resolveRunDirInternal(runId, ports), 'events.jsonl'), 'utf8');
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR')) return [];
    throw err;
  }
  const lines = content.split('\n').filter((l) => l.length > 0);
  return lines.slice(-n);
}

export function writeEnvelope(id: string, env: Envelope, ports: RuntimePorts = getRuntimePorts()): void {
  writeRunRecord(envelopePath(parseRunId(id), ports), env, ports);
}

export function readEnvelopeStrict(id: string, ports: RuntimePorts = getRuntimePorts()): EnvelopeReadResult {
  const runId = parseRunId(id);
  return readEnvelopeFile(runId, () => ports.fs.readFileSync(envelopePath(runId, ports), 'utf8'));
}

export function readEnvelopeInProjectStrict(
  projKey: ProjectKey,
  id: RunId,
  ports: RuntimePorts = getRuntimePorts(),
): EnvelopeReadResult {
  return readEnvelopeFile(id, () =>
    ports.fs.readFileSync(path.join(projectRunDir(projKey, id, ports), 'envelope.json'), 'utf8'),
  );
}

export function readEnvelope(id: string, ports: RuntimePorts = getRuntimePorts()): Envelope | null {
  const result = readEnvelopeStrict(id, ports);
  return result.kind === 'ok' ? result.envelope : null;
}

export function readEnvelopeInProject(
  projKey: ProjectKey,
  id: RunId,
  ports: RuntimePorts = getRuntimePorts(),
): Envelope | null {
  const result = readEnvelopeInProjectStrict(projKey, id, ports);
  return result.kind === 'ok' ? result.envelope : null;
}

export function readMetaInProject(
  projKey: ProjectKey,
  id: RunId,
  ports: RuntimePorts = getRuntimePorts(),
): RunMeta | null {
  try {
    const raw = ports.fs.readFileSync(path.join(projectRunDir(projKey, id, ports), 'meta.json'), 'utf8');
    return parseRunMetaJson(raw);
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM')) return null;
    throw err;
  }
}

export function writeMetaInProject(projKey: ProjectKey, meta: RunMeta, ports: RuntimePorts = getRuntimePorts()): void {
  writeRunRecord(path.join(projectRunDir(projKey, parseRunId(meta.id), ports), 'meta.json'), meta, ports);
}

export function writePatch(id: string, patch: string, ports: RuntimePorts = getRuntimePorts()): string {
  const p = patchFilePath(parseRunId(id), ports);
  ports.fs.writeFileSync(p, patch, 'utf8');
  return path.resolve(p);
}

export function writeIncrementalPatch(id: string, patch: string, ports: RuntimePorts = getRuntimePorts()): string {
  const file = path.join(resolveRunDirInternal(parseRunId(id), ports), 'patch.incremental.diff');
  ports.fs.writeFileSync(file, patch, 'utf8');
  return path.resolve(file);
}

function reapIfOrphanedInProject(projKey: ProjectKey, m: RunMeta, ports: RuntimePorts): void {
  if (m.state === 'done' || m.ownerPid === undefined || pidAlive(m.ownerPid, ports.proc, ports.pid)) return;
  const runId = parseRunId(m.id);
  const skip = { status: 'skipped' as const, outputTail: 'run orphaned before verification' };
  const endedAt = new Date(ports.clock.now()).toISOString();
  const dir = projectRunDir(projKey, runId, ports);
  const env: Envelope = {
    envelopeVersion: 1,
    runId,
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
    const fresh = readMetaInProject(projKey, runId, ports);
    if (!fresh) return;
    if (fresh.state === 'done') {
      m.state = 'done';
      m.endedAt = fresh.endedAt;
      return;
    }
    if (fresh.ownerPid !== m.ownerPid) return;
    const receipt = readEnvelopeInProjectStrict(projKey, runId, ports);
    if (receipt.kind === 'corrupt') return;
    if (receipt.kind === 'ok') {
      writeMetaInProject(projKey, { ...fresh, state: 'done' }, ports);
      m.state = 'done';
      return;
    }
    writeRunRecord(path.join(dir, 'envelope.json'), env, ports);
    journalAppend(env, projKey, ports);
    writeMetaInProject(projKey, { ...fresh, state: 'done', endedAt }, ports);
    m.state = 'done';
    m.endedAt = endedAt;
  } catch (err) {
    if (!isFsErrorCode(err, 'ENOENT', 'EBUSY', 'EPERM', 'EACCES')) {
      const msg = err instanceof Error ? err.message : String(err);
      (ports.warn ?? console.error)(`warning: failed to reap orphaned run ${m.id} (${msg})`);
    }
  }
}

export function listRunsInProject(
  projKey: string,
  opts?: { readonly?: boolean; ports?: RuntimePorts },
): { metas: RunMeta[]; unreadableIds: string[] } {
  const ports = opts?.ports ?? getRuntimePorts();
  const key = parseProjectKey(projKey);
  const metas: RunMeta[] = [];
  const unreadableIds: string[] = [];
  const seen = new Set<string>();
  const base = path.join(projectsRoot(ports.configHome), key);
  let entries: string[] = [];
  try {
    entries = ports.fs.readdirSync(base);
  } catch (err) {
    if (!isFsErrorCode(err, 'ENOENT', 'ENOTDIR')) throw err;
    entries = [];
  }
  for (const entry of entries) {
    if (!entry.startsWith('dlg_') || seen.has(entry)) continue;
    seen.add(entry);
    const parsed = isRunId(entry) ? readMetaInProject(key, entry, ports) : null;
    if (parsed) metas.push(parsed);
    else unreadableIds.push(entry);
  }

  if (!opts?.readonly) {
    for (const m of metas) reapIfOrphanedInProject(key, m, ports);
  }

  metas.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return { metas, unreadableIds };
}

export function listRuns(ports: RuntimePorts = getRuntimePorts()): RunMeta[] {
  return listRunsInProject(currentProjectKey(ports), { ports }).metas;
}

export function listProjectKeys(ports: RuntimePorts = getRuntimePorts()): ProjectKey[] {
  const root = projectsRoot(ports.configHome);
  let entries: Dirent[];
  try {
    entries = ports.fs.readdirSync(root, { withFileTypes: true });
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR')) return [];
    throw err;
  }
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && isProjectKey(e.name))
    .map((e) => parseProjectKey(e.name))
    .sort();
}

export function buildChainFromRecords(records: RunMeta[], id: string): RunMeta[] {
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

export function runChain(id: string, ports: RuntimePorts = getRuntimePorts()): RunMeta[] {
  const meta = readMeta(id, ports);
  const rootId = meta.rootRunId ?? meta.id;
  const members = listRuns(ports).filter((m) => m.id === rootId || m.rootRunId === rootId);
  if (!members.some((m) => m.id === rootId)) members.push(readMeta(rootId, ports));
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

export function chainHead(id: string, ports: RuntimePorts = getRuntimePorts()): RunMeta {
  const chain = runChain(id, ports).filter((m) => readEnvelope(m.id, ports)?.status !== 'rejected');
  return chain[chain.length - 1] ?? readMeta(id, ports);
}

export function chainHeadInProject(
  projKey: ProjectKey,
  records: RunMeta[],
  rootId: string,
  ports: RuntimePorts = getRuntimePorts(),
): RunMeta | undefined {
  const chain = buildChainFromRecords(records, rootId);
  const nonRejected = chain.filter((m) => {
    if (!isRunId(m.id)) return true;
    return readEnvelopeInProject(projKey, m.id, ports)?.status !== 'rejected';
  });
  return nonRejected[nonRejected.length - 1] ?? chain[chain.length - 1];
}

export function removeSessionConfigInProject(
  projKey: ProjectKey,
  root: RunMeta,
  ports: RuntimePorts = getRuntimePorts(),
): void {
  const dir = root.session?.configDir;
  const base = projectRunDir(projKey, parseRunId(root.id), ports);
  if (
    dir &&
    path.dirname(path.resolve(dir)) === path.resolve(base) &&
    path.basename(dir).startsWith('claude-config-')
  ) {
    removeDirQuiet(dir, ports);
  }
}

export function removeSessionConfig(meta: RunMeta, ports: RuntimePorts = getRuntimePorts()): void {
  const root = readMeta(meta.rootRunId ?? meta.id, ports);
  const dir = root.session?.configDir;
  const base = path.dirname(eventsPath(root.id, ports));
  if (
    dir &&
    path.dirname(path.resolve(dir)) === path.resolve(base) &&
    path.basename(dir).startsWith('claude-config-')
  ) {
    removeDirQuiet(dir, ports);
  }
}

export function removeRun(id: string, ports: RuntimePorts = getRuntimePorts()): void {
  const dir = resolveRunDirInternal(parseRunId(id), ports);
  ports.fs.rmSync(dir, { recursive: true, force: true });
}

export function journalAppend(
  env: Envelope,
  projKey: string | undefined = undefined,
  ports: RuntimePorts = getRuntimePorts(),
): boolean {
  const line = JSON.stringify({
    ts: new Date(ports.clock.now()).toISOString(),
    runId: env.runId,
    project: projKey ?? currentProjectKey(ports),
    workerId: env.workerId,
    status: env.status,
    wallClockMs: env.usage.wallClockMs,
    tokens: env.usage.tokens?.total ?? null,
    tokensReasoning: env.usage.tokens?.reasoning ?? null,
  });
  try {
    withTransientRetry(
      () => ports.fs.appendFileSync(runsJournalPath(ports.configHome), line + '\n'),
      RECORD_RETRY_MS,
      ports,
    );
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    (ports.warn ?? console.error)(
      `warning: failed to append runs journal for ${env.runId} (${msg}); saved envelope is intact`,
    );
    return false;
  }
}
