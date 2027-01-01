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
import { workerMessages } from './messages.js';
import { sensitiveMatcher } from './workspace-filter.js';
import {
  assertWorkerEnabled,
  resolveConcurrencyScopeLimit,
  resolveRunPlan,
  resolveCandidate,
  type RunPlan,
} from './registry.js';
import { countDiffLines, patchDeletesBaseFile } from './worktree.js';
import { describeSpawn, hasEnvPath, preflightWorkerEnvironment, workerEnv, type SpawnedProc } from './proc.js';
import { acquireSlot, type SlotHandle } from './semaphore.js';
import { Checkpointer } from './control.js';
import { classifyFailure, retryPlan, type FailureVerdict } from './classify.js';
import { recordWorkerOutcome } from './breaker.js';
import { parkKey } from './keycooldown.js';
import { ConfigError, loadSecretPools, normalizeRuntimeId } from './config.js';
import { buildRuntimeRegistry } from './runtimes/index.js';
import { skippedBecause } from './verify.js';
import { getRuntimePorts } from './default-ports.js';
import { isFsErrorCode, type TimerHandle, type RuntimePorts } from './ports.js';
import * as store from './runstore.js';
import {
  ContinueError,
  ChainEnvelopeError,
  appliedChainMembers,
  readChainEnvelope,
  readChainReceipts,
  findPendingOpInChain,
  formatPendingOpMessage,
  selectChainPatch,
  applyRun,
  undoRun,
} from './chain-apply.js';
import { executeContinue, usageSince, type RunContinuation } from './continue.js';

export { executeContinue, applyRun, undoRun };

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
  ports?: RuntimePorts;
}

const skippedAll = (reason: string): VerificationResult => ({
  build: skippedBecause(reason),
  test: skippedBecause(reason),
  lint: skippedBecause(reason),
});
export const SKIPPED: VerificationResult = skippedAll('run ended before a worker produced a patch — nothing to verify');
const MERGED_DELTA_CAP = 262_144;

export function briefIsValid(brief: string): boolean {
  return brief.trim().length > 0;
}

