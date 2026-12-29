import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveBinary, workerEnv } from '../proc.js';
import { ConfigError } from '../config.js';
import { getParser, PARSERS, type ParserPreset } from '../parsers/registry.js';
import type { RuntimeArg, RuntimeContext, RuntimeDescriptor, SpawnSpec, WorkerRuntimeAdapter } from '../types.js';
import {
  CLAUDE_WORKTREE_BOUNDARY_PROMPT, DIRTY_SNAPSHOT_BOUNDARY_PROMPT, PI_WORKTREE_BOUNDARY_PROMPT,
} from './builtins.js';

export type PlaceholderValues = Record<string, string>;

// Keep scratch files outside the user's checkout even when the supplied worktree path is malformed.
function runScratchBase(worktree: string): string {
  return path.isAbsolute(worktree) ? path.dirname(worktree) : os.tmpdir();
}

const TOKEN_RE = /{{\s*([^{}]+?)\s*}}/g;
const opencodeVersions = new Map<string, number>();

function opencodeMajorVersion(command: string): number {
  const binary = resolveBinary(command) ?? command;
  const cached = opencodeVersions.get(binary);
  if (cached !== undefined) return cached;
  const batch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary);
  const env = batch ? workerEnv({}) : undefined;
  if (batch && env) env.DELEGATOR_VERSION_SHIM = binary;
  const result = spawnSync(batch ? process.env.ComSpec ?? 'cmd.exe' : binary,
    batch ? ['/d', '/v:off', '/s', '/c', '""%DELEGATOR_VERSION_SHIM%" --version"'] : ['--version'],
    { encoding: 'utf8', ...(env ? { env } : {}), windowsHide: true, windowsVerbatimArguments: batch, timeout: 5000 });
  const version = /^(?:opencode\s+v?)?(\d+)\.\d+\.\d+/im.exec(result.stdout ?? '');
  if (result.status !== 0 || !version) return 1;
  const major = Number(version[1]);
  opencodeVersions.set(binary, major);
  return major;
}

// OpenCode 2 can recreate a missing session under the requested id.
export function checkOpenCodeSession(spec: SpawnSpec, sessionId: string):
  { errType: 'continue-session-not-found' | 'internal'; reason: string } | null {
  if (opencodeMajorVersion(spec.command) < 2) return null;
  const args = ['session', 'export', sessionId, '--sanitize'];
  for (let i = 0; i < spec.args.length; i++) {
    const arg = spec.args[i]!;
    if (arg === '--standalone' || arg.startsWith('--server=')) args.push(arg);
    else if (arg === '--server' && spec.args[i + 1]) args.push(arg, spec.args[++i]!);
  }
  const binary = resolveBinary(spec.command) ?? spec.command;
  const batch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary);
  const result = spawnSync(batch ? process.env.ComSpec ?? 'cmd.exe' : binary,
    batch ? ['/d', '/s', '/c', binary, ...args] : args,
    { encoding: 'utf8', windowsHide: true, timeout: 10000, cwd: spec.cwd,
      env: workerEnv(spec.env, spec.preserveEnv, spec.clearEnv), stdio: ['ignore', 'ignore', 'pipe'] });
  if (result.status === 0) return null;
  if (/session\s+not\s+found/i.test(result.stderr ?? '')) {
    return { errType: 'continue-session-not-found', reason: `backend session ${sessionId} was not found` };
  }
  return { errType: 'internal', reason: `OpenCode could not validate session ${sessionId}; check the CLI's session export command` };
}

const STATIC_TOKENS = new Set([
  'model.id',
  'session.id',
  'brief',
  'maxTokens',
  'reasoningEffort',
  'permissionMode',
  'worktree',
  'promptFile',
  'budget.wallClockMs',
  'provider.baseUrl',
  'provider.id',
  'secret',
  'secret(provider.id)',
  'tier.tools',
  'worktreeBoundaryPrompt',
]);

// A known native endpoint is needed before inherited authentication can be classified as foreign.
const NATIVE_BASE_URL: Record<string, string> = { anthropic: 'https://api.anthropic.com' };
class ContinueUnsupportedError extends Error {
  readonly type = 'continue-unsupported';
  constructor(id: string) { super(`runtime "${id}" has no session.resumeArgs and cannot continue`); }
}
function normalizeUrl(u: string): string { return u.trim().replace(/\/+$/, '').toLowerCase(); }

