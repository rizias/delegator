import { randomBytes } from 'node:crypto';
import { getRuntimePorts } from './default-ports.js';
import type { RuntimePorts } from './ports.js';
import { ConfigError, parseDuration } from './config.js';
import { resolveRunPlan } from './registry.js';
import { executeRun } from './runner.js';
import * as store from './runstore.js';
import type {
  AnyRuntime,
  CouncilCandidate,
  CouncilEnvelope,
  CouncilModelRef,
  CouncilOptions,
  DelegatorConfig,
  DepsMode,
  Envelope,
} from './types.js';

export interface RunCouncilRequest {
  task: string;
  cwd: string;
  options: CouncilOptions;
  aggregateWith?: string;
  deps?: DepsMode;
}

export function buildBundle(task: string, candidates: CouncilCandidate[]): string {
  const usable = candidates.filter((c) => c.answer.trim() !== '');
  const parts = [
    `You have been provided with ${usable.length} responses from different models to the user task below. ` +
      'Critically evaluate them — some parts may be biased or incorrect. Discard weak or wrong parts; ' +
      'do not merge blindly; do not reward length. Synthesize ONE refined, accurate, coherent answer.',
    '',
    '## Task',
    task,
  ];

  usable.forEach((candidate, i) => {
    parts.push('', `## Candidate ${i + 1}: ${candidate.workerId}`, candidate.answer);
    if (candidate.diff?.trim()) {
      parts.push('', '### Diff', '```diff', candidate.diff, '```');
    }
  });

  return parts.join('\n');
}

export function sumCouncilUsage(candidates: CouncilCandidate[], wallClockMs: number): CouncilEnvelope['usage'] {
  return candidates.reduce<CouncilEnvelope['usage']>(
    (usage, c) => ({
      inputTokens: usage.inputTokens + (c.tokens?.input ?? 0),
      outputTokens: usage.outputTokens + (c.tokens?.output ?? 0),
      reasoningTokens: usage.reasoningTokens + (c.tokens?.reasoning ?? 0),
      totalTokens: usage.totalTokens + (c.tokens?.total ?? 0),
      calls: usage.calls + 1,
      wallClockMs,
    }),
    {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      calls: 0,
      wallClockMs,
    },
  );
}

