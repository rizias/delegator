
import type {
  BudgetSpec, DelegatorConfig, DepsMode, Envelope, ErrorEntry, Policy, RunMeta,
  RuntimeContext, TokenUsage, VerificationResult, WorkerEvent,
  WorkerRuntimeAdapter, ResolvedWorker, TierConfig, AttemptRecord, TerminalStatus, ReasoningEffort,
  AnyRuntime, InProcessRuntime, CheckoutState,
} from './types.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { provisionNodeModules } from './deps.js';
import { workerMessages } from './messages.js';
import { startGuardian } from './guardian.js';
import { pristineDir } from './paths.js';
import { assertWorkerEnabled, isWorkerDisabled, resolveRunPlan, resolveCandidate, resolveWorkerHandle, workerInfo, type RunPlan } from './registry.js';
import { initProject } from './scaffold.js';
import {
  applyPatch, applyWorkspacePatch, reverseApplyPatch, reverseApplyWorkspacePatch,
  assertGitRepo, countDiffLines, createDirtySnapshot, createWorkspace, createWorktree, currentCommit, diffHash,
  captureTree, extractPatch, extractWorkspacePatch, removeDirtySnapshot, removeWorkspace, removeWorktree, workspaceDiffHash,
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
import * as store from './runstore.js';

// A worker CLI can stay alive after its final turn, e.g. waiting on a hung codex-windows-sandbox-setup.exe.
const TURN_DONE_GRACE_MS = 15_000;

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
  constructor(readonly type: ErrorEntry['type'], message: string) { super(message); }
}

function sessionUsageBefore(parentId: string, runtime: WorkerRuntimeAdapter): TokenUsage | undefined {
  for (const m of store.runChain(parentId).reverse()) {
    const events = store.readEventsTail(m.id, Infinity).flatMap((line) => {
      try { return [JSON.parse(line) as WorkerEvent]; } catch { return []; }
    });
    const { tokens } = runtime.finalUsage(events);
    if (tokens) return tokens;
  }
  return undefined;
}

function usageSince(now: TokenUsage | undefined, before: TokenUsage | undefined): TokenUsage | undefined {
  // A total that did not grow means the runtime reported this run on its own.
  if (!now || !before || (now.total ?? 0) <= (before.total ?? 0)) return now;
  const since: TokenUsage = {};
  for (const key of ['input', 'output', 'reasoning', 'total'] as const) {
    const value = now[key];
    if (value !== undefined) since[key] = Math.max(0, value - (before[key] ?? 0));
  }
  return since;
}

