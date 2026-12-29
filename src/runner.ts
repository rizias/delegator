import type {
  BudgetSpec,
  DelegatorConfig,
  DepsMode,
  Envelope,
  ErrorEntry,
  Policy,
  RunMeta,
  RuntimeContext,
  TokenUsage,
  VerificationResult,
  WorkerEvent,
  WorkerRuntimeAdapter,
  ResolvedWorker,
  TierConfig,
  AttemptRecord,
  TerminalStatus,
  ReasoningEffort,
  AnyRuntime,
  InProcessRuntime,
  CheckoutState,
} from './types.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { provisionNodeModules } from './deps.js';
import { workerMessages } from './messages.js';
import { startGuardian } from './guardian.js';
import { pristineDir } from './paths.js';
import {
  assertWorkerEnabled,
  isWorkerDisabled,
  resolveRunPlan,
  resolveCandidate,
  resolveWorkerHandle,
  workerInfo,
  type RunPlan,
} from './registry.js';
import { initProject } from './scaffold.js';
import {
  applyPatch,
  applyWorkspacePatch,
  reverseApplyPatch,
  reverseApplyWorkspacePatch,
  assertGitRepo,
  countDiffLines,
  createDirtySnapshot,
  createWorkspace,
  createWorktree,
  currentCommit,
  diffHash,
  captureTree,
  extractPatch,
  extractWorkspacePatch,
  removeDirtySnapshot,
  removeWorkspace,
  removeWorktree,
  workspaceDiffHash,
} from './worktree.js';
import { describeSpawn, spawnStreaming, killTree, type SpawnedProc } from './proc.js';
import { acquireSlot, type SlotHandle } from './semaphore.js';
import { Checkpointer } from './control.js';
import { classifyFailure, retryPlan, type FailureVerdict } from './classify.js';
import { recordWorkerOutcome } from './breaker.js';
import { parkKey } from './keycooldown.js';
import { ConfigError, loadSecretPools, normalizeRuntimeId } from './config.js';
import { buildRuntimeRegistry } from './runtimes/index.js';
import { checkOpenCodeSession } from './runtimes/factory.js';
import { runVerification, skippedBecause } from './verify.js';
import { getRuntimePorts } from './ports.js';
import * as store from './runstore.js';

function isInProcess(r: AnyRuntime): r is InProcessRuntime {
  return typeof (r as InProcessRuntime).execute === 'function';
}

export interface ExecuteRequest {
  workerId?: string;
  tier?: string;
  brief: string;
  cwd: string;
  policy: Policy;
  budgetOverride?: Partial<BudgetSpec>;
  effortOverride?: ReasoningEffort;
  effortIntent?: 'highest';
  toolsOverride?: string[];
  dirty?: boolean;
  includeUntracked?: boolean;
  deps?: DepsMode;
  skipPrune?: boolean;
}

export interface ContinueRequest {
  parentRunId: string;
  brief: string;
  cwd: string;
  policy: Policy;
  budgetOverride?: Partial<BudgetSpec>;
  effortOverride?: ReasoningEffort;
  onStart?(info: NonNullable<Envelope['continuation']>, workerId: string): void;
}

interface RunContinuation {
  root: RunMeta;
  session: NonNullable<RunMeta['session']>;
  parentTree: string;
  resolved: ResolvedWorker;
  info: NonNullable<Envelope['continuation']>;
  usageBefore?: TokenUsage | undefined;
}

class ContinueError extends Error {
  constructor(
    readonly type: ErrorEntry['type'],
    message: string,
  ) {
    super(message);
  }
}

function sessionUsageBefore(parentId: string, runtime: WorkerRuntimeAdapter): TokenUsage | undefined {
  for (const m of store.runChain(parentId).reverse()) {
    const events = store.readEventsTail(m.id, Infinity).flatMap((line) => {
      try {
        return [JSON.parse(line) as WorkerEvent];
      } catch {
        return [];
      }
    });
    const { tokens } = runtime.finalUsage(events);
    if (tokens) return tokens;
  }
  return undefined;
}

function usageSince(now: TokenUsage | undefined, before: TokenUsage | undefined): TokenUsage | undefined {
  if (!now || !before || (now.total ?? 0) <= (before.total ?? 0)) return now;
  const since: TokenUsage = {};
  for (const key of ['input', 'output', 'reasoning', 'total'] as const) {
    const value = now[key];
    if (value !== undefined) since[key] = Math.max(0, value - (before[key] ?? 0));
  }
  return since;
}

function validateContinuePreconditions(
  parent: RunMeta,
  parentEnvelope: Envelope | null,
  root: RunMeta,
  runtimeId: string,
  runtime: AnyRuntime | undefined,
  workerId: string,
): NonNullable<RunMeta['session']> {
  if (!runtime) {
    throw new ContinueError('continue-unsupported', `runtime "${runtimeId}" is not configured`);
  }
  if (isInProcess(runtime)) {
    throw new ContinueError(
      'continue-unsupported',
      `runtime "${runtimeId}" runs in-process (direct-api) and cannot resume worker sessions`,
    );
  }
  if (!runtime.session?.resumeArgs) {
    throw new ContinueError('continue-unsupported', `runtime "${runtimeId}" has no session.resumeArgs`);
  }
  if (parent.request.dirty) {
    throw new ContinueError(
      'continue-unsupported',
      `run ${parent.id} used a dirty snapshot; continue requires Git isolation`,
    );
  }
  if (parent.baseCommit === 'no-git') {
    throw new ContinueError(
      'continue-unsupported',
      `run ${parent.id} used a non-Git workspace; continue requires Git isolation`,
    );
  }
  if (parentEnvelope?.status === 'rejected') {
    throw new ContinueError('continue-unsupported', `run ${parent.id} was rejected and cannot be continued`);
  }
  if (!parent.session?.id) {
    throw new ContinueError('continue-no-session', `run ${parent.id} has no saved session`);
  }
  if (!root.worktree || !fs.existsSync(root.worktree)) {
    throw new ContinueError(
      'continue-worktree-gone',
      `worktree is gone; start a new run: dlg run -w ${workerId} -f brief.md`,
    );
  }
  return parent.session;
}

function checkContinueWorker(
  parent: RunMeta,
  workerId: string,
  model: string | undefined,
  cfg: DelegatorConfig,
): { worker: NonNullable<ReturnType<typeof resolveWorkerHandle>>; provider: DelegatorConfig['providers'][string] } {
  const worker = resolveWorkerHandle(workerId, cfg);
  const info = workerInfo(workerId, cfg);
  if (!worker || (info.status !== 'available' && info.status !== 'degraded')) {
    throw new ContinueError(
      'continue-worker-unavailable',
      `worker "${workerId}" is unavailable: ${info.reason ?? info.status}`,
    );
  }
  const provider = cfg.providers[parent.providerId];
  if (!provider || worker.provider !== parent.providerId || isWorkerDisabled({ model }, provider)) {
    throw new ContinueError('continue-worker-unavailable', `worker "${workerId}" provider changed or disappeared`);
  }
  return { worker, provider };
}

function buildRejectedContinuation(
  req: ContinueRequest,
  parent: RunMeta,
  root: RunMeta,
  cfg: DelegatorConfig,
  workerId: string,
  model: string | undefined,
  runtimeId: string,
  type: ErrorEntry['type'],
  message: string,
): Envelope {
  const meta = store.createRun(
    {
      ...parent,
      id: store.newRunId(),
      createdAt: new Date().toISOString(),
      state: 'preparing',
      ownerPid: process.pid,
      pid: undefined,
      endedAt: undefined,
      parentRunId: parent.id,
      rootRunId: root.id,
      workerId,
      model,
      runtime: runtimeId,
      request: { cwd: req.cwd, workerId, policy: req.policy, budget: cfg.defaults.budget },
    },
    req.brief,
  );
  const env = finalize(meta.id, 'rejected', workerId, model, runtimeId, {
    summary: message,
    stopReason: message,
    errors: [{ type, message }],
    verification: SKIPPED,
    wallClockMs: 0,
  });
  store.updateMeta(meta.id, { state: 'done', endedAt: new Date().toISOString() });
  return env;
}

function buildContinuationState(
  parent: RunMeta,
  root: RunMeta,
  session: NonNullable<RunMeta['session']>,
  resolved: ResolvedWorker,
  runtime: WorkerRuntimeAdapter,
  cfg: DelegatorConfig,
): RunContinuation {
  const endedRef = parent.endedAt ?? parent.createdAt;
  const sessionAgeMs = Math.max(0, getRuntimePorts().clock.now() - new Date(endedRef).getTime());
  const depth = store.runChain(parent.id).filter((m) => store.readEnvelope(m.id)?.status !== 'rejected').length;
  return {
    root,
    session,
    resolved,
    parentTree: captureTree(root.worktree),
    info: {
      parentRunId: parent.id,
      rootRunId: root.id,
      depth,
      sessionId: session.id,
      sessionAgeMs,
      cacheLikelyWarm: sessionAgeMs <= cfg.defaults.continue.cacheTtlWarnMs,
    },
    usageBefore: runtime.sessionTotalUsage ? sessionUsageBefore(parent.id, runtime) : undefined,
  };
}

function validateChainLockAndHead(parent: RunMeta, root: RunMeta, chainSlot: SlotHandle | null): void {
  if (!chainSlot) throw new ContinueError('continue-locked', `chain ${root.id} is already being continued`);
  const head = store.chainHead(parent.id);
  if (head.id !== parent.id) {
    throw new ContinueError('continue-not-chain-head', `continue chain head ${head.id} instead of ${parent.id}`);
  }
  if (store.runChain(parent.id).some((m) => m.state !== 'done')) {
    throw new ContinueError('continue-locked', `chain ${root.id} has an active run`);
  }
}