export function descriptorToAdapter(
  id: string,
  descriptor: RuntimeDescriptor,
  parsers: Record<string, ParserPreset> = PARSERS,
): WorkerRuntimeAdapter {
  if (descriptor.mode === 'direct-api' || descriptor.parser === 'none') {
    throw new ConfigError(`Runtime "${id}" is in-process and cannot be converted to a spawn adapter`);
  }
  if (!descriptor.command) {
    throw new ConfigError(`Runtime "${id}" is missing command`);
  }

  const parserName = descriptor.parser ?? descriptor.output?.parser;
  if (!parserName) throw new ConfigError(`Runtime "${id}" is missing parser`);
  validateDescriptorTokens(id, descriptor);
  const parser = resolveParser(id, parserName, parsers);

  return {
    id,
    binary: descriptor.command,
    ...(descriptor.session ? { session: descriptor.session } : {}),
    ...(parser.sessionId ? { sessionId: parser.sessionId } : {}),

    buildSpawn(ctx: RuntimeContext): SpawnSpec {
      const resume = ctx.session?.mode === 'resume';
      if (resume && !descriptor.session?.resumeArgs) throw new ContinueUnsupportedError(id);
      const session: SpawnSpec['session'] = ctx.session
        ? { id: ctx.session.id, source: ctx.session.source, ...(ctx.session.configDir ? { configDir: ctx.session.configDir } : {}) }
        : descriptor.session?.preassign === 'uuid'
          ? { id: randomUUID(), source: 'preassigned' } : undefined;
      const promptMode = descriptor.prompt?.mode ?? 'stdin';
      let promptFile = '';
      if (promptMode === 'file') {
        const dir = fs.mkdtempSync(path.join(runScratchBase(ctx.worktree), 'prompt-'));
        promptFile = path.join(dir, 'brief.md');
        fs.writeFileSync(promptFile, ctx.brief, 'utf8');
      }

      const values = placeholderValues(id, { ...ctx, ...(session ? { session: { ...session, mode: resume ? 'resume' : 'new' } } : {}) }, promptFile);
      const args = renderArgs((resume ? descriptor.session?.resumeArgs : descriptor.args) ?? [], values);
      const env = renderEnv(descriptor.env ?? {}, values);
      const spec: SpawnSpec = {
        command: descriptor.command!,
        args,
        env,
        cwd: ctx.worktree,
      };

      applyEquipment(id, ctx, spec);
      if (session) {
        spec.session = { ...session, ...(spec.env.CLAUDE_CONFIG_DIR ? { configDir: spec.env.CLAUDE_CONFIG_DIR } : {}) };
      }

      // Only subscription workers may inherit the runtime's login; API-key workers must use their own provider key.
      if (descriptor.authEnv?.length && ctx.resolved.provider.auth === 'subscription') {
        spec.preserveEnv = [...(spec.preserveEnv ?? []), ...descriptor.authEnv];

        // An unknown or empty endpoint cannot prove a foreign login; clearing it could remove valid authentication.
        if (!ctx.resolved.provider.baseUrl) {
          const native = NATIVE_BASE_URL[descriptor.protocol ?? ''];
          const clears: string[] = [];
          if (native) {
            for (const ns of descriptor.authEnv) {
              const ambient = process.env[`${ns}_BASE_URL`];
              if (!ambient || !ambient.trim()) continue;
              if (normalizeUrl(ambient) === normalizeUrl(native)) continue;
              for (const suffix of ['_BASE_URL', '_AUTH_TOKEN', '_API_KEY']) {
                if (process.env[`${ns}${suffix}`] !== undefined) clears.push(`${ns}${suffix}`);
              }
            }
          }
          if (clears.length) spec.clearEnv = [...(spec.clearEnv ?? []), ...clears];
        }
      }

      for (const extra of ctx.resolved.worker.extraArgs ?? []) {
        spec.args.push(extra);
      }

      if (promptMode === 'stdin') {
        spec.stdinData = ctx.brief;
      } else if (promptMode === 'argv-last') {
        spec.args.push(ctx.brief);
      }

      return spec;
    },

    parseLine: parser.parseLine,
    finalSummary: parser.finalSummary,
    finalUsage: parser.finalUsage,
    ...(parser.messages ? { messages: parser.messages } : {}),
    ...(parser.classifyExit ? { classifyExit: parser.classifyExit } : {}),
    ...(parser.assessSandbox ? { assessSandbox: parser.assessSandbox } : {}),
    ...(parser.sessionTotalUsage ? { sessionTotalUsage: true } : {}),
    ...(parser.endsRun ? { endsRun: parser.endsRun } : {}),
  };
}

