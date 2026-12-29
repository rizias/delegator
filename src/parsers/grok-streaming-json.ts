import { z } from 'zod';
import type { TokenUsage, WorkerEvent } from '../types.js';
import type { ParserPreset } from './registry.js';

const sessionEventSchema = z.object({ type: z.literal('end'), sessionId: z.string().min(1) });

export const grokStreamingJsonParser: ParserPreset = {
  parseLine(line: string, stream: 'stdout' | 'stderr'): WorkerEvent {
    const raw = line;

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
      // Preserve error text so a failed run reports its cause instead of protocol JSON or reasoning.
      const data = obj['data'];
      const message = obj['message'];
      const text = typeof data === 'string' ? data : typeof message === 'string' ? message : undefined;
      return { ts: Date.now(), stream, kind: 'error', raw, ...(text !== undefined ? { text } : {}) };
    }
    if (type === 'text') {
      const text = typeof obj['data'] === 'string' ? obj['data'] : undefined;
      return { ts: Date.now(), stream, kind: 'output', raw, delta: true, ...(text !== undefined ? { text } : {}) };
    }
    // Reasoning is progress rather than the answer and must not appear as the final response.
    if (type === 'thought') return { ts: Date.now(), stream, kind: 'noise', raw };
    return { ts: Date.now(), stream, kind: 'output', raw };
  },

  sessionId(events: WorkerEvent[]): string | undefined {
    for (const ev of events) {
      if (ev.stream !== 'stdout') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(ev.raw); }
      catch { continue; }
      const session = sessionEventSchema.safeParse(parsed);
      if (session.success) return session.data.sessionId;
    }
    return undefined;
  },

  finalSummary(stdoutTail: string, events: WorkerEvent[]): string {
    // Error text is a fallback explanation, not part of an otherwise valid answer.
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
    return lines.join('\n');
  },

  finalUsage(events: WorkerEvent[]): { tokens?: TokenUsage; iterations?: number } {
    // Separate terminal events may report tokens and iterations independently; neither may erase the other.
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

  // Grok reports cache reads outside input_tokens, so input accounting must add them.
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