export async function executeContinue(
  req: ContinueRequest,
  cfg: DelegatorConfig,
  runtimes?: Record<string, AnyRuntime>,
): Promise<Envelope> {
  store.setRunsProject(req.cwd);
  const parent = store.readMeta(req.parentRunId);
  const parentEnvelope = store.readEnvelope(parent.id);
  const root = store.readMeta(parent.rootRunId ?? parent.id);
  const workerId = parentEnvelope?.workerId ?? parent.workerId;
  const model = parentEnvelope?.model ?? parent.model;
  const runtimeId = parentEnvelope?.runtime ?? parent.runtime;
  const registry = runtimes ?? buildRuntimeRegistry(cfg);
  const reject = (type: ErrorEntry['type'], message: string) =>
    buildRejectedContinuation(req, parent, root, cfg, workerId, model, runtimeId, type, message);
  let chainSlot: SlotHandle | null = null;
  try {
    const runtime = registry[normalizeRuntimeId(runtimeId)];
    const session = validateContinuePreconditions(parent, parentEnvelope, root, runtimeId, runtime, workerId);
    chainSlot = await acquireSlot(store.chainLockScope(store.currentProjectKey(), root.id), {
      limit: 1,
      runId: root.id,
      queueTimeoutMs: 0,
      pollMs: 0,
    });
    validateChainLockAndHead(parent, root, chainSlot);
    const { worker, provider } = checkContinueWorker(parent, workerId, model, cfg);
    const resolved = await resolveCandidate(
      {
        workerId,
        available: true,
        provider,
        providerId: parent.providerId,
        worker: { ...worker, model, runtime: runtimeId, reasoningEffort: parent.reasoningEffort },
      },
      cfg,
    );
    const continuation = buildContinuationState(parent, root, session, resolved, runtime as WorkerRuntimeAdapter, cfg);
    req.onStart?.(continuation.info, workerId);
    return await executeRun({ ...req, workerId }, cfg, registry, continuation);
  } catch (err) {
    if (err instanceof ContinueError) return reject(err.type, err.message);
    if (err instanceof ConfigError) throw err;
    return reject('internal', err instanceof Error ? err.message : String(err));
  } finally {
    chainSlot?.release();
  }
}

const skippedAll = (reason: string): VerificationResult => ({
  build: skippedBecause(reason),
  test: skippedBecause(reason),
  lint: skippedBecause(reason),
});
const SKIPPED: VerificationResult = skippedAll('run ended before a worker produced a patch — nothing to verify');
const MERGED_DELTA_CAP = 262_144;

export function briefIsValid(brief: string): boolean {
  return brief.trim().length > 0;
}

function globToRegex(glob: string): RegExp {
  const esc = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '<<DSTARSLASH>>')
    .replace(/\*\*/g, '<<DSTAR>>')
    .replace(/\*/g, '[^/]*')
    .replace(/<<DSTARSLASH>>/g, '(?:.*/)?')
    .replace(/<<DSTAR>>/g, '.*');
  return new RegExp('^' + esc + '$', 'i');
}

export function touchesSensitive(files: string[], patterns: string[]): string | null {
  const regs = patterns.map(globToRegex);
  for (const f of files) {
    const norm = f.replace(/\\/g, '/');
    if (regs.some((r) => r.test(norm))) return f;
  }
  return null;
}

export const DEFAULT_JUDGE_GLOBS = [
  '**/*.test.*',
  '**/*.spec.*',
  '**/*_test.*',
  '**/test_*.*',
  '**/test/**',
  '**/tests/**',
  '**/__tests__/**',
  '**/spec/**',
  '**/jest.config.*',
  '**/vitest.config.*',
  '**/playwright.config.*',
  '**/cypress.config.*',
  '**/.mocharc.*',
  '**/karma.conf.*',
  '**/pytest.ini',
  '**/tox.ini',
  '**/conftest.py',
  '**/.github/workflows/**',
  '**/.gitlab-ci.yml',
  '**/Jenkinsfile',
  '**/azure-pipelines.yml',
  '**/__snapshots__/**',
  '**/*.snap',
  '**/fixtures/**',
  '**/testdata/**',
  '**/package.json',
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/yarn.lock',
  '**/pnpm-lock.yaml',
  '**/pyproject.toml',
  '**/requirements*.txt',
  '**/Pipfile',
  '**/Pipfile.lock',
  '**/poetry.lock',
  '**/Cargo.toml',
  '**/Cargo.lock',
  '**/go.mod',
  '**/go.sum',
  '**/Gemfile',
  '**/Gemfile.lock',
  '**/pom.xml',
  '**/build.gradle*',
  '**/composer.json',
  '**/composer.lock',
  '**/Makefile',
];

function mergeBudget(
  cfg: DelegatorConfig,
  tier: TierConfig | undefined,
  worker: { budget?: Partial<BudgetSpec> },
  override?: Partial<BudgetSpec>,
): BudgetSpec {
  return { ...cfg.defaults.budget, ...tier?.budget, ...worker.budget, ...override };
}

function firstErrType(errors: ErrorEntry[]): ErrorEntry['type'] | undefined {
  return errors[0]?.type;
}

function attemptsForEnvelope(attempts: AttemptRecord[]): AttemptRecord[] | undefined {
  if (attempts.length === 0) return undefined;
  if (attempts.length === 1 && attempts[0]!.outcome === 'ran') return undefined;
  return attempts;
}

interface KillInfo {
  reason: 'timeout' | 'no-progress' | 'manual-kill';
  diagnosis: string;
}

export function failureText(events: WorkerEvent[]): string {
  const syntheticTexts = new Set(events.filter((e) => e.synthetic && e.text).map((e) => e.text as string));
  const joined = events
    .filter((e) => !e.synthetic)
    .filter((e) => !(e.kind === 'result' && e.resultText !== undefined && syntheticTexts.has(e.resultText)))
    .map((e) => e.raw)
    .join('\n');
  return joined;
}

function errorSignalText(events: WorkerEvent[]): string {
  return events
    .filter((e) => e.kind === 'error')
    .map((e) => e.raw)
    .join('\n');
}

function genericErrorSignal(text: string): FailureVerdict {
  const evidence =
    text
      .split(/\r?\n/)
      .find((l) => l.trim().length > 0)
      ?.trim() ?? 'runtime error event';
  return {
    class: 'server',
    errType: 'server',
    transient: true,
    reason: 'worker emitted a structured runtime error event',
    evidence,
  };
}

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => {
    getRuntimePorts().clock.setTimeout(r, ms);
  });

interface AttemptOutcome {
  incrementalPatch?: string;
  incrementalDiffStat?: string;
  ran: boolean;
  status: TerminalStatus;
  stopReason: string;
  errors: ErrorEntry[];
  externalLinks: string[];
  verification: VerificationResult;
  summary: string;
  messages: string[];
  wallClockMs: number;
  tokens?: TokenUsage;
  iterations?: number;
  diffStat: string;
  filesTouched: string[];
  patch: string;
  worktree: string;
  pristine: string;
  noGit: boolean;
  dirty: boolean;
  shouldFallback: boolean;
}

function useGitIsolation(cwd: string): boolean {
  try {
    assertGitRepo(cwd);
    currentCommit(cwd);
    return true;
  } catch {
    return false;
  }
}

export function reclaimAttemptWorkspace(outcome: AttemptOutcome, reqCwd: string, keepWorktree = false): string | null {
  try {
    if (outcome.dirty && outcome.worktree) removeDirtySnapshot(outcome.worktree);
    else if (outcome.noGit && outcome.worktree) removeWorkspace(outcome.pristine, outcome.worktree);
    else if (outcome.worktree && !keepWorktree) removeWorktree(reqCwd, outcome.worktree);
    return null;
  } catch (e) {
    return 'workspace cleanup failed — left on disk: ' + String(e instanceof Error ? e.message : e);
  }
}

function cleanupAttempt(reqCwd: string, outcome: AttemptOutcome): void {
  reclaimAttemptWorkspace(outcome, reqCwd);
}

function validateRunRequest(req: ExecuteRequest): boolean {
  if (req.includeUntracked && !req.dirty) throw new ConfigError('--include-untracked requires --dirty');
  if (req.dirty) {
    try {
      assertGitRepo(req.cwd);
    } catch {
      throw new ConfigError('--dirty requires a git repository');
    }
  }
  return req.dirty === true || useGitIsolation(req.cwd);
}

function buildMetaRequest(req: ExecuteRequest, budget: BudgetSpec): RunMeta['request'] {
  const request: RunMeta['request'] = {
    workerId: req.workerId,
    tier: req.tier,
    cwd: req.cwd,
    policy: req.policy,
    budget,
  };
  if (req.dirty) request.dirty = true;
  if (req.includeUntracked) request.includeUntracked = true;
  if (req.deps !== undefined) request.deps = req.deps;
  if (req.toolsOverride !== undefined) request.tools = req.toolsOverride;
  return request;
}

function buildInitialRunMeta(
  id: string,
  startedAt: number,
  req: ExecuteRequest,
  cfg: DelegatorConfig,
  plan: RunPlan,
  continuation?: RunContinuation,
): RunMeta {
  const first = plan.candidates[0];
  const firstWorker = first?.worker;
  const budget = firstWorker
    ? mergeBudget(cfg, plan.tierCfg, firstWorker, req.budgetOverride)
    : { ...cfg.defaults.budget, ...req.budgetOverride };
  const base: RunMeta = {
    id,
    createdAt: new Date(startedAt).toISOString(),
    state: 'preparing',
    request: buildMetaRequest(req, budget),
    workerId: first?.workerId ?? req.workerId ?? '?',
    providerId: first?.providerId ?? '',
    model: firstWorker?.model,
    runtime: firstWorker?.runtime ?? 'claude',
    worktree: '',
    baseCommit: '',
  };
  if (!continuation) return base;
  return {
    ...base,
    parentRunId: continuation.info.parentRunId,
    rootRunId: continuation.root.id,
    parentTree: continuation.parentTree,
    session: continuation.session,
  };
}

function rejectAndCloseRun(
  id: string,
  meta: RunMeta,
  summary: string,
  stopReason: string,
  errors: ErrorEntry[],
  wallClockMs: number,
  attempts?: AttemptRecord[],
): Envelope {
  const env = finalize(id, 'rejected', meta.workerId, meta.model, meta.runtime, {
    summary,
    stopReason,
    errors,
    verification: SKIPPED,
    wallClockMs,
    ...(attempts ? { attempts } : {}),
  });
  store.updateMeta(id, { state: 'done', endedAt: new Date().toISOString() });
  return env;
}

function applyEffortSelection(
  resolved: ResolvedWorker,
  req: ExecuteRequest,
): { ok: true } | { ok: false; reason: string } {
  const declaredLevels = resolved.worker.reasoningEffortLevels ?? [];
  if (req.effortOverride !== undefined) {
    if (declaredLevels.length > 0 && !declaredLevels.includes(req.effortOverride)) {
      return {
        ok: false,
        reason:
          `--effort "${req.effortOverride}" is not a level of ${resolved.workerId}; ` +
          `choose one of: ${declaredLevels.join(', ')}`,
      };
    }
    resolved.worker = { ...resolved.worker, reasoningEffort: req.effortOverride };
    return { ok: true };
  }
  if (req.effortIntent === 'highest' && declaredLevels.length > 0) {
    resolved.worker = { ...resolved.worker, reasoningEffort: declaredLevels[declaredLevels.length - 1] };
  }
  return { ok: true };
}