export function touchesSensitive(files: string[], patterns: string[]): string | null {
  return files.find(sensitiveMatcher(patterns)) ?? null;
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

function fallbackFailureText(events: WorkerEvent[]): string {
  const structured = events.some((e) => e.kind !== 'output' || e.text !== undefined || e.delta || e.filePaths);
  if (!structured) return failureText(events);
  return failureText(
    events.filter((e) => {
      if (e.stream === 'stderr' || e.kind === 'noise') return true;
      return e.kind === 'output' && e.text === undefined && !e.delta && !e.filePaths && !/^\s*\{/.test(e.raw);
    }),
  );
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

const sleep = (ms: number, ports: RuntimePorts): Promise<void> =>
  new Promise((r) => {
    ports.clock.setTimeout(r, ms);
  });

interface AttemptOutcome {
  incrementalPatch?: string;
  incrementalDiffStat?: string;
  incrementalFilesTouched?: string[];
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

interface PreparedRequest extends ExecuteRequest {
  readonly gitIsolation: boolean;
}

function warn(ports: RuntimePorts, message: string): void {
  (ports.warn ?? console.error)(message);
}

export function reclaimAttemptWorkspace(
  outcome: AttemptOutcome,
  reqCwd: string,
  keepWorktree = false,
  ports: RuntimePorts = getRuntimePorts(),
): string | null {
  try {
    if (outcome.dirty && outcome.worktree && !keepWorktree)
      ports.workspace.removeDirtySnapshot(reqCwd, outcome.worktree);
    else if (outcome.noGit && outcome.worktree) ports.workspace.removeWorkspace(outcome.pristine, outcome.worktree);
    else if (outcome.worktree && !keepWorktree) ports.workspace.removeWorktree(reqCwd, outcome.worktree);
    return null;
  } catch (e) {
    return 'workspace cleanup failed — left on disk: ' + String(e instanceof Error ? e.message : e);
  }
}

function validateRunRequest(req: ExecuteRequest, ports: RuntimePorts): boolean {
  if (req.includeUntracked && !req.dirty) throw new ConfigError('--include-untracked requires --dirty');
  if (req.dirty) {
    try {
      ports.workspace.assertGitRepo(req.cwd);
    } catch {
      throw new ConfigError('--dirty requires a git repository');
    }
    return true;
  }
  const kind = ports.workspace.classifyRepo(req.cwd);
  if (kind === 'error') throw new ConfigError('cannot determine repository state');
  if (kind === 'bare') throw new ConfigError('a bare repository has no working tree');
  return kind === 'git' || kind === 'linked';
}

function stopTree(pid: number, ports: RuntimePorts) {
  return ports.spawn.killTree(pid, { clock: ports.clock, proc: ports.proc, graceMs: ports.killTreeGraceMs });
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
  ports: RuntimePorts,
  attempts?: AttemptRecord[],
): Envelope {
  const env = finalize(id, 'rejected', meta.workerId, meta.model, meta.runtime, {
    summary,
    stopReason,
    errors,
    verification: SKIPPED,
    wallClockMs,
    ports,
    ...(attempts ? { attempts } : {}),
  });
  store.updateMeta(id, { state: 'done', endedAt: new Date(ports.clock.now()).toISOString() }, ports);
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
  ports: RuntimePorts,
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
    store.appendEvent(
      id,
      {
        ts: ports.clock.now(),
        stream: 'system',
        kind: 'output',
        raw: `skipped ${resolved.workerId}: ${pre.reason}`,
      },
      ports,
    );
    return null;
  }
  store.updateMeta(
    id,
    {
      workerId: resolved.workerId,
      providerId: resolved.providerId,
      model: resolved.worker.model,
      runtime: runtimeId,
      reasoningEffort: resolved.worker.reasoningEffort,
      session: undefined,
    },
    ports,
  );
  if (attempts.length > 0) {
    const routeLabel = plan.tierName !== undefined ? `tier "${plan.tierName}"` : 'model fallback';
    store.appendEvent(
      id,
      {
        ts: ports.clock.now(),
        stream: 'system',
        kind: 'output',
        raw: `fallback: ${routeLabel} advancing to ${resolved.workerId} (${attempts.length} prior attempt(s))`,
      },
      ports,
    );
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
  ports: RuntimePorts,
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
  store.appendEvent(
    id,
    {
      ts: ports.clock.now(),
      stream: 'system',
      kind: 'output',
      raw: `worker ${resolved.workerId} failed (${outcome.stopReason}); falling over (${source}: auto)`,
    },
    ports,
  );
  reclaimAttemptWorkspace(outcome, req.cwd, false, ports);
}

async function runCandidateLoop(
  id: string,
  plan: RunPlan,
  runtimeRegistry: Record<string, AnyRuntime>,
  req: PreparedRequest,
  cfg: DelegatorConfig,
  startedAt: number,
  attempts: AttemptRecord[],
  ports: RuntimePorts,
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
    assertWorkerEnabled(cand.workerId, cand.worker!, cand.providerId!, cand.provider!, ports.configHome);
    const resolved = continuation?.resolved ?? (await resolveCandidate(cand, cfg, ports));
    const runtime = prepareCandidateRuntime(id, resolved, runtimeRegistry, req, plan, attempts, ports);
    if (!runtime) continue;
    const budget = mergeBudget(cfg, plan.tierCfg, resolved.worker, req.budgetOverride);
    const outcome = await runWorkerAttempt(id, resolved, runtime, budget, plan.tierCfg, req, cfg, ports, continuation);
    const moreAvailableAhead = plan.candidates.slice(i + 1).some((c) => c.available);
    if (outcome.ran && outcome.shouldFallback && plan.fallback === 'auto' && moreAvailableAhead) {
      recordFailoverAttempt(id, resolved, outcome, plan, req, attempts, ports);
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
    const env = finalizeAttempt({
      id,
      resolved,
      outcome,
      budget,
      req,
      cfg,
      startedAt,
      attempts,
      continuation: continuation?.info,
      ports,
    });
    store.updateMeta(id, { state: 'done', endedAt: new Date(ports.clock.now()).toISOString() }, ports);
    return env;
  }
  return null;
}

function closeMetaBestEffort(id: string, ports: RuntimePorts): void {
  try {
    store.updateMeta(id, { state: 'done', endedAt: new Date(ports.clock.now()).toISOString() }, ports);
  } catch (metaErr) {
    const metaMsg = metaErr instanceof Error ? metaErr.message : String(metaErr);
    warn(ports, `warning: failed to mark meta.json done for ${id} (${metaMsg})`);
  }
}

function handlePostFinalizationError(id: string, existing: Envelope, err: unknown, ports: RuntimePorts): Envelope {
  const msg = err instanceof Error ? err.message : String(err);
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
  closeMetaBestEffort(id, ports);
  const pendingOp = existing.changes.pendingOp;
  if (pendingOp) {
    const message =
      `interrupted ${pendingOp} operation on run ${id}: failed to save final envelope (${msg}); ` +
      'inspect `git status` before retrying apply/undo';
    warn(ports, `warning: post-finalization error for ${id} (${message})`);
    if (err instanceof ConfigError) throw err;
    return {
      ...existing,
      status: 'failed',
      stopReason:
        `post-finalization failure during ${pendingOp}: ${msg}; ` + 'inspect git status before retrying apply/undo',
      errors: [...existing.errors, { type: 'internal', message, detail }],
    };
  }
  warn(ports, `warning: post-finalization error for ${id} (${msg}); keeping saved ${existing.status} envelope`);
  if (err instanceof ConfigError) throw err;
  return existing;
}

function handleExecuteRunError(
  id: string,
  baseMeta: RunMeta,
  err: unknown,
  req: ExecuteRequest,
  cfg: DelegatorConfig,
  startedAt: number,
  attempts: AttemptRecord[],
  ports: RuntimePorts,
): Envelope {
  if (err instanceof ChainEnvelopeError) throw err;
  const existing = readChainEnvelope(store.readMeta(id, ports), ports);
  if (existing) {
    return handlePostFinalizationError(id, existing, err, ports);
  }
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
  if (req.dirty) {
    try {
      const meta = store.readMeta(id, ports);
      if (meta.worktree && !store.keepContinuationWorktree(meta, cfg, ports))
        ports.workspace.removeDirtySnapshot(req.cwd, meta.worktree);
    } catch (cleanupErr) {
      if (!isFsErrorCode(cleanupErr, 'ENOENT')) {
        const msg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        warn(ports, `warning: failed to clean up dirty snapshot for ${id} (${msg})`);
      }
    }
  }
  const env = finalize(id, 'rejected', baseMeta.workerId, baseMeta.model, baseMeta.runtime, {
    summary: `worker "${baseMeta.workerId}" run failed before completion`,
    stopReason: `run failed before producing an envelope: ${err instanceof Error ? err.message : String(err)}`,
    errors: [{ type: 'internal', message: 'run failed before producing an envelope', detail }],
    verification: SKIPPED,
    wallClockMs: ports.clock.now() - startedAt,
    attempts: attemptsForEnvelope(attempts),
    ports,
  });
  closeMetaBestEffort(id, ports);
  if (err instanceof ConfigError) throw err;
  return env;
}

function buildNoCandidateRejection(
  id: string,
  baseMeta: RunMeta,
  req: ExecuteRequest,
  attempts: AttemptRecord[],
  startedAt: number,
  ports: RuntimePorts,
): Envelope {
  const detail = attempts.map((a) => `${a.workerId}: ${a.reason ?? a.outcome}`).join('; ');
  return rejectAndCloseRun(
    id,
    baseMeta,
    req.tier ? `no available worker in tier "${req.tier}"` : `worker "${baseMeta.workerId}" is not available`,
    `all candidates were skipped or unavailable (${detail || 'none'})`,
    [{ type: 'internal', message: 'no available worker', ...(detail ? { detail } : {}) }],
    ports.clock.now() - startedAt,
    ports,
    attemptsForEnvelope(attempts),
  );
}

async function acquireRootChainLockIfNeeded(
  id: string,
  baseMeta: RunMeta,
  needsRootLock: boolean,
  startedAt: number,
  ports: RuntimePorts,
): Promise<{ ok: true; slot: SlotHandle | null } | { ok: false; envelope: Envelope }> {
  if (!needsRootLock) return { ok: true, slot: null };
  const slot = await acquireSlot(
    store.chainLockScope(store.currentProjectKey(ports), id),
    {
      limit: 1,
      runId: id,
      queueTimeoutMs: 0,
      pollMs: 0,
    },
    ports,
  );
  if (slot) return { ok: true, slot };
  return {
    ok: false,
    envelope: rejectAndCloseRun(
      id,
      baseMeta,
      `could not acquire chain lock for run ${id}`,
      `could not acquire chain lock for run ${id}`,
      [{ type: 'internal', message: `chain lock unavailable for run ${id}` }],
      ports.clock.now() - startedAt,
      ports,
    ),
  };
}

function prepareProject(req: ExecuteRequest, continuation: RunContinuation | undefined, ports: RuntimePorts): boolean {
  const gitIsolation = validateRunRequest(req, ports);
  if (continuation) readChainReceipts(store.runChain(continuation.root.id, ports), ports);
  if (gitIsolation && !req.dirty) ports.workspace.initProject(req.cwd);
  return gitIsolation;
}

export async function executeRun(
  req: ExecuteRequest,
  cfg: DelegatorConfig,
  runtimes?: Record<string, AnyRuntime>,
  continuation?: RunContinuation,
): Promise<Envelope> {
  const ports = store.setRunsProject(req.cwd, req.ports ?? getRuntimePorts());
  const runtimeRegistry = runtimes ?? buildRuntimeRegistry(cfg, ports);
  const gitIsolation = prepareProject(req, continuation, ports);
  const plan: RunPlan = continuation
    ? { candidates: [{ ...continuation.resolved, available: true }], fallback: 'report' }
    : resolveRunPlan(cfg, { workerId: req.workerId, tier: req.tier }, { ports });
  const startedAt = ports.clock.now();
  const baseMeta = store.createRun(
    buildInitialRunMeta(store.newRunId(), startedAt, req, cfg, plan, continuation),
    req.brief,
    store.newRunId,
    ports,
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
      ports,
    );
  }
  if (continuation) {
    store.appendEvent(
      id,
      {
        ts: ports.clock.now(),
        stream: 'system',
        kind: 'output',
        raw:
          `continue: parent ${continuation.info.parentRunId} ` +
          `session ${continuation.session.id} age ${continuation.info.sessionAgeMs}ms`,
      },
      ports,
    );
  }
  const lockRes = await acquireRootChainLockIfNeeded(id, baseMeta, !continuation && gitIsolation, startedAt, ports);
  if (!lockRes.ok) return lockRes.envelope;
  const attempts: AttemptRecord[] = [];
  let finishedNormally = false;
  try {
    const env = await runCandidateLoop(
      id,
      plan,
      runtimeRegistry,
      { ...req, gitIsolation, ports },
      cfg,
      startedAt,
      attempts,
      ports,
      continuation,
    );
    if (env) {
      finishedNormally = true;
      return env;
    }
    return buildNoCandidateRejection(id, baseMeta, req, attempts, startedAt, ports);
  } catch (err) {
    return handleExecuteRunError(id, baseMeta, err, req, cfg, startedAt, attempts, ports);
  } finally {
    lockRes.slot?.release();
    if (finishedNormally && !req.skipPrune) {
      store.pruneRuns(cfg.defaults.keepRuns, cfg, ports);
      store.autoGcIfDue(cfg, ports.clock.now(), ports);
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
  ports: RuntimePorts,
): Promise<AttemptOutcome> {
  const ctx: RuntimeContext = {
    clock: ports.clock,
    fetchImpl: ports.fetchImpl,
    fs: ports.fs,
    env: ports.env,
    brief: req.brief,
    worktree: '',
    resolved,
    tier,
    budget,
    ...(req.toolsOverride !== undefined ? { toolsOverride: req.toolsOverride } : {}),
    ...(cfg.defaults.tools !== undefined ? { defaultsTools: cfg.defaults.tools } : {}),
  };

  store.updateMeta(id, { state: 'running' }, ports);
  store.appendEvent(
    id,
    {
      ts: ports.clock.now(),
      stream: 'system',
      kind: 'output',
      raw: `budgets: wallClock ${Math.round(budget.wallClockMs / 1000)}s (api-oneshot: one HTTP call, no agent loop)`,
    },
    ports,
  );

  const result = await runtime.execute(ctx, {
    timeoutMs: budget.wallClockMs,
    clock: ports.clock,
    fetchImpl: ports.fetchImpl,
  });

  store.appendEvent(
    id,
    {
      ts: ports.clock.now(),
      stream: 'stdout',
      kind: 'result',
      raw: result.summary,
      ...(result.tokens ? { tokens: result.tokens } : {}),
    },
    ports,
  );

  recordAttemptAccounting(
    id,
    () => {
      if (result.status === 'completed') {
        recordWorkerOutcome(resolved.workerId, { kind: 'success' }, cfg, ports.clock.now(), ports);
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
          ports.clock.now(),
          ports,
        );
        if ((result.failure.class === 'rate-limit' || result.failure.class === 'auth') && resolved.apiKey) {
          const pool = loadSecretPools(ports)[resolved.providerId];
          if (pool && pool.length > 1) {
            const raMs = result.failure.retryAfterMs;
            const until = ports.clock.now() + (raMs && raMs > 0 ? raMs : cfg.defaults.keyCooldownMs);
            parkKey(resolved.providerId, resolved.apiKey, until, result.failure.class, ports);
          }
        }
      } else {
        recordWorkerOutcome(resolved.workerId, { kind: 'ignore' }, cfg, ports.clock.now(), ports);
      }
    },
    ports,
  );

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
    wallClockMs: ports.clock.now() - attemptStart,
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

function recordAttemptAccounting(id: string, update: () => void, ports: RuntimePorts): void {
  try {
    update();
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    const warning = `warning: worker accounting update failed: ${errMsg}`;
    try {
      store.appendEvent(id, { ts: ports.clock.now(), stream: 'system', kind: 'output', raw: warning }, ports);
    } catch (logErr) {
      const logMsg = logErr instanceof Error ? logErr.message : String(logErr);
      warn(ports, `${warning} (event log unavailable: ${logMsg})`);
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
  ports: RuntimePorts,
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
    wallClockMs: ports.clock.now() - attemptStart,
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
  ports: RuntimePorts,
): Promise<
  { ok: true; providerSlot: SlotHandle; modelSlot: SlotHandle | null } | { ok: false; outcome: AttemptOutcome }
> {
  const scope = resolved.provider.concurrencyGroup ?? resolved.providerId;
  const limit = resolveConcurrencyScopeLimit(cfg, resolved.provider, resolved.providerId);
  const modelId = resolved.worker.model ?? resolved.workerId;
  const modelLimit = resolved.worker.limits?.concurrent ?? 0;
  const modelScope = `${resolved.providerId}/${modelId}`;
  if (limit > 0 || modelLimit > 0) store.updateMeta(id, { state: 'queued' }, ports);
  const providerSlot = await acquireSlot(
    scope,
    {
      limit,
      runId: id,
      queueTimeoutMs: cfg.defaults.queueTimeoutSeconds * 1000,
      pollMs: cfg.defaults.queuePollSeconds * 1000,
      onWait: (ms) => {
        store.appendEvent(
          id,
          {
            ts: ports.clock.now(),
            stream: 'system',
            kind: 'output',
            raw: `queued: scope "${scope}" at capacity (${limit}); waiting for a free slot (${Math.round(ms / 1000)}s)`,
          },
          ports,
        );
      },
    },
    ports,
  );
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
        ports,
      ),
    };
  }
  if (modelLimit <= 0) return { ok: true, providerSlot, modelSlot: null };
  const modelSlot = await acquireSlot(
    modelScope,
    {
      limit: modelLimit,
      runId: id,
      queueTimeoutMs: cfg.defaults.queueTimeoutSeconds * 1000,
      pollMs: cfg.defaults.queuePollSeconds * 1000,
      onWait: (ms) => {
        store.appendEvent(
          id,
          {
            ts: ports.clock.now(),
            stream: 'system',
            kind: 'output',
            raw:
              `queued: model "${modelScope}" at capacity (${modelLimit}); ` +
              `waiting for a free slot (${Math.round(ms / 1000)}s)`,
          },
          ports,
        );
      },
    },
    ports,
  );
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
        ports,
      ),
    };
  }
  return { ok: true, providerSlot, modelSlot };
}

interface PreparedWorkspace {
  baseCommit: string;
  worktree: string;
  pristine: string;
  noGit: boolean;
  dirty: boolean;
  depsCopied: boolean;
  externalLinks: string[];
}

async function provisionAttemptDeps(
  id: string,
  req: ExecuteRequest,
  cfg: DelegatorConfig,
  wtDir: string,
  attemptStart: number,
  dirty: boolean,
  ports: RuntimePorts,
): Promise<{ ok: true; copied: boolean; externalLinks: string[] } | { ok: false; outcome: AttemptOutcome }> {
  const depsMode = req.deps ?? cfg.defaults.deps?.mode ?? 'copy';
  const copyConcurrency = cfg.defaults.deps?.copyConcurrency ?? 16;
  try {
    const depResult = await ports.workspace.provisionDeps({
      baseDir: req.cwd,
      repo: req.cwd,
      worktree: wtDir,
      mode: depsMode,
      copyConcurrency,
    });
    if (depResult.kind === 'skipped') {
      store.appendEvent(
        id,
        {
          ts: ports.clock.now(),
          stream: 'system',
          kind: 'output',
          raw: 'dependencies skipped (deps.mode=none / --no-deps)',
        },
        ports,
      );
      return { ok: true, copied: false, externalLinks: [] };
    }
    const externalLinks = depResult.kind === 'copied' ? [...depResult.externalLinks] : [];
    for (const entry of externalLinks) {
      store.appendEvent(
        id,
        {
          ts: ports.clock.now(),
          stream: 'system',
          kind: 'output',
          raw: 'dependency link points outside the repository: ' + entry,
        },
        ports,
      );
    }
    return { ok: true, copied: depResult.kind === 'copied', externalLinks };
  } catch (e) {
    try {
      ports.workspace.removeWorktree(req.cwd, wtDir);
    } catch (cleanupErr) {
      if (!isFsErrorCode(cleanupErr, 'ENOENT')) {
        const msg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        warn(ports, `warning: failed to remove worktree ${wtDir} after dep error (${msg})`);
      }
    }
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
        ports,
      ),
    };
  }
}

