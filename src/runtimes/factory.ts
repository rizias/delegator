import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { defaultProcessPort, resolveBinary, workerEnv } from '../proc.js';
import { defaultFs, isFsErrorCode, type OpencodeOptions } from '../ports.js';
import { ConfigError } from '../config.js';
import { getParser, PARSERS, type ParserPreset } from '../parsers/registry.js';
import type { RuntimeArg, RuntimeContext, RuntimeDescriptor, SpawnSpec, WorkerRuntimeAdapter } from '../types.js';
import {
  CLAUDE_WORKTREE_BOUNDARY_PROMPT,
  DIRTY_SNAPSHOT_BOUNDARY_PROMPT,
  PI_WORKTREE_BOUNDARY_PROMPT,
} from './builtins.js';

export type PlaceholderValues = Record<string, string>;

function runScratchBase(worktree: string): string {
  return path.isAbsolute(worktree) ? path.dirname(worktree) : os.tmpdir();
}

const TOKEN_RE = /{{\s*([^{}]+?)\s*}}/g;
const opencodeVersions = new Map<string, number>();

function opencodeCommand(binary: string, args: string[], env: NodeJS.ProcessEnv, platform = process.platform) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(binary)) {
    const parts = [binary, ...args].map((value, index) => {
      if (/["\r\n]/.test(value)) throw new ConfigError('Invalid quote or newline in OpenCode batch argument');
      const name = `DELEGATOR_OPENCODE_ARG_${index}`;
      env[name] = value;
      return `"%${name}%"`;
    });
    return {
      command: process.env.ComSpec ?? 'cmd.exe',
      args: ['/d', '/v:off', '/s', '/c', `"${parts.join(' ')}"`],
      windowsVerbatimArguments: true,
    };
  }
  if (platform === 'win32' && /\.ps1$/i.test(binary)) {
    const flags = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'];
    return { command: 'powershell.exe', args: [...flags, binary, ...args], windowsVerbatimArguments: false };
  }
  return { command: binary, args, windowsVerbatimArguments: false };
}

export function opencodeMajorVersion(command: string, options: OpencodeOptions = {}): number {
  if (options.readVersion) return options.readVersion(command);
  const { probe = resolveBinary, spawnSync: spawn = defaultProcessPort.spawnSync, platform } = options;
  const binary = probe(command) ?? command;
  const cached = opencodeVersions.get(binary);
  if (cached !== undefined) return cached;
  const env = workerEnv({}, undefined, undefined, { platform });
  const invocation = opencodeCommand(binary, ['--version'], env, platform);
  const result = spawn(invocation.command, invocation.args, {
    encoding: 'utf8',
    env,
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    timeout: 5000,
  });
  if (result.error && !isFsErrorCode(result.error, 'ENOENT')) throw result.error;
  const version = /^(?:opencode\s+v?)?(\d+)\.\d+\.\d+/im.exec(String(result.stdout ?? ''));
  if (result.status !== 0 || !version) return 1;
  const major = Number(version[1]);
  opencodeVersions.set(binary, major);
  return major;
}

function opencodeSessionArgs(spec: SpawnSpec, sessionId: string): string[] {
  const args = ['session', 'export', sessionId, '--sanitize'];
  for (let i = 0; i < spec.args.length; i++) {
    const arg = spec.args[i]!;
    if (arg === '--standalone' || arg.startsWith('--server=')) args.push(arg);
    else if (arg === '--server' && spec.args[i + 1]) args.push(arg, spec.args[++i]!);
  }
  return args;
}

export function checkOpenCodeSession(
  spec: SpawnSpec,
  sessionId: string,
  options: OpencodeOptions = {},
): { errType: 'continue-session-not-found' | 'internal'; reason: string } | null {
  const { probe = resolveBinary, spawnSync: spawn = defaultProcessPort.spawnSync, platform } = options;
  let result: ReturnType<typeof spawn>;
  try {
    if (opencodeMajorVersion(spec.command, options) < 2) return null;
    const env = workerEnv(spec.env, spec.preserveEnv, spec.clearEnv, { platform });
    const binary = probe(spec.command) ?? spec.command;
    const invocation = opencodeCommand(binary, opencodeSessionArgs(spec, sessionId), env, platform);
    result = spawn(invocation.command, invocation.args, {
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      timeout: 10000,
      cwd: spec.cwd,
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    if (result.error) throw result.error;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { errType: 'internal', reason: `OpenCode could not validate session ${sessionId}: ${detail}` };
  }
  if (result.status === 0) return null;
  if (/session\s+not\s+found/i.test(String(result.stderr ?? ''))) {
    return { errType: 'continue-session-not-found', reason: `backend session ${sessionId} was not found` };
  }
  return {
    errType: 'internal',
    reason: `OpenCode could not validate session ${sessionId}; check the CLI's session export command`,
  };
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

const NATIVE_BASE_URL: Record<string, string> = { anthropic: 'https://api.anthropic.com' };
class ContinueUnsupportedError extends Error {
  readonly type = 'continue-unsupported';
  constructor(id: string) {
    super(`runtime "${id}" has no session.resumeArgs and cannot continue`);
  }
}
function normalizeUrl(u: string): string {
  return u.trim().replace(/\/+$/, '').toLowerCase();
}

export function descriptorToAdapter(
  id: string,
  descriptor: RuntimeDescriptor,
  parsers: Record<string, ParserPreset> = PARSERS,
  options?: OpencodeOptions,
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
      return buildAdapterSpawn(id, descriptor, ctx, options ?? {});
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
    : id === 'pi'
      ? PI_WORKTREE_BOUNDARY_PROMPT
      : CLAUDE_WORKTREE_BOUNDARY_PROMPT;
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

function prepareSpawnSession(descriptor: RuntimeDescriptor, ctx: RuntimeContext): SpawnSpec['session'] {
  if (ctx.session) {
    const configDir = ctx.session.configDir;
    return { id: ctx.session.id, source: ctx.session.source, ...(configDir ? { configDir } : {}) };
  }
  return descriptor.session?.preassign === 'uuid' ? { id: randomUUID(), source: 'preassigned' } : undefined;
}

function writePromptFileIfNeeded(promptMode: string, ctx: RuntimeContext): string {
  if (promptMode !== 'file') return '';
  const fs = ctx.fs ?? defaultFs;
  const dir = fs.mkdtempSync(path.join(runScratchBase(ctx.worktree), 'prompt-'));
  const promptFile = path.join(dir, 'brief.md');
  fs.writeFileSync(promptFile, ctx.brief, 'utf8');
  return promptFile;
}

function collectForeignAuthClears(authEnv: string[], native: string, env: NodeJS.ProcessEnv): string[] {
  const clears: string[] = [];
  for (const ns of authEnv) {
    const ambient = env[`${ns}_BASE_URL`];
    if (!ambient?.trim() || normalizeUrl(ambient) === normalizeUrl(native)) continue;
    for (const suffix of ['_BASE_URL', '_AUTH_TOKEN', '_API_KEY']) {
      if (env[`${ns}${suffix}`] !== undefined) clears.push(`${ns}${suffix}`);
    }
  }
  return clears;
}

function applyAuthEnvPolicy(descriptor: RuntimeDescriptor, ctx: RuntimeContext, spec: SpawnSpec): void {
  const authEnv = descriptor.authEnv;
  if (!authEnv?.length || ctx.resolved.provider.auth !== 'subscription') return;
  spec.preserveEnv = [...(spec.preserveEnv ?? []), ...authEnv];
  if (ctx.resolved.provider.baseUrl) return;
  const native = NATIVE_BASE_URL[descriptor.protocol ?? ''];
  if (!native) return;
  const clears = collectForeignAuthClears(authEnv, native, ctx.env ?? process.env);
  if (clears.length) spec.clearEnv = [...(spec.clearEnv ?? []), ...clears];
}

function applySpawnPrompt(promptMode: string, brief: string, spec: SpawnSpec): void {
  if (promptMode === 'stdin') spec.stdinData = brief;
  else if (promptMode === 'argv-last') spec.args.push(brief);
}

function finalizeSpawnSession(session: SpawnSpec['session'], spec: SpawnSpec): SpawnSpec['session'] {
  if (!session) return undefined;
  const configDir = spec.env.CLAUDE_CONFIG_DIR;
  return configDir ? { ...session, configDir } : session;
}

function buildAdapterSpawn(
  id: string,
  descriptor: RuntimeDescriptor,
  ctx: RuntimeContext,
  options: OpencodeOptions,
): SpawnSpec {
  const resume = ctx.session?.mode === 'resume';
  const sessionCfg = descriptor.session;
  if (resume && !sessionCfg?.resumeArgs) throw new ContinueUnsupportedError(id);
  const session = prepareSpawnSession(descriptor, ctx);
  const promptMode = descriptor.prompt?.mode ?? 'stdin';
  const promptFile = writePromptFileIfNeeded(promptMode, ctx);
  const mode: 'new' | 'resume' = resume ? 'resume' : 'new';
  const nextCtx: RuntimeContext = session ? { ...ctx, session: { ...session, mode } } : ctx;
  const values = placeholderValues(id, nextCtx, promptFile);
  const spec: SpawnSpec = {
    command: descriptor.command!,
    args: renderArgs((resume ? sessionCfg?.resumeArgs : descriptor.args) ?? [], values),
    env: renderEnv(descriptor.env ?? {}, values),
    cwd: ctx.worktree,
  };
  applyEquipment(id, ctx, spec, options);
  const finalSession = finalizeSpawnSession(session, spec);
  if (finalSession) spec.session = finalSession;
  applyAuthEnvPolicy(descriptor, ctx, spec);
  spec.args.push(...(ctx.resolved.worker.extraArgs ?? []));
  applySpawnPrompt(promptMode, ctx.brief, spec);
  return spec;
}

function resolveClaudeTools(ctx: RuntimeContext): string[] | undefined {
  const worker = ctx.resolved.worker;
  return ctx.toolsOverride ?? worker.equip?.tools ?? worker.tools ?? ctx.tier?.tools ?? ctx.defaultsTools;
}

function stripAmbientAnthropicModels(ctx: RuntimeContext, spec: SpawnSpec): void {
  if (ctx.resolved.provider.kind === 'anthropic-compatible') return;
  for (const key of [
    'ANTHROPIC_MODEL',
    'ANTHROPIC_SMALL_FAST_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  ]) {
    delete spec.env[key];
  }
}

function applyClaudeEquipment(ctx: RuntimeContext, spec: SpawnSpec): void {
  const equip = ctx.resolved.worker.equip;
  const tools = resolveClaudeTools(ctx);
  if (tools?.length) {
    insertBeforeFlag(spec.args, '--disallowedTools', ['--allowedTools', tools.join(',')]);
  }
  for (const mcp of equip?.mcp ?? []) {
    insertBeforeFlag(spec.args, '--disallowedTools', ['--mcp-config', mcp]);
  }
  const profile = equip?.profile;
  const useCleanConfig = profile === 'clean' || (profile !== 'inherit' && ctx.resolved.provider.auth === 'api-key');
  if (useCleanConfig) {
    const dir =
      ctx.session?.configDir ??
      (ctx.fs ?? defaultFs).mkdtempSync(path.join(runScratchBase(ctx.worktree), 'claude-config-'));
    spec.env['CLAUDE_CONFIG_DIR'] = dir;
  }
  stripAmbientAnthropicModels(ctx, spec);
}

function applyOpencodeV2Equipment(ctx: RuntimeContext, spec: SpawnSpec, platform = process.platform): void {
  const end = spec.args.indexOf('--');
  const positional = end === -1 ? [] : spec.args.splice(end);
  spec.args = spec.args
    .filter((arg) => arg !== '--pure')
    .map((arg) => (arg === '--dangerously-skip-permissions' ? '--auto' : arg));
  const variantIndex = spec.args.indexOf('--variant');
  const variant = variantIndex >= 0 ? spec.args[variantIndex + 1] : undefined;
  removeFlagValue(spec.args, '--variant', () => true);
  const modelIndex = spec.args.findIndex((arg) => arg === '-m' || arg === '--model');
  if (variant && modelIndex >= 0 && spec.args[modelIndex + 1]) {
    spec.args[modelIndex + 1] = spec.args[modelIndex + 1]!.split('#')[0] + '#' + variant;
  }
  if (platform === 'win32') {
    const args = [...spec.args, ...positional, ...(ctx.resolved.worker.extraArgs ?? [])];
    const separator = args.indexOf('--');
    const options = separator === -1 ? args : args.slice(0, separator);
    if (!options.some((arg) => /^--(?:standalone|server)(?:=|$)/.test(arg))) spec.args.push('--standalone');
  }
  spec.args.push(...positional);
}

function applyOpencodeEquipment(ctx: RuntimeContext, spec: SpawnSpec, options: OpencodeOptions): void {
  if (opencodeMajorVersion(spec.command, options) >= 2) {
    applyOpencodeV2Equipment(ctx, spec, options.platform);
    return;
  }
  spec.args = spec.args.map((arg) => (arg === '--auto' ? '--dangerously-skip-permissions' : arg));
  if (ctx.resolved.worker.equip?.profile !== 'inherit' && !spec.args.includes('--pure')) {
    insertBeforeFlag(spec.args, '--dangerously-skip-permissions', ['--pure']);
  }
}

function applyPiEquipment(ctx: RuntimeContext, spec: SpawnSpec): void {
  const equip = ctx.resolved.worker.equip;
  for (const skill of equip?.skills ?? []) spec.args.push('--skill', skill);
  const tools = equip?.tools;
  if (!Array.isArray(tools)) return;
  if (tools.length === 0) spec.args.push('--no-tools');
  else spec.args.push('--tools', tools.join(','));
}

function applyEquipment(id: string, ctx: RuntimeContext, spec: SpawnSpec, options: OpencodeOptions): void {
  if (id === 'claude') {
    applyClaudeEquipment(ctx, spec);
    return;
  }
  if (id === 'codex') {
    if ((ctx.resolved.worker.extraArgs ?? []).some((arg) => arg.includes('model_reasoning_effort'))) {
      removeFlagValue(spec.args, '-c', (value) => value.includes('model_reasoning_effort'));
    }
    return;
  }
  if (id === 'opencode') {
    applyOpencodeEquipment(ctx, spec, options);
    return;
  }
  if (id === 'pi') applyPiEquipment(ctx, spec);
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