function prepareCandidateRuntime(
  id: string,
  resolved: ResolvedWorker,
  runtimeRegistry: Record<string, AnyRuntime>,
  req: ExecuteRequest,
  plan: RunPlan,
  attempts: AttemptRecord[],
): AnyRuntime | null {
  const effort = applyEffortSelection(resolved, req);
  if (!effort.ok) {
    attempts.push({ workerId: resolved.workerId, outcome: 'skipped', reason: effort.reason });
    return null;
  }
  const runtimeId = normalizeRuntimeId(resolved.worker.runtime);
  const runtime = runtimeRegistry[runtimeId];
  if (!runtime) {
    attempts.push({
      workerId: resolved.workerId,
      outcome: 'skipped',
      reason: `unknown runtime: ${resolved.worker.runtime}`,
    });
    return null;
  }
  const pre = isInProcess(runtime) ? null : (runtime.preflight?.() ?? null);
  if (pre) {
    attempts.push({ workerId: resolved.workerId, outcome: 'skipped', reason: pre.reason });
    store.appendEvent(id, {
      ts: getRuntimePorts().clock.now(),
      stream: 'system',
      kind: 'output',
      raw: `skipped ${resolved.workerId}: ${pre.reason}`,
    });
    return null;
  }
  store.updateMeta(id, {
    workerId: resolved.workerId,
    providerId: resolved.providerId,
    model: resolved.worker.model,
    runtime: runtimeId,
    reasoningEffort: resolved.worker.reasoningEffort,
    session: undefined,
  });
  if (attempts.length > 0) {
    const routeLabel = plan.tierName !== undefined ? `tier "${plan.tierName}"` : 'model fallback';
    store.appendEvent(id, {
      ts: getRuntimePorts().clock.now(),
      stream: 'system',
      kind: 'output',
      raw: `fallback: ${routeLabel} advancing to ${resolved.workerId} (${attempts.length} prior attempt(s))`,
    });
  }
  return runtime;
}

function recordFailoverAttempt(
  id: string,
  resolved: ResolvedWorker,
  outcome: AttemptOutcome,
  plan: RunPlan,
  req: ExecuteRequest,
  attempts: AttemptRecord[],
): void {
  const errType = firstErrType(outcome.errors);
  attempts.push({
    workerId: resolved.workerId,
    model: resolved.worker.model,
    outcome: 'failed-over',
    status: outcome.status,
    ...(errType ? { errType } : {}),
    reason: outcome.stopReason,
  });
  const source = plan.tierName !== undefined ? 'tier.fallback' : 'model fallback';
  store.appendEvent(id, {
    ts: getRuntimePorts().clock.now(),
    stream: 'system',
    kind: 'output',
    raw: `worker ${resolved.workerId} failed (${outcome.stopReason}); falling over (${source}: auto)`,
  });
  cleanupAttempt(req.cwd, outcome);
}

async function runCandidateLoop(
  id: string,
  plan: RunPlan,
  runtimeRegistry: Record<string, AnyRuntime>,
  req: ExecuteRequest,
  cfg: DelegatorConfig,
  startedAt: number,
  attempts: AttemptRecord[],
  continuation?: RunContinuation,
): Promise<Envelope | null> {
  for (let i = 0; i < plan.candidates.length; i++) {
    const cand = plan.candidates[i]!;
    if (!cand.available) {
      attempts.push({
        workerId: cand.workerId,
        outcome: 'skipped',
        ...(cand.skipReason ? { reason: cand.skipReason } : {}),
      });
      continue;
    }
    assertWorkerEnabled(cand.workerId, cand.worker!, cand.providerId!, cand.provider!);
    const resolved = continuation?.resolved ?? (await resolveCandidate(cand, cfg));
    const runtime = prepareCandidateRuntime(id, resolved, runtimeRegistry, req, plan, attempts);
    if (!runtime) continue;
    const budget = mergeBudget(cfg, plan.tierCfg, resolved.worker, req.budgetOverride);
    const outcome = await runWorkerAttempt(id, resolved, runtime, budget, plan.tierCfg, req, cfg, continuation);
    const moreAvailableAhead = plan.candidates.slice(i + 1).some((c) => c.available);
    if (outcome.ran && outcome.shouldFallback && plan.fallback === 'auto' && moreAvailableAhead) {
      recordFailoverAttempt(id, resolved, outcome, plan, req, attempts);
      continue;
    }
    const errType = firstErrType(outcome.errors);
    attempts.push({
      workerId: resolved.workerId,
      model: resolved.worker.model,
      outcome: 'ran',
      status: outcome.status,
      ...(errType ? { errType } : {}),
    });
    const env = finalizeAttempt(id, resolved, outcome, budget, req, cfg, startedAt, attempts, continuation?.info);
    store.updateMeta(id, { state: 'done', endedAt: new Date().toISOString() });
    return env;
  }
  return null;
}

function handleExecuteRunError(
  id: string,
  baseMeta: RunMeta,
  err: unknown,
  req: ExecuteRequest,
  startedAt: number,
  attempts: AttemptRecord[],
): Envelope {
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
  if (req.dirty) {
    try {
      const worktree = store.readMeta(id).worktree;
      if (worktree) removeDirtySnapshot(worktree);
    } catch {}
  }
  const env = rejectAndCloseRun(
    id,
    baseMeta,
    `worker "${baseMeta.workerId}" run failed before completion`,
    `run failed before producing an envelope: ${err instanceof Error ? err.message : String(err)}`,
    [{ type: 'internal', message: 'run failed before producing an envelope', detail }],
    getRuntimePorts().clock.now() - startedAt,
    attemptsForEnvelope(attempts),
  );
  if (err instanceof ConfigError) throw err;
  return env;
}

function buildNoCandidateRejection(
  id: string,
  baseMeta: RunMeta,
  req: ExecuteRequest,
  attempts: AttemptRecord[],
  startedAt: number,
): Envelope {
  const detail = attempts.map((a) => `${a.workerId}: ${a.reason ?? a.outcome}`).join('; ');
  return rejectAndCloseRun(
    id,
    baseMeta,
    req.tier ? `no available worker in tier "${req.tier}"` : `worker "${baseMeta.workerId}" is not available`,
    `all candidates were skipped or unavailable (${detail || 'none'})`,
    [{ type: 'internal', message: 'no available worker', ...(detail ? { detail } : {}) }],
    getRuntimePorts().clock.now() - startedAt,
    attemptsForEnvelope(attempts),
  );
}

async function acquireRootChainLockIfNeeded(
  id: string,
  baseMeta: RunMeta,
  needsRootLock: boolean,
  startedAt: number,
): Promise<{ ok: true; slot: SlotHandle | null } | { ok: false; envelope: Envelope }> {
  if (!needsRootLock) return { ok: true, slot: null };
  const slot = await acquireSlot(store.chainLockScope(store.currentProjectKey(), id), {
    limit: 1,
    runId: id,
    queueTimeoutMs: 0,
    pollMs: 0,
  });
  if (slot) return { ok: true, slot };
  return {
    ok: false,
    envelope: rejectAndCloseRun(
      id,
      baseMeta,
      `could not acquire chain lock for run ${id}`,
      `could not acquire chain lock for run ${id}`,
      [{ type: 'internal', message: `chain lock unavailable for run ${id}` }],
      getRuntimePorts().clock.now() - startedAt,
    ),
  };
}

export async function executeRun(
  req: ExecuteRequest,
  cfg: DelegatorConfig,
  runtimes?: Record<string, AnyRuntime>,
  continuation?: RunContinuation,
): Promise<Envelope> {
  const runtimeRegistry = runtimes ?? buildRuntimeRegistry(cfg);
  const gitIsolation = validateRunRequest(req);
  store.setRunsProject(req.cwd);
  if (gitIsolation && !req.dirty) initProject(req.cwd);
  const plan: RunPlan = continuation
    ? { candidates: [{ ...continuation.resolved, available: true }], fallback: 'report' }
    : resolveRunPlan(cfg, { workerId: req.workerId, tier: req.tier });
  const startedAt = getRuntimePorts().clock.now();
  const baseMeta = store.createRun(
    buildInitialRunMeta(store.newRunId(), startedAt, req, cfg, plan, continuation),
    req.brief,
  );
  const id = baseMeta.id;
  if (!briefIsValid(req.brief)) {
    return rejectAndCloseRun(
      id,
      baseMeta,
      'brief rejected before spawn',
      'brief is empty — pass a real task description (-f <file> or -m "<text>")',
      [{ type: 'brief-invalid', message: 'brief is empty' }],
      0,
    );
  }
  if (continuation) {
    store.appendEvent(id, {
      ts: getRuntimePorts().clock.now(),
      stream: 'system',
      kind: 'output',
      raw:
        `continue: parent ${continuation.info.parentRunId} ` +
        `session ${continuation.session.id} age ${continuation.info.sessionAgeMs}ms`,
    });
  }
  const lockRes = await acquireRootChainLockIfNeeded(
    id,
    baseMeta,
    !continuation && !req.dirty && gitIsolation,
    startedAt,
  );
  if (!lockRes.ok) return lockRes.envelope;
  const attempts: AttemptRecord[] = [];
  let finishedNormally = false;
  try {
    const env = await runCandidateLoop(id, plan, runtimeRegistry, req, cfg, startedAt, attempts, continuation);
    if (env) {
      finishedNormally = true;
      return env;
    }
    return buildNoCandidateRejection(id, baseMeta, req, attempts, startedAt);
  } catch (err) {
    return handleExecuteRunError(id, baseMeta, err, req, startedAt, attempts);
  } finally {
    lockRes.slot?.release();
    if (finishedNormally && !req.skipPrune) {
      store.pruneRuns(cfg.defaults.keepRuns);
      store.autoGcIfDue(cfg);
    }
  }
}

