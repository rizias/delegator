import type { z } from 'zod';
import type {
  BudgetSpecSchema,
  NormalizedDelegatorConfigSchema,
  NormalizedModelConfigSchema,
  NormalizedProviderConfigSchema,
  NormalizedTierConfigSchema,
  NormalizedWorkerConfigSchema,
  ProviderAuthSchema,
  ProviderProtocolSchema,
  RuntimeArgSchema,
  RuntimeDescriptorSchema,
  VerifyCommandSchema,
  VerifySpecSchema,
  WorkerCardSchema,
} from './config.js';

declare const runIdBrand: unique symbol;
declare const projectKeyBrand: unique symbol;
export type RunId = string & { readonly [runIdBrand]: true };
export type ProjectKey = string & { readonly [projectKeyBrand]: true };

export type TerminalStatus =
  | 'completed'
  | 'partial'
  | 'requires-review'
  | 'failed'
  | 'killed-timeout'
  | 'killed-no-progress'
  | 'killed-manual'
  | 'rejected';

export type RunState = 'queued' | 'preparing' | 'running' | 'collecting' | 'verifying' | 'awaiting-approval' | 'done';

export type Policy = 'auto' | 'review' | 'plan-first';
export type DepsMode = 'copy' | 'none';
export type ReclaimReason =
  | 'applied'
  | 'clean-finish'
  | 'on-finish'
  | 'ttl'
  | 'budget'
  | 'abandoned'
  | 'dirty'
  | 'no-git'
  | 'manual'
  | 'orphan-trash';

export type CheckoutState =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'present';
      readonly protocolVersion: 2;
      readonly rootRunId: string;
      readonly worktree: string;
      readonly lastUsedAt: string;
      readonly sizeBytes: number | null;
      readonly retention: 'keep-unfinished' | 'on-finish' | 'keep';
      readonly continueTtlMs: number;
    }
  | {
      readonly kind: 'reclaiming';
      readonly rootRunId: string;
      readonly trashPath: string;
      readonly reason: ReclaimReason;
      readonly startedAt: string;
    }
  | {
      readonly kind: 'reclaimed';
      readonly rootRunId: string;
      readonly reclaimedAt: string;
      readonly reason: ReclaimReason;
      readonly freedBytes: number;
    };
export type RuntimeId = 'claude' | 'codex' | 'opencode' | 'pi' | 'api' | (string & {});
export type ProviderProtocol = z.infer<typeof ProviderProtocolSchema>;
export type ProviderAuth = z.infer<typeof ProviderAuthSchema>;

export type BudgetSpec = z.infer<typeof BudgetSpecSchema>;
export type ProviderConfig = z.infer<typeof NormalizedProviderConfigSchema>;
export type WorkerCard = z.infer<typeof WorkerCardSchema>;

export type ReasoningEffort = string;

export type RuntimeArg = z.infer<typeof RuntimeArgSchema>;
export type RuntimeDescriptor = z.infer<typeof RuntimeDescriptorSchema>;
export type ModelConfig = z.infer<typeof NormalizedModelConfigSchema>;
export type WorkerConfig = z.infer<typeof NormalizedWorkerConfigSchema>;
export type TierConfig = z.infer<typeof NormalizedTierConfigSchema>;
export type VerifyCommand = z.infer<typeof VerifyCommandSchema>;
export type VerifySpec = z.infer<typeof VerifySpecSchema>;
export type DelegatorConfig = z.infer<typeof NormalizedDelegatorConfigSchema>;

export type WorkerStatus = 'available' | 'degraded' | 'unavailable' | 'unconfigured' | 'restricted' | 'disabled';

export interface WorkerInfo {
  id: string;
  status: WorkerStatus;
  reason?: string;
  provider: string;
  model?: string;
  runtime: RuntimeId;
  tierMembership: string[];
  card?: WorkerCard;
  contextWindow?: number;
  price?: { inPerMtok?: number; outPerMtok?: number };
  canonicalHandle?: string;
}

export interface RunRequest {
  workerId?: string;
  tier?: string;
  brief: string;
  cwd: string;
  policy: Policy;
  budget: BudgetSpec;
  tools?: string[];
  dirty?: boolean;
  includeUntracked?: boolean;
  deps?: DepsMode;
}

export interface ResolvedWorker {
  workerId: string;
  worker: WorkerConfig;
  provider: ProviderConfig;
  providerId: string;
  apiKey?: string;
}

export interface RunMeta {
  reasoningEffort?: string;
  id: string;
  createdAt: string;
  state: RunState;
  request: Omit<RunRequest, 'brief'>;
  workerId: string;
  providerId: string;
  model?: string;
  runtime: RuntimeId;
  worktree: string;
  baseCommit: string;
  pid?: number;
  ownerPid?: number;
  endedAt?: string;
  parentRunId?: string;
  rootRunId?: string;
  session?: {
    id: string;
    source: 'preassigned' | 'parsed';
    configDir?: string;
  };
  parentTree?: string;
  checkout?: CheckoutState;
}

export interface WorkerEvent {
  ts: number;
  stream: 'stdout' | 'stderr' | 'system';
  kind: 'output' | 'turn' | 'usage' | 'result' | 'error' | 'noise';
  raw: string;
  text?: string;
  synthetic?: boolean;
  filePaths?: string[];
  tokens?: TokenUsage;
  resultText?: string;
  isError?: boolean;
  subtype?: string;
  errors?: string[];
  iterations?: number;
  delta?: boolean;
}

export interface TokenUsage {
  input?: number;
  output?: number;
  reasoning?: number;
  total?: number;
}

export interface CouncilModelRef {
  handle: string;
  reasoningEffort?: string;
}

