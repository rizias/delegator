import { classifyFailure, parseRetryAfter } from '../classify.js';
import { ConfigError } from '../config.js';
import { getResponseParser, parseResponseByName } from '../parsers/registry.js';
import { isLocalProvider } from '../models.js';
import { defaultClock } from '../ports.js';
import type {
  InProcessFailure,
  InProcessResult,
  InProcessRuntime,
  RuntimeContext,
  RuntimeDescriptor,
} from '../types.js';
import { placeholderValues, renderTemplate, hasEmptyPlaceholder, validateDescriptorTokens } from './factory.js';

export interface DirectApiRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

export function buildDirectApiRequest(
  id: string,
  descriptor: RuntimeDescriptor,
  ctx: RuntimeContext,
): DirectApiRequest {
  if (!descriptor.request) throw new ConfigError(`Runtime "${id}" is missing request`);
  validateDescriptorTokens(id, descriptor);

  const values = placeholderValues(id, ctx);
  const base = (ctx.resolved.provider.baseUrl ?? '').replace(/\/+$/, '');
  const path = descriptor.request.path.startsWith('/') ? descriptor.request.path : `/${descriptor.request.path}`;
  const headers: Record<string, string> = {};

  for (const [rawKey, rawValue] of Object.entries(descriptor.request.headers ?? {})) {
    const key = rawKey.toLowerCase();
    if (key === 'authorization' && isLocalProvider(ctx.resolved.provider)) continue;
    if (hasEmptyPlaceholder(rawValue, values)) continue;
    const value = renderTemplate(rawValue, values);
    if (value !== '') headers[key] = value;
  }

  const body = JSON.stringify(deepRender(descriptor.request.json ?? {}, values));
  return {
    url: `${base}${path}`,
    method: descriptor.request.method,
    headers,
    body,
  };
}

export function directApiRuntimeFromDescriptor(id: string, descriptor: RuntimeDescriptor): InProcessRuntime {
  const parserName = descriptor.output?.parser ?? descriptor.request?.output?.parser ?? descriptor.parser;
  if (!parserName || parserName === 'none') {
    throw new ConfigError(`Runtime "${id}" is missing output.parser`);
  }
  getResponseParser(parserName);
  validateDescriptorTokens(id, descriptor);

  return {
    id,
    async execute(ctx, opts): Promise<InProcessResult> {
      const req = buildDirectApiRequest(id, descriptor, ctx);
      const base = (ctx.resolved.provider.baseUrl ?? '').replace(/\/+$/, '') || req.url;
      const fetchImpl = opts.fetchImpl ?? ctx.fetchImpl ?? fetch;
      const clock = opts.clock ?? ctx.clock ?? defaultClock;
      const ctrl = new AbortController();
      const timer = clock.setTimeout(() => ctrl.abort(), opts.timeoutMs);
      try {
        const resp = await fetchImpl(req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          signal: ctrl.signal,
        });
        if (!resp.ok) return await mapHttpErrorResponse(id, base, resp);
        return await parseDirectApiResponse(id, base, parserName, resp, opts.timeoutMs);
      } catch (e) {
        return mapFetchError(id, base, e, opts.timeoutMs);
      } finally {
        clock.clearTimeout(timer);
      }
    },
  };
}

function mapFetchError(id: string, base: string, e: unknown, timeoutMs: number): InProcessResult {
  const msg = String(e instanceof Error ? e.message : e);
  if (e instanceof Error && e.name === 'AbortError') {
    const secs = Math.round(timeoutMs / 1000);
    return {
      status: 'failed',
      summary: `could not reach ${base}: request timed out after ${secs}s`,
      stopReason: `${id}: request timed out after ${secs}s (wall-clock budget)`,
      errType: 'timeout',
      failure: null,
    };
  }
  const verdict = classifyFailure(msg);
  const failure: InProcessFailure = verdict
    ? failureFrom(verdict)
    : { class: 'server', errType: 'server', reason: `could not reach ${base}: ${msg}` };
  return {
    status: 'failed',
    summary: `could not reach ${base}: ${msg}`,
    stopReason: `${id}: could not reach ${base} - ${msg}`,
    errType: 'server',
    failure,
  };
}

async function mapHttpErrorResponse(id: string, base: string, resp: Response): Promise<InProcessResult> {
  let bodyText = '';
  try {
    bodyText = await resp.text();
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') throw e;
  }
  const failure = classifyHttp(resp.status, `HTTP ${resp.status}\n${bodyText}`);
  if (failure) {
    const ra = resp.headers?.get?.('retry-after');
    if (ra && failure.retryAfterMs === undefined) {
      const ms = parseRetryAfter(`retry-after: ${ra}`);
      if (ms !== undefined) failure.retryAfterMs = ms;
    }
    return {
      status: 'failed',
      summary: `${base} rejected the request: ${failure.reason}`,
      stopReason: `${id}: ${failure.reason}`,
      errType: failure.errType,
      failure,
    };
  }
  const snippet = bodyText.trim();
  return {
    status: 'failed',
    summary: `${base} returned HTTP ${resp.status}${snippet ? `: ${snippet}` : ''}`,
    stopReason: `${id}: ${base} returned HTTP ${resp.status}`,
    errType: 'server',
    failure: null,
  };
}

async function parseDirectApiResponse(
  id: string,
  base: string,
  parserName: string,
  resp: Response,
  timeoutMs: number,
): Promise<InProcessResult> {
  let json: unknown;
  try {
    json = await resp.json();
  } catch (e) {
    const msg = String(e instanceof Error ? e.message : e);
    if (e instanceof Error && e.name === 'AbortError') {
      const secs = Math.round(timeoutMs / 1000);
      return {
        status: 'failed',
        summary: `${base} stalled sending the response body: timed out after ${secs}s`,
        stopReason: `${id}: response body timed out after ${secs}s (wall-clock budget)`,
        errType: 'timeout',
        failure: null,
      };
    }
    return {
      status: 'failed',
      summary: `could not parse response from ${base}: ${msg}`,
      stopReason: `${id}: response from ${base} was not valid JSON (${msg})`,
      errType: 'server',
      failure: null,
    };
  }
  const { summary, tokens } = parseResponseByName(parserName, json);
  if (!summary) {
    return {
      status: 'failed',
      summary: `${base} returned an empty reply (no parsed message content)`,
      stopReason: `${id}: response had no message content`,
      errType: 'server',
      failure: null,
    };
  }
  return {
    status: 'completed',
    summary,
    stopReason: `${id}: direct API call succeeded`,
    errType: 'server',
    ...(tokens ? { tokens } : {}),
    failure: null,
  };
}

function deepRender(value: unknown, values: Record<string, string>): unknown {
  if (typeof value === 'string') return renderTemplate(value, values);
  if (Array.isArray(value)) return value.map((item) => deepRender(item, values));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = deepRender(item, values);
    }
    return out;
  }
  return value;
}

function classifyHttp(status: number, bodyText: string): InProcessFailure | null {
  const verdict = classifyFailure(`${status}\n${bodyText}`);
  if (!verdict) return null;
  return failureFrom(verdict);
}

function failureFrom(verdict: NonNullable<ReturnType<typeof classifyFailure>>): InProcessFailure {
  return {
    class: verdict.class,
    errType: verdict.errType,
    reason: verdict.reason,
    ...(verdict.evidence ? { evidence: verdict.evidence } : {}),
    ...(verdict.retryAfterMs !== undefined ? { retryAfterMs: verdict.retryAfterMs } : {}),
  };
}
