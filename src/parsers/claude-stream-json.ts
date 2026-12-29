import { z } from 'zod';
import type { TokenUsage, WorkerEvent } from '../types.js';
import type { ParserPreset } from './registry.js';

const sessionEventSchema = z.object({ session_id: z.string().min(1) });

function parseClaudeStderr(line: string): WorkerEvent {
  const kind: WorkerEvent['kind'] = line.includes('Warning') || /^\s*$/.test(line) ? 'noise' : 'output';
  return { ts: Date.now(), stream: 'stderr', kind, raw: line };
}

function parseClaudeAssistantEvent(obj: Record<string, unknown>, raw: string): WorkerEvent {
  const nested = obj['parent_tool_use_id'] !== undefined && obj['parent_tool_use_id'] !== null;
  const text = extractAssistantText(obj);
  const message = obj['message'] as Record<string, unknown> | undefined;
  const synthetic = message?.['model'] === '<synthetic>';
  const kind: WorkerEvent['kind'] = synthetic ? 'noise' : nested ? 'output' : 'turn';
  return {
    ts: Date.now(),
    stream: 'stdout',
    kind,
    raw,
    ...(synthetic ? { synthetic: true } : {}),
    ...(text ? { text } : {}),
  };
}

function sumDefinedNumbers(values: Array<number | undefined>): number | undefined {
  const present = values.filter((v): v is number => v !== undefined);
  return present.length > 0 ? present.reduce((sum, v) => sum + v, 0) : undefined;
}

function parseClaudeUsage(usage: unknown): TokenUsage | undefined {
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  const u = usage as Record<string, unknown>;
  const num = (key: string): number | undefined => (typeof u[key] === 'number' ? (u[key] as number) : undefined);
  const inp = sumDefinedNumbers([
    num('input_tokens'),
    num('cache_read_input_tokens'),
    num('cache_creation_input_tokens'),
  ]);
  const out = num('output_tokens');
  const reasoning = reasoningFromClaudeUsage(u);
  if (inp === undefined && out === undefined && reasoning === undefined) return undefined;
  const total = sumDefinedNumbers([inp, out]);
  return { input: inp, output: out, reasoning, ...(total !== undefined ? { total } : {}) };
}

function parseClaudeResultEvent(obj: Record<string, unknown>, raw: string): WorkerEvent {
  const tokens = parseClaudeUsage(obj['usage']);
  const rawResult = obj['result'];
  const resultText = typeof rawResult === 'string' ? rawResult : undefined;
  const isError = obj['is_error'] === true ? true : undefined;
  const subtype = typeof obj['subtype'] === 'string' ? obj['subtype'] : undefined;
  const errors = Array.isArray(obj['errors']) ? (obj['errors'] as unknown[]).map(String) : undefined;
  const numTurns = typeof obj['num_turns'] === 'number' ? obj['num_turns'] : undefined;
  return {
    ts: Date.now(),
    stream: 'stdout',
    kind: 'result',
    raw,
    tokens,
    ...(resultText !== undefined ? { resultText } : {}),
    ...(isError !== undefined ? { isError } : {}),
    ...(subtype !== undefined ? { subtype } : {}),
    ...(errors !== undefined ? { errors } : {}),
    ...(numTurns !== undefined ? { iterations: numTurns } : {}),
  };
}

export const claudeStreamJsonParser: ParserPreset = {
  parseLine(line: string, stream: 'stdout' | 'stderr'): WorkerEvent {
    if (stream === 'stderr') return parseClaudeStderr(line);
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { ts: Date.now(), stream, kind: 'output', raw: line };
    }
    if (parsed !== null && typeof parsed === 'object' && 'type' in parsed) {
      const obj = parsed as Record<string, unknown>;
      const type = obj['type'];
      if (type === 'assistant') return parseClaudeAssistantEvent(obj, line);
      if (type === 'result') return parseClaudeResultEvent(obj, line);
    }
    return { ts: Date.now(), stream, kind: 'output', raw: line };
  },

  sessionId(events: WorkerEvent[]): string | undefined {
    for (const ev of events) {
      if (ev.stream !== 'stdout') continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(ev.raw);
      } catch {
        continue;
      }
      const session = sessionEventSchema.safeParse(parsed);
      if (session.success) return session.data.session_id;
    }
    return undefined;
  },

  finalSummary(stdoutTail: string, events: WorkerEvent[]): string {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.kind === 'result') {
        if (typeof ev.resultText === 'string' && ev.resultText.trim() !== '') return ev.resultText;
        if (ev.isError === true) {
          const subtype = ev.subtype ?? 'error';
          const errs = ev.errors && ev.errors.length ? ev.errors.join('; ') : '';
          const lastText = lastAssistantText(events);
          const errPart = errs ? ` (${errs})` : '';
          const msgPart = lastText ? `\nlast assistant message:\n${lastText}` : '';
          return `claude stopped: ${subtype}${errPart}${msgPart}`;
        }
        break;
      }
    }

    const assistant = lastAssistantText(events);
    if (assistant) return assistant;
    const lines = stdoutTail.split('\n');
    const nonEmpty = lines.filter((l) => l.trim().length > 0);
    return nonEmpty.join('\n');
  },

  messages(events: WorkerEvent[]): string[] {
    return events
      .filter((ev) => ev.kind === 'turn' && typeof ev.text === 'string' && ev.text.trim().length > 0)
      .map((ev) => ev.text as string);
  },

  finalUsage(events: WorkerEvent[]): { tokens?: TokenUsage; iterations?: number } {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.kind === 'result') {
        return { tokens: ev.tokens, iterations: ev.iterations };
      }
    }
    return {};
  },
};

function extractAssistantText(obj: Record<string, unknown>): string | undefined {
  const message = obj['message'] as Record<string, unknown> | undefined;
  const content = message?.['content'];
  if (!Array.isArray(content)) return undefined;
  const texts = content
    .filter(
      (c): c is { type: string; text: string } =>
        c !== null && typeof c === 'object' && (c as { type?: unknown }).type === 'text',
    )
    .map((c) => c.text);
  return texts.length ? texts.join('\n') : undefined;
}

function lastAssistantText(events: WorkerEvent[]): string {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.kind !== 'turn') continue;
    const captured = events[i]!.text;
    if (captured) return captured;
    try {
      const parsed = JSON.parse(events[i]!.raw) as Record<string, unknown>;
      const text = extractAssistantText(parsed);
      if (text) return text;
    } catch {}
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (ev.synthetic && ev.text) return ev.text;
  }
  return '';
}

function reasoningFromClaudeUsage(usage: Record<string, unknown>): number | undefined {
  for (const key of ['reasoning_tokens', 'thinking_tokens']) {
    const value = usage[key];
    if (typeof value === 'number') return value;
  }
  return undefined;
}
