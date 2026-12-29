import type { DiscoveryPorts } from './ports.js';
import { defaultProcessPort, resolveBinary } from './proc.js';
import { ConfigError, loadSecretPools } from './config.js';
import { globalConfigPath } from './paths.js';
import type { DelegatorConfig, ProviderConfig } from './types.js';

export function isLocalProvider(p: ProviderConfig): boolean {
  if (!p.baseUrl) return false;
  try {
    const host = new URL(p.baseUrl).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

function resolveKey(providerId: string, provider: ProviderConfig, ports: DiscoveryPorts): string | undefined {
  const pool = loadSecretPools(ports)[providerId];
  if (pool && pool.length) return pool[0];
  if (provider.apiKeyEnv && (ports.env ?? process.env)[provider.apiKeyEnv])
    return (ports.env ?? process.env)[provider.apiKeyEnv];
  return undefined;
}

export interface ModelsResult {
  provider: string;
  kind: string;
  models: string[];
  note?: string;
  source?: 'running' | 'models';
}

export interface FetchProviderModelsOptions extends DiscoveryPorts {
  ports?: DiscoveryPorts;
  preferRunning?: boolean;
}

function enabledModels(provider: ProviderConfig, models: string[]): string[] {
  return models.filter((model) => provider.models?.[model]?.disabled !== true);
}

function runningModelsUrl(base: string): string {
  const root = base.replace(/\/v1$/i, '');
  return `${root}/api/ps`;
}

async function fetchRunningModels(
  base: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<string[] | undefined> {
  const url = runningModelsUrl(base);
  let resp: Response;
  try {
    resp = await fetchImpl(url, { headers });
  } catch {
    return undefined;
  }
  if (!resp.ok) return undefined;
  let json: { models?: Array<{ name?: string }> };
  try {
    json = (await resp.json()) as { models?: Array<{ name?: string }> };
  } catch {
    return undefined;
  }
  const arr = json.models ?? [];
  return arr.map((m) => m.name).filter((x): x is string => typeof x === 'string' && x.length > 0);
}

function fetchOpencodeCliModels(providerId: string, provider: ProviderConfig, ports: DiscoveryPorts): ModelsResult {
  const probe = ports.resolveBinary ?? ports.spawn?.resolveBinary ?? resolveBinary;
  const bin = probe('opencode') ?? 'opencode';
  const r = (ports.proc ?? defaultProcessPort).spawnSync(bin, ['models'], {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  const out = String(r.stdout ?? '') + String(r.stderr ?? '');
  const list = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.includes(' '));
  const models = enabledModels(provider, list);
  if (!models.length) {
    return {
      provider: providerId,
      kind: provider.kind,
      models: [],
      note: 'opencode returned no models — is it installed and authenticated? (run: opencode models)',
    };
  }
  return { provider: providerId, kind: provider.kind, models };
}

function buildModelsRequest(
  providerId: string,
  provider: ProviderConfig,
  ports: DiscoveryPorts,
): { ok: true; base: string; url: string; headers: Record<string, string> } | { ok: false; result: ModelsResult } {
  const kind = provider.kind;
  const isLocal = isLocalProvider(provider);
  const noKeyNeeded = isLocal || provider.auth === 'none' || provider.auth === 'subscription';
  const key = resolveKey(providerId, provider, ports);
  if (!key && !noKeyNeeded) {
    return {
      ok: false,
      result: {
        provider: providerId,
        kind,
        models: [],
        note: `no API key for "${providerId}" — cannot query its models. Add one: dlg key set ${providerId}`,
      },
    };
  }
  const base = (provider.baseUrl ?? '').replace(/\/+$/, '');
  if (!base) {
    return {
      ok: false,
      result: { provider: providerId, kind, models: [], note: `provider "${providerId}" has no baseUrl to query` },
    };
  }
  const headers: Record<string, string> = {};
  if (kind === 'anthropic' || kind === 'anthropic-compatible') {
    if (key) {
      headers['x-api-key'] = key;
      headers['anthropic-version'] = '2023-06-01';
    }
    return { ok: true, base, url: `${base}/v1/models`, headers };
  }
  if (key && !isLocal) headers['authorization'] = `Bearer ${key}`;
  return { ok: true, base, url: `${base}/models`, headers };
}

async function fetchHttpModelsList(
  providerId: string,
  provider: ProviderConfig,
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<ModelsResult> {
  const kind = provider.kind;
  let resp: Response;
  try {
    resp = await fetchImpl(url, { headers });
  } catch (e) {
    const msg = String(e instanceof Error ? e.message : e);
    return { provider: providerId, kind, models: [], note: `could not reach ${url}: ${msg}` };
  }
  if (!resp.ok) {
    return {
      provider: providerId,
      kind,
      models: [],
      note: `${url} → HTTP ${resp.status}; this provider may not expose a /models list.`,
    };
  }
  const json = (await resp.json()) as { data?: Array<{ id?: string }>; models?: Array<{ id?: string }> };
  const arr = json.data ?? json.models ?? [];
  const models = enabledModels(
    provider,
    arr.map((m) => m.id).filter((x): x is string => typeof x === 'string'),
  ).sort();
  return { provider: providerId, kind, models, source: 'models' };
}

export async function fetchProviderModels(
  providerId: string,
  cfg: DelegatorConfig,
  options: FetchProviderModelsOptions = {},
): Promise<ModelsResult> {
  const ports = options.ports ?? options;
  const provider = cfg.providers[providerId];
  if (!provider) throw new Error(`unknown provider "${providerId}" (known: ${Object.keys(cfg.providers).join(', ')})`);
  if (provider.disabled === true) {
    throw new ConfigError(
      `provider "${providerId}" is disabled in ${globalConfigPath(ports.configHome)}; ` +
        `re-enable it with: dlg provider enable ${providerId}`,
    );
  }
  if (provider.kind === 'opencode') return fetchOpencodeCliModels(providerId, provider, ports);
  if (provider.kind === 'codex-cli') {
    return {
      provider: providerId,
      kind: provider.kind,
      models: [],
      note:
        'codex authenticates via the codex CLI / your ChatGPT plan — ' +
        'no /models endpoint to query here. Confirm available model ids in the Codex docs.',
    };
  }
  const req = buildModelsRequest(providerId, provider, ports);
  if (!req.ok) return req.result;
  const fetchImpl = ports.fetchImpl ?? fetch;
  if (provider.kind === 'openai-compatible' && options.preferRunning) {
    const running = await fetchRunningModels(req.base, req.headers, fetchImpl);
    if (running !== undefined) {
      const enabled = enabledModels(provider, running);
      if (enabled.length > 0) return { provider: providerId, kind: provider.kind, models: enabled, source: 'running' };
    }
  }
  return fetchHttpModelsList(providerId, provider, req.url, req.headers, fetchImpl);
}