export function newCouncilId(now = getRuntimePorts().clock.now()): string {
  return `council_${now}_${randomBytes(3).toString('hex')}`;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function readPatch(env: Envelope, ports: RuntimePorts): string | undefined {
  const file = env.changes.patchFile;
  if (!file) return undefined;
  try {
    const text = ports.fs.readFileSync(file, 'utf8');
    return text.trim() ? text : undefined;
  } catch {
    return undefined;
  }
}

function buildCouncilCandidate(
  handle: string,
  env: Envelope,
  attempts: number,
  ports: RuntimePorts,
): { candidate: CouncilCandidate; warning?: string } {
  const diff = readPatch(env, ports);
  const bad = env.status === 'failed' || env.status === 'rejected';
  return {
    ...(bad ? { warning: `${handle}: ${env.stopReason}` } : {}),
    candidate: {
      workerId: handle,
      runId: env.runId,
      status: env.status,
      answer: env.summary,
      ...(diff ? { diff } : {}),
      filesTouched: env.changes.filesTouched,
      ...(env.usage.tokens ? { tokens: env.usage.tokens } : {}),
      reasoningUnavailable: env.usage.tokens != null && env.usage.tokens.reasoning === undefined,
      attempts,
      durationMs: env.usage.wallClockMs,
    },
  };
}

async function runOneCouncilWorker(
  handle: string,
  req: RunCouncilRequest,
  cfg: DelegatorConfig,
  ports: RuntimePorts,
  runtimes?: Record<string, AnyRuntime>,
): Promise<{ candidate: CouncilCandidate; warning?: string }> {
  const started = ports.clock.now();
  let attempts = 0;
  let lastError: unknown;
  const maxAttempts = 1 + (req.options.maxRetriesPerWorker ?? 0);
  const budgetOverride = req.options.budget ? { wallClockMs: parseDuration(req.options.budget) } : undefined;
  const model = req.options.models.find((m) => m.handle === handle)!;
  const effort =
    model.reasoningEffort !== undefined
      ? { effortOverride: model.reasoningEffort }
      : { effortIntent: 'highest' as const };

  for (; attempts < maxAttempts; attempts++) {
    try {
      const env = await executeRun(
        {
          workerId: handle,
          brief: req.task,
          cwd: req.cwd,
          policy: 'review',
          skipPrune: true,
          ports,
          ...(req.deps !== undefined ? { deps: req.deps } : {}),
          ...(budgetOverride ? { budgetOverride } : {}),
          ...effort,
        },
        cfg,
        runtimes,
      );
      if ((env.status === 'failed' || env.status === 'rejected') && attempts + 1 < maxAttempts) {
        lastError = new Error(env.stopReason);
        continue;
      }
      return buildCouncilCandidate(handle, env, attempts + 1, ports);
    } catch (e) {
      lastError = e;
    }
  }

  return {
    warning: `${handle}: ${errorMessage(lastError)}`,
    candidate: {
      workerId: handle,
      status: 'failed',
      answer: '',
      filesTouched: [],
      attempts,
      durationMs: ports.clock.now() - started,
    },
  };
}

function addUsage(usage: CouncilEnvelope['usage'], tokens: Envelope['usage']['tokens']): CouncilEnvelope['usage'] {
  return {
    inputTokens: usage.inputTokens + (tokens?.input ?? 0),
    outputTokens: usage.outputTokens + (tokens?.output ?? 0),
    reasoningTokens: usage.reasoningTokens + (tokens?.reasoning ?? 0),
    totalTokens: usage.totalTokens + (tokens?.total ?? 0),
    calls: usage.calls + 1,
    wallClockMs: usage.wallClockMs,
  };
}

function usableAnswer(status: Envelope['status'], answer: string): boolean {
  return answer.trim() !== '' && status !== 'failed' && status !== 'rejected';
}

function preflightCouncil(req: RunCouncilRequest, cfg: DelegatorConfig, ports: RuntimePorts): string[] {
  const warnings = validateCouncilModels(req.options.models);
  for (const model of req.options.models) resolveRunPlan(cfg, { workerId: model.handle }, { ports });
  if (req.aggregateWith) resolveRunPlan(cfg, { workerId: req.aggregateWith }, { ports });
  return warnings;
}

export async function runCouncil(
  req: RunCouncilRequest,
  cfg: DelegatorConfig,
  deps?: { ports?: RuntimePorts; runtimes?: Record<string, AnyRuntime> },
): Promise<CouncilEnvelope> {
  const ports = store.setRunsProject(req.cwd, deps?.ports ?? getRuntimePorts());
  const runtimes = deps?.runtimes;
  const started = ports.clock.now();
  const warnings = preflightCouncil(req, cfg, ports);
  const results = await Promise.all(
    req.options.models.map((m) => runOneCouncilWorker(m.handle, req, cfg, ports, runtimes)),
  );
  const candidates = results.map((r) => r.candidate);
  for (const r of results) if (r.warning) warnings.push(r.warning);

  const usable = candidates.filter((c) => usableAnswer(c.status, c.answer));
  const quorumMet = usable.length >= req.options.minProposers;
  const stopReason = quorumMet ? 'completed' : 'degraded';
  if (!quorumMet) warnings.push(`quorum not met: ${usable.length} usable of ${req.options.minProposers} required`);
  if (usable.length === 1) warnings.push('single usable answer — council degenerates to a single model');

  const bundle = buildBundle(req.task, candidates);
  let usage = sumCouncilUsage(candidates, ports.clock.now() - started);
  let final: CouncilEnvelope['final'];
  if (req.aggregateWith) {
    const env = await executeRun(
      {
        workerId: req.aggregateWith,
        brief: bundle,
        cwd: req.cwd,
        policy: 'review',
        skipPrune: true,
        ports,
        ...(req.deps !== undefined ? { deps: req.deps } : {}),
      },
      cfg,
      runtimes,
    );
    if (usableAnswer(env.status, env.summary)) {
      final = {
        answer: env.summary,
        workerId: req.aggregateWith,
        ...(env.usage.tokens ? { tokens: env.usage.tokens } : {}),
      };
    } else {
      warnings.push(`aggregate ${req.aggregateWith}: ${env.stopReason}`);
    }
    usage = addUsage(usage, env.usage.tokens);
  }
  usage.wallClockMs = ports.clock.now() - started;
  store.pruneRuns(cfg.defaults.keepRuns, cfg, ports);
  store.autoGcIfDue(cfg, ports.clock.now(), ports);

  return {
    kind: 'council',
    councilId: newCouncilId(ports.clock.now()),
    candidates,
    bundle,
    ...(final ? { final } : {}),
    usage,
    lowSignal: true,
    quorumMet,
    stopReason,
    warnings,
  };
}

function councilModelFamily(handle: string): string {
  const parts = handle.split('/');
  if (parts[0] === 'opencode' && parts.length >= 3) {
    return parts[parts.length - 1]!.split(/[-_/.]/)[0] || parts[0]!;
  }
  return parts[0]!;
}

export function validateCouncilModels(models: CouncilModelRef[]): string[] {
  if (models.length < 2) {
    throw new ConfigError('council needs at least 2 different models — pass a comma-separated worker list');
  }
  const seen = new Set<string>();
  for (const m of models) {
    if (seen.has(m.handle)) throw new ConfigError(`Duplicate council model handle "${m.handle}"`);
    seen.add(m.handle);
  }
  const warnings: string[] = [];
  for (let i = 0; i < models.length; i++) {
    for (let j = i + 1; j < models.length; j++) {
      if (councilModelFamily(models[i]!.handle) === councilModelFamily(models[j]!.handle)) {
        warnings.push(`models ${models[i]!.handle} and ${models[j]!.handle} are from the same family — less diversity`);
      }
    }
  }
  return warnings;
}
