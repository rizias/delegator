import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isAlias, isMap, isScalar, isSeq, parse as parseYaml, parseDocument } from 'yaml';
import { z } from 'zod';
import type {
  DelegatorConfig,
  ProviderConfig,
  WorkerConfig,
  TierConfig,
  VerifySpec,
  BudgetSpec,
  RuntimeId,
  RuntimeDescriptor,
  ProviderProtocol,
  ProviderAuth,
  ModelConfig,
} from './types.js';
import { configHome, ensureDir, globalConfigPath, projectConfigPath, runtimesConfigPath, secretsPath } from './paths.js';
import { mutateState } from './state.js';
import { activeParkedHashes, hashKey } from './keycooldown.js';

const RUNTIME_ALIASES: Record<string, RuntimeId> = {
  'claude-headless': 'claude',
  'codex-exec': 'codex',
  'opencode-run': 'opencode',
  'api-oneshot': 'api',
};

export function normalizeRuntimeId(id: string): string {
  return RUNTIME_ALIASES[id] ?? id;
}


export class ConfigError extends Error {
  hint?: string;
  constructor(message: string, hint?: string) {
    super(message);
    this.name = 'ConfigError';
    this.hint = hint;
  }
}

function findMapPair(map: { items: Array<{ key: unknown; value: unknown }> }, key: string): { key: unknown; value: unknown } | undefined {
  return map.items.find((p) => isScalar(p.key) && (p.key as { value: unknown }).value === key);
}

function indentAt(source: string, offset: number): string {
  const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
  let i = lineStart;
  while (i < source.length && source[i] === ' ') i += 1;
  return source.slice(lineStart, i);
}

// Preserve hand-edited formatting and comments instead of serializing the whole YAML document.
function toggleDisabledEntry(source: string, parentMap: any, key: string, targetMap: any, disabled: boolean): string {
  const existing = findMapPair(targetMap, 'disabled') as any;

  if (disabled) {
    if (existing) {
      if (isScalar(existing.value) && existing.value.value === true) return source;
      const [vs, ve] = existing.value.range;
      return `${source.slice(0, vs)}true${source.slice(ve)}`;
    }
    if (targetMap.flow) {
      if (targetMap.items.length === 0) {
        return `${source.slice(0, targetMap.range[0])}{ disabled: true }${source.slice(targetMap.range[1])}`;
      }
      const open = targetMap.range[0];
      const at = source[open + 1] === ' ' ? open + 2 : open + 1;
      return `${source.slice(0, at)}disabled: true, ${source.slice(at)}`;
    }
    const pair = findMapPair(parentMap, key) as any;
    const nl = source.indexOf('\n', pair.key.range[1]);
    const at = nl === -1 ? source.length : nl + 1;
    const childIndent = targetMap.items.length
      ? indentAt(source, targetMap.items[0].key.range[0])
      : `${indentAt(source, pair.key.range[0])}  `;
    const prefix = nl === -1 ? '\n' : '';
    return `${source.slice(0, at)}${prefix}${childIndent}disabled: true\n${source.slice(at)}`;
  }

  if (!existing) return source;
  if (targetMap.flow) {
    if (targetMap.items.length === 1) {
      return `${source.slice(0, targetMap.range[0])}{}${source.slice(targetMap.range[1])}`;
    }
    let start = existing.key.range[0];
    let end = existing.value ? existing.value.range[1] : existing.key.range[1];
    const fwd = source.slice(end).match(/^\s*,\s*/);
    const bwd = source.slice(0, start).match(/,\s*$/);
    if (fwd) end += fwd[0].length;
    else if (bwd) start -= bwd[0].length;
    return source.slice(0, start) + source.slice(end);
  }
  const lineStart = source.lastIndexOf('\n', existing.key.range[0] - 1) + 1;
  const valueEnd = existing.value ? existing.value.range[1] : existing.key.range[1];
  const nl = source.indexOf('\n', valueEnd);
  const removeEnd = nl === -1 ? source.length : nl + 1;
  return source.slice(0, lineStart) + source.slice(removeEnd);
}

export function updateProviderDisabled(providerId: string, modelId: string | undefined, disabled: boolean): string {
  const file = globalConfigPath();
  let source: string;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new ConfigError(`Cannot read ${file}: ${(e as Error).message}`);
  }

  const doc = parseDocument(source, { uniqueKeys: true });
  if (doc.errors.length > 0) {
    throw new ConfigError(`${file} is not valid unambiguous YAML; refusing to write: ${doc.errors.map((e) => e.message).join('; ')}`);
  }

  const providers = doc.get('providers', true);
  if (isAlias(providers)) throw new ConfigError('providers mapping is an alias; refusing an ambiguous target');
  if (!isMap(providers)) throw new ConfigError(`${file} has no providers mapping`);

  const providerPath = ['providers', providerId];
  const provider = doc.getIn(providerPath, true);
  if (provider === undefined) throw new ConfigError(`provider "${providerId}" does not exist in ${file}`);
  if (isAlias(provider)) throw new ConfigError(`provider "${providerId}" is an alias; refusing an ambiguous target`);
  if (!isMap(provider)) throw new ConfigError(`provider "${providerId}" is not a mapping; refusing to write`);

  let edited: string;

  if (modelId === undefined) {
    edited = toggleDisabledEntry(source, providers, providerId, provider, disabled);
  } else {
    const modelsPath = [...providerPath, 'models'];
    const models = doc.getIn(modelsPath, true);
    if (models === undefined) throw new ConfigError(`model "${modelId}" does not exist under provider "${providerId}"`);
    if (isAlias(models)) throw new ConfigError(`models for provider "${providerId}" is an alias; refusing an ambiguous target`);

    if (isSeq(models)) {
      const sequence = models;
      // Enabling changes no model entries, so unrelated aliases need not block it.
      if (!disabled) {
        const targetHits = sequence.items.filter((item) => isScalar(item) && (item as { value: unknown }).value === modelId).length;
        if (targetHits !== 1) {
          throw new ConfigError(`model "${modelId}" does not exist uniquely under provider "${providerId}"`);
        }
        return file;
      }
      // Disabling rewrites the entire shorthand list, so every model entry must be unambiguous.
      if (sequence.items.some(isAlias)) throw new ConfigError(`models for provider "${providerId}" contains an alias; refusing an ambiguous target`);
      if (!sequence.items.every((item) => isScalar(item) && typeof item.value === 'string')) {
        throw new ConfigError(`models for provider "${providerId}" is not an unambiguous list of model ids`);
      }
      const ids = sequence.items.map((item) => (item as { value: string }).value);
      if (ids.filter((id) => id === modelId).length !== 1) {
        throw new ConfigError(`model "${modelId}" does not exist uniquely under provider "${providerId}"`);
      }
      const replacement = doc.createNode(Object.fromEntries(ids.map((id) => [id, {}])));
      if (!isMap(replacement)) throw new ConfigError('internal error converting models list');
      replacement.commentBefore = sequence.commentBefore;
      replacement.comment = sequence.comment;
      replacement.spaceBefore = sequence.spaceBefore;
      replacement.items.forEach((pair, index) => {
        const old = sequence.items[index];
        if (isScalar(pair.key) && isScalar(old)) {
          pair.key.commentBefore = old.commentBefore;
          pair.key.comment = old.comment;
          pair.key.spaceBefore = old.spaceBefore;
        }
      });
      doc.setIn(modelsPath, replacement);
      doc.setIn([...modelsPath, modelId, 'disabled'], true);
      edited = doc.toString({ lineWidth: 0 });
    } else if (isMap(models)) {
      const model = doc.getIn([...modelsPath, modelId], true);
      if (model === undefined) throw new ConfigError(`model "${modelId}" does not exist under provider "${providerId}"`);
      if (isAlias(model)) throw new ConfigError(`model "${providerId}/${modelId}" is an alias; refusing an ambiguous target`);
      if (isMap(model)) {
        edited = toggleDisabledEntry(source, models, modelId, model, disabled);
      } else if (isScalar(model) && model.value === null) {
        if (!disabled) return file;
        const pair = findMapPair(models as any, modelId) as any;
        const nl = source.indexOf('\n', pair.key.range[1]);
        const at = nl === -1 ? source.length : nl + 1;
        const childIndent = `${indentAt(source, pair.key.range[0])}  `;
        const prefix = nl === -1 ? '\n' : '';
        edited = `${source.slice(0, at)}${prefix}${childIndent}disabled: true\n${source.slice(at)}`;
      } else {
        throw new ConfigError(`model "${providerId}/${modelId}" is not a mapping; refusing to write`);
      }
    } else {
      throw new ConfigError(`provider "${providerId}" has no model mapping`);
    }
  }

  if (edited === source) return file;

  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, edited, { encoding: 'utf8', flag: 'wx', mode: fs.statSync(file).mode });
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
  return file;
}