async function runInProcessAttempt(
  id: string,
  resolved: ResolvedWorker,
  runtime: InProcessRuntime,
  budget: BudgetSpec,
  tier: TierConfig | undefined,
  req: ExecuteRequest,
  cfg: DelegatorConfig,
  attemptStart: number,
): Promise<AttemptOutcome> {
  const ctx: RuntimeContext = {
    brief: req.brief,
    worktree: '',
    resolved,
    tier,
    budget,
    ...(req.toolsOverride !== undefined ? { toolsOverride: req.toolsOverride } : {}),
    ...(cfg.defaults.tools !== undefined ? { defaultsTools: cfg.defaults.tools } : {}),
  };

  store.updateMeta(id, { state: 'running' });
  store.appendEvent(id, {
    ts: getRuntimePorts().clock.now(),
    stream: 'system',
    kind: 'output',
    raw: `budgets: wallClock ${Math.round(budget.wallClockMs / 1000)}s (api-oneshot: one HTTP call, no agent loop)`,
  });

  const result = await runtime.execute(ctx, { timeoutMs: budget.wallClockMs });

  store.appendEvent(id, {
    ts: getRuntimePorts().clock.now(),
    stream: 'stdout',
    kind: 'result',
    raw: result.summary,
    ...(result.tokens ? { tokens: result.tokens } : {}),
  });

  recordAttemptAccounting(id, () => {
    if (result.status === 'completed') {
      recordWorkerOutcome(resolved.workerId, { kind: 'success' }, cfg);
    } else if (result.failure) {
      recordWorkerOutcome(
        resolved.workerId,
        {
          kind: 'provider-failure',
          class: result.failure.class,
          ...(result.failure.retryAfterMs !== undefined ? { retryAfterMs: result.failure.retryAfterMs } : {}),
          ...(result.failure.evidence ? { evidence: result.failure.evidence } : {}),
        },
        cfg,
      );
      if ((result.failure.class === 'rate-limit' || result.failure.class === 'auth') && resolved.apiKey) {
        const pool = loadSecretPools()[resolved.providerId];
        if (pool && pool.length > 1) {
          const raMs = result.failure.retryAfterMs;
          const until = getRuntimePorts().clock.now() + (raMs && raMs > 0 ? raMs : cfg.defaults.keyCooldownMs);
          parkKey(resolved.providerId, resolved.apiKey, until, result.failure.class);
        }
      }
    } else {
      recordWorkerOutcome(resolved.workerId, { kind: 'ignore' }, cfg);
    }
  });

  const errors: ErrorEntry[] = [];
  if (result.status === 'failed') {
    errors.push({
      type: result.errType,
      message: result.failure ? result.failure.reason : result.summary,
      ...(result.failure?.evidence ? { detail: result.failure.evidence } : {}),
    });
  }

  return {
    ran: true,
    status: result.status === 'completed' ? 'completed' : 'failed',
    stopReason: result.stopReason,
    errors,
    externalLinks: [],
    verification: SKIPPED,
    summary: result.summary,
    messages: result.status === 'completed' ? [result.summary] : [],
    wallClockMs: getRuntimePorts().clock.now() - attemptStart,
    ...(result.tokens ? { tokens: result.tokens } : {}),
    iterations: 1,
    diffStat: '',
    filesTouched: [],
    patch: '',
    worktree: '',
    pristine: '',
    noGit: false,
    dirty: false,
    shouldFallback: result.failure !== null,
  };
}

function recordAttemptAccounting(id: string, update: () => void): void {
  try {
    update();
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    const warning = `warning: worker accounting update failed: ${errMsg}`;
    try {
      store.appendEvent(id, { ts: getRuntimePorts().clock.now(), stream: 'system', kind: 'output', raw: warning });
    } catch {
      console.error(warning);
    }
  }
}

function makeAttemptRejection(
  attemptStart: number,
  dirty: boolean,
  externalLinks: string[],
  status: TerminalStatus,
  stopReason: string,
  errs: ErrorEntry[],
  worktree: string,
  pristine = '',
  noGit = false,
): AttemptOutcome {
  return {
    ran: false,
    status,
    stopReason,
    errors: errs,
    externalLinks,
    verification: SKIPPED,
    summary: stopReason,
    messages: [],
    wallClockMs: getRuntimePorts().clock.now() - attemptStart,
    diffStat: '',
    filesTouched: [],
    patch: '',
    worktree,
    pristine,
    noGit,
    dirty,
    shouldFallback: false,
  };
}

async function acquireAttemptSlots(
  id: string,
  resolved: ResolvedWorker,
  cfg: DelegatorConfig,
  attemptStart: number,
  dirty: boolean,
): Promise<
  { ok: true; providerSlot: SlotHandle; modelSlot: SlotHandle | null } | { ok: false; outcome: AttemptOutcome }
> {
  const scope = resolved.provider.concurrencyGroup ?? resolved.providerId;
  const limit = resolved.provider.maxConcurrent ?? 0;
  const modelId = resolved.worker.model ?? resolved.workerId;
  const modelLimit = resolved.worker.limits?.concurrent ?? 0;
  const modelScope = `${resolved.providerId}/${modelId}`;
  if (limit > 0 || modelLimit > 0) store.updateMeta(id, { state: 'queued' });
  const providerSlot = await acquireSlot(scope, {
    limit,
    runId: id,
    queueTimeoutMs: cfg.defaults.queueTimeoutSeconds * 1000,
    pollMs: cfg.defaults.queuePollSeconds * 1000,
    onWait: (ms) => {
      store.appendEvent(id, {
        ts: getRuntimePorts().clock.now(),
        stream: 'system',
        kind: 'output',
        raw: `queued: scope "${scope}" at capacity (${limit}); waiting for a free slot (${Math.round(ms / 1000)}s)`,
      });
    },
  });
  if (!providerSlot) {
    return {
      ok: false,
      outcome: makeAttemptRejection(
        attemptStart,
        dirty,
        [],
        'rejected',
        `queue timeout: scope "${scope}" stayed full for ${cfg.defaults.queueTimeoutSeconds}s`,
        [{ type: 'internal', message: `concurrency queue timeout (scope ${scope}, limit ${limit})` }],
        '',
      ),
    };
  }
  if (modelLimit <= 0) return { ok: true, providerSlot, modelSlot: null };
  const modelSlot = await acquireSlot(modelScope, {
    limit: modelLimit,
    runId: id,
    queueTimeoutMs: cfg.defaults.queueTimeoutSeconds * 1000,
    pollMs: cfg.defaults.queuePollSeconds * 1000,
    onWait: (ms) => {
      store.appendEvent(id, {
        ts: getRuntimePorts().clock.now(),
        stream: 'system',
        kind: 'output',
        raw:
          `queued: model "${modelScope}" at capacity (${modelLimit}); ` +
          `waiting for a free slot (${Math.round(ms / 1000)}s)`,
      });
    },
  });
  if (!modelSlot) {
    providerSlot.release();
    return {
      ok: false,
      outcome: makeAttemptRejection(
        attemptStart,
        dirty,
        [],
        'rejected',
        `queue timeout: model "${modelScope}" stayed full for ${cfg.defaults.queueTimeoutSeconds}s`,
        [{ type: 'internal', message: `concurrency queue timeout (model ${modelScope}, limit ${modelLimit})` }],
        '',
      ),
    };
  }
  return { ok: true, providerSlot, modelSlot };
}

interface PreparedWorkspace {
  worktree: string;
  pristine: string;
  noGit: boolean;
  dirty: boolean;
  externalLinks: string[];
}

async function provisionAttemptDeps(
  id: string,
  req: ExecuteRequest,
  cfg: DelegatorConfig,
  wtDir: string,
  attemptStart: number,
  dirty: boolean,
): Promise<{ ok: true; externalLinks: string[] } | { ok: false; outcome: AttemptOutcome }> {
  const depsMode = req.deps ?? cfg.defaults.deps?.mode ?? 'copy';
  const copyConcurrency = cfg.defaults.deps?.copyConcurrency ?? 16;
  try {
    const depResult = await provisionNodeModules({
      repo: req.cwd,
      worktree: wtDir,
      mode: depsMode,
      copyConcurrency,
    });
    if (depResult.kind === 'skipped') {
      store.appendEvent(id, {
        ts: getRuntimePorts().clock.now(),
        stream: 'system',
        kind: 'output',
        raw: 'dependencies skipped (deps.mode=none / --no-deps)',
      });
      return { ok: true, externalLinks: [] };
    }
    const externalLinks = depResult.kind === 'copied' ? [...depResult.externalLinks] : [];
    for (const entry of externalLinks) {
      store.appendEvent(id, {
        ts: getRuntimePorts().clock.now(),
        stream: 'system',
        kind: 'output',
        raw: 'dependency link points outside the repository: ' + entry,
      });
    }
    return { ok: true, externalLinks };
  } catch (e) {
    try {
      removeWorktree(req.cwd, wtDir);
    } catch {}
    return {
      ok: false,
      outcome: makeAttemptRejection(
        attemptStart,
        dirty,
        [],
        'rejected',
        'dependency copy failed: ' + String(e instanceof Error ? e.message : e),
        [{ type: 'internal', message: 'dependency copy failed', detail: String(e) }],
        '',
      ),
    };
  }
}

function allocateWorkspaceDir(
  id: string,
  req: ExecuteRequest,
  dirty: boolean,
  gitIsolation: boolean,
  continuation?: RunContinuation,
): { dir: string; baseCommit: string } {
  if (continuation) return { dir: continuation.root.worktree, baseCommit: continuation.root.baseCommit };
  if (dirty) return createDirtySnapshot(req.cwd, id, { includeUntracked: req.includeUntracked === true });
  if (gitIsolation) return createWorktree(req.cwd, id);
  return createWorkspace(req.cwd, id);
}

function initialCheckoutState(id: string, worktree: string, cfg: DelegatorConfig): CheckoutState {
  return {
    kind: 'present',
    protocolVersion: 2,
    rootRunId: id,
    worktree,
    lastUsedAt: new Date().toISOString(),
    sizeBytes: null,
    retention: cfg.defaults.worktreeRetention,
    continueTtlMs: cfg.defaults.continue?.keepWorktreeMs ?? 3_600_000,
  };
}

