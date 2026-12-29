import { resolveBinary } from './proc.js';
import {
  ConfigError,
  loadSecretPools,
  loadSecrets,
  nextPoolKey,
  inferRuntimeForProviderConfig,
  mergedRuntimeDescriptors,
  normalizeRuntimeId,
  parseHandle,
  withModelDefaults,
} from './config.js';
import { defaultClock, type DiscoveryPorts } from './ports.js';
import { fetchProviderModels, isLocalProvider } from './models.js';
import { globalConfigPath } from './paths.js';
import type { DelegatorConfig, ProviderConfig, WorkerConfig, WorkerInfo, ResolvedWorker, TierConfig } from './types.js';

import { workerBreakerView } from './breaker.js';
import { readState, type DelegatorState } from './state.js';

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function resolveSecret(p: ProviderConfig, providerId: string, ports: DiscoveryPorts = {}): string | undefined {
  return (
    p.apiKey ??
    loadSecrets(ports)[providerId] ??
    (p.apiKeyEnv && ENV_NAME_RE.test(p.apiKeyEnv) ? (ports.env ?? process.env)[p.apiKeyEnv] : undefined)
  );
}

export function resolveSecretForRun(
  p: ProviderConfig,
  providerId: string,
  ports: DiscoveryPorts = {},
): string | undefined {
  if (p.apiKey) return p.apiKey;
  const pool = loadSecretPools(ports)[providerId];
  if (pool && pool.length) return nextPoolKey(providerId, pool, ports);
  return p.apiKeyEnv && ENV_NAME_RE.test(p.apiKeyEnv) ? (ports.env ?? process.env)[p.apiKeyEnv] : undefined;
}

export function binaryOnPath(name: string, ports: DiscoveryPorts = {}): boolean {
  const probe = ports.resolveBinary ?? ports.spawn?.resolveBinary ?? resolveBinary;
  return probe(name) !== null;
}

export function runtimeBinary(
  cfg: Pick<DelegatorConfig, 'runtimes'>,
  id: string,
  ports: DiscoveryPorts = {},
): string | undefined {
  const descriptor = mergedRuntimeDescriptors(cfg, ports)[normalizeRuntimeId(id)];
  return descriptor?.command;
}

export function resolveConcurrencyScopeLimit(
  cfg: Pick<DelegatorConfig, 'providers'>,
  provider: ProviderConfig,
  providerId?: string,
): number {
  const members = Object.entries(cfg.providers);
  const scope = provider.concurrencyGroup ?? providerId ?? members.find(([, p]) => p === provider)?.[0];
  if (scope === undefined) return provider.disabled ? 0 : Math.max(0, provider.maxConcurrent ?? 0);
  let limit = 0;
  for (const [id, member] of members) {
    if (member.disabled || (member.concurrencyGroup ?? id) !== scope) continue;
    const cap = member.maxConcurrent ?? 0;
    if (cap > 0 && (!limit || cap < limit)) limit = cap;
  }
  return limit;
}

export { isLocalProvider };

export function resolveWorkerHandle(
  id: string,
  cfg: DelegatorConfig,
  ports: DiscoveryPorts = {},
): WorkerConfig | undefined {
  const worker = cfg.workers[id];
  if (worker) return { ...worker, runtime: normalizeRuntimeId(worker.runtime) };

  let parsed: ReturnType<typeof parseHandle>;
  try {
    parsed = parseHandle(id, cfg, ports);
  } catch {
    return undefined;
  }
  if ('profileAlias' in parsed) return undefined;

  const provider = cfg.providers[parsed.provider];
  if (!provider || !parsed.model) return undefined;
  let runtime: WorkerConfig['runtime'] | undefined;
  try {
    runtime = normalizeRuntimeId(
      parsed.runtime ?? inferRuntimeForProviderConfig(parsed.provider, provider, cfg, ports) ?? '',
    );
  } catch {
    return undefined;
  }
  if (runtime === undefined || runtime === '') return undefined;
  return withModelDefaults({ provider: parsed.provider, model: parsed.model, runtime }, provider, ports);
}

export function isWorkerDisabled(worker: Pick<WorkerConfig, 'model'> | undefined, provider: ProviderConfig): boolean {
  return (
    provider.disabled === true || (worker?.model !== undefined && provider.models?.[worker.model]?.disabled === true)
  );
}

function disabledReason(
  id: string,
  worker: Pick<WorkerConfig, 'model'>,
  providerId: string,
  provider: ProviderConfig,
  home?: string,
): string {
  if (provider.disabled === true) {
    return (
      `provider "${providerId}" is disabled in ${globalConfigPath(home)}; ` +
      `re-enable it with: dlg provider enable ${providerId}`
    );
  }
  return (
    `worker "${id}" is disabled in ${globalConfigPath(home)}; ` +
    `re-enable it with: dlg provider enable ${providerId} ${worker.model!}`
  );
}