export function parseDuration(s: string): number {
  if (typeof s !== 'string' || s.trim() === '') {
    throw new ConfigError(`Invalid duration: ${JSON.stringify(s)}`);
  }
  const t = s.trim();
  if (/^\d+$/.test(t)) return Number(t);
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(t);
  if (!m) {
    throw new ConfigError(
      `Invalid duration "${s}": expected e.g. "500ms", "90s", "10m", "2h" or plain integer (ms)`,
    );
  }
  const n = parseFloat(m[1]!);
  switch (m[2]) {
    case 'ms': return Math.round(n);
    case 's':  return Math.round(n * 1_000);
    case 'm':  return Math.round(n * 60_000);
    case 'h':  return Math.round(n * 3_600_000);
  }
  throw new ConfigError(`Invalid duration "${s}"`);
}

export function parseBytes(input: string | number): number {
  if (typeof input === 'number') {
    if (!Number.isInteger(input) || input < 0) {
      throw new ConfigError(`Invalid byte size ${input}: expected a non-negative integer`);
    }
    return input;
  }
  if (typeof input !== 'string' || input.trim() === '') {
    throw new ConfigError(`Invalid byte size: ${JSON.stringify(input)}`);
  }
  const t = input.trim();
  if (/^\d+$/.test(t)) return Number(t);
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib|tb|tib)$/i.exec(t);
  if (!m) {
    throw new ConfigError(
      `Invalid byte size "${input}": expected e.g. "500MB", "20GB", "20GiB" or non-negative integer bytes`,
    );
  }
  const n = parseFloat(m[1]!);
  const unit = m[2]!.toLowerCase();
  const mult: Record<string, number> = {
    b: 1,
    kb: 1024, kib: 1024,
    mb: 1024 ** 2, mib: 1024 ** 2,
    gb: 1024 ** 3, gib: 1024 ** 3,
    tb: 1024 ** 4, tib: 1024 ** 4,
  };
  return Math.round(n * mult[unit]!);
}

const bytesSchema = z
  .union([z.string(), z.number()])
  .transform((v, ctx) => {
    try {
      const bytes = parseBytes(v);
      if (!Number.isSafeInteger(bytes) || bytes < 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `byte size out of range: ${bytes}` });
        return z.NEVER;
      }
      return bytes;
    } catch (e) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
      return z.NEVER;
    }
  });


