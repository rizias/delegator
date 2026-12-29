import { z } from 'zod';
import type { TokenUsage, WorkerEvent } from '../types.js';
import type { ParserPreset } from './registry.js';

const sessionEventSchema = z.object({ sessionID: z.string().min(1) });

function parseOpencodeStderr(line: string): WorkerEvent {
  const isNoise = line.includes('\uFFFD') || /^\s*$/.test(line) || line.includes('\x1b[');
  return { ts: Date.now(), stream: 'stderr', kind: isNoise ? 'noise' : 'output', raw: line };
}

function parseOpencodeObject(obj: Record<string, unknown>, raw: string): WorkerEvent {
  const type = obj['type'];
  const part = (obj['part'] ?? null) as Record<string, unknown> | null;
  const partType = part && typeof part['type'] === 'string' ? part['type'] : '';
  if (type === 'error') return { ts: Date.now(), stream: 'stdout', kind: 'error', raw };
  if (type === 'step_start' || partType === 'step-start') {
    return { ts: Date.now(), stream: 'stdout', kind: 'turn', raw };
  }
  if (type === 'step_finish' || partType === 'step-finish') {
    return { ts: Date.now(), stream: 'stdout', kind: 'usage', raw, tokens: tokensFromStepFinish(part) };
  }
  if (partType === 'text') {
    const text = part && typeof part['text'] === 'string' ? part['text'] : undefined;
    return { ts: Date.now(), stream: 'stdout', kind: 'output', raw, ...(text ? { text } : {}) };
  }
  return { ts: Date.now(), stream: 'stdout', kind: 'output', raw };
}

export const opencodeNdjsonParser: ParserPreset = {
  parseLine(line: string, stream: 'stdout' | 'stderr'): WorkerEvent {
    if (stream === 'stderr') return parseOpencodeStderr(line);
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { ts: Date.now(), stream, kind: 'output', raw: line };
    }
    if (parsed === null || typeof parsed !== 'object') {
      return { ts: Date.now(), stream, kind: 'output', raw: line };
    }
    return parseOpencodeObject(parsed as Record<string, unknown>, line);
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
      if (session.success) return session.data.sessionID;
    }
    return undefined;
  },

  finalSummary(stdoutTail: string, events: WorkerEvent[]): string {
    const texts: string[] = [];
    for (const ev of events) {
      if (ev.stream !== 'stdout') continue;
      if (ev.text) texts.push(ev.text);
    }
    const msg = texts.join('').trim();
    if (msg.length > 0) return msg;

    const lastTool = lastToolSummary(events);
    if (lastTool) return lastTool;

    const lines = stdoutTail.split('\n').filter((l) => l.trim().length > 0);
    return lines.join('\n');
  },

  finalUsage(events: WorkerEvent[]): { tokens?: TokenUsage; iterations?: number } {
    let input = 0;
    let output = 0;
    let reasoning = 0;
    let total = 0;
    let steps = 0;
    let saw = false;
    let sawReasoning = false;
    for (const ev of events) {
      if (ev.kind !== 'usage') continue;
      steps += 1;
      if (ev.tokens) {
        saw = true;
        input += ev.tokens.input ?? 0;
        output += ev.tokens.output ?? 0;
        if (ev.tokens.reasoning !== undefined) {
          sawReasoning = true;
          reasoning += ev.tokens.reasoning;
        }
        total += ev.tokens.total ?? 0;
      }
    }
    return {
      tokens: saw ? { input, output, ...(sawReasoning ? { reasoning } : {}), total } : undefined,
      iterations: steps > 0 ? steps : undefined,
    };
  },
};

function tokensFromStepFinish(part: Record<string, unknown> | null): TokenUsage | undefined {
  if (!part) return undefined;
  const tk = part['tokens'];
  if (tk === null || typeof tk !== 'object' || Array.isArray(tk)) return undefined;
  const t = tk as Record<string, unknown>;
  const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
  const input = num(t['input']);
  const out = num(t['output']);
  const reasoning = num(t['reasoning']);
  if (input === undefined && out === undefined && reasoning === undefined) return undefined;
  return {
    input,
    output: out,
    reasoning,
    total: (input ?? 0) + (out ?? 0) + (reasoning ?? 0),
  };
}

function formatToolPart(p: Record<string, unknown>): string {
  const tool = typeof p['tool'] === 'string' ? p['tool'] : 'tool';
  const state = (p['state'] ?? null) as Record<string, unknown> | null;
  const status = state && typeof state['status'] === 'string' ? state['status'] : '';
  const out = state && typeof state['output'] === 'string' ? state['output'] : '';
  const statusPart = status ? ` (${status})` : '';
  const outPart = out ? ` — ${out}` : '';
  const msg = `worker emitted no final message; last action: ${tool}${statusPart}${outPart}`;
  return msg.length > 500 ? msg.slice(0, 500) : msg;
}

function extractToolPartSummary(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return '';
  }
  if (parsed === null || typeof parsed !== 'object') return '';
  const part = (parsed as Record<string, unknown>)['part'];
  if (part === null || typeof part !== 'object' || Array.isArray(part)) return '';
  const p = part as Record<string, unknown>;
  return p['type'] === 'tool' ? formatToolPart(p) : '';
}

function lastToolSummary(events: WorkerEvent[]): string {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (ev.stream !== 'stdout') continue;
    const summary = extractToolPartSummary(ev.raw);
    if (summary) return summary;
  }
  return '';
}
