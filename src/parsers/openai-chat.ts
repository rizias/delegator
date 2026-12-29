import type { TokenUsage } from '../types.js';

export interface ResponseParseResult {
  summary: string;
  tokens?: TokenUsage;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function numField(obj: Record<string, unknown>, key: string): number | undefined {
  return typeof obj[key] === 'number' ? (obj[key] as number) : undefined;
}

function extractChoiceSummary(obj: Record<string, unknown> | undefined): string {
  const choices = obj && Array.isArray(obj['choices']) ? (obj['choices'] as unknown[]) : [];
  const message = asRecord(asRecord(choices[0])?.['message']);
  const content = message && typeof message['content'] === 'string' ? message['content'] : '';
  return content.trim();
}

function extractOpenAiUsage(obj: Record<string, unknown> | undefined): TokenUsage | undefined {
  const usage = asRecord(obj?.['usage']);
  if (!usage) return undefined;
  const input = numField(usage, 'prompt_tokens');
  const output = numField(usage, 'completion_tokens');
  const total = numField(usage, 'total_tokens');
  const details = asRecord(usage['completion_tokens_details']);
  const reasoning = details ? numField(details, 'reasoning_tokens') : undefined;
  if (input === undefined && output === undefined && total === undefined && reasoning === undefined) {
    return undefined;
  }
  return { input, output, reasoning, total: total ?? (input ?? 0) + (output ?? 0) };
}

export const openaiChatParser = {
  parse(json: unknown): ResponseParseResult {
    const obj = asRecord(json);
    return {
      summary: extractChoiceSummary(obj),
      tokens: extractOpenAiUsage(obj),
    };
  },
};