function allocateWorkspaceDir(
  id: string,
  req: ExecuteRequest,
  dirty: boolean,
  gitIsolation: boolean,
  sensitivePaths: string[],
  ports: RuntimePorts,
  continuation?: RunContinuation,
): { dir: string; baseCommit: string } {
  if (continuation) return { dir: continuation.root.worktree, baseCommit: continuation.root.baseCommit };
  if (dirty)
    return ports.workspace.createDirtySnapshot(req.cwd, id, { includeUntracked: req.includeUntracked === true });
  if (gitIsolation) return ports.workspace.createWorktree(req.cwd, id);
  return ports.workspace.createWorkspace(req.cwd, id, sensitivePaths);
}

function initialCheckoutState(id: string, worktree: string, cfg: DelegatorConfig, ports: RuntimePorts): CheckoutState {
  return {
    kind: 'present',
    protocolVersion: 2,
    rootRunId: id,
    worktree,
    lastUsedAt: new Date(ports.clock.now()).toISOString(),
    sizeBytes: null,
    retention: cfg.defaults.worktreeRetention,
    continueTtlMs: cfg.defaults.continue?.keepWorktreeMs ?? 3_600_000,
  };
}

async function prepareAttemptWorkspace(
  id: string,
  req: PreparedRequest,
  cfg: DelegatorConfig,
  attemptStart: number,
  ports: RuntimePorts,
  continuation?: RunContinuation,
): Promise<{ ok: true; ws: PreparedWorkspace } | { ok: false; outcome: AttemptOutcome }> {
  const dirty = req.dirty === true;
  const gitIsolation = req.gitIsolation;
  let externalLinks: string[] = [];
  let depsCopied = false;
  try {
    const wt = allocateWorkspaceDir(id, req, dirty, gitIsolation, cfg.privacy.sensitivePaths, ports, continuation);
    if (gitIsolation && !dirty && !continuation) {
      const depRes = await provisionAttemptDeps(id, req, cfg, wt.dir, attemptStart, dirty, ports);
      if (!depRes.ok) return depRes;
      depsCopied = depRes.copied;
      externalLinks = depRes.externalLinks;
    }
    const noGit = !gitIsolation;
    const pristine = noGit ? path.join(path.dirname(wt.dir), 'pristine') : '';
    const checkout = gitIsolation && !continuation ? initialCheckoutState(id, wt.dir, cfg, ports) : undefined;
    store.updateMeta(id, { worktree: wt.dir, baseCommit: wt.baseCommit, ...(checkout ? { checkout } : {}) }, ports);
    return {
      ok: true,
      ws: { worktree: wt.dir, baseCommit: wt.baseCommit, pristine, noGit, dirty, depsCopied, externalLinks },
    };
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
        ports,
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
  lingerTimer: TimerHandle | undefined;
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
  ports: RuntimePorts,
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
    store.updateMeta(id, { session: state.session }, ports);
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

function scheduleLingerTimer(id: string, state: StreamState, getPid: () => number, ports: RuntimePorts): void {
  const graceMs = ports.turnDoneGraceMs;
  const timer = ports.clock.setTimeout(() => {
    if (state.killInfo || state.killing) return;
    state.lingered = true;
    state.killing = stopTree(getPid(), ports);
    store.appendEvent(
      id,
      {
        ts: ports.clock.now(),
        stream: 'system',
        kind: 'output',
        raw: `worker still running ${graceMs / 1000}s after its final turn; stopping it`,
      },
      ports,
    );
  }, graceMs);
  state.lingerTimer = timer;
  timer.unref?.();
}

function handleStreamEvent(
  id: string,
  runtime: WorkerRuntimeAdapter,
  spec: ReturnType<WorkerRuntimeAdapter['buildSpawn']>,
  line: string,
  stream: 'stdout' | 'stderr',
  state: StreamState,
  getPid: () => number,
  ports: RuntimePorts,
  continuation?: RunContinuation,
): void {
  const ev = runtime.parseLine(line, stream);
  updateStreamSession(id, runtime, spec, ev, state, ports, continuation);
  ev.ts = ports.clock.now();
  state.lastEventTs = ev.ts;
  if (ev.kind === 'turn') state.iterations += 1;
  appendMergedStreamEvent(state.events, ev);
  store.appendEvent(id, ev, ports);
  if (stream === 'stdout' && ev.kind !== 'noise') state.stdoutBuf += line + '\n';
  if (!state.lingerTimer && runtime.endsRun?.(ev)) scheduleLingerTimer(id, state, getPid, ports);
}

function clearLingerTimer(timer: TimerHandle | undefined, ports: RuntimePorts): void {
  if (timer !== undefined) ports.clock.clearTimeout(timer);
}

function checkpointHash(ws: PreparedWorkspace, ports: RuntimePorts): string {
  if (ws.dirty) return '';
  return ws.noGit
    ? ports.workspace.workspaceDiffHash(ws.pristine, ws.worktree)
    : ports.workspace.diffHash(ws.worktree, ws.baseCommit);
}

function registerWorkerProcess(id: string, pid: number, ports: RuntimePorts): void {
  store.updateMeta(id, { state: 'running', pid }, ports);
  if (pid) ports.spawn.startGuardian(ports.pid ?? process.pid, pid, path.dirname(store.eventsPath(id, ports)));
}

async function runSingleSpawn(
  id: string,
  runtime: WorkerRuntimeAdapter,
  spec: ReturnType<WorkerRuntimeAdapter['buildSpawn']>,
  resolved: ResolvedWorker,
  budget: BudgetSpec,
  deadline: number,
  cfg: DelegatorConfig,
  ws: PreparedWorkspace,
  sessionRef: { current: RunMeta['session']; unexpectedSessionId?: string },
  ports: RuntimePorts,
  continuation?: RunContinuation,
): Promise<SpawnOk | SpawnErr> {
  const state: StreamState = {
    events: [],
    stdoutBuf: '',
    lastEventTs: ports.clock.now(),
    iterations: 0,
    killInfo: null,
    killing: null,
    lingerTimer: undefined,
    lingered: false,
    session: sessionRef.current,
    unexpectedSessionId: sessionRef.unexpectedSessionId,
  };
  store.appendEvent(
    id,
    {
      ts: ports.clock.now(),
      stream: 'system',
      kind: 'output',
      raw: describeSpawn(spec, resolved.apiKey),
    },
    ports,
  );
  let proc: SpawnedProc;
  try {
    proc = ports.spawn.spawnStreaming(
      spec,
      (line, stream) => handleStreamEvent(id, runtime, spec, line, stream, state, () => proc.pid, ports, continuation),
      { exitDrainMs: ports.exitDrainMs },
    );
  } catch (e) {
    const msg = String(e instanceof Error ? e.message : e);
    return { ok: false, msg, isEnoent: msg.includes('ENOENT') };
  }
  try {
    registerWorkerProcess(id, proc.pid, ports);
  } catch (error) {
    await stopTree(proc.pid, ports);
    throw error;
  }
  const checkpointer = new Checkpointer({
    clock: ports.clock,
    deadline,
    checkpointMs: cfg.defaults.checkpointSeconds * 1000,
    stallMs: cfg.defaults.stallSeconds * 1000,
    silenceKillMs: cfg.defaults.silenceKillSeconds * 1000,
    budget,
    getDiffHash: () => checkpointHash(ws, ports),
    getLastEventTs: () => state.lastEventTs,
    onKill: (reason, diagnosis) => {
      if (state.killInfo === null) state.killInfo = { reason, diagnosis };
      state.killing = stopTree(proc.pid, ports);
    },
  });
  checkpointer.start();
  const stopSignals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'];
  const onStop = (signal: NodeJS.Signals): void => {
    if (!state.killInfo) state.killInfo = { reason: 'manual-kill', diagnosis: `delegator was stopped (${signal})` };
    state.killing = stopTree(proc.pid, ports);
  };
  for (const signal of stopSignals) ports.signals.on(signal, onStop);
  try {
    const res = await proc.wait();
    checkpointer.stop();
    if (state.killing) await state.killing;
    if (!state.killInfo && store.killRequested(id, ports)) {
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
    clearLingerTimer(state.lingerTimer, ports);
    for (const signal of stopSignals) ports.signals.off(signal, onStop);
  }
}

interface PatchExtractionResult {
  patch: string;
  diffStat: string;
  filesTouched: string[];
  incrementalPatch: string;
  incrementalDiffStat: string;
  incrementalFilesTouched: string[];
  extractFailed: boolean;
}

function extractAttemptPatch(
  ws: PreparedWorkspace,
  ports: RuntimePorts,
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
      incrementalFilesTouched: [],
      extractFailed: false,
    };
  }
  try {
    const p = ws.noGit
      ? ports.workspace.extractWorkspacePatch(ws.pristine, ws.worktree)
      : ports.workspace.extractPatch(ws.worktree, ws.baseCommit);
    let incrementalPatch = '';
    let incrementalDiffStat = '';
    let incrementalFilesTouched: string[] = [];
    if (continuation?.parentTree) {
      const incremental = ports.workspace.extractPatch(ws.worktree, continuation.parentTree);
      incrementalPatch = incremental.patch;
      incrementalDiffStat = incremental.diffStat;
      incrementalFilesTouched = incremental.filesTouched;
    }
    return {
      patch: p.patch,
      diffStat: p.diffStat,
      filesTouched: p.filesTouched,
      incrementalPatch,
      incrementalDiffStat,
      incrementalFilesTouched,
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
      incrementalFilesTouched: [],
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
    }
    if (!exitVerdict) {
      const errorText = errorSignalText(spawned.events);
      if (errorText) {
        providerFailure = classifyFailure(errorText) ?? (spawned.exitCode === 0 ? genericErrorSignal(errorText) : null);
      }
    }
    if (!exitVerdict && !providerFailure && spawned.exitCode !== 0) {
      providerFailure = classifyFailure(fallbackFailureText(spawned.events));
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
  ports: RuntimePorts,
  continuation?: RunContinuation,
): Promise<{ ok: true; data: SpawnLoopResult } | { ok: false; outcome: AttemptOutcome }> {
  const errors: ErrorEntry[] = [];
  const sessionRef: { current: RunMeta['session']; unexpectedSessionId?: string } = { current: spec.session };
  let retries = 0;
  const deadline = attemptStart + budget.wallClockMs;
  for (;;) {
    if (ports.clock.now() >= deadline) {
      const reason = 'wall-clock budget expired before spawn';
      return {
        ok: false,
        outcome: makeAttemptRejection(
          attemptStart,
          ws.dirty,
          ws.externalLinks,
          'killed-timeout',
          reason,
          [{ type: 'timeout', message: reason }],
          ws.worktree,
          ports,
          ws.pristine,
          ws.noGit,
        ),
      };
    }
    const spawned = await runSingleSpawn(
      id,
      runtime,
      spec,
      resolved,
      budget,
      deadline,
      cfg,
      ws,
      sessionRef,
      ports,
      continuation,
    );
    if (!spawned.ok) {
      if (continuation) {
        try {
          store.updateMeta(id, { worktree: '' }, ports);
        } catch (metaErr) {
          const msg = metaErr instanceof Error ? metaErr.message : String(metaErr);
          warn(ports, `warning: failed to clear worktree field on rejected continuation ${id} (${msg})`);
        }
      }
      return {
        ok: false,
        outcome: makeAttemptRejection(
          attemptStart,
          ws.dirty,
          ws.externalLinks,
          'rejected',
          spawned.msg,
          [{ type: spawned.isEnoent ? 'cli-missing' : 'internal', message: spawned.msg }],
          continuation ? '' : ws.worktree,
          ports,
          ws.pristine,
          ws.noGit,
        ),
      };
    }
    store.updateMeta(id, { state: 'collecting' }, ports);
    if (continuation) readChainReceipts(store.runChain(id, ports), ports);
    const extracted = extractAttemptPatch(ws, ports, errors, continuation);
    const { providerFailure, exitVerdict, sessionNotFound } = classifyAttemptFailure(
      runtime,
      spawned,
      sessionRef.unexpectedSessionId,
      continuation,
    );
    const remainingMs = deadline - ports.clock.now();
    const targetPatch = continuation ? extracted.incrementalPatch : extracted.patch;
    const plan = retryPlan(providerFailure, !targetPatch.trim(), retries, cfg.defaults.retries, remainingMs);
    if (plan.retry && providerFailure) {
      const cap = providerFailure.class === 'rate-limit' ? cfg.defaults.retries.rateLimit : cfg.defaults.retries.server;
      store.appendEvent(
        id,
        {
          ts: ports.clock.now(),
          stream: 'system',
          kind: 'output',
          raw:
            `transient ${providerFailure.class} from ${resolved.workerId}; ` +
            `retry ${retries + 1}/${cap} after ${Math.round(plan.delayMs / 1000)}s`,
        },
        ports,
      );
      await sleep(plan.delayMs, ports);
      if (ports.clock.now() < deadline) {
        retries++;
        continue;
      }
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
  ports: RuntimePorts,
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
  const graceSec = ports.turnDoneGraceMs / 1000;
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
  ports: RuntimePorts,
): void {
  recordAttemptAccounting(
    id,
    () => {
      if (status === 'completed' || status === 'partial' || status === 'requires-review') {
        recordWorkerOutcome(resolved.workerId, { kind: 'success' }, cfg, ports.clock.now(), ports);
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
        ports.clock.now(),
        ports,
      );
      if ((providerFailure.class === 'rate-limit' || providerFailure.class === 'auth') && resolved.apiKey) {
        const pool = loadSecretPools(ports)[resolved.providerId];
        if (pool && pool.length > 1) {
          const raMs = providerFailure.retryAfterMs;
          const until = ports.clock.now() + (raMs && raMs > 0 ? raMs : cfg.defaults.keyCooldownMs);
          parkKey(resolved.providerId, resolved.apiKey, until, providerFailure.class, ports);
        }
      }
    },
    ports,
  );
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
  ports: RuntimePorts,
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
  const resolvedStatus = resolveAttemptStatus(data, verifyFailed, ws.noGit, ports, continuation);
  const guarded = applyOutcomeGuards(
    runtime,
    data.spawned.events,
    ws,
    data.extracted.filesTouched,
    resolvedStatus.status,
    resolvedStatus.stopReason,
    data.errors,
  );
  recordOutcomeHealth(id, resolved, guarded.status, data.providerFailure, cfg, ports);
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
    wallClockMs: ports.clock.now() - attemptStart,
    ...(tokens ? { tokens } : {}),
    iterations,
    diffStat: data.extracted.diffStat,
    filesTouched: data.extracted.filesTouched,
    patch: data.extracted.patch,
    ...(continuation && !ws.dirty
      ? {
          incrementalPatch: data.extracted.incrementalPatch,
          incrementalDiffStat: data.extracted.incrementalDiffStat,
          incrementalFilesTouched: data.extracted.incrementalFilesTouched,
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
  const ctx: RuntimeContext = {
    fs: req.ports?.fs,
    env: req.ports?.env,
    brief: req.brief,
    worktree: ws.worktree,
    resolved,
    tier,
    budget,
  };
  if (continuation) ctx.session = { ...continuation.session, mode: 'resume' };
  if (ws.dirty) ctx.dirty = true;
  if (req.toolsOverride !== undefined) ctx.toolsOverride = req.toolsOverride;
  if (cfg.defaults.tools !== undefined) ctx.defaultsTools = cfg.defaults.tools;
  return ctx;
}

function buildWorkerPreflightEnv(
  specEnv: Record<string, string> | undefined,
  preserveEnv: string[] | undefined,
  clearEnv: string[] | undefined,
  ports: RuntimePorts,
): NodeJS.ProcessEnv {
  const platform = ports.proc.platform;
  const baseEnv = hasEnvPath(ports.env, platform) ? ports.env : process.env;
  return workerEnv(specEnv, preserveEnv, clearEnv, { baseEnv, platform });
}

async function runSpawnedAttempt(
  id: string,
  resolved: ResolvedWorker,
  runtime: WorkerRuntimeAdapter,
  budget: BudgetSpec,
  tier: TierConfig | undefined,
  req: PreparedRequest,
  cfg: DelegatorConfig,
  attemptStart: number,
  ports: RuntimePorts,
  continuation?: RunContinuation,
): Promise<AttemptOutcome> {
  const earlyEnv = buildWorkerPreflightEnv(undefined, undefined, undefined, ports);
  const earlyPreflight = preflightWorkerEnvironment({
    command: runtime.binary,
    env: earlyEnv,
    platform: ports.proc.platform,
    resolveBinary: ports.spawn.resolveBinary,
    fs: ports.fs,
  });
  if (earlyPreflight) {
    return makeAttemptRejection(
      attemptStart,
      req.dirty === true,
      [],
      'rejected',
      earlyPreflight.reason,
      [{ type: earlyPreflight.errType, message: earlyPreflight.reason }],
      '',
      ports,
      '',
      !req.gitIsolation,
    );
  }
  const wsRes = await prepareAttemptWorkspace(id, req, cfg, attemptStart, ports, continuation);
  if (!wsRes.ok) return wsRes.outcome;
  const ws = wsRes.ws;
  const spec = runtime.buildSpawn(buildSpawnContext(req, ws, resolved, tier, budget, cfg, continuation));
  if (spec.session) store.updateMeta(id, { session: spec.session }, ports);
  const specEnv = buildWorkerPreflightEnv(spec.env, spec.preserveEnv, spec.clearEnv, ports);
  const needsBinaryRecheck = spec.command !== runtime.binary || hasEnvPath(spec.env, ports.proc.platform);
  const postPreflight = preflightWorkerEnvironment({
    command: spec.command,
    repo: req.cwd,
    worktree: ws.worktree,
    env: specEnv,
    platform: ports.proc.platform,
    resolveBinary: ports.spawn.resolveBinary,
    fs: ports.fs,
    depsCopied: ws.depsCopied,
    checkBinaries: needsBinaryRecheck,
  });
  if (postPreflight) {
    const outcome = makeAttemptRejection(
      attemptStart,
      ws.dirty,
      ws.externalLinks,
      'rejected',
      postPreflight.reason,
      [{ type: postPreflight.errType, message: postPreflight.reason }],
      continuation ? '' : ws.worktree,
      ports,
      ws.pristine,
      ws.noGit,
    );
    if (continuation) {
      store.updateMeta(id, { worktree: '' }, ports);
    } else {
      reclaimAttemptWorkspace(outcome, req.cwd, false, ports);
      store.updateMeta(id, { worktree: '', ...(ws.noGit ? {} : { checkout: { kind: 'none' } }) }, ports);
    }
    return { ...outcome, worktree: '' };
  }
  if (continuation && runtime.id === 'opencode') {
    const invalid = ports.spawn.checkOpenCodeSession(spec, continuation.session.id, {
      probe: ports.spawn.resolveBinary,
      readVersion: ports.readRuntimeVersion,
      spawnSync: ports.proc.spawnSync,
      platform: ports.proc.platform,
    });
    if (invalid) {
      return makeAttemptRejection(
        attemptStart,
        ws.dirty,
        ws.externalLinks,
        'failed',
        invalid.reason,
        [{ type: invalid.errType, message: invalid.reason }],
        ws.worktree,
        ports,
        ws.pristine,
        ws.noGit,
      );
    }
  }
  store.updateMeta(id, { state: 'preparing' }, ports);
  store.appendEvent(
    id,
    {
      ts: ports.clock.now(),
      stream: 'system',
      kind: 'output',
      raw:
        `budget: wallClock ${Math.round(budget.wallClockMs / 1000)}s ` +
        '(time is the only limit; iterations are counted for stats, not capped)',
    },
    ports,
  );
  const loopRes = await executeSpawnLoop(
    id,
    runtime,
    spec,
    resolved,
    budget,
    cfg,
    ws,
    attemptStart,
    ports,
    continuation,
  );
  if (!loopRes.ok) return loopRes.outcome;
  store.updateMeta(id, { state: 'verifying' }, ports);
  const verification = ws.dirty
    ? skippedAll('dirty review snapshot — verification disabled')
    : loopRes.data.extracted.patch.trim()
      ? await ports.verifier.runVerification(cfg.verify, ws.worktree, path.dirname(store.eventsPath(id, ports)))
      : skippedAll('no patch produced — nothing to verify');
  return buildAttemptOutcome(
    id,
    resolved,
    runtime,
    ws,
    loopRes.data,
    verification,
    attemptStart,
    cfg,
    ports,
    continuation,
  );
}

async function runWorkerAttempt(
  id: string,
  resolved: ResolvedWorker,
  runtime: AnyRuntime,
  budget: BudgetSpec,
  tier: TierConfig | undefined,
  req: PreparedRequest,
  cfg: DelegatorConfig,
  ports: RuntimePorts,
  continuation?: RunContinuation,
): Promise<AttemptOutcome> {
  const attemptStart = ports.clock.now();
  const slotRes = await acquireAttemptSlots(id, resolved, cfg, attemptStart, req.dirty === true, ports);
  if (!slotRes.ok) return slotRes.outcome;
  const { providerSlot, modelSlot } = slotRes;
  try {
    if (isInProcess(runtime)) {
      if (req.dirty === true) {
        throw new ConfigError('--dirty is not supported for a direct-API worker — it has no filesystem to snapshot');
      }
      return await runInProcessAttempt(id, resolved, runtime, budget, tier, req, cfg, attemptStart, ports);
    }
    return await runSpawnedAttempt(id, resolved, runtime, budget, tier, req, cfg, attemptStart, ports, continuation);
  } finally {
    try {
      modelSlot?.release();
    } finally {
      providerSlot.release();
    }
  }
}

function appendDroppedEventsWarning(errors: ErrorEntry[], droppedEvents: number): void {
  if (droppedEvents > 0) {
    errors.push({
      type: 'internal',
      message: `${droppedEvents} event log entries could not be written to events.jsonl`,
    });
  }
}

function autoApplyDowngradeReason(
  id: string,
  outcome: AttemptOutcome,
  cfg: DelegatorConfig,
  ports: RuntimePorts,
): string | null {
  const pending = findPendingOpInChain(store.runChain(id, ports), ports);
  if (pending) return 'auto-apply downgraded to review: ' + formatPendingOpMessage(pending);
  if (patchDeletesBaseFile(outcome.patch)) return 'auto-apply downgraded to review: patch deletes a base file';
  const files = outcome.filesTouched.length > 0 ? outcome.filesTouched : (outcome.incrementalFilesTouched ?? []);
  const stat = outcome.diffStat || outcome.incrementalDiffStat || '';
  const sensitive = touchesSensitive(files, cfg.privacy.sensitivePaths);
  if (sensitive) return 'auto-apply downgraded to review: sensitive path touched (' + sensitive + ')';
  const lines = countDiffLines(stat);
  if (files.length > cfg.defaults.autoApply.maxFiles || lines > cfg.defaults.autoApply.maxLines) {
    return 'auto-apply downgraded to review: diff exceeds thresholds ' + `(${files.length} files, ${lines} lines)`;
  }
  return null;
}

interface AutoApplyContext {
  readonly id: string;
  readonly resolved: ResolvedWorker;
  readonly outcome: AttemptOutcome;
  readonly budget: BudgetSpec;
  readonly startedAt: number;
  readonly attempts: AttemptRecord[];
  readonly patchFile: string | undefined;
  readonly patchSha256: string | undefined;
  readonly incrementalPatchFile: string | undefined;
  readonly continuation: Envelope['continuation'] | undefined;
  readonly baseCommit: string;
  readonly droppedEvents: number;
  readonly req: ExecuteRequest;
  readonly cfg: DelegatorConfig;
  readonly errors: ErrorEntry[];
  readonly ports: RuntimePorts;
}

function tryAutoApplyAttempt(ctx: AutoApplyContext): {
  applied: boolean;
  appliedPatchKind: Envelope['changes']['appliedPatchKind'];
} {
  const {
    id,
    resolved,
    outcome,
    budget,
    startedAt,
    attempts,
    patchFile,
    patchSha256,
    incrementalPatchFile,
    continuation,
    baseCommit,
    droppedEvents,
    req,
    cfg,
    errors,
    ports,
  } = ctx;
  if (!patchFile) {
    const hasAppliedAncestor = appliedChainMembers(store.runChain(id, ports), id, ports).length;
    if (!hasAppliedAncestor) {
      return { applied: false, appliedPatchKind: undefined };
    }
  }
  const downgrade = autoApplyDowngradeReason(id, outcome, cfg, ports);
  if (downgrade) {
    errors.push({ type: 'internal', message: downgrade });
    return { applied: false, appliedPatchKind: undefined };
  }
  try {
    const chosen = selectChainPatch(store.readMeta(id, ports), patchFile, incrementalPatchFile, ports);
    const preErrors: ErrorEntry[] = [...errors];
    for (const entry of outcome.externalLinks) {
      preErrors.push({ type: 'internal', message: 'dependency link points outside the repository: ' + entry });
    }
    appendDroppedEventsWarning(preErrors, droppedEvents);
    const runtimeId = normalizeRuntimeId(resolved.worker.runtime);
    writeEnvelopeOnly(id, outcome.status, resolved.workerId, resolved.worker.model, runtimeId, {
      summary: outcome.summary,
      messages: outcome.messages,
      stopReason: outcome.stopReason,
      errors: preErrors,
      verification: outcome.verification,
      wallClockMs: ports.clock.now() - startedAt,
      ...(outcome.tokens ? { tokens: outcome.tokens } : {}),
      ...(outcome.iterations !== undefined ? { iterations: outcome.iterations } : {}),
      budget,
      diffStat: outcome.diffStat,
      filesTouched: outcome.filesTouched,
      patchFile,
      applied: false,
      appliedPatchKind: chosen.kind,
      pendingOp: 'applying',
      ...(baseCommit ? { baseCommit } : {}),
      ...(patchSha256 ? { patchSha256 } : {}),
      worktree: outcome.worktree,
      attempts: attemptsForEnvelope(attempts),
      continuation,
      incrementalPatchFile,
      incrementalDiffStat: outcome.incrementalDiffStat,
      ports,
    });
    if (ports.fs.readFileSync(chosen.file, 'utf8').trim()) {
      if (baseCommit === 'no-git') ports.workspace.applyWorkspacePatch(req.cwd, chosen.file);
      else ports.workspace.applyPatch(req.cwd, chosen.file);
    }
    return { applied: true, appliedPatchKind: chosen.kind };
  } catch (e) {
    if (e instanceof ChainEnvelopeError) throw e;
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
  ports: RuntimePorts,
): boolean {
  let keepWorktree = false;
  if (!outcome.dirty && !outcome.noGit && outcome.worktree) {
    const wr = cfg.defaults.worktreeRetention;
    const cleanlyDone = outcome.status === 'completed';
    keepWorktree = wr === 'keep' ? !applied : wr === 'on-finish' ? false : !cleanlyDone && !applied;
  }
  if (outcome.status !== 'rejected' && store.keepContinuationWorktree(store.readMeta(id, ports), cfg, ports)) {
    keepWorktree = true;
  }
  return keepWorktree;
}

function buildFinalCheckoutState(
  rootId: string,
  worktree: string,
  keepWorktree: boolean,
  applied: boolean,
  dirty: boolean,
  cfg: DelegatorConfig,
  ports: RuntimePorts,
): CheckoutState {
  const nowIso = new Date(ports.clock.now()).toISOString();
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
  const reason = applied
    ? 'applied'
    : cfg.defaults.worktreeRetention === 'on-finish'
      ? 'on-finish'
      : dirty
        ? 'dirty'
        : 'clean-finish';
  return {
    kind: 'reclaimed',
    rootRunId: rootId,
    reclaimedAt: nowIso,
    reason,
    freedBytes: 0,
  };
}

function persistAttemptCleanup(
  id: string,
  outcome: AttemptOutcome,
  keepWorktree: boolean,
  applied: boolean,
  isRejectedContinuation: boolean,
  reqCwd: string,
  cfg: DelegatorConfig,
  ports: RuntimePorts,
): string | null {
  if (isRejectedContinuation) return null;
  const cleanupWarning = reclaimAttemptWorkspace(outcome, reqCwd, keepWorktree, ports);
  if (outcome.noGit) return cleanupWarning;
  const meta = store.readMeta(id, ports);
  if (!keepWorktree) store.removeSessionConfig(meta, ports);
  if (outcome.worktree) {
    const rootId = meta.rootRunId ?? id;
    const checkout = buildFinalCheckoutState(
      rootId,
      outcome.worktree,
      keepWorktree,
      applied,
      outcome.dirty,
      cfg,
      ports,
    );
    try {
      store.updateMeta(rootId, { checkout }, ports);
    } catch (metaErr) {
      const msg = metaErr instanceof Error ? metaErr.message : String(metaErr);
      warn(ports, `warning: failed to persist checkout state for ${rootId} (${msg})`);
    }
  }
  return cleanupWarning;
}

function buildFinalErrors(
  errors: ErrorEntry[],
  cleanupWarning: string | null,
  externalLinks: string[],
  droppedEvents: number,
): ErrorEntry[] {
  const finalErrors: ErrorEntry[] = cleanupWarning
    ? [...errors, { type: 'internal', message: cleanupWarning }]
    : errors;
  for (const entry of externalLinks) {
    finalErrors.push({ type: 'internal', message: 'dependency link points outside the repository: ' + entry });
  }
  appendDroppedEventsWarning(finalErrors, droppedEvents);
  return finalErrors;
}

function shouldTryAutoApply(
  outcome: AttemptOutcome,
  req: ExecuteRequest,
  patchFile: string | undefined,
  incrementalPatchFile: string | undefined,
): boolean {
  if (outcome.status !== 'completed' || req.policy !== 'auto') return false;
  if (patchFile) return true;
  return Boolean(incrementalPatchFile && outcome.incrementalPatch?.trim());
}

interface FinalizeAttemptContext {
  readonly id: string;
  readonly resolved: ResolvedWorker;
  readonly outcome: AttemptOutcome;
  readonly budget: BudgetSpec;
  readonly req: ExecuteRequest;
  readonly cfg: DelegatorConfig;
  readonly startedAt: number;
  readonly attempts: AttemptRecord[];
  readonly continuation?: Envelope['continuation'];
  readonly ports: RuntimePorts;
}

function finalizeAttempt(ctx: FinalizeAttemptContext): Envelope {
  const { id, resolved, outcome, budget, req, cfg, startedAt, attempts, continuation, ports } = ctx;
  const errors = [...outcome.errors];
  if (req.policy === 'auto') readChainReceipts(store.runChain(id, ports), ports);
  const hasPatch = outcome.patch.trim().length > 0;
  const patchFile = hasPatch ? store.writePatch(id, outcome.patch, ports) : undefined;
  const patchSha256 = hasPatch ? createHash('sha256').update(outcome.patch).digest('hex') : undefined;
  const baseCommit = store.readMeta(id, ports).baseCommit;
  const incrementalPatchFile =
    outcome.incrementalPatch !== undefined
      ? store.writeIncrementalPatch(id, outcome.incrementalPatch, ports)
      : undefined;
  const droppedEvents = store.consumeDroppedEvents(id);

  let applied = false;
  let appliedPatchKind: Envelope['changes']['appliedPatchKind'];
  if (shouldTryAutoApply(outcome, req, patchFile, incrementalPatchFile)) {
    ({ applied, appliedPatchKind } = tryAutoApplyAttempt({
      id,
      resolved,
      outcome,
      budget,
      startedAt,
      attempts,
      patchFile,
      patchSha256,
      incrementalPatchFile,
      continuation,
      baseCommit,
      droppedEvents,
      req,
      cfg,
      errors,
      ports,
    }));
  }
  const isRejectedContinuation = Boolean(continuation && outcome.status === 'rejected');
  const keepWorktree = shouldKeepAttemptWorktree(id, outcome, applied, cfg, ports);
  const cleanupWarning = persistAttemptCleanup(
    id,
    outcome,
    keepWorktree,
    applied,
    isRejectedContinuation,
    req.cwd,
    cfg,
    ports,
  );
  const finalErrors = buildFinalErrors(errors, cleanupWarning, outcome.externalLinks, droppedEvents);
  const runtimeId = normalizeRuntimeId(resolved.worker.runtime);
  return finalize(id, outcome.status, resolved.workerId, resolved.worker.model, runtimeId, {
    summary: outcome.summary,
    messages: outcome.messages,
    stopReason: outcome.stopReason,
    errors: finalErrors,
    verification: outcome.verification,
    wallClockMs: ports.clock.now() - startedAt,
    ...(outcome.tokens ? { tokens: outcome.tokens } : {}),
    ...(outcome.iterations !== undefined ? { iterations: outcome.iterations } : {}),
    budget,
    diffStat: outcome.diffStat,
    filesTouched: outcome.filesTouched,
    patchFile,
    applied,
    appliedPatchKind,
    ...(baseCommit ? { baseCommit } : {}),
    ...(patchSha256 ? { patchSha256 } : {}),
    worktree: !isRejectedContinuation && keepWorktree ? outcome.worktree || undefined : undefined,
    attempts: attemptsForEnvelope(attempts),
    continuation,
    incrementalPatchFile,
    incrementalDiffStat: outcome.incrementalDiffStat,
    ports,
  });
}

interface FinalizeExtras {
  appliedPatchKind?: Envelope['changes']['appliedPatchKind'];
  pendingOp?: Envelope['changes']['pendingOp'];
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
  ports?: RuntimePorts;
}

function writeEnvelopeOnly(
  id: string,
  status: Envelope['status'],
  workerId: string,
  model: string | undefined,
  runtime: Envelope['runtime'],
  x: FinalizeExtras,
): Envelope {
  const ports = x.ports ?? getRuntimePorts();
  const session = store.readMeta(id, ports).session;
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
      ...(x.pendingOp ? { pendingOp: x.pendingOp } : {}),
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
    logsPath: store.eventsPath(id, ports),
    worktree: x.worktree,
    ...(x.attempts ? { attempts: x.attempts } : {}),
  };
  store.writeEnvelope(id, env, ports);
  return env;
}

export function finalize(
  id: string,
  status: Envelope['status'],
  workerId: string,
  model: string | undefined,
  runtime: Envelope['runtime'],
  x: FinalizeExtras,
): Envelope {
  const ports = x.ports ?? getRuntimePorts();
  const env = writeEnvelopeOnly(id, status, workerId, model, runtime, x);
  store.journalAppend(env, store.currentProjectKey(ports), ports);
  return env;
}
