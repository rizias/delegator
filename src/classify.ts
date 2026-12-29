
import type { ErrorEntry } from './types.js';

export type FailureClass = 'rate-limit' | 'auth' | 'server';

export interface FailureVerdict {
  class: FailureClass;
  errType: Extract<ErrorEntry['type'], 'rate-limit' | 'auth' | 'server'>;
  // Retrying cannot repair a rejected credential.
  transient: boolean;
  retryAfterMs?: number;
  reason: string;
  evidence: string;
}

// Bare status-like numbers may be paths or token counts, so match specific provider error wording.

const RATE_LIMIT_RE =
  /\b429\b|rate[\s_-]?limit|too\s+many\s+requests|rate_limit_error|insufficient_quota|resource_exhausted|quota\s+(?:exceeded|exhausted|reached)|usage[\s_-]?limit|(?:out\s+of|insufficient)\s+credits|requests?\s+per\s+(?:minute|second|day)\s+limit/i;

// Spent allowances without a recovery time cannot recover through short backoff retries.
const QUOTA_EXHAUSTED_RE =
  /usage[\s_-]?limit|insufficient_quota|(?:out\s+of|insufficient)\s+credits/i;

const AUTH_RE =
  /\b401\b|\b403\b|authentication_error|permission_error|invalid_api_key|invalid[\s_-]?x?-?api[\s_-]?key|\bunauthorized\b|\bforbidden\b|authentication\s+failed|not\s+authorized|invalid\s+(?:bearer\s+)?token|expired\s+token|missing\s+api\s+key/i;

const SERVER_RE =
  /\b5(?:00|02|03|04|29)\b|\b52[0-4]\b|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+time(?:d)?[\s-]?out|server\s+error|overloaded(?:_error)?|api_error|econnrefused|econnreset|etimedout|enotfound|eai_again|epipe|socket\s+hang\s?up|network\s+error|connection\s+(?:refused|reset|closed|error)|getaddrinfo|fetch\s+failed|tunneling\s+socket|request\s+timed?\s?out/i;

function evidenceFor(text: string, re: RegExp): string {
  for (const line of text.split(/\r?\n/)) {
    if (re.test(line)) {
      return line.trim();
    }
  }
  const m = re.exec(text);
  if (m) {
    const start = Math.max(0, m.index - 80);
    return text.slice(start, m.index + 160).replace(/\s+/g, ' ').trim();
  }
  return '';
}

export function classifyFailure(text: string): FailureVerdict | null {
  if (!text) return null;

  if (RATE_LIMIT_RE.test(text)) {
    const retryAfterMs = parseRetryAfter(text);
    const spent = retryAfterMs === undefined && QUOTA_EXHAUSTED_RE.test(text);
    return {
      class: 'rate-limit',
      errType: 'rate-limit',
      transient: !spent,
      retryAfterMs,
      reason: spent
        ? "provider reports its usage allowance is spent and gave no recovery time; not retried — use another worker or wait"
        : 'provider returned a rate-limit (429)' +
          (retryAfterMs !== undefined ? `; retry after ${Math.round(retryAfterMs / 1000)}s` : ''),
      evidence: evidenceFor(text, RATE_LIMIT_RE),
    };
  }

  if (AUTH_RE.test(text)) {
    return {
      class: 'auth',
      errType: 'auth',
      transient: false,
      reason: 'provider rejected credentials (401/403)',
      evidence: evidenceFor(text, AUTH_RE),
    };
  }

  if (SERVER_RE.test(text)) {
    return {
      class: 'server',
      errType: 'server',
      transient: true,
      reason: 'provider server / network error (5xx, overload, or connection failure)',
      evidence: evidenceFor(text, SERVER_RE),
    };
  }

  return null;
}


const RETRY_AFTER_CAP_MS = 60 * 60 * 1000;

export function parseRetryAfter(text: string): number | undefined {
  const candidates: number[] = [];

  const header = /retry[\s_-]?after["'\s:]+(\d+(?:\.\d+)?)/i.exec(text);
  if (header) candidates.push(Number(header[1]) * 1000);

  const jsonMs = /retry[\s_-]?after[\s_-]?ms["'\s:]+(\d+)/i.exec(text);
  if (jsonMs) candidates.push(Number(jsonMs[1]));

  const prose = /(?:try\s+again|retry|wait)\s+(?:in\s+)?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)\b/i.exec(text);
  if (prose) {
    const n = Number(prose[1]);
    const unit = prose[2]!.toLowerCase();
    const mult = unit.startsWith('ms') || unit.startsWith('mill') ? 1
      : unit.startsWith('m') ? 60_000
      : 1000;
    candidates.push(n * mult);
  }

  const valid = candidates.filter((n) => Number.isFinite(n) && n >= 0);
  if (!valid.length) return undefined;
  // Bound implausible hints so malformed provider output cannot indefinitely stall a run.
  return Math.min(RETRY_AFTER_CAP_MS, Math.max(...valid));
}


export interface BackoffOpts {
  baseMs?: number;
  factor?: number;
  capMs?: number;
  jitter?: number;
}

const BACKOFF_DEFAULTS = { baseMs: 1000, factor: 2, capMs: 60_000, jitter: 0.5 };

export function backoffBase(attemptIndex: number, opts: BackoffOpts = {}): number {
  const { baseMs, factor, capMs } = { ...BACKOFF_DEFAULTS, ...opts };
  const raw = baseMs * Math.pow(factor, Math.max(0, attemptIndex));
  return Math.min(capMs, Math.round(raw));
}

export function computeBackoff(
  attemptIndex: number,
  retryAfterMs?: number,
  opts: BackoffOpts = {},
): number {
  const { capMs, jitter } = { ...BACKOFF_DEFAULTS, ...opts };
  if (retryAfterMs !== undefined && retryAfterMs > 0) {
    // Add jitter to avoid synchronized retries without shortening the provider's requested delay.
    const ms = Math.min(RETRY_AFTER_CAP_MS, retryAfterMs) * (1 + Math.random() * 0.25);
    return Math.round(ms);
  }
  const base = backoffBase(attemptIndex, opts);
  const delta = base * jitter;
  const lo = base - delta;
  const ms = lo + Math.random() * (2 * delta);
  return Math.round(Math.max(0, Math.min(capMs, ms)));
}


export function retryPlan(
  providerFailure: FailureVerdict | null,
  patchEmpty: boolean,
  retriesSoFar: number,
  retries: { rateLimit: number; server: number },
  remainingMs: number,
  opts: BackoffOpts = {},
): { retry: boolean; delayMs: number } {
  if (!providerFailure || !providerFailure.transient || !patchEmpty) return { retry: false, delayMs: 0 };
  const cap = providerFailure.class === 'rate-limit' ? retries.rateLimit : retries.server;
  if (retriesSoFar >= cap) return { retry: false, delayMs: 0 };
  if (remainingMs <= 2000) return { retry: false, delayMs: 0 };
  // Use the unjittered hint so an exactly-at-cap wait is not rejected after jitter.
  const { capMs } = { ...BACKOFF_DEFAULTS, ...opts };
  const stated = providerFailure.retryAfterMs;
  if (stated !== undefined && stated > capMs) return { retry: false, delayMs: 0 };
  const delayMs = computeBackoff(retriesSoFar, stated, opts);
  // Retrying earlier than requested would hit the same limit; a shorter remaining budget cannot help.
  if (delayMs + 1000 > remainingMs) return { retry: false, delayMs: 0 };
  return { retry: true, delayMs };
}