export interface CouncilOptions {
  models: CouncilModelRef[];
  budget?: string;
  minProposers: number;
  maxRetriesPerWorker: number;
}

export interface CouncilCandidate {
  workerId: string;
  runId?: string;
  status: TerminalStatus;
  answer: string;
  diff?: string;
  filesTouched: string[];
  tokens?: TokenUsage;
  reasoningUnavailable?: boolean;
  attempts: number;
  durationMs: number;
}

export interface CouncilEnvelope {
  kind: 'council';
  councilId: string;
  candidates: CouncilCandidate[];
  bundle: string;
  final?: {
    answer: string;
    workerId: string;
    tokens?: TokenUsage;
  };
  usage: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    totalTokens: number;
    calls: number;
    wallClockMs: number;
  };
  lowSignal: boolean;
  quorumMet: boolean;
  stopReason: 'completed' | 'degraded';
  warnings: string[];
}

export type CmdStatus = 'passed' | 'failed' | 'skipped';

export interface CmdResult {
  status: CmdStatus;
  exitCode?: number;
  outputTail?: string;
  outputFile?: string;
  durationMs?: number;
}

export interface VerificationResult {
  build: CmdResult;
  test: CmdResult;
  lint: CmdResult;
}

export interface ErrorEntry {
  type:
    | 'unconfigured'
    | 'auth'
    | 'rate-limit'
    | 'server'
    | 'cli-missing'
    | 'worker-crash'
    | 'timeout'
    | 'no-progress'
    | 'manual-kill'
    | 'verification-failed'
    | 'patch-conflict'
    | 'brief-invalid'
    | 'continue-worktree-gone'
    | 'continue-no-session'
    | 'continue-unsupported'
    | 'continue-session-not-found'
    | 'continue-worker-unavailable'
    | 'continue-locked'
    | 'continue-not-chain-head'
    | 'apply-chain-conflict'
    | 'isolation-unverified'
    | 'judge-tampered'
    | 'internal';
  message: string;
  detail?: string;
}

export interface AttemptRecord {
  workerId: string;
  model?: string;
  outcome: 'ran' | 'failed-over' | 'skipped';
  status?: TerminalStatus;
  errType?: ErrorEntry['type'];
  reason?: string;
}

export interface Envelope {
  envelopeVersion: 1;
  runId: string;
  status: TerminalStatus;
  workerId: string;
  model?: string;
  runtime: RuntimeId;
  summary: string;
  messages?: string[];
  sessionId?: string;
  continuation?: {
    parentRunId: string;
    rootRunId: string;
    depth: number;
    sessionId: string;
    sessionAgeMs: number;
    cacheLikelyWarm: boolean;
  };
  changes: {
    diffStat: string;
    filesTouched: string[];
    patchFile?: string;
    applied: boolean;
    baseCommit?: string;
    patchSha256?: string;
    incrementalPatchFile?: string;
    incrementalDiffStat?: string;
    appliedPatchKind?: 'cumulative' | 'incremental';
    pendingOp?: 'applying' | 'undoing';
  };
  verification: VerificationResult;
  usage: {
    wallClockMs: number;
    iterations?: number;
    tokens?: TokenUsage;
    budget?: { wallClockMs: number };
  };
  stopReason: string;
  errors: ErrorEntry[];
  logsPath: string;
  worktree?: string;
  attempts?: AttemptRecord[];
}

export interface SpawnSpec {
  session?: RunMeta['session'];
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  stdinData?: string;
  preserveEnv?: string[];
  clearEnv?: string[];
}

export interface RuntimeContext {
  session?: NonNullable<RunMeta['session']> & { mode: 'new' | 'resume' };
  brief: string;
  worktree: string;
  dirty?: boolean;
  resolved: ResolvedWorker;
  tier?: TierConfig;
  budget: BudgetSpec;
  toolsOverride?: string[];
  defaultsTools?: string[];
}

export interface WorkerRuntimeAdapter {
  session?: RuntimeDescriptor['session'];
  sessionId?(events: WorkerEvent[]): string | undefined;
  id: RuntimeId;
  binary: string;
  buildSpawn(ctx: RuntimeContext): SpawnSpec;
  parseLine(line: string, stream: 'stdout' | 'stderr'): WorkerEvent;
  finalSummary(stdoutTail: string, events: WorkerEvent[]): string;
  messages?(events: WorkerEvent[]): string[];
  finalUsage(events: WorkerEvent[]): { tokens?: TokenUsage; iterations?: number };
  sessionTotalUsage?: boolean;
  endsRun?(ev: WorkerEvent): boolean;
  classifyExit?(
    exitCode: number | null,
    events: WorkerEvent[],
  ): { status: 'partial'; stopReason: string; errType: 'timeout' } | null;
  preflight?(): { errType: ErrorEntry['type']; reason: string } | null;
  assessSandbox?(events: WorkerEvent[], worktree: string): { confined: boolean; detail?: string } | null;
}

export interface InProcessFailure {
  class: 'rate-limit' | 'auth' | 'server';
  errType: 'rate-limit' | 'auth' | 'server';
  reason: string;
  evidence?: string;
  retryAfterMs?: number;
}

export interface InProcessResult {
  status: 'completed' | 'failed';
  summary: string;
  stopReason: string;
  tokens?: TokenUsage;
  errType: ErrorEntry['type'];
  failure: InProcessFailure | null;
}

export interface InProcessRuntime {
  id: RuntimeId;
  execute(ctx: RuntimeContext, opts: { timeoutMs: number; fetchImpl?: typeof fetch }): Promise<InProcessResult>;
}

export type AnyRuntime = WorkerRuntimeAdapter | InProcessRuntime;
