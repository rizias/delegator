import { resolveBinary } from './proc.js';
import {
  ConfigError,
  inferRuntimeForProviderConfig,
  mergedRuntimeDescriptors,
  normalizeRuntimeId,
  parseHandle,
  withModelDefaults,
} from './config.js';
import { fetchProviderModels } from './models.js';
import { globalConfigPath } from './paths.js';
import type {
  DelegatorConfig,
  ProviderConfig,
  WorkerConfig,
  WorkerInfo,
  ResolvedWorker,
  TierConfig,
} from './types.js';


import { loadSecretPools, loadSecrets, nextPoolKey } from './config.js';
import { workerBreakerView } from './breaker.js';
import { readState, type DelegatorState } from './state.js';

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function resolveSecret(p: ProviderConfig, providerId: string): string | undefined {
  return (
    p.apiKey ??
    loadSecrets()[providerId] ??
    (p.apiKeyEnv && ENV_NAME_RE.test(p.apiKeyEnv) ? process.env[p.apiKeyEnv] : undefined)
  );
}

export function resolveSecretForRun(p: ProviderConfig, providerId: string): string | undefined {
  if (p.apiKey) return p.apiKey;
  const pool = loadSecretPools()[providerId];
  if (pool && pool.length) return nextPoolKey(providerId, pool);
  return p.apiKeyEnv && ENV_NAME_RE.test(p.apiKeyEnv) ? process.env[p.apiKeyEnv] : undefined;
}


const _assumedBinaries = new Set<string>();
export function _assumeBinariesForTest(names: string[]): void {
  for (const n of names) _assumedBinaries.add(n);
}

export function binaryOnPath(name: string): boolean {
  if (_assumedBinaries.has(name)) return true;
  return resolveBinary(name) !== null;
}


export function runtimeBinary(cfg: Pick<DelegatorConfig, 'runtimes'>, id: string): string | undefined {
  const descriptor = mergedRuntimeDescriptors(cfg)[normalizeRuntimeId(id)];
  return descriptor?.command;
}

