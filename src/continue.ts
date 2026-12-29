import { ConfigError, normalizeRuntimeId } from './config.js';
import { getRuntimePorts } from './default-ports.js';
import { type RuntimePorts } from './ports.js';
import { isWorkerDisabled, resolveCandidate, resolveWorkerHandle, workerInfo } from './registry.js';
import { buildRuntimeRegistry } from './runtimes/index.js';
import { acquireSlot, type SlotHandle } from './semaphore.js';
import * as store from './runstore.js';
import { ContinueError, readChainEnvelope } from './chain-apply.js';
import { executeRun, finalize, SKIPPED } from './runner.js';
import type {
  AnyRuntime,
  BudgetSpec,
  DelegatorConfig,
  Envelope,
  ErrorEntry,
  InProcessRuntime,
  Policy,
  ReasoningEffort,
  ResolvedWorker,
  RunMeta,
  TokenUsage,
  WorkerEvent,
  WorkerRuntimeAdapter,
} from './types.js';

function isInProcess(r: AnyRuntime): r is InProcessRuntime {
  return typeof (r as InProcessRuntime).execute === 'function';
}

export interface ContinueRequest {
  parentRunId: string;
  brief: string;
  cwd: string;
  policy: Policy;
  budgetOverride?: Partial<BudgetSpec>;
  effortOverride?: ReasoningEffort;
  ports?: RuntimePorts;
  onStart?(info: NonNullable<Envelope['continuation']>, workerId: string): void;
}

export interface RunContinuation {
  root: RunMeta;
  session: NonNullable<RunMeta['session']>;
  parentTree?: string;
  resolved: ResolvedWorker;
  info: NonNullable<Envelope['continuation']>;
  usageBefore?: TokenUsage | undefined;
}

function sessionUsageBefore(
  parentId: string,
  runtime: WorkerRuntimeAdapter,
  ports: RuntimePorts,
): TokenUsage | undefined {
  for (const m of store.runChain(parentId, ports).reverse()) {
    const events = store.readEventsTail(m.id, Infinity, ports).flatMap((line) => {
      try {
        return [JSON.parse(line) as WorkerEvent];
      } catch (err) {
        if (err instanceof SyntaxError) return [];
        throw err;
      }
    });
    const { tokens } = runtime.finalUsage(events);
    if (tokens) return tokens;
  }
  return undefined;
}

export function usageSince(now: TokenUsage | undefined, before: TokenUsage | undefined): TokenUsage | undefined {
  if (!now || !before || (now.total ?? 0) <= (before.total ?? 0)) return now;
  const since: TokenUsage = {};
  for (const key of ['input', 'output', 'reasoning', 'total'] as const) {
    const value = now[key];
    if (value !== undefined) since[key] = Math.max(0, value - (before[key] ?? 0));
  }
  return since;
}

export function validateContinuePreconditions(
  parent: RunMeta,
  parentEnvelope: Envelope | null,
  runtimeId: string,
  runtime: AnyRuntime | undefined,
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
  return parent.session;
}