async function prepareAttemptWorkspace(
  id: string,
  req: ExecuteRequest,
  cfg: DelegatorConfig,
  attemptStart: number,
  continuation?: RunContinuation,
): Promise<{ ok: true; ws: PreparedWorkspace } | { ok: false; outcome: AttemptOutcome }> {
  const dirty = req.dirty === true;
  const gitIsolation = dirty || useGitIsolation(req.cwd);
  let externalLinks: string[] = [];
  try {
    const wt = allocateWorkspaceDir(id, req, dirty, gitIsolation, continuation);
    if (gitIsolation && !dirty && !continuation) {
      const depRes = await provisionAttemptDeps(id, req, cfg, wt.dir, attemptStart, dirty);
      if (!depRes.ok) return depRes;
      externalLinks = depRes.externalLinks;
    }
    const noGit = !gitIsolation;
    const pristine = noGit ? pristineDir(req.cwd, id) : '';
    const checkout = gitIsolation && !dirty && !continuation ? initialCheckoutState(id, wt.dir, cfg) : undefined;
    store.updateMeta(id, { worktree: wt.dir, baseCommit: wt.baseCommit, ...(checkout ? { checkout } : {}) });
    return { ok: true, ws: { worktree: wt.dir, pristine, noGit, dirty, externalLinks } };
  } catch (e) {
    const msg = dirty
      ? 'createDirtySnapshot failed'
      : gitIsolation
        ? 'createWorktree failed'
        : 'createWorkspace failed';
    return {
      ok: false,
      outcome: makeAttemptRejection(
        attemptStart,
        dirty,
        externalLinks,
        'rejected',
        String(e instanceof Error ? e.message : e),
        [{ type: 'internal', message: msg, detail: String(e) }],
        '',
      ),
    };
  }
}

type SpawnOk = {
  ok: true;
  exitCode: number | null;
  events: WorkerEvent[];
  stdoutBuf: string;
  iterations: number;
  killInfo: KillInfo | null;
  lingered: boolean;
};
type SpawnErr = { ok: false; msg: string; isEnoent: boolean };

interface StreamState {
  events: WorkerEvent[];
  stdoutBuf: string;
  lastEventTs: number;
  iterations: number;
  killInfo: KillInfo | null;
  killing: Promise<unknown> | null;
  lingerTimer: NodeJS.Timeout | undefined;
  lingered: boolean;
  session: RuntimeContext['session'] | { id: string; source: 'preassigned' | 'parsed'; configDir?: string } | undefined;
  unexpectedSessionId: string | undefined;
}

function updateStreamSession(
  id: string,
  runtime: WorkerRuntimeAdapter,
  spec: ReturnType<WorkerRuntimeAdapter['buildSpawn']>,
  ev: WorkerEvent,
  state: StreamState,
  continuation?: RunContinuation,
): void {
  const sessionId = runtime.sessionId?.([ev]);
  if (!sessionId) return;
  if (continuation && runtime.id === 'opencode' && sessionId !== continuation.session.id) {
    state.unexpectedSessionId = sessionId;
    return;
  }
  if (state.session?.id !== sessionId) {
    const configDir = spec.env.CLAUDE_CONFIG_DIR;
    state.session = { id: sessionId, source: 'parsed', ...(configDir ? { configDir } : {}) };
    store.updateMeta(id, { session: state.session });
  }
}

function appendMergedStreamEvent(events: WorkerEvent[], ev: WorkerEvent): void {
  const prev = events[events.length - 1];
  const mergeable =
    ev.delta === true &&
    prev?.delta === true &&
    prev.stream === ev.stream &&
    prev.kind === ev.kind &&
    (prev.text?.length ?? 0) < MERGED_DELTA_CAP;
  if (mergeable && prev) {
    prev.text = (prev.text ?? '') + (ev.text ?? '');
    prev.ts = ev.ts;
  } else {
    events.push(ev);
  }
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
    timer.unref();
  }
}

function scheduleLingerTimer(id: string, state: StreamState, getPid: () => number): void {
  const ports = getRuntimePorts();
  const graceMs = ports.turnDoneGraceMs;
  const timer = ports.clock.setTimeout(() => {
    if (state.killInfo || state.killing) return;
    state.lingered = true;
    store.appendEvent(id, {
      ts: ports.clock.now(),
      stream: 'system',
      kind: 'output',
      raw: `worker still running ${graceMs / 1000}s after its final turn; stopping it`,
    });
    state.killing = killTree(getPid());
  }, graceMs);
  state.lingerTimer = timer;
  unrefTimer(timer);
}

function handleStreamEvent(
  id: string,
  runtime: WorkerRuntimeAdapter,
  spec: ReturnType<WorkerRuntimeAdapter['buildSpawn']>,
  line: string,
  stream: 'stdout' | 'stderr',
  state: StreamState,
  getPid: () => number,
  continuation?: RunContinuation,
): void {
  const ev = runtime.parseLine(line, stream);
  updateStreamSession(id, runtime, spec, ev, state, continuation);
  ev.ts = getRuntimePorts().clock.now();
  state.lastEventTs = ev.ts;
  if (ev.kind === 'turn') state.iterations += 1;
  appendMergedStreamEvent(state.events, ev);
  store.appendEvent(id, ev);
  if (stream === 'stdout' && ev.kind !== 'noise') state.stdoutBuf += line + '\n';
  if (!state.lingerTimer && runtime.endsRun?.(ev)) scheduleLingerTimer(id, state, getPid);
}

function clearLingerTimer(timer: ReturnType<typeof setTimeout> | undefined): void {
  if (timer !== undefined) getRuntimePorts().clock.clearTimeout(timer);
}

async function runSingleSpawn(
  id: string,
  runtime: WorkerRuntimeAdapter,
  spec: ReturnType<WorkerRuntimeAdapter['buildSpawn']>,
  resolved: ResolvedWorker,
  budget: BudgetSpec,
  cfg: DelegatorConfig,
  ws: PreparedWorkspace,
  sessionRef: { current: RunMeta['session']; unexpectedSessionId?: string },
  continuation?: RunContinuation,
): Promise<SpawnOk | SpawnErr> {
  const state: StreamState = {
    events: [],
    stdoutBuf: '',
    lastEventTs: getRuntimePorts().clock.now(),
    iterations: 0,
    killInfo: null,
    killing: null,
    lingerTimer: undefined,
    lingered: false,
    session: sessionRef.current,
    unexpectedSessionId: sessionRef.unexpectedSessionId,
  };
  store.appendEvent(id, {
    ts: getRuntimePorts().clock.now(),
    stream: 'system',
    kind: 'output',
    raw: describeSpawn(spec, resolved.apiKey),
  });
  let proc: SpawnedProc;
  try {
    proc = spawnStreaming(spec, (line, stream) =>
      handleStreamEvent(id, runtime, spec, line, stream, state, () => proc.pid, continuation),
    );
  } catch (e) {
    const msg = String(e instanceof Error ? e.message : e);
    return { ok: false, msg, isEnoent: msg.includes('ENOENT') };
  }
  try {
    store.updateMeta(id, { state: 'running', pid: proc.pid });
    if (proc.pid) startGuardian(process.pid, proc.pid, path.dirname(store.eventsPath(id)));
  } catch (error) {
    await killTree(proc.pid);
    throw error;
  }
  const checkpointer = new Checkpointer({
    checkpointMs: cfg.defaults.checkpointSeconds * 1000,
    stallMs: cfg.defaults.stallSeconds * 1000,
    silenceKillMs: cfg.defaults.silenceKillSeconds * 1000,
    budget,
    getDiffHash: () => (ws.dirty ? '' : ws.noGit ? workspaceDiffHash(ws.pristine, ws.worktree) : diffHash(ws.worktree)),
    getLastEventTs: () => state.lastEventTs,
    onKill: (reason, diagnosis) => {
      if (state.killInfo === null) state.killInfo = { reason, diagnosis };
      state.killing = killTree(proc.pid);
    },
  });
  checkpointer.start();
  const stopSignals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'];
  const onStop = (signal: NodeJS.Signals): void => {
    if (!state.killInfo) state.killInfo = { reason: 'manual-kill', diagnosis: `delegator was stopped (${signal})` };
    state.killing = killTree(proc.pid);
  };
  for (const signal of stopSignals) process.on(signal, onStop);
  try {
    const res = await proc.wait();
    checkpointer.stop();
    if (state.killing) await state.killing;
    if (!state.killInfo && store.killRequested(id)) {
      state.killInfo = { reason: 'manual-kill', diagnosis: 'killed manually (dlg kill)' };
    }
    sessionRef.current = state.session;
    sessionRef.unexpectedSessionId = state.unexpectedSessionId;
    const exitCode = state.lingered && !state.killInfo ? 0 : res.exitCode;
    return {
      ok: true,
      exitCode,
      events: state.events,
      stdoutBuf: state.stdoutBuf,
      iterations: state.iterations,
      killInfo: state.killInfo,
      lingered: state.lingered && !state.killInfo,
    };
  } catch (e) {
    checkpointer.stop();
    const msg = String(e instanceof Error ? e.message : e);
    return { ok: false, msg, isEnoent: msg.includes('ENOENT') };
  } finally {
    clearLingerTimer(state.lingerTimer);
    for (const signal of stopSignals) process.off(signal, onStop);
  }
}

interface PatchExtractionResult {
  patch: string;
  diffStat: string;
  filesTouched: string[];
  incrementalPatch: string;
  incrementalDiffStat: string;
  extractFailed: boolean;
}

function extractAttemptPatch(
  ws: PreparedWorkspace,
  errors: ErrorEntry[],
  continuation?: RunContinuation,
): PatchExtractionResult {
  if (ws.dirty) {
    return {
      patch: '',
      diffStat: '',
      filesTouched: [],
      incrementalPatch: '',
      incrementalDiffStat: '',
      extractFailed: false,
    };
  }
  try {
    const p = ws.noGit ? extractWorkspacePatch(ws.pristine, ws.worktree) : extractPatch(ws.worktree);
    let incrementalPatch = '';
    let incrementalDiffStat = '';
    if (continuation) {
      const incremental = extractPatch(ws.worktree, continuation.parentTree);
      incrementalPatch = incremental.patch;
      incrementalDiffStat = incremental.diffStat;
    }
    return {
      patch: p.patch,
      diffStat: p.diffStat,
      filesTouched: p.filesTouched,
      incrementalPatch,
      incrementalDiffStat,
      extractFailed: false,
    };
  } catch (e) {
    errors.push({ type: 'internal', message: 'patch extraction failed', detail: String(e) });
    return {
      patch: '',
      diffStat: '',
      filesTouched: [],
      incrementalPatch: '',
      incrementalDiffStat: '',
      extractFailed: true,
    };
  }
}

function isSessionNotFound(
  runtime: WorkerRuntimeAdapter,
  spawned: SpawnOk,
  unexpectedSessionId: string | undefined,
  continuation?: RunContinuation,
): boolean {
  if (unexpectedSessionId) return true;
  const pattern = runtime.session?.notFoundPattern;
  if (!continuation || !pattern) return false;
  const triggered = spawned.exitCode !== 0 || Boolean(errorSignalText(spawned.events));
  return triggered && new RegExp(pattern, 'i').test(failureText(spawned.events));
}