export function isLocalProvider(p: ProviderConfig): boolean {
  if (!p.baseUrl) return false;
  try {
    const host = new URL(p.baseUrl).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

export function resolveWorkerHandle(id: string, cfg: DelegatorConfig): WorkerConfig | undefined {
  const worker = cfg.workers[id];
  if (worker) return { ...worker, runtime: normalizeRuntimeId(worker.runtime) };

  let parsed: ReturnType<typeof parseHandle>;
  try {
    parsed = parseHandle(id, cfg);
  } catch {
    return undefined;
  }
  if ('profileAlias' in parsed) return undefined;

  const provider = cfg.providers[parsed.provider];
  if (!provider || !parsed.model) return undefined;
  let runtime: WorkerConfig['runtime'] | undefined;
  try {
    runtime = normalizeRuntimeId(parsed.runtime ?? inferRuntimeForProviderConfig(parsed.provider, provider, cfg) ?? '');
  } catch {
    return undefined;
  }
  if (runtime === undefined || runtime === '') return undefined;
  return withModelDefaults({ provider: parsed.provider, model: parsed.model, runtime }, provider);
}

export function isWorkerDisabled(worker: Pick<WorkerConfig, 'model'> | undefined, provider: ProviderConfig): boolean {
  return provider.disabled === true || (worker?.model !== undefined && provider.models?.[worker.model]?.disabled === true);
}

function disabledReason(id: string, worker: Pick<WorkerConfig, 'model'>, providerId: string, provider: ProviderConfig): string {
  if (provider.disabled === true) {
    return `provider "${providerId}" is disabled in ${globalConfigPath()}; re-enable it with: dlg provider enable ${providerId}`;
  }
  return `worker "${id}" is disabled in ${globalConfigPath()}; re-enable it with: dlg provider enable ${providerId} ${worker.model!}`;
}

export function assertWorkerEnabled(
  id: string,
  worker: Pick<WorkerConfig, 'model'>,
  providerId: string,
  provider: ProviderConfig,
): void {
  if (isWorkerDisabled(worker, provider)) throw new ConfigError(disabledReason(id, worker, providerId, provider));
}

export function workerInfo(id: string, cfg: DelegatorConfig, snapshot?: DelegatorState): WorkerInfo {
  const worker = resolveWorkerHandle(id, cfg);
  if (!worker) {
    const provider = cfg.providers[id];
    if (provider) {
      return {
        id, status: 'unconfigured',
        reason: `"${id}" is a provider, not a worker — declare a worker (provider: ${id}, model: <model-id>) and run against that`,
        provider: id, runtime: 'claude', tierMembership: [],
      };
    }
    const firstSegment = id.split('/')[0]!;
    const handleProvider = cfg.providers[firstSegment];
    if (handleProvider && id.split('/').slice(1).join('/').trim() === '') {
      return {
        id, status: 'unconfigured',
        reason: `handle "${id}" names provider "${firstSegment}" but has no model`,
        provider: firstSegment, runtime: 'claude', tierMembership: [],
      };
    }
    return {
      id, status: 'unconfigured', reason: `worker "${id}" not found in config (unknown worker/handle)`,
      provider: '', runtime: 'claude', tierMembership: [],
    };
  }

  const providerId = worker.provider;
  const provider = cfg.providers[providerId];

  const base: WorkerInfo = {
    id,
    status: 'available',
    provider: providerId,
    model: worker.model,
    runtime: worker.runtime,
    tierMembership: _tierMembership(id, cfg),
    card: worker.card,
    contextWindow: worker.contextWindow,
    price: worker.price,
  };
  const as = (status: WorkerInfo['status'], reason?: string): WorkerInfo => ({ ...base, status, reason });

  // Disabled entries must not be probed, even if their credentials and runtime are usable.
  if (provider && isWorkerDisabled(worker, provider)) return as('disabled', disabledReason(id, worker, providerId, provider));

  const allow = cfg.restrict?.workers;
  if (allow && allow.length && !allow.includes(id)) {
    return as('restricted', 'not in restrict.workers for this project (.delegator.yaml)');
  }

  if (!provider) return as('unconfigured', `unknown provider ${providerId}`);

  if (
    !isLocalProvider(provider) &&
    provider.auth !== 'none' &&
    provider.auth !== 'subscription' &&
    (provider.kind === 'anthropic-compatible' || provider.kind === 'openai-compatible') &&
    !resolveSecret(provider, providerId)
  ) {
    // Raw configuration values may contain a pasted secret.
    const envOk = provider.apiKeyEnv !== undefined && ENV_NAME_RE.test(provider.apiKeyEnv);
    const envHint = envOk ? ` or env ${provider.apiKeyEnv}` : '';
    return as('unconfigured', `missing API key for provider "${providerId}" (edit ~/.delegator/secrets.yaml${envHint})`);
  }

  const runtimeId = worker.runtime;
  if (runtimeId === undefined) {
    return as('unconfigured', `worker "${id}" has no runtime (provider "${providerId}" kind "${provider.kind}" maps to none)`);
  }
  if (runtimeId !== 'api') {
    const binaryName = runtimeBinary(cfg, runtimeId);
    if (binaryName === undefined) {
      return as('unconfigured', `worker "${id}" needs runtime "${runtimeId}", not available in this build (running "${provider.kind}" models is unsupported here; 'dlg models ${providerId}' can still list them)`);
    }
    if (!binaryOnPath(binaryName)) {
      return as('unconfigured', `binary not found: ${binaryName}`);
    }
  }

  const view = workerBreakerView(id, cfg, Date.now(), snapshot);
  if (view.status !== 'available') {
    return as(view.status, view.reason);
  }

  return base;
}

function _tierMembership(workerId: string, cfg: DelegatorConfig): string[] {
  return Object.entries(cfg.tiers)
    .filter(([, tier]) => tier.chain.includes(workerId))
    .map(([name]) => name);
}


export function listWorkers(cfg: DelegatorConfig): WorkerInfo[] {
  const snapshot = readState();
  const seen = new Set<string>();
  const out: WorkerInfo[] = [];
  for (const id of Object.keys(cfg.workers)) {
    out.push(workerInfo(id, cfg, snapshot));
    const w = cfg.workers[id];
    if (w?.provider && w.model) seen.add(`${w.provider}/${w.model}`);
  }
  for (const [pid, prov] of Object.entries(cfg.providers)) {
    for (const model of Object.keys(prov.models ?? {})) {
      const key = `${pid}/${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(workerInfo(key, cfg, snapshot));
    }
  }
  return out;
}


export async function resolveForRun(
  cfg: DelegatorConfig,
  sel: { workerId?: string; tier?: string },
): Promise<{ resolved: ResolvedWorker; tierCfg?: TierConfig; tierName?: string }> {
  const defaultWorkerId = sel.workerId ?? (sel.tier === undefined ? cfg.defaults.model : undefined);
  const hasWorker = defaultWorkerId !== undefined;
  const hasTier = sel.tier !== undefined;

  if (hasWorker === hasTier) {
    throw new ConfigError(
      hasWorker
        ? 'Specify exactly one of workerId or tier, not both'
        : 'Specify exactly one of workerId or tier',
    );
  }

  if (hasWorker) {
    const wid = defaultWorkerId!;
    const info = workerInfo(wid, cfg);

    if (info.status === 'restricted') {
      const allow = cfg.restrict?.workers ?? [];
      throw new ConfigError(
        `Worker "${wid}" is not allowed in this project. Allowed: ${allow.join(', ') || '(none)'} ` +
          '(edit restrict.workers in .delegator.yaml)',
      );
    }

    if (info.status === 'disabled') throw new ConfigError(info.reason ?? `Worker "${wid}" is disabled`);

    if (info.status === 'unconfigured') {
      throw new ConfigError(info.reason ?? `Worker "${wid}" is unconfigured`);
    }

    const chain = buildFallbackChain(cfg, wid);
    const candidate = chain.find((c) => c.available);
    if (!candidate) {
      throw new ConfigError(
        `No available worker for "${wid}". Candidates:\n` +
          chain.map((c) => `  ${c.workerId}: ${c.skipReason ?? 'unavailable'}`).join('\n'),
      );
    }
    const resolved = await resolveCandidate(candidate, cfg);
    return { resolved };
  }

  const tierName = sel.tier!;
  const tierCfg = cfg.tiers[tierName];
  if (!tierCfg) {
    throw new ConfigError(`Tier "${tierName}" not found in config`);
  }

  const allowTiers = cfg.restrict?.tiers;
  if (allowTiers && allowTiers.length && !allowTiers.includes(tierName)) {
    throw new ConfigError(
      `Tier "${tierName}" is not allowed in this project. Allowed: ${allowTiers.join(', ')} ` +
        '(edit restrict.tiers in .delegator.yaml)',
    );
  }

  const reasons: string[] = [];

  for (const wid of tierCfg.chain) {
    const info = workerInfo(wid, cfg);

    if (info.status !== 'available' && info.status !== 'degraded') {
      reasons.push(`${wid}: ${info.reason ?? info.status}`);
      continue;
    }

    const worker = resolveWorkerHandle(wid, cfg)!;
    const prov = cfg.providers[worker.provider]!;
    const resolved = await resolveCandidate(
      { workerId: wid, available: true, worker, provider: prov, providerId: worker.provider },
      cfg,
    );
    return { resolved, tierCfg, tierName };
  }

  throw new ConfigError(
    `No available worker in tier "${tierName}". Candidates:\n` +
      reasons.map((r) => `  ${r}`).join('\n'),
  );
}


export interface RunCandidate {
  workerId: string;
  available: boolean;
  skipReason?: string;
  worker?: WorkerConfig;
  provider?: ProviderConfig;
  providerId?: string;
}

export interface RunPlan {
  candidates: RunCandidate[];
  tierCfg?: TierConfig;
  tierName?: string;
  fallback: 'auto' | 'report';
}

function candidateForWorker(
  handle: string,
  cfg: DelegatorConfig,
  snapshot?: DelegatorState,
): RunCandidate | undefined {
  const worker = resolveWorkerHandle(handle, cfg);
  if (worker === undefined) return undefined;
  const info = workerInfo(handle, cfg, snapshot);
  if (info.status === 'available' || info.status === 'degraded') {
    const prov = cfg.providers[worker.provider]!;
    return { workerId: handle, available: true, worker, provider: prov, providerId: worker.provider };
  }
  const prov = cfg.providers[worker.provider];
  return {
    workerId: handle,
    available: false,
    skipReason: info.reason ?? info.status,
    worker,
    ...(prov !== undefined ? { provider: prov, providerId: worker.provider } : {}),
  };
}

function buildFallbackChain(
  cfg: DelegatorConfig,
  head: string,
  snapshot?: DelegatorState,
): RunCandidate[] {
  const candidates: RunCandidate[] = [];
  const seen = new Set<string>();
  const queue = [head];

  while (queue.length > 0) {
    const handle = queue.shift()!;
    const worker = resolveWorkerHandle(handle, cfg);
    if (worker === undefined) continue;

    const key = `${worker.provider}/${worker.model ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const provider = cfg.providers[worker.provider];
    if (provider && isWorkerDisabled(worker, provider)) continue;

    const candidate = candidateForWorker(handle, cfg, snapshot);
    if (candidate !== undefined) candidates.push(candidate);

    const fallback = worker.fallback;
    if (typeof fallback === 'string') {
      queue.push(fallback);
    } else if (Array.isArray(fallback)) {
      queue.push(...fallback);
    }
  }

  return candidates;
}

function providerLabel(provider: ProviderConfig, providerId: string): string {
  return (provider.baseUrl ?? '').replace(/\/+$/, '') || providerId;
}

async function resolveWorkerModel(
  cfg: DelegatorConfig,
  workerId: string,
  worker: WorkerConfig,
  provider: ProviderConfig,
  providerId: string,
): Promise<string | undefined> {
  if (worker.model !== undefined || normalizeRuntimeId(worker.runtime) !== 'api') return worker.model;

  const result = await fetchProviderModels(providerId, cfg, { preferRunning: true });
  const at = providerLabel(provider, providerId);
  if (result.source === 'running' && result.models.length > 0) {
    process.stderr.write(
      `[delegator] worker "${workerId}": auto-selected running model "${result.models[0]}" at ${at} ` +
        '(set model: to pin a specific one).\n',
    );
    return result.models[0];
  }
  if (result.models.length === 1) return result.models[0];
  if (result.models.length === 0) throw new ConfigError(`no running or pulled model at ${at} — pin model: or load one`);
  process.stderr.write(
    `[delegator] worker "${workerId}": ${result.models.length} models loaded at ${at}; ` +
      `auto-selected "${result.models[0]}" (set model: to pin a specific one).\n`,
  );
  return result.models[0];
}

// Rotate a key only when a candidate actually runs, not while inspecting a plan.
export async function resolveCandidate(cand: RunCandidate, cfg: DelegatorConfig): Promise<ResolvedWorker> {
  const worker0 = cand.worker!;
  const provider = cand.provider!;
  const providerId = cand.providerId!;
  assertWorkerEnabled(cand.workerId, worker0, providerId, provider);
  const model = await resolveWorkerModel(cfg, cand.workerId, worker0, provider, providerId);
  const worker = model === worker0.model ? worker0 : { ...worker0, model };
  return {
    workerId: cand.workerId,
    worker,
    provider,
    providerId,
    apiKey: resolveSecretForRun(provider, providerId),
  };
}

export function resolveRunPlan(
  cfg: DelegatorConfig,
  sel: { workerId?: string; tier?: string },
  opts: { tolerant?: boolean } = {},
): RunPlan {
  const defaultWorkerId = sel.workerId ?? (sel.tier === undefined ? cfg.defaults.model : undefined);
  const hasWorker = defaultWorkerId !== undefined;
  const hasTier = sel.tier !== undefined;
  if (hasWorker === hasTier) {
    throw new ConfigError(
      hasWorker
        ? 'Specify exactly one of workerId or tier, not both'
        : 'Specify exactly one of workerId or tier',
    );
  }

  const snapshot = readState();

  if (hasWorker) {
    const wid = defaultWorkerId!;
    const info = workerInfo(wid, cfg, snapshot);

    if (info.status === 'disabled') throw new ConfigError(info.reason ?? `Worker "${wid}" is disabled`);

    if (!opts.tolerant && info.status === 'restricted') {
      const allow = cfg.restrict?.workers ?? [];
      throw new ConfigError(
        `Worker "${wid}" is not allowed in this project. Allowed: ${allow.join(', ') || '(none)'} ` +
          '(edit restrict.workers in .delegator.yaml)',
      );
    }
    if (!opts.tolerant && info.status === 'unconfigured') {
      throw new ConfigError(info.reason ?? `Worker "${wid}" is unconfigured`);
    }
    const candidates = buildFallbackChain(cfg, wid, snapshot);
    return {
      candidates,
      fallback: candidates.length > 1 ? 'auto' : 'report',
    };
  }

  const tierName = sel.tier!;
  const tierCfg = cfg.tiers[tierName];
  if (!tierCfg) throw new ConfigError(`Tier "${tierName}" not found in config`);

  const allowTiers = cfg.restrict?.tiers;
  if (allowTiers && allowTiers.length && !allowTiers.includes(tierName)) {
    throw new ConfigError(
      `Tier "${tierName}" is not allowed in this project. Allowed: ${allowTiers.join(', ')} ` +
        '(edit restrict.tiers in .delegator.yaml)',
    );
  }

  const candidates: RunCandidate[] = [];
  for (const wid of tierCfg.chain) {
    const info = workerInfo(wid, cfg, snapshot);
    if (info.status === 'disabled') continue;
    if (info.status === 'available' || info.status === 'degraded') {
      const worker = resolveWorkerHandle(wid, cfg)!;
      const prov = cfg.providers[worker.provider]!;
      candidates.push({ workerId: wid, available: true, worker, provider: prov, providerId: worker.provider });
    } else {
      candidates.push({ workerId: wid, available: false, skipReason: info.reason ?? info.status });
    }
  }

  return { candidates, tierCfg, tierName, fallback: tierCfg.fallback };
}

export interface PlanCandidateView {
  n: number;
  workerId: string;
  available: boolean;
  skipReason?: string;
  model?: string;
  runtime?: string;
  pool?: string;
  contextWindow?: number;
  price?: { inPerMtok?: number; outPerMtok?: number };
  fitsContext?: boolean;
}

export interface PlanView {
  selector: string;
  fallback: 'auto' | 'report';
  briefChars?: number;
  briefEstTokens?: number;
  candidates: PlanCandidateView[];
  wouldRunWorkerId?: string;
}

export function buildPlanView(plan: RunPlan, brief?: string): PlanView {
  const briefChars = brief !== undefined ? brief.length : undefined;
  const briefEstTokens = briefChars !== undefined ? Math.ceil(briefChars / 4) : undefined;
  const candidates: PlanCandidateView[] = plan.candidates.map((c, i) => {
    const ctx = c.worker?.contextWindow;
    return {
      n: i + 1,
      workerId: c.workerId,
      available: c.available,
      ...(c.skipReason ? { skipReason: c.skipReason } : {}),
      ...(c.worker?.model ? { model: c.worker.model } : {}),
      ...(c.worker?.runtime ? { runtime: c.worker.runtime } : {}),
      ...(c.providerId ? { pool: c.providerId } : {}),
      ...(ctx !== undefined ? { contextWindow: ctx } : {}),
      ...(c.worker?.price ? { price: c.worker.price } : {}),
      ...(briefEstTokens !== undefined && ctx !== undefined ? { fitsContext: briefEstTokens <= ctx } : {}),
    };
  });
  const wouldRun = plan.candidates.find((c) => c.available)?.workerId;
  const selector = plan.tierName !== undefined
    ? `tier "${plan.tierName}"`
    : `worker "${plan.candidates[0]?.workerId ?? '?'}"`;
  return {
    selector,
    fallback: plan.fallback,
    ...(briefChars !== undefined ? { briefChars } : {}),
    ...(briefEstTokens !== undefined ? { briefEstTokens } : {}),
    candidates,
    ...(wouldRun ? { wouldRunWorkerId: wouldRun } : {}),
  };
}