function resolveParser(id: string, parserName: string, parsers: Record<string, ParserPreset>): ParserPreset {
  const exact = parsers[parserName];
  if (exact) return exact;
  const normalized = parserName.startsWith('builtin:') ? parserName.slice('builtin:'.length) : parserName;
  const parser = parsers[normalized];
  if (!parser) {
    if (parsers === PARSERS) return getParser(parserName);
    throw new ConfigError(`Runtime "${id}" references unknown parser "${parserName}"`);
  }
  return parser;
}

export function validateDescriptorTokens(id: string, descriptor: RuntimeDescriptor): void {
  const check = (s: string) => {
    for (const match of s.matchAll(TOKEN_RE)) {
      const token = match[1]!.trim();
      if (!isAllowedToken(token)) {
        throw new ConfigError(`Runtime "${id}" references unknown template token "{{${token}}}"`);
      }
    }
  };

  for (const arg of [...(descriptor.args ?? []), ...(descriptor.session?.resumeArgs ?? [])]) {
    if (Array.isArray(arg)) {
      for (const part of arg) check(part);
    } else {
      check(arg);
    }
  }
  for (const value of Object.values(descriptor.env ?? {})) {
    check(value);
  }
  for (const value of Object.values(descriptor.request?.headers ?? {})) {
    check(value);
  }
  checkStringLeaves(descriptor.request?.json, check);
}

function isAllowedToken(token: string): boolean {
  return STATIC_TOKENS.has(token) || parseDefaultedToken(token) !== null;
}

export function placeholderValues(id: string, ctx: RuntimeContext, promptFile = ''): PlaceholderValues {
  const effort = ctx.resolved.worker.reasoningEffort ?? '';
  const boundary = ctx.dirty
    ? DIRTY_SNAPSHOT_BOUNDARY_PROMPT
    : id === 'pi' ? PI_WORKTREE_BOUNDARY_PROMPT : CLAUDE_WORKTREE_BOUNDARY_PROMPT;
  return {
    'model.id': ctx.resolved.worker.model ?? '',
    'session.id': ctx.session?.id ?? '',
    brief: ctx.brief,
    maxTokens: '',
    reasoningEffort: effort,
    permissionMode: '',
    worktree: ctx.worktree,
    promptFile,
    'budget.wallClockMs': String(ctx.budget.wallClockMs),
    'provider.baseUrl': ctx.resolved.provider.baseUrl ?? '',
    'provider.id': ctx.resolved.providerId,
    secret: ctx.resolved.apiKey ?? '',
    'secret(provider.id)': ctx.resolved.apiKey ?? '',
    'tier.tools': ctx.tier?.tools?.join(',') ?? '',
    worktreeBoundaryPrompt: renderTemplate(boundary, {
      worktree: ctx.worktree,
    }),
  };
}

function renderArgs(args: RuntimeArg[], values: PlaceholderValues): string[] {
  const out: string[] = [];
  for (const arg of args) {
    if (Array.isArray(arg)) {
      const rendered = arg.map((part) => renderTemplate(part, values));
      if (arg.some((part) => hasEmptyPlaceholder(part, values))) continue;
      out.push(...rendered);
    } else {
      out.push(renderTemplate(arg, values));
    }
  }
  return out;
}

function renderEnv(env: Record<string, string>, values: PlaceholderValues): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    const rendered = renderTemplate(value, values);
    if (rendered !== '') out[key] = rendered;
  }
  return out;
}

export function renderTemplate(template: string, values: PlaceholderValues): string {
  return template.replace(TOKEN_RE, (_all, tokenRaw: string) => {
    const token = tokenRaw.trim();
    const defaulted = parseDefaultedToken(token);
    if (defaulted) return values[defaulted.token] || defaulted.defaultValue;
    return values[token] ?? '';
  });
}

export function hasEmptyPlaceholder(value: string, values: PlaceholderValues): boolean {
  for (const match of value.matchAll(TOKEN_RE)) {
    const token = match[1]!.trim();
    const defaulted = parseDefaultedToken(token);
    if (defaulted) {
      if ((values[defaulted.token] || defaulted.defaultValue) === '') return true;
      continue;
    }
    if ((values[token] ?? '') === '') return true;
  }
  return false;
}

function parseDefaultedToken(token: string): { token: string; defaultValue: string } | null {
  const match = /^([^{}:]+):([^{}]*)$/.exec(token);
  if (!match) return null;
  return { token: match[1]!.trim(), defaultValue: match[2]!.trim() };
}

function checkStringLeaves(value: unknown, check: (s: string) => void): void {
  if (typeof value === 'string') {
    check(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) checkStringLeaves(item, check);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) checkStringLeaves(item, check);
  }
}

