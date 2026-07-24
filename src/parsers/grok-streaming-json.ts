import type { TokenUsage, WorkerEvent } from '../types.js';
import type { ParserPreset } from './registry.js';

export const grokStreamingJsonParser: ParserPreset = {
  parseLine(line: string, stream: 'stdout' | 'stderr'): WorkerEvent {
    const raw = line.length > 4000 ? line.slice(0, 4000) : line;

    if (stream === 'stderr') {
      const kind: WorkerEvent['kind'] =
        raw.includes('�') || /^\s*$/.test(line) || line.includes('\x1b[')
          ? 'noise'
          : 'output';
      return { ts: Date.now(), stream, kind, raw };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { ts: Date.now(), stream, kind: 'output', raw };
    }
    if (parsed === null || typeof parsed !== 'object') {
      return { ts: Date.now(), stream, kind: 'output', raw };
    }

    const obj = parsed as Record<string, unknown>;
    const type = typeof obj['type'] === 'string' ? obj['type'] : '';
    if (type === 'end') {
      const numTurns = typeof obj['num_turns'] === 'number' ? obj['num_turns'] : undefined;
      return {
        ts: Date.now(), stream, kind: 'usage', raw, tokens: tokensFromEnd(obj),
        ...(numTurns !== undefined ? { iterations: numTurns } : {}),
      };
    }
    if (type === 'error') {
      // Keep the failure text from the FULL line: without it a terminal grok error reaches the user
      // as raw protocol JSON (or, worse, as a dump of reasoning lines) instead of the actual reason.
      const data = obj['data'];
      const message = obj['message'];
      const text = typeof data === 'string' ? data : typeof message === 'string' ? message : undefined;
      return { ts: Date.now(), stream, kind: 'error', raw, ...(text !== undefined ? { text } : {}) };
    }
    if (type === 'text') {
      // `delta: true`: grok streams ONE line per token, and the runner coalesces adjacent deltas so a
      // long answer cannot be split across the in-memory event cap and lose its middle.
      const text = typeof obj['data'] === 'string' ? obj['data'] : undefined;
      return { ts: Date.now(), stream, kind: 'output', raw, delta: true, ...(text !== undefined ? { text } : {}) };
    }
    // Reasoning deltas are progress, not answer: as 'noise' they still advance the run's heartbeat
    // (the runner stamps lastEventTs for EVERY event) but stay out of stdoutBuf, so a killed run no
    // longer shows the user a dump of raw thought JSON.
    if (type === 'thought') return { ts: Date.now(), stream, kind: 'noise', raw };
    return { ts: Date.now(), stream, kind: 'output', raw };
  },

  finalSummary(stdoutTail: string, events: WorkerEvent[]): string {
    // Only 'output' events: an error event also carries text, and it must never be spliced into an
    // otherwise good answer — it is the fallback below, not part of the message.
    const msg = events
      .filter((ev) => ev.stream === 'stdout' && ev.kind === 'output' && ev.text !== undefined)
      .map((ev) => ev.text!)
      .join('')
      .trim();
    if (msg.length > 0) return msg;

    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.kind === 'error' && ev.text && ev.text.trim().length > 0) return ev.text.trim();
    }

    const lines = stdoutTail.split('\n').filter((l) => l.trim().length > 0);
    return lines.slice(-30).join('\n');
  },

  finalUsage(events: WorkerEvent[]): { tokens?: TokenUsage; iterations?: number } {
    // Recover tokens and iterations INDEPENDENTLY: a second terminal event carrying only one of them
    // must not blank out the other one reported earlier.
    let tokens: TokenUsage | undefined;
    let iterations: number | undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.kind !== 'usage' || ev.stream !== 'stdout') continue;
      if (tokens === undefined && ev.tokens !== undefined) tokens = ev.tokens;
      if (iterations === undefined && ev.iterations !== undefined) iterations = ev.iterations;
      if (tokens !== undefined && iterations !== undefined) break;
    }
    return { tokens, iterations };
  },
};

function tokensFromEnd(obj: Record<string, unknown>): TokenUsage | undefined {
  const usage = obj['usage'];
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  const u = usage as Record<string, unknown>;
  const num = (k: string): number | undefined => (typeof u[k] === 'number' ? (u[k] as number) : undefined);

  // Grok reports cache reads OUTSIDE input_tokens. Both live probes satisfy
  //   total_tokens === input_tokens + output_tokens + cache_read_input_tokens
  //   (22860 + 30 + 128 = 23018;  23058 + 86 + 23040 = 46184)
  // so input_tokens ALONE understates a cache-served run — the same accounting bug already fixed for
  // the claude parser. Fold the cache read into `input`; report `total` exactly as grok gave it.
  const baseInput = num('input_tokens');
  const cacheRead = num('cache_read_input_tokens');
  const input =
    baseInput === undefined && cacheRead === undefined ? undefined : (baseInput ?? 0) + (cacheRead ?? 0);
  const output = num('output_tokens');
  const reasoning = num('reasoning_tokens');
  const total = num('total_tokens');

  const tokens: TokenUsage = {};
  if (input !== undefined) tokens.input = input;
  if (output !== undefined) tokens.output = output;
  if (reasoning !== undefined) tokens.reasoning = reasoning;
  if (total !== undefined) tokens.total = total;
  return Object.keys(tokens).length > 0 ? tokens : undefined;
}