export async function executeContinue(req: ContinueRequest, cfg: DelegatorConfig,
  runtimes?: Record<string, AnyRuntime>): Promise<Envelope> {
  store.setRunsProject(req.cwd);
  const parent = store.readMeta(req.parentRunId);
  const parentEnvelope = store.readEnvelope(parent.id);
  const root = store.readMeta(parent.rootRunId ?? parent.id);
  const workerId = parentEnvelope?.workerId ?? parent.workerId;
  const model = parentEnvelope?.model ?? parent.model;
  const runtimeId = parentEnvelope?.runtime ?? parent.runtime;
  const registry = runtimes ?? buildRuntimeRegistry(cfg);
  const rejected = (type: ErrorEntry['type'], message: string): Envelope => {
    const meta = store.createRun({ ...parent, id: store.newRunId(), createdAt: new Date().toISOString(),
      state: 'preparing', ownerPid: process.pid, pid: undefined, endedAt: undefined,
      parentRunId: parent.id, rootRunId: root.id, workerId, model, runtime: runtimeId,
      request: { cwd: req.cwd, workerId, policy: req.policy, budget: cfg.defaults.budget } }, req.brief);
    const env = finalize(meta.id, 'rejected', workerId, model, runtimeId, {
      summary: message, stopReason: message, errors: [{ type, message }], verification: SKIPPED, wallClockMs: 0 });
    store.updateMeta(meta.id, { state: 'done', endedAt: new Date().toISOString() });
    return env;
  };
  let chainSlot: SlotHandle | null = null;
  try {
    const runtime = registry[normalizeRuntimeId(runtimeId)];
    if (!runtime) {
      throw new ContinueError('continue-unsupported', `runtime "${runtimeId}" is not configured`);
    }
    if (isInProcess(runtime)) {
      throw new ContinueError('continue-unsupported', `runtime "${runtimeId}" runs in-process (direct-api) and cannot resume worker sessions`);
    }
    if (!runtime.session?.resumeArgs) {
      throw new ContinueError('continue-unsupported', `runtime "${runtimeId}" has no session.resumeArgs`);
    }
    if (parent.request.dirty) {
      throw new ContinueError('continue-unsupported', `run ${parent.id} used a dirty snapshot; continue requires Git isolation`);
    }
    if (parent.baseCommit === 'no-git') {
      throw new ContinueError('continue-unsupported', `run ${parent.id} used a non-Git workspace; continue requires Git isolation`);
    }
    if (parentEnvelope?.status === 'rejected') {
      throw new ContinueError('continue-unsupported', `run ${parent.id} was rejected and cannot be continued`);
    }
    const session = parent.session;
    if (!session?.id) throw new ContinueError('continue-no-session', `run ${parent.id} has no saved session`);
    if (!root.worktree || !fs.existsSync(root.worktree)) {
      throw new ContinueError('continue-worktree-gone', `worktree is gone; start a new run: dlg run -w ${workerId} -f brief.md`);
    }
    chainSlot = await acquireSlot(store.chainLockScope(store.currentProjectKey(), root.id), {
      limit: 1, runId: root.id, queueTimeoutMs: 0, pollMs: 0,
    });
    if (!chainSlot) throw new ContinueError('continue-locked', `chain ${root.id} is already being continued`);
    const head = store.chainHead(parent.id);
    if (head.id !== parent.id) throw new ContinueError('continue-not-chain-head', `continue chain head ${head.id} instead of ${parent.id}`);
    if (store.runChain(parent.id).some((m) => m.state !== 'done')) {
      throw new ContinueError('continue-locked', `chain ${root.id} has an active run`);
    }
    const worker = resolveWorkerHandle(workerId, cfg);
    const info = workerInfo(workerId, cfg);
    if (!worker || (info.status !== 'available' && info.status !== 'degraded')) {
      throw new ContinueError('continue-worker-unavailable', `worker "${workerId}" is unavailable: ${info.reason ?? info.status}`);
    }
    const provider = cfg.providers[parent.providerId];
    if (!provider || worker.provider !== parent.providerId || isWorkerDisabled({ model }, provider)) {
      throw new ContinueError('continue-worker-unavailable', `worker "${workerId}" provider changed or disappeared`);
    }
    const resolved = await resolveCandidate({ workerId, available: true, provider, providerId: parent.providerId,
      worker: { ...worker, model, runtime: runtimeId, reasoningEffort: parent.reasoningEffort } }, cfg);
    const sessionAgeMs = Math.max(0, Date.now() - new Date(parent.endedAt ?? parent.createdAt).getTime());
    const continuation: RunContinuation = { root, session, resolved, parentTree: captureTree(root.worktree),
      info: { parentRunId: parent.id, rootRunId: root.id,
        depth: store.runChain(parent.id).filter((m) => store.readEnvelope(m.id)?.status !== 'rejected').length,
        sessionId: session.id, sessionAgeMs, cacheLikelyWarm: sessionAgeMs <= cfg.defaults.continue.cacheTtlWarnMs },
      usageBefore: runtime.sessionTotalUsage ? sessionUsageBefore(parent.id, runtime) : undefined };
    req.onStart?.(continuation.info, workerId);
    return await executeRun({ ...req, workerId }, cfg, registry, continuation);
  } catch (err) {
    if (err instanceof ContinueError) return rejected(err.type, err.message);
    if (err instanceof ConfigError) throw err;
    return rejected('internal', err instanceof Error ? err.message : String(err));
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
// Bound each delta group without dropping text; the next group carries the overflow.
const MERGED_DELTA_CAP = 262_144;

export function briefIsValid(brief: string): boolean {
  return brief.trim().length > 0;
}

function globToRegex(glob: string): RegExp {
  const esc = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    // Match the optional directory prefix before '**' so root files also match '**/file'.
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

// Verification is untrustworthy when the worker edits its own tests, fixtures, scripts, or dependencies.
export const DEFAULT_JUDGE_GLOBS = [
  '**/*.test.*', '**/*.spec.*', '**/*_test.*', '**/test_*.*',
  '**/test/**', '**/tests/**', '**/__tests__/**', '**/spec/**',
  '**/jest.config.*', '**/vitest.config.*', '**/playwright.config.*',
  '**/cypress.config.*', '**/.mocharc.*', '**/karma.conf.*',
  '**/pytest.ini', '**/tox.ini', '**/conftest.py',
  '**/.github/workflows/**', '**/.gitlab-ci.yml', '**/Jenkinsfile', '**/azure-pipelines.yml',
  '**/__snapshots__/**', '**/*.snap', '**/fixtures/**', '**/testdata/**',
  '**/package.json', '**/package-lock.json', '**/npm-shrinkwrap.json', '**/yarn.lock', '**/pnpm-lock.yaml',
  '**/pyproject.toml', '**/requirements*.txt', '**/Pipfile', '**/Pipfile.lock', '**/poetry.lock',
  '**/Cargo.toml', '**/Cargo.lock', '**/go.mod', '**/go.sum',
  '**/Gemfile', '**/Gemfile.lock', '**/pom.xml', '**/build.gradle*', '**/composer.json', '**/composer.lock',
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

// Synthetic notices are local; provider failures can still appear on either stream as noise.
export function failureText(events: WorkerEvent[]): string {
  const syntheticTexts = new Set(
    events.filter((e) => e.synthetic && e.text).map((e) => e.text as string),
  );
  const joined = events
    .filter((e) => !e.synthetic)
    .filter((e) => !(e.kind === 'result' && e.resultText !== undefined && syntheticTexts.has(e.resultText)))
    .map((e) => e.raw).join('\n');
  return joined;
}

// Structured errors distinguish a provider failure from a successful answer quoting an error code.
function errorSignalText(events: WorkerEvent[]): string {
  const joined = events.filter((e) => e.kind === 'error').map((e) => e.raw).join('\n');
  return joined;
}

function genericErrorSignal(text: string): FailureVerdict {
  const evidence = text.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? 'runtime error event';
  return {
    class: 'server',
    errType: 'server',
    transient: true,
    reason: 'worker emitted a structured runtime error event',
    evidence,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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

// Transient filesystem locks during cleanup must not turn a finished run into a failure.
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

export async function executeRun(
  req: ExecuteRequest,
  cfg: DelegatorConfig,
  runtimes?: Record<string, AnyRuntime>,
  continuation?: RunContinuation,
): Promise<Envelope> {
  const runtimeRegistry = runtimes ?? buildRuntimeRegistry(cfg);
  if (req.includeUntracked && !req.dirty) throw new ConfigError('--include-untracked requires --dirty');
  if (req.dirty) {
    try { assertGitRepo(req.cwd); }
    catch { throw new ConfigError('--dirty requires a git repository'); }
  }
  const gitIsolation = req.dirty || useGitIsolation(req.cwd);
  store.setRunsProject(req.cwd);
  if (gitIsolation && !req.dirty) initProject(req.cwd);

  const plan: RunPlan = continuation ? { candidates: [{ ...continuation.resolved, available: true }], fallback: 'report' }
    : resolveRunPlan(cfg, { workerId: req.workerId, tier: req.tier });

  let id = store.newRunId();
  const startedAt = Date.now();

  const first = plan.candidates[0];
  const firstBudget = first?.worker
    ? mergeBudget(cfg, plan.tierCfg, first.worker, req.budgetOverride)
    : { ...cfg.defaults.budget, ...req.budgetOverride };
  let baseMeta: RunMeta = {
    ...(continuation ? { parentRunId: continuation.info.parentRunId, rootRunId: continuation.root.id,
      parentTree: continuation.parentTree, session: continuation.session } : {}),
    id,
    createdAt: new Date(startedAt).toISOString(),
    state: 'preparing',
    request: {
      workerId: req.workerId,
      tier: req.tier,
      cwd: req.cwd,
      policy: req.policy,
      budget: firstBudget,
      ...(req.dirty ? { dirty: true } : {}),
      ...(req.includeUntracked ? { includeUntracked: true } : {}),
      ...(req.deps !== undefined ? { deps: req.deps } : {}),
      ...(req.toolsOverride !== undefined ? { tools: req.toolsOverride } : {}),
    },
    workerId: first?.workerId ?? (req.workerId ?? '?'),
    providerId: first?.providerId ?? '',
    model: first?.worker?.model,
    runtime: first?.worker?.runtime ?? 'claude',
    worktree: '',
    baseCommit: '',
  };

  if (!briefIsValid(req.brief)) {
    baseMeta = store.createRun(baseMeta, req.brief);
    id = baseMeta.id;
    const env = finalize(id, 'rejected', baseMeta.workerId, baseMeta.model, baseMeta.runtime, {
      summary: 'brief rejected before spawn',
      stopReason: 'brief is empty — pass a real task description (-f <file> or -m "<text>")',
      errors: [{ type: 'brief-invalid', message: 'brief is empty' }],
      verification: SKIPPED,
      wallClockMs: 0,
    });
    store.updateMeta(id, { state: 'done', endedAt: new Date().toISOString() });
    return env;
  }

  // Create the receipt before queue waits so progress events have a run to attach to.
  baseMeta = store.createRun(baseMeta, req.brief);
  id = baseMeta.id;

  if (continuation) store.appendEvent(id, { ts: Date.now(), stream: 'system', kind: 'output',
    raw: `continue: parent ${continuation.info.parentRunId} session ${continuation.session.id} age ${continuation.info.sessionAgeMs}ms` });

  // Hold the root chain slot across the run lifecycle (including finalization and terminal state)
  // so cross-project GC cannot race with worktree creation or checkout metadata updates.
  const rootChainSlot = !continuation && !req.dirty && gitIsolation
    ? await acquireSlot(store.chainLockScope(store.currentProjectKey(), id), {
      limit: 1, runId: id, queueTimeoutMs: 0, pollMs: 0,
    })
    : null;
  if (!continuation && !req.dirty && gitIsolation && !rootChainSlot) {
    const env = finalize(id, 'rejected', baseMeta.workerId, baseMeta.model, baseMeta.runtime, {
      summary: `could not acquire chain lock for run ${id}`,
      stopReason: `could not acquire chain lock for run ${id}`,
      errors: [{ type: 'internal', message: `chain lock unavailable for run ${id}` }],
      verification: SKIPPED,
      wallClockMs: Date.now() - startedAt,
    });
    store.updateMeta(id, { state: 'done', endedAt: new Date().toISOString() });
    return env;
  }

  const attempts: AttemptRecord[] = [];
  let finishedNormally = false;

  try {
    for (let i = 0; i < plan.candidates.length; i++) {
      const cand = plan.candidates[i]!;
      if (!cand.available) {
        attempts.push({ workerId: cand.workerId, outcome: 'skipped', ...(cand.skipReason ? { reason: cand.skipReason } : {}) });
        continue;
      }

      assertWorkerEnabled(cand.workerId, cand.worker!, cand.providerId!, cand.provider!);
      const resolved = continuation?.resolved ?? await resolveCandidate(cand, cfg);
      // A global effort scale would misinterpret each worker's declared levels.
      const declaredLevels = resolved.worker.reasoningEffortLevels ?? [];
      if (req.effortOverride !== undefined) {
        if (declaredLevels.length > 0 && !declaredLevels.includes(req.effortOverride)) {
          attempts.push({
            workerId: cand.workerId, outcome: 'skipped',
            reason: `--effort "${req.effortOverride}" is not a level of ${cand.workerId}; choose one of: ${declaredLevels.join(', ')}`,
          });
          continue;
        }
        resolved.worker = { ...resolved.worker, reasoningEffort: req.effortOverride };
      } else if (req.effortIntent === 'highest' && declaredLevels.length > 0) {
        // Effort catalogs are ordered weakest to strongest, so 'highest' uses the final declared level.
        resolved.worker = { ...resolved.worker, reasoningEffort: declaredLevels[declaredLevels.length - 1] };
      }
      const runtimeId = normalizeRuntimeId(resolved.worker.runtime);
      const runtime = runtimeRegistry[runtimeId];
      if (!runtime) {
        attempts.push({ workerId: cand.workerId, outcome: 'skipped', reason: `unknown runtime: ${resolved.worker.runtime}` });
        continue;
      }

      const pre = isInProcess(runtime) ? null : (runtime.preflight?.() ?? null);
      if (pre) {
        attempts.push({ workerId: cand.workerId, outcome: 'skipped', reason: pre.reason });
        store.appendEvent(id, {
          ts: Date.now(), stream: 'system', kind: 'output',
          raw: `skipped ${resolved.workerId}: ${pre.reason}`,
        });
        continue;
      }

      const budget = mergeBudget(cfg, plan.tierCfg, resolved.worker, req.budgetOverride);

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
          ts: Date.now(), stream: 'system', kind: 'output',
          raw: `fallback: ${routeLabel} advancing to ${resolved.workerId} (${attempts.length} prior attempt(s))`,
        });
      }

      const outcome = await runWorkerAttempt(id, resolved, runtime, budget, plan.tierCfg, req, cfg, continuation);

      const moreAvailableAhead = plan.candidates.slice(i + 1).some((c) => c.available);
      if (outcome.ran && outcome.shouldFallback && plan.fallback === 'auto' && moreAvailableAhead) {
        attempts.push({
          workerId: resolved.workerId, model: resolved.worker.model, outcome: 'failed-over',
          status: outcome.status, ...(firstErrType(outcome.errors) ? { errType: firstErrType(outcome.errors) } : {}),
          reason: outcome.stopReason,
        });
        store.appendEvent(id, {
          ts: Date.now(), stream: 'system', kind: 'output',
          raw: `worker ${resolved.workerId} failed (${outcome.stopReason}); falling over (${plan.tierName !== undefined ? 'tier.fallback' : 'model fallback'}: auto)`,
        });
        cleanupAttempt(req.cwd, outcome);
        continue;
      }

      attempts.push({
        workerId: resolved.workerId, model: resolved.worker.model, outcome: 'ran',
        status: outcome.status, ...(firstErrType(outcome.errors) ? { errType: firstErrType(outcome.errors) } : {}),
      });
      const env = finalizeAttempt(id, resolved, outcome, budget, req, cfg, startedAt, attempts, continuation?.info);
      store.updateMeta(id, { state: 'done', endedAt: new Date().toISOString() });
      finishedNormally = true;
      return env;
    }

    const detail = attempts.map((a) => `${a.workerId}: ${a.reason ?? a.outcome}`).join('; ');
    const env = finalize(id, 'rejected', baseMeta.workerId, baseMeta.model, baseMeta.runtime, {
      summary: req.tier ? `no available worker in tier "${req.tier}"` : `worker "${baseMeta.workerId}" is not available`,
      stopReason: `all candidates were skipped or unavailable (${detail || 'none'})`,
      errors: [{ type: 'internal', message: 'no available worker', ...(detail ? { detail } : {}) }],
      verification: SKIPPED,
      wallClockMs: Date.now() - startedAt,
      attempts: attemptsForEnvelope(attempts),
    });
    store.updateMeta(id, { state: 'done', endedAt: new Date().toISOString() });
    return env;
  } catch (err) {
    // Finalize the created record even when a configuration error must propagate to the CLI.
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    if (req.dirty) {
      try {
        const worktree = store.readMeta(id).worktree;
        if (worktree) removeDirtySnapshot(worktree);
      } catch {  }
    }
    const env = finalize(id, 'rejected', baseMeta.workerId, baseMeta.model, baseMeta.runtime, {
      summary: `worker "${baseMeta.workerId}" run failed before completion`,
      stopReason: `run failed before producing an envelope: ${err instanceof Error ? err.message : String(err)}`,
      errors: [{ type: 'internal', message: 'run failed before producing an envelope', detail }],
      verification: SKIPPED,
      wallClockMs: Date.now() - startedAt,
      attempts: attemptsForEnvelope(attempts),
    });
    store.updateMeta(id, { state: 'done', endedAt: new Date().toISOString() });
    if (err instanceof ConfigError) throw err;
    return env;
  } finally {
    rootChainSlot?.release();
    // Pruning and throttled global GC run only after the root chain slot is released.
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
    ts: Date.now(), stream: 'system', kind: 'output',
    raw: `budgets: wallClock ${Math.round(budget.wallClockMs / 1000)}s (api-oneshot: one HTTP call, no agent loop)`,
  });

  const result = await runtime.execute(ctx, { timeoutMs: budget.wallClockMs });

  store.appendEvent(id, {
    ts: Date.now(), stream: 'stdout', kind: 'result',
    raw: result.summary,
    ...(result.tokens ? { tokens: result.tokens } : {}),
  });

  recordAttemptAccounting(id, () => {
    if (result.status === 'completed') {
      recordWorkerOutcome(resolved.workerId, { kind: 'success' }, cfg);
    } else if (result.failure) {
      recordWorkerOutcome(resolved.workerId, {
        kind: 'provider-failure',
        class: result.failure.class,
        ...(result.failure.retryAfterMs !== undefined ? { retryAfterMs: result.failure.retryAfterMs } : {}),
        ...(result.failure.evidence ? { evidence: result.failure.evidence } : {}),
      }, cfg);
      if ((result.failure.class === 'rate-limit' || result.failure.class === 'auth') && resolved.apiKey) {
        const pool = loadSecretPools()[resolved.providerId];
        if (pool && pool.length > 1) {
          const raMs = result.failure.retryAfterMs;
          const until = Date.now() + (raMs && raMs > 0 ? raMs : cfg.defaults.keyCooldownMs);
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
    wallClockMs: Date.now() - attemptStart,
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
  try { update(); }
  catch (error) {
    const warning = `warning: worker accounting update failed: ${error instanceof Error ? error.message : String(error)}`;
    try { store.appendEvent(id, { ts: Date.now(), stream: 'system', kind: 'output', raw: warning }); }
    catch { console.error(warning); }
  }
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
  const attemptStart = Date.now();
  let externalLinks: string[] = [];

  const reject = (
    status: TerminalStatus,
    stopReason: string,
    errs: ErrorEntry[],
    worktree: string,
    pristine = '',
    noGit = false,
  ): AttemptOutcome => {
    return {
      ran: false, status, stopReason, errors: errs, externalLinks, verification: SKIPPED,
      summary: stopReason, messages: [], wallClockMs: Date.now() - attemptStart,
      diffStat: '', filesTouched: [], patch: '', worktree, pristine, noGit,
      dirty: req.dirty === true, shouldFallback: false,
    };
  };

  // Acquire provider before model to avoid deadlock, and acquire both before allocating disk.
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
        ts: Date.now(), stream: 'system', kind: 'output',
        raw: `queued: scope "${scope}" at capacity (${limit}); waiting for a free slot (${Math.round(ms / 1000)}s)`,
      });
    },
  });
  if (!providerSlot) {
    // Queue contention reflects capacity, not provider health, so it must not trigger fallback.
    return reject(
      'rejected',
      `queue timeout: scope "${scope}" stayed full for ${cfg.defaults.queueTimeoutSeconds}s`,
      [{ type: 'internal', message: `concurrency queue timeout (scope ${scope}, limit ${limit})` }],
      '',
    );
  }

  let modelSlot: SlotHandle | null = null;
  try {
    if (modelLimit > 0) {
      modelSlot = await acquireSlot(modelScope, {
        limit: modelLimit,
        runId: id,
        queueTimeoutMs: cfg.defaults.queueTimeoutSeconds * 1000,
        pollMs: cfg.defaults.queuePollSeconds * 1000,
        onWait: (ms) => {
          store.appendEvent(id, {
            ts: Date.now(), stream: 'system', kind: 'output',
            raw: `queued: model "${modelScope}" at capacity (${modelLimit}); waiting for a free slot (${Math.round(ms / 1000)}s)`,
          });
        },
      });
      if (!modelSlot) {
        return reject(
          'rejected',
          `queue timeout: model "${modelScope}" stayed full for ${cfg.defaults.queueTimeoutSeconds}s`,
          [{ type: 'internal', message: `concurrency queue timeout (model ${modelScope}, limit ${modelLimit})` }],
          '',
        );
      }
    }

    if (isInProcess(runtime)) {
      if (req.dirty === true) {
        throw new ConfigError('--dirty is not supported for a direct-API worker — it has no filesystem to snapshot');
      }
      return await runInProcessAttempt(id, resolved, runtime, budget, tier, req, cfg, attemptStart);
    }

    const dirty = req.dirty === true;
    const gitIsolation = dirty || useGitIsolation(req.cwd);

    let worktree = '';
    let pristine = '';
    let noGit = false;
    try {
      const wt = continuation ? { dir: continuation.root.worktree, baseCommit: continuation.root.baseCommit } : dirty
        ? createDirtySnapshot(req.cwd, id, { includeUntracked: req.includeUntracked === true })
        : gitIsolation ? createWorktree(req.cwd, id) : createWorkspace(req.cwd, id);
      if (gitIsolation && !dirty && !continuation) {
        const depsMode = req.deps ?? cfg.defaults.deps?.mode ?? 'copy';
        const copyConcurrency = cfg.defaults.deps?.copyConcurrency ?? 16;
        try {
          const depResult = await provisionNodeModules({
            repo: req.cwd,
            worktree: wt.dir,
            mode: depsMode,
            copyConcurrency,
          });
          if (depResult.kind === 'copied') {
            externalLinks = [...depResult.externalLinks];
          } else if (depResult.kind === 'skipped') {
            store.appendEvent(id, {
              ts: Date.now(), stream: 'system', kind: 'output',
              raw: 'dependencies skipped (deps.mode=none / --no-deps)',
            });
          }
        } catch (e) {
          try { removeWorktree(req.cwd, wt.dir); } catch {}
          return reject(
            'rejected',
            'dependency copy failed: ' + String(e instanceof Error ? e.message : e),
            [{ type: 'internal', message: 'dependency copy failed', detail: String(e) }],
            '',
          );
        }
        for (const entry of externalLinks) {
          store.appendEvent(id, {
            ts: Date.now(), stream: 'system', kind: 'output',
            raw: 'dependency link points outside the repository: ' + entry,
          });
        }
      }
      worktree = wt.dir;
      noGit = !gitIsolation;
      pristine = noGit ? pristineDir(req.cwd, id) : '';
      const checkoutInit: CheckoutState | undefined = gitIsolation && !dirty && !continuation
        ? {
            kind: 'present',
            protocolVersion: 2,
            rootRunId: id,
            worktree,
            lastUsedAt: new Date().toISOString(),
            sizeBytes: null,
            retention: cfg.defaults.worktreeRetention,
            continueTtlMs: cfg.defaults.continue?.keepWorktreeMs ?? 3_600_000,
          }
        : undefined;
      store.updateMeta(id, { worktree, baseCommit: wt.baseCommit, ...(checkoutInit ? { checkout: checkoutInit } : {}) });
    } catch (e) {
      return reject(
        'rejected',
        String(e instanceof Error ? e.message : e),
        [{ type: 'internal', message: dirty ? 'createDirtySnapshot failed' : gitIsolation ? 'createWorktree failed' : 'createWorkspace failed', detail: String(e) }],
        '',
      );
    }

    const resumedSession: RuntimeContext['session'] = continuation ? { ...continuation.session, mode: 'resume' } : undefined;
    const ctx: RuntimeContext = {
      brief: req.brief,
      worktree,
      ...(resumedSession ? { session: resumedSession } : {}),
      ...(dirty ? { dirty: true } : {}),
      resolved,
      tier,
      budget,
      ...(req.toolsOverride !== undefined ? { toolsOverride: req.toolsOverride } : {}),
      ...(cfg.defaults.tools !== undefined ? { defaultsTools: cfg.defaults.tools } : {}),
    };
    const spec = runtime.buildSpawn(ctx);
    let session = spec.session;
    let unexpectedSessionId: string | undefined;
    if (session) store.updateMeta(id, { session });

    if (continuation && runtime.id === 'opencode') {
      const invalid = checkOpenCodeSession(spec, continuation.session.id);
      if (invalid) {
        return reject('failed', invalid.reason, [{ type: invalid.errType, message: invalid.reason }], worktree, pristine, noGit);
      }
    }

    store.updateMeta(id, { state: 'preparing' });
    store.appendEvent(id, {
      ts: Date.now(), stream: 'system', kind: 'output',
      raw: `budget: wallClock ${Math.round(budget.wallClockMs / 1000)}s (time is the only limit; iterations are counted for stats, not capped)`,
    });

    // A retry needs a fresh event buffer so earlier errors cannot contaminate its result.
    type SpawnOk = { ok: true; exitCode: number | null; events: WorkerEvent[]; stdoutBuf: string; iterations: number; killInfo: KillInfo | null; lingered: boolean };
    type SpawnErr = { ok: false; msg: string; isEnoent: boolean };
    const runSpawn = async (): Promise<SpawnOk | SpawnErr> => {
      const events: WorkerEvent[] = [];
      let stdoutBuf = '';
      let lastEventTs = Date.now();
      let iterations = 0;
      let killInfo: KillInfo | null = null;
      let killing: Promise<unknown> | null = null;
      let lingerTimer: NodeJS.Timeout | undefined;
      let lingered = false;
      let proc: SpawnedProc;
      store.appendEvent(id, {
        ts: Date.now(), stream: 'system', kind: 'output',
        raw: describeSpawn(spec, resolved.apiKey),
      });
      try {
        proc = spawnStreaming(spec, (line, stream) => {
          const ev = runtime.parseLine(line, stream);
          const sessionId = runtime.sessionId?.([ev]);
          if (continuation && runtime.id === 'opencode' && sessionId && sessionId !== continuation.session.id) {
            unexpectedSessionId = sessionId;
          } else if (sessionId && session?.id !== sessionId) {
            session = { id: sessionId, source: 'parsed',
              ...(spec.env.CLAUDE_CONFIG_DIR ? { configDir: spec.env.CLAUDE_CONFIG_DIR } : {}) };
            store.updateMeta(id, { session });
          }
          ev.ts = Date.now();
          lastEventTs = ev.ts;
          // Terminal result messages are summaries, not additional model turns.
          if (ev.kind === 'turn') iterations += 1;
          const prev = events[events.length - 1];
          if (
            ev.delta === true && prev?.delta === true &&
            prev.stream === ev.stream && prev.kind === ev.kind &&
            (prev.text?.length ?? 0) < MERGED_DELTA_CAP
          ) {
            prev.text = (prev.text ?? '') + (ev.text ?? '');
            prev.ts = ev.ts;
          } else {
            events.push(ev);
          }
          store.appendEvent(id, ev);
          if (stream === 'stdout' && ev.kind !== 'noise') stdoutBuf += line + '\n';
          if (!lingerTimer && runtime.endsRun?.(ev)) {
            lingerTimer = setTimeout(() => {
              if (killInfo || killing) return;
              lingered = true;
              store.appendEvent(id, {
                ts: Date.now(), stream: 'system', kind: 'output',
                raw: `worker still running ${TURN_DONE_GRACE_MS / 1000}s after its final turn; stopping it`,
              });
              killing = killTree(proc.pid);
            }, TURN_DONE_GRACE_MS);
            lingerTimer.unref();
          }
        });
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
        getDiffHash: () => dirty ? '' : noGit ? workspaceDiffHash(pristine, worktree) : diffHash(worktree),
        getLastEventTs: () => lastEventTs,
        onKill: (reason, diagnosis) => {
          if (killInfo === null) killInfo = { reason, diagnosis };
          killing = killTree(proc.pid);
        },
      });
      checkpointer.start();
      const stopSignals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'];
      const onStop = (signal: NodeJS.Signals): void => {
        if (!killInfo) killInfo = { reason: 'manual-kill', diagnosis: `delegator was stopped (${signal})` };
        killing = killTree(proc.pid);
      };
      for (const signal of stopSignals) process.on(signal, onStop);
      try {
        const res = await proc.wait();
        checkpointer.stop();
        if (killing) await killing;
        if (!killInfo && store.killRequested(id)) {
          killInfo = { reason: 'manual-kill', diagnosis: 'killed manually (dlg kill)' };
        }
        // The kill after a finished turn is ours, so its exit code says nothing about the work.
        const exitCode = lingered && !killInfo ? 0 : res.exitCode;
        return { ok: true, exitCode, events, stdoutBuf, iterations, killInfo, lingered: lingered && !killInfo };
      } catch (e) {
        checkpointer.stop();
        const msg = String(e instanceof Error ? e.message : e);
        return { ok: false, msg, isEnoent: msg.includes('ENOENT') };
      } finally {
        clearTimeout(lingerTimer);
        for (const signal of stopSignals) process.off(signal, onStop);
      }
    };

    // Retrying a partial patch could repeat work, so only a clean attempt may retry.
    const errors: ErrorEntry[] = [];
    let exitCode: number | null = null;
    let events: WorkerEvent[] = [];
    let stdoutBuf = '';
    let iterations = 0;
    let killInfo: KillInfo | null = null;
    let lingered = false;
    let patch = '';
    let incrementalPatch = '';
    let incrementalDiffStat = '';
    let sessionNotFound = false;
    let diffStat = '';
    let filesTouched: string[] = [];
    let extractFailed = false;
    let providerFailure: FailureVerdict | null = null;
    let exitVerdict: ReturnType<NonNullable<WorkerRuntimeAdapter['classifyExit']>> = null;
    let retries = 0;

    for (;;) {
      const spawned = await runSpawn();
      if (!spawned.ok) {
        return reject(
          'rejected',
          spawned.msg,
          [{ type: spawned.isEnoent ? 'cli-missing' : 'internal', message: spawned.msg }],
          worktree,
          pristine,
          noGit,
        );
      }
      ({ exitCode, events, stdoutBuf, iterations, killInfo, lingered } = spawned);

      store.updateMeta(id, { state: 'collecting' });
      patch = ''; diffStat = ''; filesTouched = []; extractFailed = false;
      if (!dirty) {
        try {
          const p = noGit ? extractWorkspacePatch(pristine, worktree) : extractPatch(worktree);
          patch = p.patch;
          diffStat = p.diffStat;
          filesTouched = p.filesTouched;
          if (continuation) {
            const incremental = extractPatch(worktree, continuation.parentTree);
            incrementalPatch = incremental.patch;
            incrementalDiffStat = incremental.diffStat;
          }
        } catch (e) {
          extractFailed = true;
          errors.push({ type: 'internal', message: 'patch extraction failed', detail: String(e) });
        }
      }

      // Some CLIs emit a structured failure with exit code zero; process status alone is insufficient.
      providerFailure = null;
      exitVerdict = null;
      if (!killInfo) {
        if (exitCode !== 0) {
          exitVerdict = runtime.classifyExit?.(exitCode, events) ?? null;
          if (!exitVerdict) providerFailure = classifyFailure(failureText(events));
        }
        if (!exitVerdict && !providerFailure) {
          const errorText = errorSignalText(events);
          if (errorText) providerFailure = classifyFailure(errorText) ?? genericErrorSignal(errorText);
        }
      }

      sessionNotFound = !!unexpectedSessionId || !!(continuation && (exitCode !== 0 || errorSignalText(events)) && runtime.session?.notFoundPattern
        && new RegExp(runtime.session.notFoundPattern, 'i').test(failureText(events)));
      if (sessionNotFound) providerFailure = null;
      const remainingMs = budget.wallClockMs - (Date.now() - attemptStart);
      const plan = retryPlan(providerFailure, !(continuation ? incrementalPatch : patch).trim(), retries, cfg.defaults.retries, remainingMs);
      if (plan.retry && providerFailure) {
        retries += 1;
        const cap = providerFailure.class === 'rate-limit' ? cfg.defaults.retries.rateLimit : cfg.defaults.retries.server;
        store.appendEvent(id, {
          ts: Date.now(), stream: 'system', kind: 'output',
          raw: `transient ${providerFailure.class} from ${resolved.workerId}; retry ${retries}/${cap} after ${Math.round(plan.delayMs / 1000)}s`,
        });
        await sleep(plan.delayMs);
        continue;
      }
      break;
    }

    store.updateMeta(id, { state: 'verifying' });
    const verification = dirty
      ? skippedAll('dirty review snapshot — verification disabled')
      : patch.trim()
      ? runVerification(cfg.verify, worktree, path.dirname(store.eventsPath(id)))
      : skippedAll('no patch produced — nothing to verify');
    const verifyFailed = [verification.build, verification.test, verification.lint]
      .some((c) => c.status === 'failed');
    if (verifyFailed) {
      errors.push({ type: 'verification-failed', message: 'one or more verification commands failed in the worktree' });
    }

    const usage = runtime.finalUsage(events);
    const tokens = sessionNotFound ? usage.tokens : usageSince(usage.tokens, continuation?.usageBefore);
    const workerSummary = runtime.finalSummary(stdoutBuf, events);

    const ki = killInfo;
    const retrySuffix = retries > 0 ? ` after ${retries} retr${retries === 1 ? 'y' : 'ies'}` : '';
    let status: TerminalStatus;
    let stopReason: string;
    if (ki) {
      if (ki.reason === 'timeout') status = 'killed-timeout';
      else if (ki.reason === 'manual-kill') status = 'killed-manual';
      else status = 'killed-no-progress';
      stopReason = ki.diagnosis;
      errors.push({ type: ki.reason, message: ki.diagnosis });
    } else if (sessionNotFound) {
      status = 'failed';
      stopReason = unexpectedSessionId
        ? `backend returned session ${unexpectedSessionId} instead of requested session ${continuation?.session.id}`
        : `backend session ${continuation?.session.id} was not found`;
      errors.push({ type: 'continue-session-not-found', message: stopReason, detail: failureText(events) });
    } else if (exitVerdict) {
      status = exitVerdict.status;
      stopReason = exitVerdict.stopReason;
      errors.push({ type: exitVerdict.errType, message: exitVerdict.stopReason });
    } else if (providerFailure) {
      status = 'failed';
      const source = exitCode === 0 ? 'worker emitted an error event' : `worker exited (code ${exitCode})`;
      stopReason = `${source}${retrySuffix}: ${providerFailure.reason}`;
      errors.push({ type: providerFailure.errType, message: providerFailure.reason, ...(providerFailure.evidence ? { detail: providerFailure.evidence } : {}) });
    } else if (exitCode !== 0) {
      status = 'failed';
      stopReason = 'worker exited with code ' + String(exitCode);
      const stderr = events.filter((e) => e.stream === 'stderr').map((e) => e.raw).join('\n');
      errors.push({ type: 'worker-crash', message: stopReason, detail: stderr });
    } else if (verifyFailed) {
      status = 'partial';
      stopReason = 'worker finished but verification failed';
    } else if (extractFailed) {
      // Patch extraction failure must not discard the worker's recoverable changes.
      status = 'failed';
      stopReason = noGit
        ? 'worker exited 0 but patch extraction failed'
        : 'worker exited 0 but patch extraction failed — work is preserved in the worktree, not lost';
    } else {
      status = 'completed';
      stopReason = lingered ? `worker finished; stopped ${TURN_DONE_GRACE_MS / 1000}s after its final turn because it did not exit` : 'worker finished';
    }

    const sandboxVerdict = runtime.assessSandbox?.(events, worktree) ?? null;
    if (sandboxVerdict && !sandboxVerdict.confined) {
      errors.push({ type: 'isolation-unverified', message: 'worker ran without an enforcing worktree sandbox', detail: sandboxVerdict.detail });
      if (status === 'completed' || status === 'partial') {
        status = 'failed';
        stopReason = `sandbox not enforced: ${sandboxVerdict.detail}. Refusing to trust this result.`;
      } else {
        stopReason += ` · also ran without an enforcing sandbox`;
      }
    }

    // A worker that changes its verification inputs cannot supply an independent pass/fail verdict.
    const judgeTouched = touchesSensitive(filesTouched, DEFAULT_JUDGE_GLOBS);
    if (judgeTouched && (status === 'completed' || status === 'partial')) {
      errors.push({
        type: 'judge-tampered',
        message: `worker modified a file that judges it (${judgeTouched}); verification ran against the worker's own tests/oracles and cannot be trusted`,
        detail: `The judge in this patch is not frozen. Review the diff before applying — first matching judge file: ${judgeTouched}`,
      });
      status = 'requires-review';
      stopReason = noGit
        ? `verification is not trustworthy: the patch edits a file that judges it (${judgeTouched}). Inspect the patch, then \`dlg apply\` if correct.`
        : `verification is not trustworthy: the patch edits a file that judges it (${judgeTouched}). Patch kept in the worktree for review — inspect, then \`dlg apply\` if correct.`;
    }

    // Crashes, manual stops, and capacity errors do not establish a provider outage.
    recordAttemptAccounting(id, () => {
      if (status === 'completed' || status === 'partial' || status === 'requires-review') {
        recordWorkerOutcome(resolved.workerId, { kind: 'success' }, cfg);
      } else if (providerFailure) {
        recordWorkerOutcome(resolved.workerId, {
          kind: 'provider-failure',
          class: providerFailure.class,
          ...(providerFailure.retryAfterMs !== undefined ? { retryAfterMs: providerFailure.retryAfterMs } : {}),
          ...(providerFailure.evidence ? { evidence: providerFailure.evidence } : {}),
        }, cfg);
        // One exhausted or revoked key must not make the other keys in a provider pool unusable.
        if ((providerFailure.class === 'rate-limit' || providerFailure.class === 'auth') && resolved.apiKey) {
          const pool = loadSecretPools()[resolved.providerId];
          if (pool && pool.length > 1) {
            const raMs = providerFailure.retryAfterMs;
            const until = Date.now() + (raMs && raMs > 0 ? raMs : cfg.defaults.keyCooldownMs);
            parkKey(resolved.providerId, resolved.apiKey, until, providerFailure.class);
          }
        }
      }
    });

    return {
      ran: true,
      status,
      stopReason,
      errors,
      externalLinks,
      verification,
      summary: ki ? ki.diagnosis + '\n---\nlast worker output:\n' + workerSummary : workerSummary,
      messages: runtime.messages ? runtime.messages(events) : workerMessages(events),
      wallClockMs: Date.now() - attemptStart,
      ...(tokens ? { tokens } : {}),
      iterations: usage.iterations ?? (iterations > 0 ? iterations : undefined),
      diffStat,
      filesTouched,
      patch,
      ...(continuation ? { incrementalPatch, incrementalDiffStat } : {}),
      worktree,
      pristine,
      noGit,
      dirty,
      shouldFallback: providerFailure !== null,
    };
  } finally {
    try { modelSlot?.release(); }
    finally { providerSlot.release(); }
  }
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
  const patchFile = outcome.patch.trim() ? store.writePatch(id, outcome.patch) : undefined;
  // Hash the exact saved patch so the receipt identifies the bytes a reviewer can apply.
  const patchSha256 = outcome.patch.trim() ? createHash('sha256').update(outcome.patch).digest('hex') : undefined;
  const baseCommit = store.readMeta(id).baseCommit;
  const incrementalPatchFile = outcome.incrementalPatch !== undefined
    ? store.writeIncrementalPatch(id, outcome.incrementalPatch) : undefined;

  let applied = false;
  let appliedPatchKind: Envelope['changes']['appliedPatchKind'];
  if (outcome.status === 'completed' && patchFile && req.policy === 'auto') {
    const sensitive = touchesSensitive(outcome.filesTouched, cfg.privacy.sensitivePaths);
    const lines = countDiffLines(outcome.diffStat);
    if (sensitive) {
      errors.push({ type: 'internal', message: 'auto-apply downgraded to review: sensitive path touched (' + sensitive + ')' });
    } else if (outcome.filesTouched.length > cfg.defaults.autoApply.maxFiles || lines > cfg.defaults.autoApply.maxLines) {
      errors.push({ type: 'internal', message: 'auto-apply downgraded to review: diff exceeds thresholds (' + String(outcome.filesTouched.length) + ' files, ' + String(lines) + ' lines)' });
    } else {
      try {
        const chosen = selectChainPatch(store.readMeta(id), patchFile, incrementalPatchFile);
        if (fs.readFileSync(chosen.file, 'utf8').trim()) {
          if (baseCommit === 'no-git') applyWorkspacePatch(req.cwd, chosen.file);
          else applyPatch(req.cwd, chosen.file);
        }
        appliedPatchKind = chosen.kind;
        applied = true;
      } catch (e) {
        errors.push({
          type: e instanceof ContinueError ? e.type : 'patch-conflict',
          message: 'git apply failed',
          detail: String(e),
        });
      }
    }
  }

  let keepWorktree = false;
  if (outcome.dirty) {
    keepWorktree = false;
  } else if (!outcome.noGit && outcome.worktree) {
    const wr = cfg.defaults.worktreeRetention;
    const cleanlyDone = outcome.status === 'completed';
    keepWorktree =
      wr === 'keep' ? !applied
      : wr === 'on-finish' ? false
      : !cleanlyDone && !applied;
  }

  if (store.keepContinuationWorktree(store.readMeta(id), cfg)) keepWorktree = true;

  // Capture cleanup warnings before finalization so the envelope and journal describe the same outcome.
  const cleanupWarning = reclaimAttemptWorkspace(outcome, req.cwd, keepWorktree);
  if (!keepWorktree && !outcome.dirty && !outcome.noGit) store.removeSessionConfig(store.readMeta(id));
  if (!outcome.dirty && !outcome.noGit && outcome.worktree) {
    const currentMeta = store.readMeta(id);
    const rootId = currentMeta.rootRunId ?? id;
    const nowIso = new Date().toISOString();
    const checkoutState: CheckoutState = keepWorktree
      ? {
          kind: 'present',
          protocolVersion: 2,
          rootRunId: rootId,
          worktree: outcome.worktree,
          lastUsedAt: nowIso,
          sizeBytes: null,
          retention: cfg.defaults.worktreeRetention,
          continueTtlMs: cfg.defaults.continue?.keepWorktreeMs ?? 3_600_000,
        }
      : {
          kind: 'reclaimed',
          rootRunId: rootId,
          reclaimedAt: nowIso,
          reason: applied ? 'applied' : cfg.defaults.worktreeRetention === 'on-finish' ? 'on-finish' : 'clean-finish',
          freedBytes: 0,
        };
    try { store.updateMeta(rootId, { checkout: checkoutState }); } catch {  }
  }
  const finalErrors: ErrorEntry[] = cleanupWarning
    ? [...errors, { type: 'internal', message: cleanupWarning }]
    : errors;
  for (const entry of outcome.externalLinks) {
    finalErrors.push({ type: 'internal', message: 'dependency link points outside the repository: ' + entry });
  }

  return finalize(id, outcome.status, resolved.workerId, resolved.worker.model, normalizeRuntimeId(resolved.worker.runtime), {
    summary: outcome.summary,
    messages: outcome.messages,
    stopReason: outcome.stopReason,
    errors: finalErrors,
    verification: outcome.verification,
    wallClockMs: Date.now() - startedAt,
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
    worktree: keepWorktree && outcome.worktree ? outcome.worktree : undefined,
    attempts: attemptsForEnvelope(attempts),
    continuation,
    incrementalPatchFile,
    incrementalDiffStat: outcome.incrementalDiffStat,
  });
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
      ...(x.incrementalPatchFile ? { incrementalPatchFile: x.incrementalPatchFile,
        incrementalDiffStat: x.incrementalDiffStat } : {}),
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

function selectChainPatch(meta: RunMeta, cumulative?: string, incremental?: string):
  { file: string; kind: NonNullable<Envelope['changes']['appliedPatchKind']> } {
  const applied = store.runChain(meta.id).filter((m) => m.id !== meta.id && store.readEnvelope(m.id)?.changes.applied);
  if (applied.length > 0) {
    const parent = applied[0];
    if (applied.length !== 1 || parent?.id !== meta.parentRunId) {
      throw new ContinueError('apply-chain-conflict',
        `apply-chain-conflict: run ${parent?.id} is applied; dlg undo ${parent?.id} before dlg apply ${meta.id}`);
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
    } catch {  }
  }
  if (config) store.autoGcIfDue(config);
  return env;
}

// Reverse application must fail without modifying files if the working tree no longer matches.
export function undoRun(id: string): Envelope {
  const meta = store.readMeta(id);
  const env = store.readEnvelope(id);
  if (!env) throw new Error('run ' + id + ' has no envelope yet');
  if (!env.changes.applied) throw new Error('run ' + id + ' was not applied — nothing to undo');
  // Include unapplied intermediates so deeper applied descendants still block undo.
  const descendantIds = new Set([id]);
  const appliedDescendants: string[] = [];
  for (const member of store.runChain(id)) {
    if (!member.parentRunId || !descendantIds.has(member.parentRunId)) continue;
    descendantIds.add(member.id);
    if (store.readEnvelope(member.id)?.changes.applied) appliedDescendants.push(member.id);
  }
  if (appliedDescendants.length > 0) {
    throw new ContinueError('apply-chain-conflict',
      `apply-chain-conflict: cannot undo run ${id}; first undo applied continuations in this order: `
      + appliedDescendants.reverse().map((childId) => `dlg undo ${childId}`).join(', '));
  }
  if (!env.changes.patchFile) throw new Error('run ' + id + ' has no patch on record to reverse');
  const patchFile = env.changes.appliedPatchKind === 'incremental' ? env.changes.incrementalPatchFile : env.changes.patchFile;
  if (!patchFile) throw new Error('run ' + id + ' has no applied patch on record to reverse');
  try {
    if (fs.readFileSync(patchFile, 'utf8').trim()) {
      if (meta.baseCommit === 'no-git') reverseApplyWorkspacePatch(meta.request.cwd, patchFile);
      else reverseApplyPatch(meta.request.cwd, patchFile);
    }
  } catch (e) {
    throw new Error(
      'could not cleanly reverse run ' + id + ' — the tree likely changed since it was applied; '
      + 'nothing was modified. Resolve by hand if needed (patch: ' + env.changes.patchFile + '). '
      + String(e instanceof Error ? e.message : e),
    );
  }
  env.changes.applied = false;
  store.writeEnvelope(id, env);
  return env;
}