function applyEquipment(id: string, ctx: RuntimeContext, spec: SpawnSpec): void {
  if (id === 'claude') {
    const tools =
      ctx.toolsOverride ??
      ctx.resolved.worker.equip?.tools ??
      ctx.resolved.worker.tools ??
      ctx.tier?.tools ??
      ctx.defaultsTools;
    if (tools?.length) {
      insertBeforeFlag(spec.args, '--disallowedTools', ['--allowedTools', tools.join(',')]);
    }
    for (const mcp of ctx.resolved.worker.equip?.mcp ?? []) {
      insertBeforeFlag(spec.args, '--disallowedTools', ['--mcp-config', mcp]);
    }
    // Host Claude OAuth can override an injected provider key, so API-key workers use an isolated config.
    const profile = ctx.resolved.worker.equip?.profile;
    const useCleanConfig = profile === 'clean'
      || (profile !== 'inherit' && ctx.resolved.provider.auth === 'api-key');
    if (useCleanConfig) {
      spec.env['CLAUDE_CONFIG_DIR'] = ctx.session?.configDir
        ?? fs.mkdtempSync(path.join(runScratchBase(ctx.worktree), 'claude-config-'));
    }
    if (ctx.resolved.provider.kind !== 'anthropic-compatible') {
      delete spec.env['ANTHROPIC_MODEL'];
      delete spec.env['ANTHROPIC_SMALL_FAST_MODEL'];
      delete spec.env['ANTHROPIC_DEFAULT_OPUS_MODEL'];
      delete spec.env['ANTHROPIC_DEFAULT_SONNET_MODEL'];
      delete spec.env['ANTHROPIC_DEFAULT_HAIKU_MODEL'];
    }
    return;
  }

  if (id === 'codex') {
    if ((ctx.resolved.worker.extraArgs ?? []).some((arg) => arg.includes('model_reasoning_effort'))) {
      removeFlagValue(spec.args, '-c', (value) => value.includes('model_reasoning_effort'));
    }
    return;
  }

  if (id === 'opencode') {
    if (opencodeMajorVersion(spec.command) >= 2) {
      const end = spec.args.indexOf('--');
      const positional = end === -1 ? [] : spec.args.splice(end);
      spec.args = spec.args.filter((arg) => arg !== '--pure')
        .map((arg) => arg === '--dangerously-skip-permissions' ? '--auto' : arg);
      const variantIndex = spec.args.indexOf('--variant');
      const variant = variantIndex >= 0 ? spec.args[variantIndex + 1] : undefined;
      removeFlagValue(spec.args, '--variant', () => true);
      const modelIndex = spec.args.findIndex((arg) => arg === '-m' || arg === '--model');
      if (variant && modelIndex >= 0 && spec.args[modelIndex + 1]) {
        spec.args[modelIndex + 1] = spec.args[modelIndex + 1]!.split('#')[0] + '#' + variant;
      }
      if (ctx.dirty && process.platform === 'win32') {
        const args = [...spec.args, ...positional, ...(ctx.resolved.worker.extraArgs ?? [])];
        const separator = args.indexOf('--');
        const options = separator === -1 ? args : args.slice(0, separator);
        // The shared server can retain MCP processes whose working directory is the snapshot.
        if (!options.some((arg) => /^--(?:standalone|server)(?:=|$)/.test(arg))) spec.args.push('--standalone');
      }
      spec.args.push(...positional);
    } else {
      spec.args = spec.args.map((arg) => arg === '--auto' ? '--dangerously-skip-permissions' : arg);
      if (ctx.resolved.worker.equip?.profile !== 'inherit' && !spec.args.includes('--pure')) {
        insertBeforeFlag(spec.args, '--dangerously-skip-permissions', ['--pure']);
      }
    }
    return;
  }

  if (id === 'pi') {
    for (const skill of ctx.resolved.worker.equip?.skills ?? []) {
      spec.args.push('--skill', skill);
    }
    const tools = ctx.resolved.worker.equip?.tools;
    if (Array.isArray(tools)) {
      if (tools.length === 0) spec.args.push('--no-tools');
      else spec.args.push('--tools', tools.join(','));
    }
  }
}

function insertBeforeFlag(args: string[], flag: string, values: string[]): void {
  const idx = args.indexOf(flag);
  if (idx === -1) args.push(...values);
  else args.splice(idx, 0, ...values);
}

function removeFlagValue(args: string[], flag: string, shouldRemoveValue: (value: string) => boolean): void {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === flag && shouldRemoveValue(args[i + 1]!)) {
      args.splice(i, 2);
      i -= 1;
    }
  }
}