export function checkContinueWorker(
  parent: RunMeta,
  workerId: string,
  model: string | undefined,
  cfg: DelegatorConfig,
  ports: RuntimePorts = getRuntimePorts(),
): { worker: NonNullable<ReturnType<typeof resolveWorkerHandle>>; provider: DelegatorConfig['providers'][string] } {
  const worker = resolveWorkerHandle(workerId, cfg, ports);
  const info = workerInfo(workerId, cfg, undefined, ports);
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

interface RejectedContinuationContext {
  readonly req: ContinueRequest;
  readonly parent: RunMeta;
  readonly root: RunMeta;
  readonly cfg: DelegatorConfig;
  readonly workerId: string;
  readonly model: string | undefined;
  readonly runtimeId: string;
  readonly type: ErrorEntry['type'];
  readonly message: string;
  readonly ports: RuntimePorts;
}

function buildRejectedContinuation(ctx: RejectedContinuationContext): Envelope {
  const { req, parent, root, cfg, workerId, model, runtimeId, type, message, ports } = ctx;
  const meta = store.createRun(
    {
      ...parent,
      id: store.newRunId(),
      createdAt: new Date(ports.clock.now()).toISOString(),
      state: 'preparing',
      ownerPid: ports.pid ?? process.pid,
      pid: undefined,
      endedAt: undefined,
      parentRunId: parent.id,
      rootRunId: root.id,
      worktree: '',
      workerId,
      model,
      runtime: runtimeId,
      request: { cwd: req.cwd, workerId, policy: req.policy, budget: cfg.defaults.budget },
    },
    req.brief,
    store.newRunId,
    ports,
  );
  const env = finalize(meta.id, 'rejected', workerId, model, runtimeId, {
    summary: message,
    stopReason: message,
    errors: [{ type, message }],
    verification: SKIPPED,
    wallClockMs: 0,
    ports,
  });
  store.updateMeta(meta.id, { state: 'done', endedAt: new Date(ports.clock.now()).toISOString() }, ports);
  return env;
}

export function buildContinuationState(
  parent: RunMeta,
  root: RunMeta,
  isDirty: boolean,
  session: NonNullable<RunMeta['session']>,
  resolved: ResolvedWorker,
  runtime: WorkerRuntimeAdapter,
  cfg: DelegatorConfig,
  ports: RuntimePorts = getRuntimePorts(),
): RunContinuation {
  const endedRef = parent.endedAt ?? parent.createdAt;
  const sessionAgeMs = Math.max(0, ports.clock.now() - new Date(endedRef).getTime());
  const depth = store
    .runChain(parent.id, ports)
    .filter((m) => readChainEnvelope(m, ports)?.status !== 'rejected').length;
  return {
    root,
    session,
    resolved,
    parentTree: isDirty ? undefined : ports.workspace.captureTree(root.worktree),
    info: {
      parentRunId: parent.id,
      rootRunId: root.id,
      depth,
      sessionId: session.id,
      sessionAgeMs,
      cacheLikelyWarm: sessionAgeMs <= cfg.defaults.continue.cacheTtlWarnMs,
    },
    usageBefore: runtime.sessionTotalUsage ? sessionUsageBefore(parent.id, runtime, ports) : undefined,
  };
}

export function validateChainLockAndHead(
  parent: RunMeta,
  root: RunMeta,
  workerId: string,
  chainSlot: SlotHandle | null,
  ports: RuntimePorts = getRuntimePorts(),
): void {
  if (!chainSlot) throw new ContinueError('continue-locked', `chain ${root.id} is already being continued`);
  if (!root.worktree || !ports.fs.existsSync(root.worktree)) {
    throw new ContinueError(
      'continue-worktree-gone',
      `worktree is gone; start a new run: dlg run -w ${workerId} -f brief.md`,
    );
  }
  const head = store.chainHead(parent.id, ports);
  if (head.id !== parent.id) {
    throw new ContinueError('continue-not-chain-head', `continue chain head ${head.id} instead of ${parent.id}`);
  }
  if (store.runChain(parent.id, ports).some((m) => m.state !== 'done')) {
    throw new ContinueError('continue-locked', `chain ${root.id} has an active run`);
  }
}

interface ValidatedContinueContext {
  readonly req: ContinueRequest;
  readonly parent: RunMeta;
  readonly parentEnvelope: Envelope | null;
  readonly root: RunMeta;
  readonly workerId: string;
  readonly model: string | undefined;
  readonly runtimeId: string;
  readonly cfg: DelegatorConfig;
  readonly registry: Record<string, AnyRuntime>;
  readonly ports: RuntimePorts;
}

async function runValidatedContinue(ctx: ValidatedContinueContext): Promise<Envelope> {
  const { req, parent, parentEnvelope, root, workerId, model, runtimeId, cfg, registry, ports } = ctx;
  const runtime = registry[normalizeRuntimeId(runtimeId)];
  const session = validateContinuePreconditions(parent, parentEnvelope, runtimeId, runtime);
  const isDirty = root.request.dirty === true;
  const chainSlot = await acquireSlot(
    store.chainLockScope(store.currentProjectKey(ports), root.id),
    {
      limit: 1,
      runId: root.id,
      queueTimeoutMs: 0,
      pollMs: 0,
    },
    ports,
  );
  try {
    validateChainLockAndHead(parent, root, workerId, chainSlot, ports);
    const { worker, provider } = checkContinueWorker(parent, workerId, model, cfg, ports);
    const resolved = await resolveCandidate(
      {
        workerId,
        available: true,
        provider,
        providerId: parent.providerId,
        worker: { ...worker, model, runtime: runtimeId, reasoningEffort: parent.reasoningEffort },
      },
      cfg,
      ports,
    );
    const continuation = buildContinuationState(
      parent,
      root,
      isDirty,
      session,
      resolved,
      runtime as WorkerRuntimeAdapter,
      cfg,
      ports,
    );
    req.onStart?.(continuation.info, workerId);
    return await executeRun(
      { ...req, workerId, dirty: isDirty, policy: isDirty ? 'review' : req.policy, ports },
      cfg,
      registry,
      continuation,
    );
  } finally {
    chainSlot?.release();
  }
}

export async function executeContinue(
  req: ContinueRequest,
  cfg: DelegatorConfig,
  runtimes?: Record<string, AnyRuntime>,
): Promise<Envelope> {
  const ports = store.setRunsProject(req.cwd, req.ports ?? getRuntimePorts());
  const parent = store.readMeta(req.parentRunId, ports);
  const parentEnvelope = readChainEnvelope(parent, ports);
  const root = store.readMeta(parent.rootRunId ?? parent.id, ports);
  const workerId = parentEnvelope?.workerId ?? parent.workerId;
  const model = parentEnvelope?.model ?? parent.model;
  const runtimeId = parentEnvelope?.runtime ?? parent.runtime;
  const registry = runtimes ?? buildRuntimeRegistry(cfg, ports);
  try {
    return await runValidatedContinue({
      req,
      parent,
      parentEnvelope,
      root,
      workerId,
      model,
      runtimeId,
      cfg,
      registry,
      ports,
    });
  } catch (err) {
    if (err instanceof ContinueError) {
      return buildRejectedContinuation({
        req,
        parent,
        root,
        cfg,
        workerId,
        model,
        runtimeId,
        type: err.type,
        message: err.message,
        ports,
      });
    }
    if (err instanceof ConfigError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    return buildRejectedContinuation({
      req,
      parent,
      root,
      cfg,
      workerId,
      model,
      runtimeId,
      type: 'internal',
      message,
      ports,
    });
  }
}