function classifyAttemptFailure(
  runtime: WorkerRuntimeAdapter,
  spawned: SpawnOk,
  unexpectedSessionId: string | undefined,
  continuation?: RunContinuation,
): {
  providerFailure: FailureVerdict | null;
  exitVerdict: ReturnType<NonNullable<WorkerRuntimeAdapter['classifyExit']>>;
  sessionNotFound: boolean;
} {
  let providerFailure: FailureVerdict | null = null;
  let exitVerdict: ReturnType<NonNullable<WorkerRuntimeAdapter['classifyExit']>> = null;
  if (!spawned.killInfo) {
    if (spawned.exitCode !== 0) {
      exitVerdict = runtime.classifyExit?.(spawned.exitCode, spawned.events) ?? null;
      if (!exitVerdict) providerFailure = classifyFailure(failureText(spawned.events));
    }
    if (!exitVerdict && !providerFailure) {
      const errorText = errorSignalText(spawned.events);
      if (errorText) providerFailure = classifyFailure(errorText) ?? genericErrorSignal(errorText);
    }
  }
  const sessionNotFound = isSessionNotFound(runtime, spawned, unexpectedSessionId, continuation);
  if (sessionNotFound) providerFailure = null;
  return { providerFailure, exitVerdict, sessionNotFound };
}

interface SpawnLoopResult {
  spawned: SpawnOk;
  extracted: PatchExtractionResult;
  providerFailure: FailureVerdict | null;
  exitVerdict: ReturnType<NonNullable<WorkerRuntimeAdapter['classifyExit']>>;
  sessionNotFound: boolean;
  unexpectedSessionId: string | undefined;
  retries: number;
  errors: ErrorEntry[];
}

async function executeSpawnLoop(
  id: string,
  runtime: WorkerRuntimeAdapter,
  spec: ReturnType<WorkerRuntimeAdapter['buildSpawn']>,
  resolved: ResolvedWorker,
  budget: BudgetSpec,
  cfg: DelegatorConfig,
  ws: PreparedWorkspace,
  attemptStart: number,
  continuation?: RunContinuation,
): Promise<{ ok: true; data: SpawnLoopResult } | { ok: false; outcome: AttemptOutcome }> {
  const errors: ErrorEntry[] = [];
  const sessionRef: { current: RunMeta['session']; unexpectedSessionId?: string } = { current: spec.session };
  let retries = 0;
  for (;;) {
    const spawned = await runSingleSpawn(id, runtime, spec, resolved, budget, cfg, ws, sessionRef, continuation);
    if (!spawned.ok) {
      return {
        ok: false,
        outcome: makeAttemptRejection(
          attemptStart,
          ws.dirty,
          ws.externalLinks,
          'rejected',
          spawned.msg,
          [{ type: spawned.isEnoent ? 'cli-missing' : 'internal', message: spawned.msg }],
          ws.worktree,
          ws.pristine,
          ws.noGit,
        ),
      };
    }
    store.updateMeta(id, { state: 'collecting' });
    const extracted = extractAttemptPatch(ws, errors, continuation);
    const { providerFailure, exitVerdict, sessionNotFound } = classifyAttemptFailure(
      runtime,
      spawned,
      sessionRef.unexpectedSessionId,
      continuation,
    );
    const remainingMs = budget.wallClockMs - (getRuntimePorts().clock.now() - attemptStart);
    const targetPatch = continuation ? extracted.incrementalPatch : extracted.patch;
    const plan = retryPlan(providerFailure, !targetPatch.trim(), retries, cfg.defaults.retries, remainingMs);
    if (plan.retry && providerFailure) {
      retries += 1;
      const cap = providerFailure.class === 'rate-limit' ? cfg.defaults.retries.rateLimit : cfg.defaults.retries.server;
      store.appendEvent(id, {
        ts: getRuntimePorts().clock.now(),
        stream: 'system',
        kind: 'output',
        raw:
          `transient ${providerFailure.class} from ${resolved.workerId}; ` +
          `retry ${retries}/${cap} after ${Math.round(plan.delayMs / 1000)}s`,
      });
      await sleep(plan.delayMs);
      continue;
    }
    return {
      ok: true,
      data: {
        spawned,
        extracted,
        providerFailure,
        exitVerdict,
        sessionNotFound,
        unexpectedSessionId: sessionRef.unexpectedSessionId,
        retries,
        errors,
      },
    };
  }
}

function resolveFailureStatus(
  data: SpawnLoopResult,
  continuation?: RunContinuation,
): { status: TerminalStatus; stopReason: string } | null {
  const { spawned, providerFailure, exitVerdict, sessionNotFound, unexpectedSessionId, retries, errors } = data;
  if (spawned.killInfo) {
    const ki = spawned.killInfo;
    const status =
      ki.reason === 'timeout' ? 'killed-timeout' : ki.reason === 'manual-kill' ? 'killed-manual' : 'killed-no-progress';
    errors.push({ type: ki.reason, message: ki.diagnosis });
    return { status, stopReason: ki.diagnosis };
  }
  if (sessionNotFound) {
    const stopReason = unexpectedSessionId
      ? `backend returned session ${unexpectedSessionId} instead of requested session ${continuation?.session.id}`
      : `backend session ${continuation?.session.id} was not found`;
    errors.push({ type: 'continue-session-not-found', message: stopReason, detail: failureText(spawned.events) });
    return { status: 'failed', stopReason };
  }
  if (exitVerdict) {
    errors.push({ type: exitVerdict.errType, message: exitVerdict.stopReason });
    return { status: exitVerdict.status, stopReason: exitVerdict.stopReason };
  }
  if (providerFailure) {
    const retrySuffix = retries > 0 ? ` after ${retries} retr${retries === 1 ? 'y' : 'ies'}` : '';
    const source =
      spawned.exitCode === 0 ? 'worker emitted an error event' : `worker exited (code ${spawned.exitCode})`;
    const stopReason = `${source}${retrySuffix}: ${providerFailure.reason}`;
    errors.push({
      type: providerFailure.errType,
      message: providerFailure.reason,
      ...(providerFailure.evidence ? { detail: providerFailure.evidence } : {}),
    });
    return { status: 'failed', stopReason };
  }
  return null;
}

function resolveAttemptStatus(
  data: SpawnLoopResult,
  verifyFailed: boolean,
  noGit: boolean,
  continuation?: RunContinuation,
): { status: TerminalStatus; stopReason: string } {
  const failure = resolveFailureStatus(data, continuation);
  if (failure) return failure;
  const { spawned, errors, extracted } = data;
  if (spawned.exitCode !== 0) {
    const stopReason = 'worker exited with code ' + String(spawned.exitCode);
    const stderr = spawned.events
      .filter((e) => e.stream === 'stderr')
      .map((e) => e.raw)
      .join('\n');
    errors.push({ type: 'worker-crash', message: stopReason, detail: stderr });
    return { status: 'failed', stopReason };
  }
  if (verifyFailed) return { status: 'partial', stopReason: 'worker finished but verification failed' };
  if (extracted.extractFailed) {
    const stopReason = noGit
      ? 'worker exited 0 but patch extraction failed'
      : 'worker exited 0 but patch extraction failed — work is preserved in the worktree, not lost';
    return { status: 'failed', stopReason };
  }
  const graceSec = getRuntimePorts().turnDoneGraceMs / 1000;
  const stopReason = spawned.lingered
    ? `worker finished; stopped ${graceSec}s after its final turn because it did not exit`
    : 'worker finished';
  return { status: 'completed', stopReason };
}

function applyOutcomeGuards(
  runtime: WorkerRuntimeAdapter,
  events: WorkerEvent[],
  ws: PreparedWorkspace,
  filesTouched: string[],
  status: TerminalStatus,
  stopReason: string,
  errors: ErrorEntry[],
): { status: TerminalStatus; stopReason: string } {
  let nextStatus = status;
  let nextReason = stopReason;
  const sandboxVerdict = runtime.assessSandbox?.(events, ws.worktree) ?? null;
  if (sandboxVerdict && !sandboxVerdict.confined) {
    errors.push({
      type: 'isolation-unverified',
      message: 'worker ran without an enforcing worktree sandbox',
      detail: sandboxVerdict.detail,
    });
    if (nextStatus === 'completed' || nextStatus === 'partial') {
      nextStatus = 'failed';
      nextReason = `sandbox not enforced: ${sandboxVerdict.detail}. Refusing to trust this result.`;
    } else {
      nextReason += ' · also ran without an enforcing sandbox';
    }
  }
  const judgeTouched = touchesSensitive(filesTouched, DEFAULT_JUDGE_GLOBS);
  if (judgeTouched && (nextStatus === 'completed' || nextStatus === 'partial')) {
    errors.push({
      type: 'judge-tampered',
      message:
        `worker modified a file that judges it (${judgeTouched}); ` +
        "verification ran against the worker's own tests/oracles and cannot be trusted",
      detail:
        'The judge in this patch is not frozen. Review the diff before applying — ' +
        `first matching judge file: ${judgeTouched}`,
    });
    nextStatus = 'requires-review';
    nextReason = ws.noGit
      ? `verification is not trustworthy: the patch edits a file that judges it (${judgeTouched}). ` +
        'Inspect the patch, then `dlg apply` if correct.'
      : `verification is not trustworthy: the patch edits a file that judges it (${judgeTouched}). ` +
        'Patch kept in the worktree for review — inspect, then `dlg apply` if correct.';
  }
  return { status: nextStatus, stopReason: nextReason };
}

function recordOutcomeHealth(
  id: string,
  resolved: ResolvedWorker,
  status: TerminalStatus,
  providerFailure: FailureVerdict | null,
  cfg: DelegatorConfig,
): void {
  recordAttemptAccounting(id, () => {
    if (status === 'completed' || status === 'partial' || status === 'requires-review') {
      recordWorkerOutcome(resolved.workerId, { kind: 'success' }, cfg);
      return;
    }
    if (!providerFailure) return;
    recordWorkerOutcome(
      resolved.workerId,
      {
        kind: 'provider-failure',
        class: providerFailure.class,
        ...(providerFailure.retryAfterMs !== undefined ? { retryAfterMs: providerFailure.retryAfterMs } : {}),
        ...(providerFailure.evidence ? { evidence: providerFailure.evidence } : {}),
      },
      cfg,
    );
    if ((providerFailure.class === 'rate-limit' || providerFailure.class === 'auth') && resolved.apiKey) {
      const pool = loadSecretPools()[resolved.providerId];
      if (pool && pool.length > 1) {
        const raMs = providerFailure.retryAfterMs;
        const until = getRuntimePorts().clock.now() + (raMs && raMs > 0 ? raMs : cfg.defaults.keyCooldownMs);
        parkKey(resolved.providerId, resolved.apiKey, until, providerFailure.class);
      }
    }
  });
}