export function assertWorkerEnabled(
  id: string,
  worker: Pick<WorkerConfig, 'model'>,
  providerId: string,
  provider: ProviderConfig,
  home?: string,
): void {
  if (isWorkerDisabled(worker, provider)) throw new ConfigError(disabledReason(id, worker, providerId, provider, home));
}

function missingWorkerInfo(id: string, cfg: DelegatorConfig): WorkerInfo {
  if (cfg.providers[id]) {
    return {
      id,
      status: 'unconfigured',
      reason:
        `"${id}" is a provider, not a worker — declare a worker ` +
        `(provider: ${id}, model: <model-id>) and run against that`,
      provider: id,
      runtime: 'claude',
      tierMembership: [],
    };
  }
  const firstSegment = id.split('/')[0]!;
  if (cfg.providers[firstSegment] && id.split('/').slice(1).join('/').trim() === '') {
    return {
      id,
      status: 'unconfigured',
      reason: `handle "${id}" names provider "${firstSegment}" but has no model`,
      provider: firstSegment,
      runtime: 'claude',
      tierMembership: [],
    };
  }
  return {
    id,
    status: 'unconfigured',
    reason: `worker "${id}" not found in config (unknown worker/handle)`,
    provider: '',
    runtime: 'claude',
    tierMembership: [],
  };
}

function checkWorkerAuthReason(
  providerId: string,
  provider: ProviderConfig,
  ports: DiscoveryPorts,
): string | undefined {
  const needsKey =
    !isLocalProvider(provider) &&
    provider.auth !== 'none' &&
    provider.auth !== 'subscription' &&
    (provider.kind === 'anthropic-compatible' || provider.kind === 'openai-compatible');
  if (!needsKey || resolveSecret(provider, providerId, ports)) return undefined;
  const envOk = provider.apiKeyEnv !== undefined && ENV_NAME_RE.test(provider.apiKeyEnv);
  const envHint = envOk ? ` or env ${provider.apiKeyEnv}` : '';
  return `missing API key for provider "${providerId}" (edit ~/.delegator/secrets.yaml${envHint})`;
}

function checkWorkerBinaryReason(
  id: string,
  runtimeId: string | undefined,
  providerId: string,
  provider: ProviderConfig,
  cfg: DelegatorConfig,
  ports: DiscoveryPorts,
): string | undefined {
  if (runtimeId === undefined) {
    return `worker "${id}" has no runtime (provider "${providerId}" kind "${provider.kind}" maps to none)`;
  }
  if (runtimeId === 'api') return undefined;
  const binaryName = runtimeBinary(cfg, runtimeId, ports);
  if (binaryName === undefined) {
    return (
      `worker "${id}" needs runtime "${runtimeId}", not available in this build ` +
      `(running "${provider.kind}" models is unsupported here; 'dlg models ${providerId}' can still list them)`
    );
  }
  return binaryOnPath(binaryName, ports) ? undefined : `binary not found: ${binaryName}`;
}

function discoveryState(ports: DiscoveryPorts): DelegatorState {
  return readState(ports.fs, ports.configHome);
}

export function workerInfo(
  id: string,
  cfg: DelegatorConfig,
  snapshot?: DelegatorState,
  ports: DiscoveryPorts = {},
): WorkerInfo {
  const worker = resolveWorkerHandle(id, cfg, ports);
  if (!worker) return missingWorkerInfo(id, cfg);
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
  if (provider && isWorkerDisabled(worker, provider)) {
    return as('disabled', disabledReason(id, worker, providerId, provider, ports.configHome));
  }
  const allow = cfg.restrict?.workers;
  if (allow !== undefined && !allow.includes(id)) {
    return as('restricted', 'not in restrict.workers for this project (.delegator.yaml)');
  }
  if (!provider) return as('unconfigured', `unknown provider ${providerId}`);
  const authErr = checkWorkerAuthReason(providerId, provider, ports);
  if (authErr) return as('unconfigured', authErr);
  const binErr = checkWorkerBinaryReason(id, worker.runtime, providerId, provider, cfg, ports);
  if (binErr) return as('unconfigured', binErr);
  const view = workerBreakerView(id, cfg, (ports.clock ?? defaultClock).now(), snapshot ?? discoveryState(ports));
  return view.status !== 'available' ? as(view.status, view.reason) : base;
}

