import assert from 'node:assert/strict';
import type {
  DelegatorConfig,
  ProviderConfig,
  RuntimeArg,
  RuntimeContext,
  RuntimeDescriptor,
  TierConfig,
  WorkerConfig,
  WorkerRuntimeAdapter,
} from '../../src/types.ts';

export const DEFAULT_BRIEF = '## Goal\nwrite out.txt\n## Definition of done\nout.txt exists\n';

export interface BaseConfigOptions {
  policy?: DelegatorConfig['defaults']['policy'];
  wallClockMs?: number;
  stallSeconds?: number;
  silenceKillSeconds?: number;
  keepRuns?: number;
  worktreeRetention?: DelegatorConfig['defaults']['worktreeRetention'];
  queueTimeoutSeconds?: number;
  queuePollSeconds?: number;
  retries?: DelegatorConfig['defaults']['retries'];
  breaker?: DelegatorConfig['defaults']['breaker'];
  providers?: Record<string, ProviderConfig>;
  workers?: Record<string, WorkerConfig>;
  tiers?: Record<string, TierConfig>;
  runtimes?: Record<string, RuntimeDescriptor>;
}

function makeDefaultConfig(opts: BaseConfigOptions): DelegatorConfig['defaults'] {
  return {
    policy: opts.policy ?? 'review',
    budget: { wallClockMs: opts.wallClockMs ?? 30_000 },
    checkpointSeconds: 90,
    stallSeconds: opts.stallSeconds ?? 120,
    silenceKillSeconds: opts.silenceKillSeconds ?? 300,
    keepRuns: opts.keepRuns ?? 50,
    worktreeRetention: opts.worktreeRetention ?? 'keep-unfinished',
    deps: { mode: 'copy', copyConcurrency: 4 },
    continue: { keepWorktreeMs: 86_400_000, cacheTtlWarnMs: 300_000 },
    worktrees: { maxBytes: null, gcIntervalMs: 3_600_000, abandonedUnfinishedMs: 604_800_000, autoGc: false },
    queueTimeoutSeconds: opts.queueTimeoutSeconds ?? 5,
    queuePollSeconds: opts.queuePollSeconds ?? 1,
    autoApply: { maxFiles: 10, maxLines: 400 },
    retries: opts.retries ?? { rateLimit: 0, server: 0 },
    breaker: opts.breaker ?? { failures: 3, cooldownMs: 600_000 },
    keyCooldownMs: 900_000,
  };
}

export function makeBaseConfig(opts: BaseConfigOptions = {}): DelegatorConfig {
  return {
    version: 1,
    defaults: makeDefaultConfig(opts),
    privacy: { sensitivePaths: [] },
    providers: opts.providers ?? { anth: { kind: 'anthropic', auth: 'subscription' } },
    workers: opts.workers ?? { w1: { provider: 'anth', model: 'm1', runtime: 'claude' } },
    tiers: opts.tiers ?? { t: { chain: ['w1'], fallback: 'report' } },
    ...(opts.runtimes ? { runtimes: opts.runtimes } : {}),
  };
}

export function requireDefined<T>(value: T | undefined | null, label = 'value'): T {
  assert.ok(value !== undefined && value !== null, `expected ${label} to be defined`);
  return value;
}

export function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function extractHeaders(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!init?.headers) return out;
  const entries = new Headers(init.headers);
  entries.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

export function disabledTargetLines(target: string): string[] {
  if (target.startsWith('      ')) {
    return ['providers:', '  p:', '    protocol: openai', '    auth: none', '    models:', target, 'workers: {}'];
  }
  return ['providers:', '  p:', '    protocol: openai', '    auth: none', target, '    models: [a]', 'workers: {}'];
}

export function assertAllIncluded(text: string, needles: string[]): void {
  for (const needle of needles) {
    assert.ok(text.includes(needle), `expected output to include ${JSON.stringify(needle)}`);
  }
}

export function killPidSafe(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {}
}

export function withChdir<T>(dir: string, fn: () => T): T {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return fn();
  } finally {
    process.chdir(previous);
  }
}

export function buildModelChainLines(count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const suffix = i + 1 < count ? `{ fallback: p/m${i + 1} }` : '{}';
    return `      m${i}: ${suffix}`;
  });
}

export function opencodeSessionCtx(baseCtx: RuntimeContext, mode: 'new' | 'resume', effort?: string): RuntimeContext {
  return {
    ...baseCtx,
    resolved: {
      ...baseCtx.resolved,
      worker: { ...baseCtx.resolved.worker, reasoningEffort: effort },
    },
    ...(mode === 'resume' ? { session: { mode: 'resume', id: 'saved-session', source: 'parsed' } } : {}),
  };
}

export function assertOpenCodeV2Flags(
  args: string[],
  mode: 'new' | 'resume',
  effort: string | undefined,
  brief: string,
): void {
  const expectedModel = effort ? 'provider/model#high' : 'provider/model';
  assert.equal(args[args.indexOf('-m') + 1], expectedModel);
  assert.ok(args.includes('--auto'));
  for (const flag of ['--pure', '--variant', '--dangerously-skip-permissions']) {
    assert.ok(!args.includes(flag), flag);
  }
  if (mode === 'resume') {
    assert.equal(args[args.indexOf('--session') + 1], 'saved-session');
  }
  assert.equal(args.at(-1), brief);
}

export function assertOpenCodeV2StandaloneOverrides(
  descriptor: RuntimeDescriptor,
  ctx: RuntimeContext,
  buildAdapter: (id: string, desc: RuntimeDescriptor, major: number) => WorkerRuntimeAdapter,
): void {
  const runtime = buildAdapter('opencode', descriptor, 2);
  for (const explicit of [
    ['--server', 'http://localhost:4096'],
    ['--server=http://localhost:4096'],
    ['--standalone=true'],
    ['--standalone=false'],
  ]) {
    const overrideCtx: RuntimeContext = {
      ...ctx,
      resolved: { ...ctx.resolved, worker: { ...ctx.resolved.worker, extraArgs: explicit } },
    };
    const configured = runtime.buildSpawn(overrideCtx).args;
    assert.ok(!configured.includes('--standalone'));
    assert.deepEqual(configured.slice(-explicit.length - 1), [...explicit, 'BRIEF']);
  }
  const positionalArgs: RuntimeArg[] = ['run', '--', '--server'];
  const positional = buildAdapter('opencode', { ...descriptor, args: positionalArgs }, 2);
  assert.deepEqual(positional.buildSpawn(ctx).args, ['run', '--standalone', '--', '--server', 'BRIEF']);
}

export function variantFlagValue(args: string[]): string | undefined {
  const idx = args.indexOf('--variant');
  return idx >= 0 ? args[idx + 1] : undefined;
}

export function withReasoningEffort(worker: WorkerConfig, effort?: string): WorkerConfig {
  return effort === undefined ? worker : { ...worker, reasoningEffort: effort };
}