function buildAttemptOutcome(
  id: string,
  resolved: ResolvedWorker,
  runtime: WorkerRuntimeAdapter,
  ws: PreparedWorkspace,
  data: SpawnLoopResult,
  verification: VerificationResult,
  attemptStart: number,
  cfg: DelegatorConfig,
  continuation?: RunContinuation,
): AttemptOutcome {
  const usage = runtime.finalUsage(data.spawned.events);
  const tokens = data.sessionNotFound ? usage.tokens : usageSince(usage.tokens, continuation?.usageBefore);
  const workerSummary = runtime.finalSummary(data.spawned.stdoutBuf, data.spawned.events);
  const verifyFailed = [verification.build, verification.test, verification.lint].some((c) => c.status === 'failed');
  if (verifyFailed) {
    data.errors.push({
      type: 'verification-failed',
      message: 'one or more verification commands failed in the worktree',
    });
  }
  const resolvedStatus = resolveAttemptStatus(data, verifyFailed, ws.noGit, continuation);
  const guarded = applyOutcomeGuards(
    runtime,
    data.spawned.events,
    ws,
    data.extracted.filesTouched,
    resolvedStatus.status,
    resolvedStatus.stopReason,
    data.errors,
  );
  recordOutcomeHealth(id, resolved, guarded.status, data.providerFailure, cfg);
  const ki = data.spawned.killInfo;
  const iterations = usage.iterations ?? (data.spawned.iterations > 0 ? data.spawned.iterations : undefined);
  return {
    ran: true,
    status: guarded.status,
    stopReason: guarded.stopReason,
    errors: data.errors,
    externalLinks: ws.externalLinks,
    verification,
    summary: ki ? ki.diagnosis + '\n---\nlast worker output:\n' + workerSummary : workerSummary,
    messages: runtime.messages ? runtime.messages(data.spawned.events) : workerMessages(data.spawned.events),
    wallClockMs: getRuntimePorts().clock.now() - attemptStart,
    ...(tokens ? { tokens } : {}),
    iterations,
    diffStat: data.extracted.diffStat,
    filesTouched: data.extracted.filesTouched,
    patch: data.extracted.patch,
    ...(continuation
      ? {
          incrementalPatch: data.extracted.incrementalPatch,
          incrementalDiffStat: data.extracted.incrementalDiffStat,
        }
      : {}),
    worktree: ws.worktree,
    pristine: ws.pristine,
    noGit: ws.noGit,
    dirty: ws.dirty,
    shouldFallback: data.providerFailure !== null,
  };
}

function buildSpawnContext(
  req: ExecuteRequest,
  ws: PreparedWorkspace,
  resolved: ResolvedWorker,
  tier: TierConfig | undefined,
  budget: BudgetSpec,
  cfg: DelegatorConfig,
  continuation?: RunContinuation,
): RuntimeContext {
  const ctx: RuntimeContext = { brief: req.brief, worktree: ws.worktree, resolved, tier, budget };
  if (continuation) ctx.session = { ...continuation.session, mode: 'resume' };
  if (ws.dirty) ctx.dirty = true;
  if (req.toolsOverride !== undefined) ctx.toolsOverride = req.toolsOverride;
  if (cfg.defaults.tools !== undefined) ctx.defaultsTools = cfg.defaults.tools;
  return ctx;
}

async function runSpawnedAttempt(
  id: string,
  resolved: ResolvedWorker,
  runtime: WorkerRuntimeAdapter,
  budget: BudgetSpec,
  tier: TierConfig | undefined,
  req: ExecuteRequest,
  cfg: DelegatorConfig,
  attemptStart: number,
  continuation?: RunContinuation,
): Promise<AttemptOutcome> {
  const wsRes = await prepareAttemptWorkspace(id, req, cfg, attemptStart, continuation);
  if (!wsRes.ok) return wsRes.outcome;
  const ws = wsRes.ws;
  const spec = runtime.buildSpawn(buildSpawnContext(req, ws, resolved, tier, budget, cfg, continuation));
  if (spec.session) store.updateMeta(id, { session: spec.session });
  if (continuation && runtime.id === 'opencode') {
    const invalid = checkOpenCodeSession(spec, continuation.session.id);
    if (invalid) {
      return makeAttemptRejection(
        attemptStart,
        ws.dirty,
        ws.externalLinks,
        'failed',
        invalid.reason,
        [{ type: invalid.errType, message: invalid.reason }],
        ws.worktree,
        ws.pristine,
        ws.noGit,
      );
    }
  }
  store.updateMeta(id, { state: 'preparing' });
  store.appendEvent(id, {
    ts: getRuntimePorts().clock.now(),
    stream: 'system',
    kind: 'output',
    raw:
      `budget: wallClock ${Math.round(budget.wallClockMs / 1000)}s ` +
      '(time is the only limit; iterations are counted for stats, not capped)',
  });
  const loopRes = await executeSpawnLoop(id, runtime, spec, resolved, budget, cfg, ws, attemptStart, continuation);
  if (!loopRes.ok) return loopRes.outcome;
  store.updateMeta(id, { state: 'verifying' });
  const verification = ws.dirty
    ? skippedAll('dirty review snapshot — verification disabled')
    : loopRes.data.extracted.patch.trim()
      ? runVerification(cfg.verify, ws.worktree, path.dirname(store.eventsPath(id)))
      : skippedAll('no patch produced — nothing to verify');
  return buildAttemptOutcome(id, resolved, runtime, ws, loopRes.data, verification, attemptStart, cfg, continuation);
}

async function runWorkerAttempt(
  id: string,
  resolved: ResolvedWorker,
  runtime: AnyRuntime,
  budget: BudgetSpec,
  tier: TierConfig | undefined,
  req: ExecuteRequest,
  cfg: DelegatorConfig,
  continuation?: RunContinuation,
): Promise<AttemptOutcome> {
  const attemptStart = getRuntimePorts().clock.now();
  const slotRes = await acquireAttemptSlots(id, resolved, cfg, attemptStart, req.dirty === true);
  if (!slotRes.ok) return slotRes.outcome;
  const { providerSlot, modelSlot } = slotRes;
  try {
    if (isInProcess(runtime)) {
      if (req.dirty === true) {
        throw new ConfigError('--dirty is not supported for a direct-API worker — it has no filesystem to snapshot');
      }
      return await runInProcessAttempt(id, resolved, runtime, budget, tier, req, cfg, attemptStart);
    }
    return await runSpawnedAttempt(id, resolved, runtime, budget, tier, req, cfg, attemptStart, continuation);
  } finally {
    try {
      modelSlot?.release();
    } finally {
      providerSlot.release();
    }
  }
}

function tryAutoApplyAttempt(
  id: string,
  outcome: AttemptOutcome,
  patchFile: string,
  incrementalPatchFile: string | undefined,
  baseCommit: string,
  req: ExecuteRequest,
  cfg: DelegatorConfig,
  errors: ErrorEntry[],
): { applied: boolean; appliedPatchKind: Envelope['changes']['appliedPatchKind'] } {
  const sensitive = touchesSensitive(outcome.filesTouched, cfg.privacy.sensitivePaths);
  const lines = countDiffLines(outcome.diffStat);
  if (sensitive) {
    errors.push({
      type: 'internal',
      message: 'auto-apply downgraded to review: sensitive path touched (' + sensitive + ')',
    });
    return { applied: false, appliedPatchKind: undefined };
  }
  if (outcome.filesTouched.length > cfg.defaults.autoApply.maxFiles || lines > cfg.defaults.autoApply.maxLines) {
    errors.push({
      type: 'internal',
      message:
        'auto-apply downgraded to review: diff exceeds thresholds ' +
        `(${outcome.filesTouched.length} files, ${lines} lines)`,
    });
    return { applied: false, appliedPatchKind: undefined };
  }
  try {
    const chosen = selectChainPatch(store.readMeta(id), patchFile, incrementalPatchFile);
    if (fs.readFileSync(chosen.file, 'utf8').trim()) {
      if (baseCommit === 'no-git') applyWorkspacePatch(req.cwd, chosen.file);
      else applyPatch(req.cwd, chosen.file);
    }
    return { applied: true, appliedPatchKind: chosen.kind };
  } catch (e) {
    errors.push({
      type: e instanceof ContinueError ? e.type : 'patch-conflict',
      message: 'git apply failed',
      detail: String(e),
    });
    return { applied: false, appliedPatchKind: undefined };
  }
}

function shouldKeepAttemptWorktree(
  id: string,
  outcome: AttemptOutcome,
  applied: boolean,
  cfg: DelegatorConfig,
): boolean {
  let keepWorktree = false;
  if (!outcome.dirty && !outcome.noGit && outcome.worktree) {
    const wr = cfg.defaults.worktreeRetention;
    const cleanlyDone = outcome.status === 'completed';
    keepWorktree = wr === 'keep' ? !applied : wr === 'on-finish' ? false : !cleanlyDone && !applied;
  }
  if (store.keepContinuationWorktree(store.readMeta(id), cfg)) keepWorktree = true;
  return keepWorktree;
}

function buildFinalCheckoutState(
  rootId: string,
  worktree: string,
  keepWorktree: boolean,
  applied: boolean,
  cfg: DelegatorConfig,
): CheckoutState {
  const nowIso = new Date().toISOString();
  if (keepWorktree) {
    return {
      kind: 'present',
      protocolVersion: 2,
      rootRunId: rootId,
      worktree,
      lastUsedAt: nowIso,
      sizeBytes: null,
      retention: cfg.defaults.worktreeRetention,
      continueTtlMs: cfg.defaults.continue?.keepWorktreeMs ?? 3_600_000,
    };
  }
  return {
    kind: 'reclaimed',
    rootRunId: rootId,
    reclaimedAt: nowIso,
    reason: applied ? 'applied' : cfg.defaults.worktreeRetention === 'on-finish' ? 'on-finish' : 'clean-finish',
    freedBytes: 0,
  };
}