function _tierMembership(workerId: string, cfg: DelegatorConfig): string[] {
  return Object.entries(cfg.tiers)
    .filter(([, tier]) => tier.chain.includes(workerId))
    .map(([name]) => name);
}

export function listWorkers(cfg: DelegatorConfig, ports: DiscoveryPorts = {}): WorkerInfo[] {
  const snapshot = discoveryState(ports);
  const seen = new Set<string>();
  const out: WorkerInfo[] = [];
  for (const id of Object.keys(cfg.workers)) {
    out.push(workerInfo(id, cfg, snapshot, ports));
    const w = cfg.workers[id];
    if (w?.provider && w.model) seen.add(`${w.provider}/${w.model}`);
  }
  for (const [pid, prov] of Object.entries(cfg.providers)) {
    for (const model of Object.keys(prov.models ?? {})) {
      const key = `${pid}/${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(workerInfo(key, cfg, snapshot, ports));
    }
  }
  return out;
}

function parseWorkerOrTierSelector(
  cfg: DelegatorConfig,
  sel: { workerId?: string; tier?: string },
): { kind: 'worker'; workerId: string } | { kind: 'tier'; tierName: string; tierCfg: TierConfig } {
  const defaultWorkerId = sel.workerId ?? (sel.tier === undefined ? cfg.defaults.model : undefined);
  const hasWorker = defaultWorkerId !== undefined;
  const hasTier = sel.tier !== undefined;
  if (hasWorker === hasTier) {
    throw new ConfigError(
      hasWorker ? 'Specify exactly one of workerId or tier, not both' : 'Specify exactly one of workerId or tier',
    );
  }
  if (hasWorker) return { kind: 'worker', workerId: defaultWorkerId };
  const tierName = sel.tier!;
  const tierCfg = cfg.tiers[tierName];
  if (!tierCfg) throw new ConfigError(`Tier "${tierName}" not found in config`);
  const allowTiers = cfg.restrict?.tiers;
  if (allowTiers !== undefined && !allowTiers.includes(tierName)) {
    throw new ConfigError(
      `Tier "${tierName}" is not allowed in this project. Allowed: ${allowTiers.join(', ') || '(none)'} ` +
        '(edit restrict.tiers in .delegator.yaml)',
    );
  }
  return { kind: 'tier', tierName, tierCfg };
}

function assertWorkerSelectable(wid: string, cfg: DelegatorConfig, info: WorkerInfo, tolerant = false): void {
  if (info.status === 'disabled') throw new ConfigError(info.reason ?? `Worker "${wid}" is disabled`);
  if (tolerant) return;
  if (info.status === 'restricted') {
    const allow = cfg.restrict?.workers ?? [];
    throw new ConfigError(
      `Worker "${wid}" is not allowed in this project. Allowed: ${allow.join(', ') || '(none)'} ` +
        '(edit restrict.workers in .delegator.yaml)',
    );
  }
  if (info.status === 'unconfigured') {
    throw new ConfigError(info.reason ?? `Worker "${wid}" is unconfigured`);
  }
}

export async function resolveForRun(
  cfg: DelegatorConfig,
  sel: { workerId?: string; tier?: string },
  ports: DiscoveryPorts = {},
): Promise<{ resolved: ResolvedWorker; tierCfg?: TierConfig; tierName?: string }> {
  const selected = parseWorkerOrTierSelector(cfg, sel);
  const snapshot = discoveryState(ports);
  if (selected.kind === 'worker') {
    const wid = selected.workerId;
    assertWorkerSelectable(wid, cfg, workerInfo(wid, cfg, snapshot, ports));
    const chain = buildFallbackChain(cfg, wid, snapshot, ports);
    const candidate = chain.find((c) => c.available);
    if (!candidate) {
      throw new ConfigError(
        `No available worker for "${wid}". Candidates:\n` +
          chain.map((c) => `  ${c.workerId}: ${c.skipReason ?? 'unavailable'}`).join('\n'),
      );
    }
    return { resolved: await resolveCandidate(candidate, cfg, ports) };
  }
  const { tierName, tierCfg } = selected;
  const reasons: string[] = [];
  for (const wid of tierCfg.chain) {
    const info = workerInfo(wid, cfg, snapshot, ports);
    if (info.status !== 'available' && info.status !== 'degraded') {
      reasons.push(`${wid}: ${info.reason ?? info.status}`);
      continue;
    }
    const worker = resolveWorkerHandle(wid, cfg, ports)!;
    const prov = cfg.providers[worker.provider]!;
    const resolved = await resolveCandidate(
      { workerId: wid, available: true, worker, provider: prov, providerId: worker.provider },
      cfg,
      ports,
    );
    return { resolved, tierCfg, tierName };
  }
  throw new ConfigError(
    `No available worker in tier "${tierName}". Candidates:\n` + reasons.map((r) => `  ${r}`).join('\n'),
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
  snapshot: DelegatorState,
  ports: DiscoveryPorts,
): RunCandidate | undefined {
  const worker = resolveWorkerHandle(handle, cfg, ports);
  if (worker === undefined) return undefined;
  const info = workerInfo(handle, cfg, snapshot, ports);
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
  snapshot: DelegatorState,
  ports: DiscoveryPorts,
): RunCandidate[] {
  const candidates: RunCandidate[] = [];
  const seen = new Set<string>();
  const queue = [head];

  while (queue.length > 0) {
    const handle = queue.shift()!;
    const worker = resolveWorkerHandle(handle, cfg, ports);
    if (worker === undefined) continue;

    const key = `${normalizeRuntimeId(worker.runtime)}/${worker.provider}/${worker.model ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const provider = cfg.providers[worker.provider];
    if (provider && isWorkerDisabled(worker, provider)) continue;

    const candidate = candidateForWorker(handle, cfg, snapshot, ports);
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
  ports: DiscoveryPorts,
): Promise<string | undefined> {
  if (worker.model !== undefined || normalizeRuntimeId(worker.runtime) !== 'api') return worker.model;

  const result = await fetchProviderModels(providerId, cfg, { preferRunning: true, ports });
  const warn = ports.warn ?? console.error;
  const at = providerLabel(provider, providerId);
  if (result.source === 'running' && result.models.length > 0) {
    warn(
      `[delegator] worker "${workerId}": auto-selected running model "${result.models[0]}" at ${at} ` +
        '(set model: to pin a specific one).',
    );
    return result.models[0];
  }
  if (result.models.length === 1) return result.models[0];
  if (result.models.length === 0) throw new ConfigError(`no running or pulled model at ${at} — pin model: or load one`);
  warn(
    `[delegator] worker "${workerId}": ${result.models.length} models loaded at ${at}; ` +
      `auto-selected "${result.models[0]}" (set model: to pin a specific one).`,
  );
  return result.models[0];
}

export async function resolveCandidate(
  cand: RunCandidate,
  cfg: DelegatorConfig,
  ports: DiscoveryPorts = {},
): Promise<ResolvedWorker> {
  const worker0 = cand.worker!;
  const provider = cand.provider!;
  const providerId = cand.providerId!;
  assertWorkerEnabled(cand.workerId, worker0, providerId, provider, ports.configHome);
  const allow = cfg.restrict?.workers;
  if (allow !== undefined && !allow.includes(cand.workerId))
    throw new ConfigError(`Worker "${cand.workerId}" is not allowed in this project`);
  const model = await resolveWorkerModel(cfg, cand.workerId, worker0, provider, providerId, ports);
  const worker = model === worker0.model ? worker0 : { ...worker0, model };
  return {
    workerId: cand.workerId,
    worker,
    provider,
    providerId,
    apiKey: resolveSecretForRun(provider, providerId, ports),
  };
}

export function resolveRunPlan(
  cfg: DelegatorConfig,
  sel: { workerId?: string; tier?: string },
  opts: { tolerant?: boolean; ports?: DiscoveryPorts } & DiscoveryPorts = {},
): RunPlan {
  const ports = opts.ports ?? opts;
  const selected = parseWorkerOrTierSelector(cfg, sel);
  const snapshot = discoveryState(ports);
  if (selected.kind === 'worker') {
    const wid = selected.workerId;
    assertWorkerSelectable(wid, cfg, workerInfo(wid, cfg, snapshot, ports), Boolean(opts.tolerant));
    const candidates = buildFallbackChain(cfg, wid, snapshot, ports);
    return { candidates, fallback: candidates.length > 1 ? 'auto' : 'report' };
  }
  const { tierName, tierCfg } = selected;
  const candidates: RunCandidate[] = [];
  for (const wid of tierCfg.chain) {
    const info = workerInfo(wid, cfg, snapshot, ports);
    if (info.status === 'disabled') continue;
    if (info.status === 'available' || info.status === 'degraded') {
      const worker = resolveWorkerHandle(wid, cfg, ports)!;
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
  const selector =
    plan.tierName !== undefined ? `tier "${plan.tierName}"` : `worker "${plan.candidates[0]?.workerId ?? '?'}"`;
  return {
    selector,
    fallback: plan.fallback,
    ...(briefChars !== undefined ? { briefChars } : {}),
    ...(briefEstTokens !== undefined ? { briefEstTokens } : {}),
    candidates,
    ...(wouldRun ? { wouldRunWorkerId: wouldRun } : {}),
  };
}