const durationSchema = z
  .union([z.string(), z.number()])
  .transform((v, ctx) => {
    let ms: number;
    if (typeof v === 'number') ms = v;
    else {
      try { ms = parseDuration(v); }
      catch (e) { ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message }); return z.NEVER; }
    }
    if (!Number.isInteger(ms) || ms <= 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duration must be a positive integer of milliseconds, got ${ms}` });
      return z.NEVER;
    }
    return ms;
  });

const budgetInputSchema = z.union([
  z.object({ wallClock: durationSchema }).strict(),
  z.object({ wallClockMs: z.number().int().positive() }).strict(),
]);

function normaliseBudget(raw: z.infer<typeof budgetInputSchema>): { wallClockMs: number } {
  if ('wallClock' in raw) {
    return { wallClockMs: raw.wallClock };
  }
  return { wallClockMs: raw.wallClockMs };
}

const partialBudgetInputSchema = z.union([
  z.object({ wallClock: durationSchema.optional() }).strict(),
  z.object({ wallClockMs: z.number().int().positive().optional() }).strict(),
]);

function normalisePartialBudget(
  raw: z.infer<typeof partialBudgetInputSchema>,
): Partial<BudgetSpec> {
  if ('wallClock' in raw) {
    const out: Partial<BudgetSpec> = {};
    if (raw.wallClock !== undefined) out.wallClockMs = raw.wallClock;
    return out;
  }
  const r = raw as { wallClockMs?: number };
  const out: Partial<BudgetSpec> = {};
  if (r.wallClockMs !== undefined) out.wallClockMs = r.wallClockMs;
  return out;
}


const ProviderProtocolSchema = z.enum(['anthropic', 'openai', 'opencode', 'none']);
const ProviderAuthSchema = z.enum(['api-key', 'subscription', 'none']);
const RuntimeAuthSchema = z.union([ProviderAuthSchema, z.array(ProviderAuthSchema).min(1)]);

const RuntimeArgSchema = z.union([z.string(), z.array(z.string())]);
const RuntimePromptSchema = z.object({ mode: z.enum(['stdin', 'argv-last', 'file']) }).strict();
const RuntimeOutputSchema = z
  .object({
    parser: z.string(),
    itemsPath: z.string().optional(),
    idPath: z.string().optional(),
  })
  .strict();
const RuntimeRequestSchema = z
  .object({
    method: z.string(),
    path: z.string(),
    headers: z.record(z.string()).optional(),
    json: z.unknown().optional(),
    output: RuntimeOutputSchema.optional(),
  })
  .strict();

const RuntimeEffortLevelsSchema = z
  .object({
    levels: z.array(z.string()).min(1),
    default: z.string().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.default === undefined || v.levels.includes(v.default)) return;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['default'],
      message: `effortLevels.default '${v.default}' is not in levels [${v.levels.join(', ')}]`,
    });
  });

const RuntimeDescriptorSchema = z
  .object({
    mode: z.enum(['command', 'direct-api']).optional(),
    command: z.string().optional(),
    protocol: ProviderProtocolSchema.optional(),
    auth: RuntimeAuthSchema.optional(),
    prompt: RuntimePromptSchema.optional(),
    args: z.array(RuntimeArgSchema).optional(),
    session: z.object({
      preassign: z.enum(['uuid', 'none']),
      resumeArgs: z.array(RuntimeArgSchema),
      notFoundPattern: z.string().refine((pattern) => {
        try { new RegExp(pattern); return true; }
        catch { return false; }
      }, 'must be a valid regular expression').optional(),
    }).strict().nullable().optional(),
    env: z.record(z.string()).optional(),
    request: RuntimeRequestSchema.optional(),
    output: RuntimeOutputSchema.optional(),
    equipment: z.record(z.unknown()).optional(),
    parser: z.string().optional(),
    effortLevels: RuntimeEffortLevelsSchema.optional(),
    // Subscription runtimes need their own login namespace to survive credential filtering.
    authEnv: z.array(z.string()).optional(),
  })
  .strict()
  .transform((v) => ({
    ...v,
    ...((v.output ?? v.request?.output) !== undefined ? { output: v.output ?? v.request?.output } : {}),
    ...((v.parser ?? v.output?.parser ?? v.request?.output?.parser) !== undefined
      ? { parser: v.parser ?? v.output?.parser ?? v.request?.output?.parser } : {}),
  }));

const RuntimeDescriptorsFileSchema = z
  .object({
    runtimes: z.record(RuntimeDescriptorSchema).optional(),
  })
  .strict();

const ModelCatalogDescriptorSchema = z
  .object({
    mode: z.enum(['command', 'direct-api']).optional(),
    command: z.string().optional(),
    args: z.array(RuntimeArgSchema).optional(),
    method: z.string().optional(),
    path: z.string().optional(),
    output: RuntimeOutputSchema.optional(),
  })
  .passthrough();

const WorkerCardSchema = z
  .object({
    goodFor: z.array(z.string()).optional(),
    avoidFor: z.array(z.string()).optional(),
    notes: z.string().optional(),
  })
  .strict();

const ReasoningEffortSpecSchema = z
  .union([
    z.string(),
    z.object({
      levels: z.array(z.string()).min(1),
      default: z.string().optional(),
    }).strict(),
  ])
  .superRefine((v, ctx) => {
    if (typeof v === 'string' || v.default === undefined || v.levels.includes(v.default)) return;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['default'],
      message: `reasoningEffort.default '${v.default}' is not in levels [${v.levels.join(', ')}]`,
    });
  });

const ModelConfigSchema = z
  .object({
    disabled: z.literal(true).optional(),
    card: WorkerCardSchema.optional(),
    budget: partialBudgetInputSchema.optional(),
    fallback: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
    limits: z.object({ concurrent: z.number().int().positive().optional() }).strict().optional(),
    tools: z.array(z.string()).optional(),
    reasoningEffort: ReasoningEffortSpecSchema.optional(),
    contextWindow: z.number().int().positive().optional(),
    price: z.object({ inPerMtok: z.number().optional(), outPerMtok: z.number().optional() }).strict().optional(),
  })
  .strict();

// YAML parses a bare model entry as null; it still represents a model with no overrides.
const ModelEntrySchema = z.preprocess((v) => (v == null ? {} : v), ModelConfigSchema);
const ModelsInputSchema = z.union([z.array(z.string()), z.record(ModelEntrySchema)]);

const ProviderConfigSchema = z
  .object({
    kind: z.enum(['anthropic', 'anthropic-compatible', 'openai-compatible', 'codex-cli', 'opencode']),
    disabled: z.literal(true).optional(),
    protocol: ProviderProtocolSchema.optional(),
    auth: ProviderAuthSchema.optional(),
    baseUrl: z.string().optional(),
    apiKey: z.string().optional(),
    apiKeyEnv: z.string().optional(),
    defaultRuntime: z.string().optional(),
    models: z.record(ModelEntrySchema).optional(),
    modelCatalog: ModelCatalogDescriptorSchema.optional(),
    rateLimit: z.object({ rps: z.number() }).strict().optional(),
    maxConcurrent: z.number().int().nonnegative().optional(),
    concurrencyGroup: z.string().optional(),
    quota: z.record(z.unknown()).optional(),
    notes: z.string().optional(),
  })
  .strict();

const RawProviderCommonShape = {
  disabled: z.literal(true).optional(),
  protocol: ProviderProtocolSchema.optional(),
  auth: ProviderAuthSchema.optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  keyEnv: z.string().optional(),
  defaultRuntime: z.string().optional(),
  models: ModelsInputSchema.optional(),
  modelCatalog: ModelCatalogDescriptorSchema.optional(),
  rateLimit: z.object({ rps: z.number() }).strict().optional(),
  maxConcurrent: z.number().int().nonnegative().optional(),
  concurrencyGroup: z.string().optional(),
  quota: z.record(z.unknown()).optional(),
  notes: z.string().optional(),
};

const RawProviderConfigSchema = z
  .object({
    kind: z.enum(['anthropic', 'anthropic-compatible', 'openai-compatible', 'codex-cli', 'opencode']),
    ...RawProviderCommonShape,
  })
  .strict();

const NewProviderConfigSchema = z
  .object(RawProviderCommonShape)
  .strict();

const AnyProviderConfigSchema = z.union([RawProviderConfigSchema, NewProviderConfigSchema]);

const EquipmentSchema = z
  .object({
    profile: z.enum(['inherit', 'clean']).optional(),
    skills: z.array(z.string()).optional(),
    mcp: z.array(z.string()).optional(),
    tools: z.array(z.string()).optional(),
  })
  .strict();

const WorkerConfigSchema = z
  .object({
    provider: z.string(),
    model: z.string().optional(),
    runtime: z.string().optional(),
    budget: partialBudgetInputSchema.optional(),
    limits: z.object({ concurrent: z.number().int().positive().optional() }).strict().optional(),
    card: WorkerCardSchema.optional(),
    contextWindow: z.number().int().positive().optional(),
    price: z.object({ inPerMtok: z.number().optional(), outPerMtok: z.number().optional() }).strict().optional(),
    reasoningEffort: z.string().optional(),
    reasoningEffortLevels: z.array(z.string()).optional(),
    fallback: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
    extraArgs: z.array(z.string()).optional(),
    tools: z.array(z.string()).optional(),
    equip: EquipmentSchema.optional(),
  })
  .strict();

const TierConfigSchema = z
  .object({
    chain: z.array(z.string()).min(1),
    fallback: z.enum(['auto', 'report']),
    tools: z.array(z.string()).optional(),
    budget: partialBudgetInputSchema.optional(),
  })
  .strict();

const VerifyCommandSchema = z
  .object({
    command: z.string(),
    win: z.string().optional(),
    posix: z.string().optional(),
  })
  .strict();

const VerifySpecSchema = z
  .object({
    build: z.union([z.string(), VerifyCommandSchema]).optional(),
    test: z.union([z.string(), VerifyCommandSchema]).optional(),
    lint: z.union([z.string(), VerifyCommandSchema]).optional(),
    timeoutMs: z.number().int().positive().optional(),
    shell: z.string().optional(),
  })
  .strict();

const RestrictSchema = z
  .object({
    workers: z.array(z.string()).optional(),
    tiers: z.array(z.string()).optional(),
  })
  .strict();

const DelegatorConfigSchema = z
  .object({
    version: z.literal(1),
    defaults: z
      .object({
        policy: z.enum(['auto', 'review', 'plan-first']),
        model: z.string().optional(),
        tools: z.array(z.string()).optional(),
        budget: z.object({ wallClockMs: z.number().int().positive() }).strict(),
        checkpointSeconds: z.number().int().positive(),
        stallSeconds: z.number().int().positive(),
        silenceKillSeconds: z.number().int().positive(),
        keepRuns: z.number().int().nonnegative(),
        worktreeRetention: z.enum(['keep-unfinished', 'on-finish', 'keep']).default('keep-unfinished'),
        deps: z.object({
          mode: z.enum(['copy', 'none']),
          copyConcurrency: z.number().int().min(1).max(64),
        }).strict(),
        continue: z.object({
          keepWorktreeMs: z.number().int().nonnegative(),
          cacheTtlWarnMs: z.number().int().positive(),
        }).strict(),
        worktrees: z.object({
          maxBytes: z.number().int().nonnegative().nullable(),
          gcIntervalMs: z.number().int().nonnegative(),
          abandonedUnfinishedMs: z.number().int().positive(),
          autoGc: z.boolean(),
        }).strict(),
        queueTimeoutSeconds: z.number().int().positive(),
        queuePollSeconds: z.number().int().positive(),
        autoApply: z.object({ maxFiles: z.number().int().positive(), maxLines: z.number().int().positive() }).strict(),
        retries: z.object({ rateLimit: z.number().int().nonnegative(), server: z.number().int().nonnegative() }).strict(),
        breaker: z.object({ failures: z.number().int().positive(), cooldownMs: z.number().int().nonnegative() }).strict(),
        keyCooldownMs: z.number().int().nonnegative(),
      })
      .strict(),
    privacy: z
      .object({
        sensitivePaths: z.array(z.string()),
      })
      .strict(),
    providers: z.record(ProviderConfigSchema),
    workers: z.record(WorkerConfigSchema),
    tiers: z.record(TierConfigSchema),
    runtimes: z.record(RuntimeDescriptorSchema).optional(),
    verify: VerifySpecSchema.optional(),
    restrict: RestrictSchema.optional(),
  })
  .strict();


const RawDefaultsSchema = z
  .object({
    policy: z.enum(['auto', 'review', 'plan-first']).optional(),
    model: z.string().optional(),
    tools: z.array(z.string()).optional(),
    isolation: z.string().optional(),
    budget: budgetInputSchema.optional(),
    checkpointSeconds: z.number().int().positive().optional(),
    stallSeconds: z.number().int().positive().optional(),
    silenceKillSeconds: z.number().int().positive().optional(),
    keepRuns: z.number().int().nonnegative().optional(),
    worktreeRetention: z.enum(['keep-unfinished', 'on-finish', 'keep']).optional(),
    deps: z.object({
      mode: z.enum(['copy', 'none']).optional(),
      copyConcurrency: z.number().int().min(1).max(64).optional(),
    }).strict().optional(),
    continue: z.object({
      keepWorktree: z.union([z.literal(0), durationSchema]).optional(),
      cacheTtlWarn: durationSchema.optional(),
    }).strict().optional(),
    worktrees: z.object({
      maxBytes: z.union([z.null(), bytesSchema]).optional(),
      gcInterval: z.union([z.literal(0), durationSchema]).optional(),
      abandonedUnfinished: durationSchema.optional(),
      autoGc: z.boolean().optional(),
    }).strict().optional(),
    queueTimeoutSeconds: z.number().int().positive().optional(),
    queuePollSeconds: z.number().int().positive().optional(),
    retries: z
      .object({
        rateLimit: z.number().int().nonnegative().optional(),
        server: z.number().int().nonnegative().optional(),
      })
      .strict()
      .optional(),
    breaker: z
      .object({
        failures: z.number().int().positive().optional(),
        cooldown: durationSchema.optional(),
      })
      .strict()
      .optional(),
    keyCooldown: durationSchema.optional(),
    escapeIgnore: z.array(z.string()).optional(),
    autoApply: z
      .object({ maxFiles: z.number().int().positive().optional(), maxLines: z.number().int().positive().optional() })
      .strict()
      .optional(),
  })
  .strict();

const RawPrivacySchema = z
  .object({
    sensitivePaths: z.array(z.string()).optional(),
  })
  .strict();

const RawGlobalYamlSchema = z
  .object({
    version: z.literal(1).optional(),
    defaults: RawDefaultsSchema.optional(),
    privacy: RawPrivacySchema.optional(),
    runtimes: z.record(RuntimeDescriptorSchema).optional(),
    providers: z.record(AnyProviderConfigSchema).optional(),
    workers: z.record(WorkerConfigSchema).optional(),
    tiers: z.record(TierConfigSchema).optional(),
    verify: VerifySpecSchema.optional(),
    restrict: RestrictSchema.optional(),
  })
  ;

const RawProjectYamlSchema = z
  .object({
    defaults: RawDefaultsSchema.optional(),
    privacy: RawPrivacySchema.optional(),
    tiers: z.record(TierConfigSchema).optional(),
    verify: VerifySpecSchema.optional(),
    restrict: RestrictSchema.optional(),
  })
  .strict();


function zodError(err: z.ZodError, context: string): ConfigError {
  const msg = err.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
  return new ConfigError(`${context}:\n${msg}`);
}

function inputSchemas(schema: z.ZodTypeAny): z.ZodTypeAny[] {
  if (schema instanceof z.ZodEffects) return inputSchemas(schema.innerType());
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return inputSchemas(schema.unwrap());
  if (schema instanceof z.ZodDefault) return inputSchemas(schema.removeDefault());
  if (schema instanceof z.ZodUnion) return schema.options.flatMap(inputSchemas);
  return [schema];
}

function knownConfigInput(schemas: z.ZodTypeAny[], raw: unknown, context: string, at: string[] = []): unknown {
  const choices = schemas.flatMap(inputSchemas);
  if (Array.isArray(raw)) {
    const elements = choices.filter((s): s is z.ZodArray<z.ZodTypeAny> => s instanceof z.ZodArray).map(s => s.element);
    return elements.length ? raw.map((value, i) => knownConfigInput(elements, value, context, [...at, String(i)])) : raw;
  }
  if (raw === null || typeof raw !== 'object') return raw;
  // Extension values are opaque and must not be mistaken for schema keys.
  if (choices.some(s => s instanceof z.ZodUnknown || s instanceof z.ZodAny)) return raw;
  const records = choices.filter((s): s is z.ZodRecord => s instanceof z.ZodRecord);
  const objects = choices.filter((s): s is z.AnyZodObject => s instanceof z.ZodObject);
  if (!records.length && !objects.length) return raw;
  const fields = new Map<string, z.ZodTypeAny[]>();
  for (const object of objects) {
    for (const [key, field] of Object.entries<z.ZodTypeAny>(object.shape)) {
      fields.set(key, [...(fields.get(key) ?? []), field]);
    }
  }
  const entries: [string, unknown][] = [];
  for (const [key, value] of Object.entries(raw)) {
    const fieldSchemas = [...(fields.get(key) ?? []), ...records.map(s => s.valueSchema)];
    if (fieldSchemas.length) {
      entries.push([key, knownConfigInput(fieldSchemas, value, context, [...at, key])]);
    } else {
      console.error(`warning: ${context}: unknown key ${JSON.stringify([...at, key].join('.'))} ignored; possibly a typo or a config from another version of dlg`);
    }
  }
  return Object.fromEntries(entries);
}

function parseUserConfig<Schema extends z.ZodTypeAny>(schema: Schema, raw: unknown, context: string): z.output<Schema> {
  const parsed = schema.safeParse(knownConfigInput([schema], raw, context));
  if (!parsed.success) throw zodError(parsed.error, context);
  return parsed.data;
}

function parseYamlFile(filePath: string, label: string): unknown {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
  try {
    return parseYaml(raw);
  } catch (e) {
    throw new ConfigError(`Failed to parse ${label}: ${(e as Error).message}`);
  }
}

function normalizeRuntimeDescriptors(raw: unknown, label: string): Record<string, RuntimeDescriptor> {
  const parsed = RuntimeDescriptorsFileSchema.safeParse(raw ?? {});
  if (!parsed.success) throw zodError(parsed.error, label);
  const out: Record<string, RuntimeDescriptor> = {};
  for (const [runtimeId, runtime] of Object.entries(parsed.data.runtimes ?? {})) {
    out[normalizeRuntimeId(runtimeId)] = runtime;
  }
  return out;
}

export function loadPackagedRuntimes(): Record<string, RuntimeDescriptor> {
  const url = new URL('../runtimes.default.yaml', import.meta.url);
  let raw: string;
  try {
    raw = fs.readFileSync(url, 'utf8');
  } catch {
    throw new ConfigError('runtimes.default.yaml not found next to the package — reinstall');
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (e) {
    throw new ConfigError(`Failed to parse packaged runtimes.default.yaml: ${(e as Error).message}`);
  }
  return normalizeRuntimeDescriptors(parsed, 'packaged runtimes.default.yaml');
}

export function loadUserRuntimes(): Record<string, RuntimeDescriptor> {
  const p = runtimesConfigPath();
  if (!fs.existsSync(p)) return {};
  const parsed = parseYamlFile(p, 'user runtimes config');
  const context = `User runtimes config (${p})`;
  return normalizeRuntimeDescriptors(knownConfigInput([RuntimeDescriptorsFileSchema], parsed ?? {}, context), context);
}


export type SecretsMap = Record<string, string>;
export type SecretPools = Record<string, string[]>;

function poolsFromParsed(parsed: Record<string, unknown>): SecretPools {
  const out: SecretPools = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === 'string' && v.trim() !== '') out[k] = [v.trim()];
    else if (Array.isArray(v)) {
      const keys = v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
      if (keys.length) out[k] = keys;
    }
  }
  return out;
}

export function loadSecretPools(): SecretPools {
  const p = secretsPath();
  if (!fs.existsSync(p)) return {};
  try {
    const parsed = parseYaml(fs.readFileSync(p, 'utf8')) as unknown;
    if (parsed === null || typeof parsed !== 'object') return {};
    return poolsFromParsed(parsed as Record<string, unknown>);
  } catch {
    return {};
  }
}

// Treating a broken secrets file as empty would erase existing keys on the next save.
function loadSecretPoolsStrict(): SecretPools {
  const p = secretsPath();
  if (!fs.existsSync(p)) return {};
  let raw: string;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (e) {
    throw new ConfigError(`cannot read ${p} (${(e as Error).message}) — refusing to overwrite it and risk losing existing keys`);
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (e) {
    throw new ConfigError(`${p} is present but not valid YAML (${(e as Error).message}) — fix or remove it before saving a key; refusing to overwrite and lose existing keys`);
  }
  if (parsed === null) return {};
  if (typeof parsed !== 'object') {
    throw new ConfigError(`${p} does not contain a provider→key map — refusing to overwrite it`);
  }
  return poolsFromParsed(parsed as Record<string, unknown>);
}

export function loadSecrets(): SecretsMap {
  const pools = loadSecretPools();
  const out: SecretsMap = {};
  for (const [k, v] of Object.entries(pools)) {
    if (v[0] !== undefined) out[k] = v[0];
  }
  return out;
}

export function saveSecret(providerId: string, key: string, opts?: { append?: boolean }): void {
  ensureDir(configHome());
  const pools = loadSecretPoolsStrict();
  const k = key.trim();
  // An empty key would replace or poison an existing working key pool.
  if (!k) {
    throw new ConfigError(`refusing to store an empty key for "${providerId}" — that would wipe the existing key pool`);
  }
  const existing = pools[providerId] ?? [];
  pools[providerId] = opts?.append
    ? (existing.includes(k) ? existing : [...existing, k])
    : [k];
  const body =
    '# delegator secrets - API key pools by provider id. Only the delegator core\n' +
    '# reads this file; agents and LLMs must NEVER read it.\n' +
    '# Managed by: dlg key set <provider> (replace) / dlg key add <provider> (pool)\n' +
    Object.entries(pools)
      .map(([pid, keys]) => (keys.length === 1 ? `${pid}: ${JSON.stringify(keys[0])}` : `${pid}: ${JSON.stringify(keys)}`))
      .join('\n') +
    '\n';
  // A partial secrets write would make the existing key pool unreadable.
  const tmp = secretsPath() + '.tmp';
  fs.writeFileSync(tmp, body, 'utf8');
  if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, secretsPath());
}


export function nextPoolKey(providerId: string, pool: string[]): string {
  if (pool.length === 1) return pool[0]!;
  return mutateState((state) => {
    const now = Date.now();
    const parked = activeParkedHashes(state, providerId, now);
    const cursor = state.keyCursor ?? {};
    let idx = cursor[providerId] ?? -1;

    let chosen = -1;
    for (let step = 0; step < pool.length; step++) {
      idx = (idx + 1) % pool.length;
      if (!parked.has(hashKey(pool[idx]!))) { chosen = idx; break; }
    }

    if (chosen === -1) {
      const entries = state.keyCooldown?.[providerId] ?? [];
      let bestUntil = Infinity;
      for (let i = 0; i < pool.length; i++) {
        const e = entries.find((x) => x.hash === hashKey(pool[i]!));
        const until = e ? e.until : 0;
        if (until < bestUntil) { bestUntil = until; chosen = i; }
      }
      if (chosen === -1) chosen = (idx + 1) % pool.length;
    }

    cursor[providerId] = chosen;
    state.keyCursor = cursor;
    return pool[chosen]!;
  });
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const RUNTIME_BY_KIND: Record<string, RuntimeId | undefined> = {
  anthropic: 'claude',
  'anthropic-compatible': 'claude',
  'codex-cli': 'codex',
  opencode: 'opencode',
  'openai-compatible': 'api',
};

const ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

function assertConfigId(kind: string, id: string): void {
  if (!ID_RE.test(id)) {
    throw new ConfigError(`Invalid ${kind} id "${id}": expected [a-z0-9][a-z0-9._-]*`);
  }
}

function assertNoEmptyHandleSegments(label: string, handle: string): void {
  if (handle.split('/').some((seg) => seg.trim() === '')) {
    throw new ConfigError(`Invalid ${label} "${handle}": empty handle segment`);
  }
}

function protocolAuthFromKind(kind: ProviderConfig['kind']): { protocol: ProviderProtocol; auth: ProviderAuth } {
  switch (kind) {
    case 'anthropic': return { protocol: 'anthropic', auth: 'subscription' };
    case 'anthropic-compatible': return { protocol: 'anthropic', auth: 'api-key' };
    case 'codex-cli': return { protocol: 'openai', auth: 'subscription' };
    case 'opencode': return { protocol: 'opencode', auth: 'subscription' };
    case 'openai-compatible': return { protocol: 'openai', auth: 'api-key' };
  }
}

function kindFromProtocolAuth(protocol?: ProviderProtocol, auth?: ProviderAuth): ProviderConfig['kind'] {
  if (protocol === 'anthropic' && auth === 'subscription') return 'anthropic';
  if (protocol === 'anthropic') return 'anthropic-compatible';
  if (protocol === 'openai' && auth === 'subscription') return 'codex-cli';
  if (protocol === 'opencode') return 'opencode';
  return 'openai-compatible';
}

function normaliseModelConfig(raw: z.infer<typeof ModelConfigSchema>) {
  const out = { ...raw };
  if (raw.budget !== undefined) out.budget = normalisePartialBudget(raw.budget);
  return out;
}

export function effortLevels(
  spec: ModelConfig['reasoningEffort'] | undefined,
): { levels: string[]; default?: string } {
  if (spec === undefined) return { levels: [] };
  if (typeof spec === 'string') return { levels: [spec], default: spec };
  return { levels: spec.levels, default: spec.default };
}

function effectiveEffortLevels(
  modelSpec: ModelConfig['reasoningEffort'] | undefined,
  runtimeSpec: RuntimeDescriptor['effortLevels'] | undefined,
): { levels: string[]; default?: string } {
  if (modelSpec === undefined) return runtimeSpec ?? { levels: [] };
  const modelEffort = effortLevels(modelSpec);
  return {
    levels: modelEffort.levels,
    default: modelEffort.default ?? runtimeSpec?.default,
  };
}

function normaliseModels(
  providerId: string,
  raw: z.infer<typeof ModelsInputSchema> | undefined,
  usingNewShape: boolean,
): Record<string, z.infer<typeof ModelConfigSchema>> | undefined {
  if (raw === undefined) return undefined;
  const entries = Array.isArray(raw)
    ? raw.map((modelId) => [modelId, {} as z.infer<typeof ModelConfigSchema>] as const)
    : Object.entries(raw);
  return Object.fromEntries(entries.map(([m, model]) => {
    if (usingNewShape) assertNoEmptyHandleSegments(`model ${providerId}`, m);
    return [m, normaliseModelConfig(model)];
  }));
}

function mergeCards(base?: WorkerConfig['card'], override?: WorkerConfig['card']): WorkerConfig['card'] | undefined {
  if (!base) return override;
  if (!override) return base;
  return { ...base, ...override };
}

export function withModelDefaults(base: WorkerConfig, provider: ProviderConfig | undefined): WorkerConfig {
  const modelDefaults = base.model !== undefined ? provider?.models?.[base.model] : undefined;
  if (modelDefaults === undefined) return base;
  const card = mergeCards(modelDefaults.card, base.card);
  const runtimeEffort = runtimeDescriptorFor(base.runtime, mergedRuntimeDescriptors({}))?.effortLevels;
  const resolvedEffort = effectiveEffortLevels(modelDefaults.reasoningEffort, runtimeEffort);
  const w: WorkerConfig = {
    ...base,
    ...(base.reasoningEffort === undefined && resolvedEffort.default !== undefined
      ? { reasoningEffort: resolvedEffort.default }
      : {}),
    ...(base.reasoningEffortLevels === undefined && resolvedEffort.levels.length > 0
      ? { reasoningEffortLevels: resolvedEffort.levels }
      : {}),
    ...(modelDefaults.contextWindow !== undefined && base.contextWindow === undefined
      ? { contextWindow: modelDefaults.contextWindow }
      : {}),
    ...(modelDefaults.fallback !== undefined && base.fallback === undefined ? { fallback: modelDefaults.fallback } : {}),
    ...(modelDefaults.limits !== undefined && base.limits === undefined ? { limits: modelDefaults.limits } : {}),
    ...(modelDefaults.tools !== undefined && base.tools === undefined ? { tools: modelDefaults.tools } : {}),
    ...(modelDefaults.price !== undefined && base.price === undefined ? { price: modelDefaults.price } : {}),
    ...(card !== undefined ? { card } : {}),
  };
  if (modelDefaults.budget !== undefined && base.budget === undefined) {
    w.budget = normalisePartialBudget(modelDefaults.budget);
  }
  return w;
}

const warnedRuntimeArgs = new Set<string>();

export function mergedRuntimeDescriptors(cfg: Pick<DelegatorConfig, 'runtimes'>): Record<string, RuntimeDescriptor> {
  const merged: Record<string, RuntimeDescriptor> = { ...loadPackagedRuntimes() };
  const overrides = [
    loadUserRuntimes(),
    normalizeRuntimeDescriptors({ runtimes: cfg.runtimes ?? {} }, 'configured runtime descriptors'),
  ];
  for (const layer of overrides) {
    for (const [id, override] of Object.entries(layer)) {
      const base = merged[id];
      if (!base) { merged[id] = override; continue; }
      if (override.args !== undefined && override.session === undefined && base.session
        && !isDeepStrictEqual(override.args, base.args)) {
        const key = JSON.stringify([configHome(), id, override.args]);
        if (!warnedRuntimeArgs.has(key)) {
          warnedRuntimeArgs.add(key);
          console.error(`warning: runtime "${id}" overrides args but inherits session; check session.resumeArgs or set session: null to disable continue`);
        }
      }
      const env = { ...(base.env ?? {}), ...(override.env ?? {}) };
      merged[id] = {
        ...base,
        ...override,
        ...(Object.keys(env).length ? { env } : {}),
        ...((override.authEnv ?? base.authEnv) !== undefined ? { authEnv: override.authEnv ?? base.authEnv } : {}),
      };
    }
  }
  return merged;
}

function runtimeDescriptorFor(id: string, runtimes: Record<string, RuntimeDescriptor>): RuntimeDescriptor | undefined {
  return runtimes[normalizeRuntimeId(id)];
}

function runtimeMatchesProvider(
  runtimeId: string,
  runtime: RuntimeDescriptor,
  provider: Pick<ProviderConfig, 'protocol' | 'auth'>,
  opts?: { inference?: boolean },
): boolean {
  if (provider.protocol === undefined || provider.auth === undefined) {
    return !opts?.inference && runtime.protocol === undefined && runtime.auth === undefined;
  }
  if (runtime.protocol === undefined) return !opts?.inference;
  if (runtime.protocol !== provider.protocol) return false;
  const declaredAuth = runtime.auth;
  if (declaredAuth === undefined) return true;
  return Array.isArray(declaredAuth)
    ? declaredAuth.includes(provider.auth)
    : declaredAuth === provider.auth;
}

function compatibleRuntimes(
  providerId: string,
  provider: ProviderConfig,
  runtimes: Record<string, RuntimeDescriptor>,
  preferredRuntimeIds?: Set<string>,
): string[] {
  if (provider.protocol === undefined || provider.auth === undefined) {
    throw new ConfigError(`Provider "${providerId}" is missing protocol/auth`);
  }
  const matches: string[] = [];
  const preferredMatches: string[] = [];
  for (const [runtimeId, runtime] of Object.entries(runtimes)) {
    if (runtimeMatchesProvider(runtimeId, runtime, provider, { inference: true })) {
      matches.push(runtimeId);
      if (preferredRuntimeIds?.has(normalizeRuntimeId(runtimeId))) preferredMatches.push(runtimeId);
    }
  }
  return preferredMatches.length > 0 ? preferredMatches : matches;
}

function inferRuntimeForProvider(
  providerId: string,
  provider: ProviderConfig,
  runtimes: Record<string, RuntimeDescriptor>,
  preferredRuntimeIds?: Set<string>,
): RuntimeId {
  if (provider.defaultRuntime !== undefined) return normalizeRuntimeId(provider.defaultRuntime);
  const matches = compatibleRuntimes(providerId, provider, runtimes, preferredRuntimeIds);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new ConfigError(
      `Provider "${providerId}" matches multiple runtimes for protocol/auth; set defaultRuntime`,
    );
  }
  throw new ConfigError(
    `Provider "${providerId}" has no runtime compatible with protocol/auth ${provider.protocol}/${provider.auth}`,
  );
}

// Runtime inference enriches optional metadata; ambiguity must not prevent configuration loading.
function tryInferRuntimeForProvider(
  providerId: string,
  provider: ProviderConfig,
  runtimes: Record<string, RuntimeDescriptor>,
  preferredRuntimeIds?: Set<string>,
): RuntimeId | undefined {
  try {
    return inferRuntimeForProvider(providerId, provider, runtimes, preferredRuntimeIds);
  } catch {
    return undefined;
  }
}

export function inferRuntimeForProviderConfig(
  providerId: string,
  provider: ProviderConfig,
  cfg: Pick<DelegatorConfig, 'runtimes'>,
): RuntimeId | undefined {
  if (provider.defaultRuntime !== undefined) return normalizeRuntimeId(provider.defaultRuntime);
  if (cfg.runtimes !== undefined) {
    const preferred = new Set(Object.keys(cfg.runtimes).map(normalizeRuntimeId));
    return inferRuntimeForProvider(providerId, provider, mergedRuntimeDescriptors(cfg), preferred);
  }
  return RUNTIME_BY_KIND[provider.kind];
}

function declaredRuntimeIds(cfg: DelegatorConfig): Set<string> {
  const ids = new Set<string>(Object.keys(mergedRuntimeDescriptors(cfg)).map(normalizeRuntimeId));
  for (const w of Object.values(cfg.workers)) {
    if (w.runtime) ids.add(normalizeRuntimeId(w.runtime));
  }
  for (const rt of Object.values(RUNTIME_BY_KIND)) {
    if (rt) ids.add(rt);
  }
  return ids;
}

export function parseHandle(
  handle: string,
  cfg: DelegatorConfig,
): { runtime?: string; provider: string; model: string } | { profileAlias: string } {
  if (typeof handle !== 'string' || handle.trim() === '') {
    throw new ConfigError('Invalid handle: expected a non-empty string');
  }
  assertNoEmptyHandleSegments('handle', handle);
  const segments = handle.split('/');
  const provider = cfg.providers[segments[0]!];
  const providerModel = segments.slice(1).join('/');
  if (segments.length >= 2 && provider?.models?.[providerModel] !== undefined) {
    return {
      provider: segments[0]!,
      model: providerModel,
    };
  }
  const runtimes = declaredRuntimeIds(cfg);
  const runtimeSegment = normalizeRuntimeId(segments[0]!);
  if (runtimes.has(runtimeSegment) || Object.prototype.hasOwnProperty.call(RUNTIME_ALIASES, segments[0]!)) {
    if (segments.length < 3) {
      throw new ConfigError(`Invalid handle "${handle}": expected [runtime/]provider/model`);
    }
    return {
      runtime: runtimeSegment,
      provider: segments[1]!,
      model: segments.slice(2).join('/'),
    };
  }
  if (cfg.providers[segments[0]!]) {
    if (segments.length < 2) {
      throw new ConfigError(`Invalid handle "${handle}": expected provider/model`);
    }
    return {
      provider: segments[0]!,
      model: segments.slice(1).join('/'),
    };
  }
  return { profileAlias: handle };
}

function tierChainEntryResolves(id: string, cfg: DelegatorConfig): boolean {
  if (cfg.workers[id] !== undefined) return true;
  let parsed: ReturnType<typeof parseHandle>;
  try {
    parsed = parseHandle(id, cfg);
  } catch {
    return false;
  }
  if ('profileAlias' in parsed) return false;
  const provider = cfg.providers[parsed.provider];
  if (provider === undefined || parsed.model.trim() === '') return false;
  try {
    const runtime = normalizeRuntimeId(parsed.runtime ?? inferRuntimeForProviderConfig(parsed.provider, provider, cfg) ?? '');
    return runtime !== '';
  } catch {
    return false;
  }
}

function tierChainWarnings(cfg: DelegatorConfig): string[] {
  const warnings: string[] = [];
  for (const [tierId, tier] of Object.entries(cfg.tiers)) {
    for (const entry of tier.chain) {
      if (!tierChainEntryResolves(entry, cfg)) {
        warnings.push(
          `tier-chain: tiers.${tierId}.chain entry "${entry}" is not a declared worker id or resolvable [runtime/]provider/model handle`,
        );
      }
    }
  }
  return warnings;
}


export function loadConfig(cwd: string): DelegatorConfig {
  const globalPath = globalConfigPath();
  const globalRaw = parseYamlFile(globalPath, 'global config');
  if (globalRaw === undefined) {
    throw new ConfigError(
      `Global config not found: ${globalPath}`,
      'run: dlg init',
    );
  }
  const g = parseUserConfig(RawGlobalYamlSchema, globalRaw, `Global config (${globalPath})`);

  const projectPath = projectConfigPath(cwd);
  let p: z.infer<typeof RawProjectYamlSchema> | undefined;
  if (fs.existsSync(projectPath)) {
    let projectText: string;
    try {
      projectText = fs.readFileSync(projectPath, 'utf8');
    } catch (e) {
      throw new ConfigError(`Cannot read project config: ${(e as Error).message}`);
    }
    if (/\bapiKey\s*:/.test(projectText)) {
      throw new ConfigError(
        'secrets are not allowed in project config (.delegator.yaml)',
      );
    }
    const projectRaw = parseYaml(projectText) as unknown;
    p = parseUserConfig(RawProjectYamlSchema, projectRaw, `Project config (${projectPath})`);
  }

  const gDef = g.defaults ?? {};
  const pDef = p?.defaults ?? {};

  const gBudgetRaw = gDef.budget;
  const pBudgetRaw = pDef.budget;
  const gBudget = gBudgetRaw ? normaliseBudget(gBudgetRaw) : undefined;
  const pBudget = pBudgetRaw ? normaliseBudget(pBudgetRaw) : undefined;
  const mergedBudget: BudgetSpec = {
    wallClockMs: pBudget?.wallClockMs ?? gBudget?.wallClockMs ?? 900_000,
  };

  const gAutoApply = gDef.autoApply ?? {};
  const pAutoApply = pDef.autoApply ?? {};

  const defaults: DelegatorConfig['defaults'] = {
    policy: pDef.policy ?? gDef.policy ?? 'review',
    ...(pDef.model ?? gDef.model ? { model: pDef.model ?? gDef.model } : {}),
    ...(pDef.tools ?? gDef.tools ? { tools: pDef.tools ?? gDef.tools } : {}),
    budget: mergedBudget,
    checkpointSeconds: pDef.checkpointSeconds ?? gDef.checkpointSeconds ?? 90,
    stallSeconds: pDef.stallSeconds ?? gDef.stallSeconds ?? 120,
    silenceKillSeconds: pDef.silenceKillSeconds ?? gDef.silenceKillSeconds ?? 300,
    keepRuns: pDef.keepRuns ?? gDef.keepRuns ?? 0,
    worktreeRetention: pDef.worktreeRetention ?? gDef.worktreeRetention ?? 'keep-unfinished',
    deps: {
      mode: pDef.deps?.mode ?? gDef.deps?.mode ?? 'copy',
      copyConcurrency: pDef.deps?.copyConcurrency ?? gDef.deps?.copyConcurrency ?? 16,
    },
    continue: {
      keepWorktreeMs: pDef.continue?.keepWorktree ?? gDef.continue?.keepWorktree ?? parseDuration('1h'),
      cacheTtlWarnMs: pDef.continue?.cacheTtlWarn ?? gDef.continue?.cacheTtlWarn ?? parseDuration('5m'),
    },
    worktrees: {
      maxBytes: pDef.worktrees?.maxBytes !== undefined
        ? pDef.worktrees.maxBytes
        : gDef.worktrees?.maxBytes !== undefined
          ? gDef.worktrees.maxBytes
          : 20 * 1024 ** 3,
      gcIntervalMs: pDef.worktrees?.gcInterval ?? gDef.worktrees?.gcInterval ?? parseDuration('1h'),
      abandonedUnfinishedMs: pDef.worktrees?.abandonedUnfinished ?? gDef.worktrees?.abandonedUnfinished ?? parseDuration('72h'),
      autoGc: pDef.worktrees?.autoGc ?? gDef.worktrees?.autoGc ?? true,
    },
    queueTimeoutSeconds: pDef.queueTimeoutSeconds ?? gDef.queueTimeoutSeconds ?? 1800,
    queuePollSeconds: pDef.queuePollSeconds ?? gDef.queuePollSeconds ?? 3,
    autoApply: {
      maxFiles: pAutoApply.maxFiles ?? gAutoApply.maxFiles ?? 10,
      maxLines: pAutoApply.maxLines ?? gAutoApply.maxLines ?? 400,
    },
    retries: {
      rateLimit: pDef.retries?.rateLimit ?? gDef.retries?.rateLimit ?? 3,
      server: pDef.retries?.server ?? gDef.retries?.server ?? 2,
    },
    breaker: {
      failures: pDef.breaker?.failures ?? gDef.breaker?.failures ?? 3,
      cooldownMs: pDef.breaker?.cooldown ?? gDef.breaker?.cooldown ?? 600_000,
    },
    keyCooldownMs: pDef.keyCooldown ?? gDef.keyCooldown ?? 900_000,
  };

  const gPriv = g.privacy ?? {};
  const pPriv = p?.privacy ?? {};
  const privacy: DelegatorConfig['privacy'] = {
    sensitivePaths: pPriv.sensitivePaths ?? gPriv.sensitivePaths ?? [],
  };

  const rawProviders = g.providers ?? {};
  const usingNewShape =
    g.runtimes !== undefined ||
    Object.values(rawProviders).some((v) => !('kind' in (v as Record<string, unknown>)));

  const runtimes: Record<string, RuntimeDescriptor> = {};
  for (const [runtimeId, runtime] of Object.entries(g.runtimes ?? {})) {
    if (usingNewShape) assertConfigId('runtime', runtimeId);
    runtimes[normalizeRuntimeId(runtimeId)] = runtime as RuntimeDescriptor;
  }
  const runtimeDescriptors = mergedRuntimeDescriptors({ runtimes });
  const preferredRuntimeIds = new Set(Object.keys(runtimes).map(normalizeRuntimeId));

  if (usingNewShape) {
    for (const providerId of Object.keys(rawProviders)) assertConfigId('provider', providerId);
    for (const profileId of Object.keys(g.workers ?? {})) assertConfigId('profile', profileId);
    // Handle positions disambiguate a self-routing CLI that is both a runtime and a provider.
  }

  const providers: Record<string, ProviderConfig> = {};
  for (const [providerId, raw] of Object.entries(rawProviders)) {
    const inlineKey = raw.apiKey?.trim();
    const misplacedKey = raw.apiKeyEnv?.trim();
    if (inlineKey || (misplacedKey && !ENV_NAME_RE.test(misplacedKey))) {
      process.stderr.write(
        `delegator: legacy inline key for provider "${providerId}"; run "dlg key set ${providerId}" with the key on stdin, then remove the inline key from providers.yaml\n`,
      );
    }
    const v = raw as z.infer<typeof AnyProviderConfigSchema>;
    if ('kind' in v) {
      const pa = protocolAuthFromKind(v.kind);
      const models = normaliseModels(providerId, v.models, usingNewShape);
      const { keyEnv, apiKeyEnv, models: _models, defaultRuntime, ...rest } = v;
      const normalizedApiKeyEnv = keyEnv ?? apiKeyEnv;
      providers[providerId] = {
        ...rest,
        ...(defaultRuntime !== undefined ? { defaultRuntime: normalizeRuntimeId(defaultRuntime) } : {}),
        ...(normalizedApiKeyEnv !== undefined ? { apiKeyEnv: normalizedApiKeyEnv } : {}),
        protocol: rest.protocol ?? pa.protocol,
        auth: rest.auth ?? pa.auth,
        ...(models !== undefined ? { models } : {}),
      } as ProviderConfig;
      continue;
    }

    const models = normaliseModels(providerId, v.models, true);
    const { keyEnv, apiKeyEnv, models: _models, defaultRuntime, ...rest } = v;
    const normalizedApiKeyEnv = keyEnv ?? apiKeyEnv;
    providers[providerId] = {
      ...rest,
      kind: kindFromProtocolAuth(v.protocol, v.auth),
      ...(defaultRuntime !== undefined ? { defaultRuntime: normalizeRuntimeId(defaultRuntime) } : {}),
      ...(normalizedApiKeyEnv !== undefined ? { apiKeyEnv: normalizedApiKeyEnv } : {}),
      ...(models !== undefined ? { models } : {}),
    } as ProviderConfig;
  }

  if (usingNewShape) {
    for (const [providerId, provider] of Object.entries(providers)) {
      if (provider.defaultRuntime !== undefined) {
        const runtime = runtimeDescriptorFor(provider.defaultRuntime, runtimeDescriptors);
        if (runtime === undefined) {
          throw new ConfigError(`Provider "${providerId}" defaultRuntime "${provider.defaultRuntime}" is not declared`);
        }
        if (!runtimeMatchesProvider(provider.defaultRuntime, runtime, provider)) {
          throw new ConfigError(
            `Provider "${providerId}" defaultRuntime "${provider.defaultRuntime}" does not match protocol/auth ${provider.protocol}/${provider.auth}`,
          );
        }
      }
      if (provider.protocol === undefined || provider.auth === undefined) continue;
      const matches = compatibleRuntimes(providerId, provider, runtimeDescriptors, preferredRuntimeIds);
      if (matches.length > 1 && provider.defaultRuntime === undefined) {
        throw new ConfigError(
          `Provider "${providerId}" matches multiple runtimes for protocol/auth; set defaultRuntime`,
        );
      }
    }
  }

  const workers: Record<string, WorkerConfig> = {};
  const driftWarnings = new Set<string>();
  const loadWarnings: string[] = [];

  for (const [providerId, provider] of Object.entries(providers)) {
    if (usingNewShape && provider.defaultRuntime === undefined && (provider.protocol === undefined || provider.auth === undefined)) {
      continue;
    }
    const selectedRuntime = provider.defaultRuntime !== undefined
      ? normalizeRuntimeId(provider.defaultRuntime)
      : usingNewShape
        ? tryInferRuntimeForProvider(providerId, provider, runtimeDescriptors, preferredRuntimeIds)
        : RUNTIME_BY_KIND[provider.kind];
    if (selectedRuntime === undefined) continue;
    const runtimeEffort = runtimeDescriptorFor(selectedRuntime, runtimeDescriptors)?.effortLevels;
    if (runtimeEffort === undefined) continue;
    for (const [modelId, model] of Object.entries(provider.models ?? {})) {
      if (model.reasoningEffort === undefined) continue;
      const modelEffort = effortLevels(model.reasoningEffort);
      for (const level of modelEffort.levels) {
        if (runtimeEffort.levels.includes(level)) continue;
        loadWarnings.push(
          `model "${providerId}/${modelId}" declares reasoningEffort level "${level}" outside runtime "${selectedRuntime}" effortLevels [${runtimeEffort.levels.join(', ')}]`,
        );
      }
    }
  }

  for (const [workerId, v] of Object.entries(g.workers ?? {})) {
    const provider = providers[v.provider];
    if (usingNewShape && provider === undefined) {
      throw new ConfigError(`Worker profile "${workerId}" references unknown provider "${v.provider}"`);
    }
    if (usingNewShape && v.model !== undefined) {
      assertNoEmptyHandleSegments(`model for profile ${workerId}`, v.model);
    }

    const modelDefaults = v.model !== undefined ? provider?.models?.[v.model] : undefined;
    const selectedRuntime = v.runtime !== undefined
      ? normalizeRuntimeId(v.runtime)
      : usingNewShape
        ? (provider ? tryInferRuntimeForProvider(v.provider, provider, runtimeDescriptors, preferredRuntimeIds) : undefined)
        : (provider?.kind ? RUNTIME_BY_KIND[provider.kind] : undefined);
    const runtimeEffort = selectedRuntime !== undefined
      ? runtimeDescriptorFor(selectedRuntime, runtimeDescriptors)?.effortLevels
      : undefined;
    const resolvedEffort: { levels: string[]; default?: string } = modelDefaults !== undefined
      ? effectiveEffortLevels(modelDefaults.reasoningEffort, runtimeEffort)
      : { levels: [] };
    const w = withModelDefaults({
      ...v,
      ...(selectedRuntime !== undefined ? { runtime: selectedRuntime } : {}),
      ...(v.reasoningEffort === undefined && resolvedEffort.default !== undefined
        ? { reasoningEffort: resolvedEffort.default }
        : {}),
      ...(v.reasoningEffortLevels === undefined && resolvedEffort.levels.length > 0
        ? { reasoningEffortLevels: resolvedEffort.levels }
        : {}),
      ...(modelDefaults?.contextWindow !== undefined && v.contextWindow === undefined
        ? { contextWindow: modelDefaults.contextWindow }
        : {}),
      ...(modelDefaults?.price !== undefined && v.price === undefined
        ? { price: modelDefaults.price }
        : {}),
      card: mergeCards(modelDefaults?.card, v.card),
    } as WorkerConfig, provider);
    const budgetFromWorker = v.budget !== undefined ? normalisePartialBudget(v.budget) : undefined;
    const budgetFromModel = modelDefaults?.budget !== undefined ? normalisePartialBudget(modelDefaults.budget) : undefined;
    if (budgetFromModel !== undefined || budgetFromWorker !== undefined) {
      w.budget = { ...(budgetFromModel ?? {}), ...(budgetFromWorker ?? {}) };
    }

    if (usingNewShape) {
      if (selectedRuntime !== undefined) {
        const runtime = runtimeDescriptorFor(selectedRuntime, runtimeDescriptors);
        if (runtime === undefined) {
          throw new ConfigError(`Worker profile "${workerId}" runtime "${selectedRuntime}" is not declared`);
        }
        if (provider !== undefined && !runtimeMatchesProvider(selectedRuntime, runtime, provider)) {
          throw new ConfigError(
            `Worker profile "${workerId}" runtime "${selectedRuntime}" does not match provider protocol/auth ${provider.protocol}/${provider.auth}`,
          );
        }
        w.runtime = selectedRuntime;
      }
    } else if (w.runtime === undefined) {
      if (selectedRuntime) w.runtime = selectedRuntime;
    }

    if (!usingNewShape) {
      const providerKind = provider?.kind;
      const model = w.model ?? '';
      const driftHandle =
        providerKind === 'opencode' && (workerId.startsWith(`${w.provider}/`) || model.startsWith(`${w.provider}/`))
          ? (workerId.startsWith(`${w.provider}/`) ? workerId : model)
          : undefined;
      if (driftHandle !== undefined && !driftWarnings.has(driftHandle)) {
        driftWarnings.add(driftHandle);
        // Inspection warnings stay out of run output so machine-readable results remain usable.
        loadWarnings.push(
          `identity-drift: old handle "${driftHandle}" changes meaning under the new / grammar; declare it as an explicit profile alias`,
        );
      }
    }

    workers[workerId] = w;
  }

  const tiersG: Record<string, TierConfig> = {};
  for (const [k, v] of Object.entries(g.tiers ?? {})) {
    const t = { ...v } as TierConfig;
    if (v.budget !== undefined) {
      t.budget = normalisePartialBudget(v.budget);
    }
    tiersG[k] = t;
  }
  const tiersP: Record<string, TierConfig> = {};
  for (const [k, v] of Object.entries(p?.tiers ?? {})) {
    const t = { ...v } as TierConfig;
    if (v.budget !== undefined) {
      t.budget = normalisePartialBudget(v.budget);
    }
    tiersP[k] = t;
  }
  const tiers: Record<string, TierConfig> = { ...tiersG, ...tiersP };

  const verify: VerifySpec | undefined = p?.verify ?? g.verify;

  const restrict = p?.restrict ?? g.restrict;

  const assembled: DelegatorConfig = {
    version: 1,
    defaults,
    privacy,
    providers,
    workers,
    tiers,
    ...(usingNewShape ? { runtimes } : {}),
    ...(verify !== undefined ? { verify } : {}),
    ...(restrict !== undefined ? { restrict } : {}),
  };

  const finalCheck = DelegatorConfigSchema.safeParse(assembled);
  if (!finalCheck.success) throw zodError(finalCheck.error, 'Config validation failed');

  // Derived diagnostics are attached after strict validation because they are not configuration fields.
  const out = finalCheck.data as unknown as DelegatorConfig;
  loadWarnings.push(...tierChainWarnings(out));
  if (loadWarnings.length) out.warnings = loadWarnings;
  return out;
}
