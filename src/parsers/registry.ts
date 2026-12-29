import { ConfigError } from '../config.js';
import type { TokenUsage, WorkerEvent, WorkerRuntimeAdapter } from '../types.js';
import { claudeStreamJsonParser } from './claude-stream-json.js';
import { codexExecJsonParser } from './codex-exec-json.js';
import { genericLinesParser } from './generic-lines.js';
import { grokStreamingJsonParser } from './grok-streaming-json.js';
import { opencodeNdjsonParser } from './opencode-ndjson.js';
import { openaiChatParser, type ResponseParseResult } from './openai-chat.js';
import { piNdjsonParser } from './pi-ndjson.js';

export interface ParserPreset {
  parseLine(line: string, stream: 'stdout' | 'stderr'): WorkerEvent;
  finalSummary(stdoutTail: string, events: WorkerEvent[]): string;
  finalUsage(events: WorkerEvent[]): { tokens?: TokenUsage; iterations?: number };
  messages?(events: WorkerEvent[]): string[];
  sessionId?(events: WorkerEvent[]): string | undefined;
  classifyExit?: WorkerRuntimeAdapter['classifyExit'];
  assessSandbox?: WorkerRuntimeAdapter['assessSandbox'];
  sessionTotalUsage?: boolean;
  endsRun?: WorkerRuntimeAdapter['endsRun'];
}

export interface ResponseParserPreset {
  parse(json: unknown): ResponseParseResult;
}

export const PARSERS: Record<string, ParserPreset> = {
  'builtin:generic-lines': genericLinesParser,
  'builtin:claude-stream-json-events': claudeStreamJsonParser,
  'builtin:codex-exec-json-events': codexExecJsonParser,
  'builtin:grok-streaming-json-events': grokStreamingJsonParser,
  'builtin:opencode-run-json-events': opencodeNdjsonParser,
  'builtin:pi-json-events': piNdjsonParser,
};

const RESPONSE_PARSERS: Record<string, ResponseParserPreset> = {
  'builtin:openai-chat': openaiChatParser,
  'openai-chat': openaiChatParser,
};

export function getParser(name: string): ParserPreset {
  if (!Object.hasOwn(PARSERS, name)) throw new ConfigError(`Unknown parser preset "${name}"`);
  return PARSERS[name]!;
}

export function getResponseParser(name: string): ResponseParserPreset {
  if (Object.hasOwn(RESPONSE_PARSERS, name)) return RESPONSE_PARSERS[name]!;
  const normalized = name.startsWith('builtin:') ? name.slice('builtin:'.length) : name;
  if (!Object.hasOwn(RESPONSE_PARSERS, normalized)) throw new ConfigError(`Unknown response parser preset "${name}"`);
  return RESPONSE_PARSERS[normalized]!;
}

export function parseResponseByName(name: string, json: unknown): ResponseParseResult {
  return getResponseParser(name).parse(json);
}