function persistAttemptCleanup(
  id: string,
  outcome: AttemptOutcome,
  keepWorktree: boolean,
  applied: boolean,
  reqCwd: string,
  cfg: DelegatorConfig,
): string | null {
  const cleanupWarning = reclaimAttemptWorkspace(outcome, reqCwd, keepWorktree);
  if (outcome.dirty || outcome.noGit) return cleanupWarning;
  const meta = store.readMeta(id);
  if (!keepWorktree) store.removeSessionConfig(meta);
  if (outcome.worktree) {
    const rootId = meta.rootRunId ?? id;
    const checkout = buildFinalCheckoutState(rootId, outcome.worktree, keepWorktree, applied, cfg);
    try {
      store.updateMeta(rootId, { checkout });
    } catch {}
  }
  return cleanupWarning;
}

function finalizeAttempt(
  id: string,
  resolved: ResolvedWorker,
  outcome: AttemptOutcome,
  budget: BudgetSpec,
  req: ExecuteRequest,
  cfg: DelegatorConfig,
  startedAt: number,
  attempts: AttemptRecord[],
  continuation?: Envelope['continuation'],
): Envelope {
  const errors = [...outcome.errors];
  const hasPatch = outcome.patch.trim().length > 0;
  const patchFile = hasPatch ? store.writePatch(id, outcome.patch) : undefined;
  const patchSha256 = hasPatch ? createHash('sha256').update(outcome.patch).digest('hex') : undefined;
  const baseCommit = store.readMeta(id).baseCommit;
  const incrementalPatchFile =
    outcome.incrementalPatch !== undefined ? store.writeIncrementalPatch(id, outcome.incrementalPatch) : undefined;

  let applied = false;
  let appliedPatchKind: Envelope['changes']['appliedPatchKind'];
  if (outcome.status === 'completed' && patchFile && req.policy === 'auto') {
    ({ applied, appliedPatchKind } = tryAutoApplyAttempt(
      id,
      outcome,
      patchFile,
      incrementalPatchFile,
      baseCommit,
      req,
      cfg,
      errors,
    ));
  }
  const keepWorktree = shouldKeepAttemptWorktree(id, outcome, applied, cfg);
  const cleanupWarning = persistAttemptCleanup(id, outcome, keepWorktree, applied, req.cwd, cfg);
  const finalErrors: ErrorEntry[] = cleanupWarning
    ? [...errors, { type: 'internal', message: cleanupWarning }]
    : errors;
  for (const entry of outcome.externalLinks) {
    finalErrors.push({ type: 'internal', message: 'dependency link points outside the repository: ' + entry });
  }
  const iterations = outcome.iterations;
  return finalize(
    id,
    outcome.status,
    resolved.workerId,
    resolved.worker.model,
    normalizeRuntimeId(resolved.worker.runtime),
    {
      summary: outcome.summary,
      messages: outcome.messages,
      stopReason: outcome.stopReason,
      errors: finalErrors,
      verification: outcome.verification,
      wallClockMs: getRuntimePorts().clock.now() - startedAt,
      ...(outcome.tokens ? { tokens: outcome.tokens } : {}),
      ...(iterations !== undefined ? { iterations } : {}),
      budget,
      diffStat: outcome.diffStat,
      filesTouched: outcome.filesTouched,
      patchFile,
      applied,
      appliedPatchKind,
      ...(baseCommit ? { baseCommit } : {}),
      ...(patchSha256 ? { patchSha256 } : {}),
      worktree: keepWorktree ? outcome.worktree || undefined : undefined,
      attempts: attemptsForEnvelope(attempts),
      continuation,
      incrementalPatchFile,
      incrementalDiffStat: outcome.incrementalDiffStat,
    },
  );
}

interface FinalizeExtras {
  appliedPatchKind?: Envelope['changes']['appliedPatchKind'];
  continuation?: Envelope['continuation'];
  incrementalPatchFile?: string;
  incrementalDiffStat?: string;
  summary: string;
  messages?: string[];
  stopReason: string;
  errors: ErrorEntry[];
  verification: VerificationResult;
  wallClockMs: number;
  tokens?: TokenUsage;
  iterations?: number;
  budget?: BudgetSpec;
  diffStat?: string;
  filesTouched?: string[];
  patchFile?: string;
  applied?: boolean;
  baseCommit?: string;
  patchSha256?: string;
  worktree?: string;
  attempts?: AttemptRecord[];
}

function finalize(
  id: string,
  status: Envelope['status'],
  workerId: string,
  model: string | undefined,
  runtime: Envelope['runtime'],
  x: FinalizeExtras,
): Envelope {
  const session = store.readMeta(id).session;
  const env: Envelope = {
    envelopeVersion: 1,
    runId: id,
    status,
    workerId,
    model,
    runtime,
    summary: x.summary,
    ...(session ? { sessionId: session.id } : {}),
    ...(x.continuation ? { continuation: x.continuation } : {}),
    ...(x.messages ? { messages: x.messages } : {}),
    changes: {
      diffStat: x.diffStat ?? '',
      filesTouched: x.filesTouched ?? [],
      patchFile: x.patchFile,
      applied: x.applied ?? false,
      ...(x.appliedPatchKind ? { appliedPatchKind: x.appliedPatchKind } : {}),
      ...(x.incrementalPatchFile
        ? { incrementalPatchFile: x.incrementalPatchFile, incrementalDiffStat: x.incrementalDiffStat }
        : {}),
      ...(x.baseCommit ? { baseCommit: x.baseCommit } : {}),
      ...(x.patchSha256 ? { patchSha256: x.patchSha256 } : {}),
    },
    verification: x.verification,
    usage: { wallClockMs: x.wallClockMs, iterations: x.iterations, tokens: x.tokens, budget: x.budget },
    stopReason: x.stopReason,
    errors: x.errors,
    logsPath: store.eventsPath(id),
    worktree: x.worktree,
    ...(x.attempts ? { attempts: x.attempts } : {}),
  };
  store.writeEnvelope(id, env);
  store.journalAppend(env);
  return env;
}

function selectChainPatch(
  meta: RunMeta,
  cumulative?: string,
  incremental?: string,
): { file: string; kind: NonNullable<Envelope['changes']['appliedPatchKind']> } {
  const applied = store.runChain(meta.id).filter((m) => m.id !== meta.id && store.readEnvelope(m.id)?.changes.applied);
  if (applied.length > 0) {
    const parent = applied[0];
    if (applied.length !== 1 || parent?.id !== meta.parentRunId) {
      throw new ContinueError(
        'apply-chain-conflict',
        `apply-chain-conflict: run ${parent?.id} is applied; dlg undo ${parent?.id} before dlg apply ${meta.id}`,
      );
    }
    if (!incremental) throw new Error('run ' + meta.id + ' has no incremental patch to apply');
    return { file: incremental, kind: 'incremental' };
  }
  if (!cumulative) throw new Error('run ' + meta.id + ' has no patch to apply');
  return { file: cumulative, kind: 'cumulative' };
}

export function applyRun(id: string, config?: DelegatorConfig): Envelope {
  const meta = store.readMeta(id);
  const env = store.readEnvelope(id);
  if (!env) throw new Error('run ' + id + ' has no envelope yet');
  const chosen = selectChainPatch(meta, env.changes.patchFile, env.changes.incrementalPatchFile);
  if (env.changes.applied) throw new Error('run ' + id + ' is already applied');
  if (fs.readFileSync(chosen.file, 'utf8').trim()) {
    if (meta.baseCommit === 'no-git') applyWorkspacePatch(meta.request.cwd, chosen.file);
    else applyPatch(meta.request.cwd, chosen.file);
  }
  env.changes.appliedPatchKind = chosen.kind;
  env.changes.applied = true;
  store.writeEnvelope(id, env);
  if (meta.worktree && meta.baseCommit !== 'no-git' && !store.keepContinuationWorktree(meta, config)) {
    removeWorktree(meta.request.cwd, meta.worktree);
    store.removeSessionConfig(meta);
    const rootId = meta.rootRunId ?? meta.id;
    try {
      store.updateMeta(rootId, {
        checkout: {
          kind: 'reclaimed',
          rootRunId: rootId,
          reclaimedAt: new Date().toISOString(),
          reason: 'applied',
          freedBytes: 0,
        },
      });
    } catch {}
  }
  if (config) store.autoGcIfDue(config);
  return env;
}

function findAppliedDescendants(id: string): string[] {
  const descendantIds = new Set([id]);
  const appliedDescendants: string[] = [];
  for (const member of store.runChain(id)) {
    if (!member.parentRunId || !descendantIds.has(member.parentRunId)) continue;
    descendantIds.add(member.id);
    if (store.readEnvelope(member.id)?.changes.applied) appliedDescendants.push(member.id);
  }
  return appliedDescendants;
}

export function undoRun(id: string): Envelope {
  const meta = store.readMeta(id);
  const env = store.readEnvelope(id);
  if (!env) throw new Error('run ' + id + ' has no envelope yet');
  if (!env.changes.applied) throw new Error('run ' + id + ' was not applied — nothing to undo');
  const appliedDescendants = findAppliedDescendants(id);
  if (appliedDescendants.length > 0) {
    const order = appliedDescendants
      .reverse()
      .map((childId) => `dlg undo ${childId}`)
      .join(', ');
    throw new ContinueError(
      'apply-chain-conflict',
      `apply-chain-conflict: cannot undo run ${id}; first undo applied continuations in this order: ${order}`,
    );
  }
  if (!env.changes.patchFile) throw new Error('run ' + id + ' has no patch on record to reverse');
  const patchFile =
    env.changes.appliedPatchKind === 'incremental' ? env.changes.incrementalPatchFile : env.changes.patchFile;
  if (!patchFile) throw new Error('run ' + id + ' has no applied patch on record to reverse');
  try {
    if (fs.readFileSync(patchFile, 'utf8').trim()) {
      if (meta.baseCommit === 'no-git') reverseApplyWorkspacePatch(meta.request.cwd, patchFile);
      else reverseApplyPatch(meta.request.cwd, patchFile);
    }
  } catch (e) {
    throw new Error(
      'could not cleanly reverse run ' +
        id +
        ' — the tree likely changed since it was applied; nothing was modified. ' +
        'Resolve by hand if needed (patch: ' +
        env.changes.patchFile +
        '). ' +
        String(e instanceof Error ? e.message : e),
    );
  }
  env.changes.applied = false;
  store.writeEnvelope(id, env);
  return env;
}
