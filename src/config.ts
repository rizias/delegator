import { defaultClock, defaultFs, type DiscoveryPorts, type FsPort, isFsErrorCode } from './ports.js';
import { withFileLock, writeAtomic } from './persistence.js';
import { isDeepStrictEqual } from 'node:util';
import { isAlias, isMap, isScalar, isSeq, parse as parseYaml, parseDocument } from 'yaml';
import type { Document, Pair, YAMLMap, YAMLSeq } from 'yaml';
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
import { configHome, globalConfigPath, projectConfigPath, runtimesConfigPath, secretsPath } from './paths.js';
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

type YamlPair = Pair<unknown, unknown>;

function findMapPair(map: YAMLMap<unknown, unknown>, key: string): YamlPair | undefined {
  return map.items.find((p) => isScalar(p.key) && p.key.value === key);
}

function nodeRange(node: unknown): [number, number] {
  if (
    node !== null &&
    typeof node === 'object' &&
    'range' in node &&
    Array.isArray(node.range) &&
    typeof node.range[0] === 'number' &&
    typeof node.range[1] === 'number'
  ) {
    return [node.range[0], node.range[1]];
  }
  throw new ConfigError('YAML node is missing source range; refusing to edit');
}

function indentAt(source: string, offset: number): string {
  const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
  let i = lineStart;
  while (i < source.length && source[i] === ' ') i += 1;
  return source.slice(lineStart, i);
}

function insertDisabledChild(
  source: string,
  parentMap: YAMLMap<unknown, unknown>,
  key: string,
  targetMap?: YAMLMap<unknown, unknown>,
): string {
  const pair = findMapPair(parentMap, key);
  if (!pair) throw new ConfigError(`missing YAML key "${key}" while updating disabled flag`);
  const [, keyEnd] = nodeRange(pair.key);
  const [keyStart] = nodeRange(pair.key);
  const nl = source.indexOf('\n', keyEnd);
  const at = nl === -1 ? source.length : nl + 1;
  const firstItem = targetMap?.items[0];
  const childIndent = firstItem ? indentAt(source, nodeRange(firstItem.key)[0]) : `${indentAt(source, keyStart)}  `;
  const prefix = nl === -1 ? '\n' : '';
  return `${source.slice(0, at)}${prefix}${childIndent}disabled: true\n${source.slice(at)}`;
}

function enableDisabledEntry(
  source: string,
  parentMap: YAMLMap<unknown, unknown>,
  key: string,
  targetMap: YAMLMap<unknown, unknown>,
  existing: YamlPair | undefined,
): string {
  if (existing) {
    if (isScalar(existing.value) && existing.value.value === true) return source;
    const [vs, ve] = nodeRange(existing.value);
    return `${source.slice(0, vs)}true${source.slice(ve)}`;
  }
  if (targetMap.flow) {
    const [ms, me] = nodeRange(targetMap);
    if (targetMap.items.length === 0) {
      return `${source.slice(0, ms)}{ disabled: true }${source.slice(me)}`;
    }
    const at = source[ms + 1] === ' ' ? ms + 2 : ms + 1;
    return `${source.slice(0, at)}disabled: true, ${source.slice(at)}`;
  }
  return insertDisabledChild(source, parentMap, key, targetMap);
}

function removeDisabledEntry(
  source: string,
  targetMap: YAMLMap<unknown, unknown>,
  existing: YamlPair | undefined,
): string {
  if (!existing) return source;
  const [ks, ke] = nodeRange(existing.key);
  const valueEnd = existing.value ? nodeRange(existing.value)[1] : ke;
  if (targetMap.flow) {
    const [ms, me] = nodeRange(targetMap);
    if (targetMap.items.length === 1) {
      return `${source.slice(0, ms)}{}${source.slice(me)}`;
    }
    let start = ks;
    let end = valueEnd;
    const fwd = source.slice(end).match(/^\s*,\s*/);
    const bwd = source.slice(0, start).match(/,\s*$/);
    if (fwd) end += fwd[0].length;
    else if (bwd) start -= bwd[0].length;
    return source.slice(0, start) + source.slice(end);
  }
  const lineStart = source.lastIndexOf('\n', ks - 1) + 1;
  const nl = source.indexOf('\n', valueEnd);
  const removeEnd = nl === -1 ? source.length : nl + 1;
  return source.slice(0, lineStart) + source.slice(removeEnd);
}

function toggleDisabledEntry(
  source: string,
  parentMap: YAMLMap<unknown, unknown>,
  key: string,
  targetMap: YAMLMap<unknown, unknown>,
  disabled: boolean,
): string {
  const existing = findMapPair(targetMap, 'disabled');
  return disabled
    ? enableDisabledEntry(source, parentMap, key, targetMap, existing)
    : removeDisabledEntry(source, targetMap, existing);
}

function rewriteModelsSequence(
  doc: Document.Parsed,
  modelsPath: string[],
  sequence: YAMLSeq<unknown>,
  providerId: string,
  modelId: string,
  disabled: boolean,
): string | null {
  if (!disabled) {
    const hits = sequence.items.filter((item) => isScalar(item) && item.value === modelId).length;
    if (hits !== 1) {
      throw new ConfigError(`model "${modelId}" does not exist uniquely under provider "${providerId}"`);
    }
    return null;
  }
  if (sequence.items.some(isAlias)) {
    throw new ConfigError(`models for provider "${providerId}" contains an alias; refusing an ambiguous target`);
  }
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
  return doc.toString({ lineWidth: 0 });
}

function updateModelDisabledInSource(
  source: string,
  doc: Document.Parsed,
  providerId: string,
  modelId: string,
  disabled: boolean,
): string | null {
  const modelsPath = ['providers', providerId, 'models'];
  const models = doc.getIn(modelsPath, true);
  if (models === undefined) {
    throw new ConfigError(`model "${modelId}" does not exist under provider "${providerId}"`);
  }
  if (isAlias(models)) {
    throw new ConfigError(`models for provider "${providerId}" is an alias; refusing an ambiguous target`);
  }
  if (isSeq(models)) {
    return rewriteModelsSequence(doc, modelsPath, models, providerId, modelId, disabled);
  }
  if (!isMap(models)) throw new ConfigError(`provider "${providerId}" has no model mapping`);
  const model = doc.getIn([...modelsPath, modelId], true);
  if (model === undefined) {
    throw new ConfigError(`model "${modelId}" does not exist under provider "${providerId}"`);
  }
  if (isAlias(model)) {
    throw new ConfigError(`model "${providerId}/${modelId}" is an alias; refusing an ambiguous target`);
  }
  if (isMap(model)) return toggleDisabledEntry(source, models, modelId, model, disabled);
  if (isScalar(model) && model.value === null) {
    if (!disabled) return null;
    const [start, end] = nodeRange(model);
    if (models.flow) return source.slice(0, start) + '{ disabled: true }' + source.slice(end);
    const updated = start === end ? source : source.slice(0, start).trimEnd() + source.slice(end);
    return insertDisabledChild(updated, models, modelId);
  }
  throw new ConfigError(`model "${providerId}/${modelId}" is not a mapping; refusing to write`);
}

function parseEditableConfig(file: string, fs: FsPort): { source: string; doc: Document.Parsed } {
  let source: string;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new ConfigError(`Cannot read ${file}: ${(e as Error).message}`);
  }
  return { source, doc: validateEditableYaml(file, source) };
}

function validateEditableYaml(file: string, source: string): Document.Parsed {
  const doc = parseDocument(source, { uniqueKeys: true });
  if (doc.errors.length > 0) {
    const messages = doc.errors.map((e) => e.message).join('; ');
    throw new ConfigError(`${file} is not valid unambiguous YAML; refusing to write: ${messages}`);
  }
  return doc;
}

export function updateProviderDisabled(
  providerId: string,
  modelId: string | undefined,
  disabled: boolean,
  { fs = defaultFs, clock = defaultClock, proc, configHome: home }: DiscoveryPorts = {},
): string {
  const file = globalConfigPath(home);
  return withFileLock(
    file,
    fs,
    clock,
    () => {
      const { source, doc } = parseEditableConfig(file, fs);
      const providers = doc.get('providers', true);
      if (isAlias(providers)) throw new ConfigError('providers mapping is an alias; refusing an ambiguous target');
      if (!isMap(providers)) throw new ConfigError(`${file} has no providers mapping`);

      const provider = doc.getIn(['providers', providerId], true);
      if (provider === undefined) throw new ConfigError(`provider "${providerId}" does not exist in ${file}`);
      if (isAlias(provider))
        throw new ConfigError(`provider "${providerId}" is an alias; refusing an ambiguous target`);
      if (!isMap(provider)) throw new ConfigError(`provider "${providerId}" is not a mapping; refusing to write`);

      const edited =
        modelId === undefined
          ? toggleDisabledEntry(source, providers, providerId, provider, disabled)
          : updateModelDisabledInSource(source, doc, providerId, modelId, disabled);
      if (edited === null || edited === source) return file;
      validateEditableYaml(file, edited);
      writeAtomic(file, edited, fs, clock, fs.statSync(file).mode);
      return file;
    },
    proc,
  );
}

export function parseDuration(s: string): number {
  if (typeof s !== 'string' || s.trim() === '') {
    throw new ConfigError(`Invalid duration: ${JSON.stringify(s)}`);
  }
  const t = s.trim();
  if (/^\d+$/.test(t)) return Number(t);
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(t);
  if (!m) {
    throw new ConfigError(`Invalid duration "${s}": expected e.g. "500ms", "90s", "10m", "2h" or plain integer (ms)`);
  }
  const n = parseFloat(m[1]!);
  switch (m[2]) {
    case 'ms':
      return Math.round(n);
    case 's':
      return Math.round(n * 1_000);
    case 'm':
      return Math.round(n * 60_000);
    case 'h':
      return Math.round(n * 3_600_000);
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
    kb: 1024,
    kib: 1024,
    mb: 1024 ** 2,
    mib: 1024 ** 2,
    gb: 1024 ** 3,
    gib: 1024 ** 3,
    tb: 1024 ** 4,
    tib: 1024 ** 4,
  };
  return Math.round(n * mult[unit]!);
}

const bytesSchema = z.union([z.string(), z.number()]).transform((v, ctx) => {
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

const durationSchema = z.union([z.string(), z.number()]).transform((v, ctx) => {
  let ms: number;
  if (typeof v === 'number') ms = v;
  else {
    try {
      ms = parseDuration(v);
    } catch (e) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
      return z.NEVER;
    }
  }
  if (!Number.isInteger(ms) || ms <= 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `duration must be a positive integer of milliseconds, got ${ms}`,
    });
    return z.NEVER;
  }
  return ms;
});

export const BudgetSpecSchema = z.object({ wallClockMs: z.number().int().positive() }).strict();
const PartialBudgetSpecSchema = z.object({ wallClockMs: z.number().int().positive().optional() }).strict();

const budgetInputSchema = z.union([z.object({ wallClock: durationSchema }).strict(), BudgetSpecSchema]);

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

function normalisePartialBudget(raw: z.infer<typeof partialBudgetInputSchema>): Partial<BudgetSpec> {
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

export const ProviderProtocolSchema = z.enum(['anthropic', 'openai', 'opencode', 'none']);
export const ProviderAuthSchema = z.enum(['api-key', 'subscription', 'none']);
const RuntimeAuthSchema = z.union([ProviderAuthSchema, z.array(ProviderAuthSchema).min(1)]);

export const RuntimeModeSchema = z.enum(['command', 'direct-api']);
export const RuntimeArgSchema = z.union([z.string(), z.array(z.string())]);
export const RuntimePromptSchema = z.object({ mode: z.enum(['stdin', 'argv-last', 'file']) }).strict();
export const RuntimeOutputSchema = z
  .object({
    parser: z.string(),
    itemsPath: z.string().optional(),
    idPath: z.string().optional(),
  })
  .strict();
export const RuntimeRequestSchema = z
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

export const RuntimeDescriptorSchema = z
  .object({
    mode: RuntimeModeSchema.optional(),
    command: z.string().optional(),
    protocol: ProviderProtocolSchema.optional(),
    auth: RuntimeAuthSchema.optional(),
    prompt: RuntimePromptSchema.optional(),
    args: z.array(RuntimeArgSchema).optional(),
    session: z
      .object({
        preassign: z.enum(['uuid', 'none']),
        resumeArgs: z.array(RuntimeArgSchema),
        notFoundPattern: z
          .string()
          .refine((pattern) => {
            try {
              new RegExp(pattern);
              return true;
            } catch {
              return false;
            }
          }, 'must be a valid regular expression')
          .optional(),
      })
      .strict()
      .nullable()
      .optional(),
    env: z.record(z.string()).optional(),
    request: RuntimeRequestSchema.optional(),
    output: RuntimeOutputSchema.optional(),
    equipment: z.record(z.unknown()).optional(),
    parser: z.string().optional(),
    effortLevels: RuntimeEffortLevelsSchema.optional(),
    authEnv: z.array(z.string()).optional(),
  })
  .strict()
  .transform(normalizeRuntimeDescriptorOutput);

function normalizeRuntimeDescriptorOutput<
  T extends {
    output?: z.infer<typeof RuntimeOutputSchema>;
    request?: z.infer<typeof RuntimeRequestSchema>;
    parser?: string;
  },
>(v: T): T {
  const output = v.output ?? v.request?.output;
  const parser = v.parser ?? output?.parser;
  return {
    ...v,
    ...(output !== undefined ? { output } : {}),
    ...(parser !== undefined ? { parser } : {}),
  };
}

const RuntimeDescriptorsFileSchema = z
  .object({
    runtimes: z.record(RuntimeDescriptorSchema).optional(),
  })
  .strict();

export const ModelCatalogDescriptorSchema = z
  .object({
    mode: RuntimeModeSchema.optional(),
    command: z.string().optional(),
    args: z.array(RuntimeArgSchema).optional(),
    method: z.string().optional(),
    path: z.string().optional(),
    output: RuntimeOutputSchema.optional(),
  })
  .passthrough();

export const WorkerCardSchema = z
  .object({
    goodFor: z.array(z.string()).optional(),
    avoidFor: z.array(z.string()).optional(),
    notes: z.string().optional(),
  })
  .strict();

const ReasoningEffortSpecSchema = z
  .union([
    z.string(),
    z
      .object({
        levels: z.array(z.string()).min(1),
        default: z.string().optional(),
      })
      .strict(),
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

const ModelEntrySchema = z.preprocess((v) => (v == null ? {} : v), ModelConfigSchema);
const ModelsInputSchema = z.union([z.array(z.string()), z.record(ModelEntrySchema)]);

export const NormalizedModelConfigSchema = z
  .object({
    disabled: z.literal(true).optional(),
    card: WorkerCardSchema.optional(),
    budget: PartialBudgetSpecSchema.optional(),
    fallback: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
    limits: z.object({ concurrent: z.number().int().positive().optional() }).strict().optional(),
    tools: z.array(z.string()).optional(),
    reasoningEffort: ReasoningEffortSpecSchema.optional(),
    contextWindow: z.number().int().positive().optional(),
    price: z.object({ inPerMtok: z.number().optional(), outPerMtok: z.number().optional() }).strict().optional(),
  })
  .strict();

export const NormalizedProviderConfigSchema = z
  .object({
    kind: z.enum(['anthropic', 'anthropic-compatible', 'openai-compatible', 'codex-cli', 'opencode']),
    disabled: z.literal(true).optional(),
    protocol: ProviderProtocolSchema.optional(),
    auth: ProviderAuthSchema.optional(),
    baseUrl: z.string().optional(),
    apiKey: z.string().optional(),
    apiKeyEnv: z.string().optional(),
    defaultRuntime: z.string().optional(),
    models: z.record(NormalizedModelConfigSchema).optional(),
    modelCatalog: ModelCatalogDescriptorSchema.optional(),
    maxConcurrent: z.number().int().nonnegative().optional(),
    concurrencyGroup: z.string().optional(),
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
  maxConcurrent: z.number().int().nonnegative().optional(),
  concurrencyGroup: z.string().optional(),
  notes: z.string().optional(),
};

const RawProviderConfigSchema = z
  .object({
    kind: z.enum(['anthropic', 'anthropic-compatible', 'openai-compatible', 'codex-cli', 'opencode']),
    ...RawProviderCommonShape,
  })
  .strict();

const NewProviderConfigSchema = z.object(RawProviderCommonShape).strict();

const AnyProviderConfigSchema = z.union([RawProviderConfigSchema, NewProviderConfigSchema]);

export const EquipmentSchema = z
  .object({
    profile: z.enum(['inherit', 'clean']).optional(),
    skills: z.array(z.string()).optional(),
    mcp: z.array(z.string()).optional(),
    tools: z.array(z.string()).optional(),
  })
  .strict();

const RuntimeIdSchema = z.custom<RuntimeId>((v) => typeof v === 'string');

export const NormalizedWorkerConfigSchema = z
  .object({
    provider: z.string(),
    model: z.string().optional(),
    reasoningEffort: z.string().optional(),
    reasoningEffortLevels: z.array(z.string()).optional(),
    runtime: RuntimeIdSchema,
    budget: PartialBudgetSpecSchema.optional(),
    fallback: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
    limits: z.object({ concurrent: z.number().int().positive().optional() }).strict().optional(),
    tools: z.array(z.string()).optional(),
    card: WorkerCardSchema.optional(),
    contextWindow: z.number().int().positive().optional(),
    price: z.object({ inPerMtok: z.number().optional(), outPerMtok: z.number().optional() }).strict().optional(),
    extraArgs: z.array(z.string()).optional(),
    equip: EquipmentSchema.optional(),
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

export const NormalizedTierConfigSchema = z
  .object({
    chain: z.array(z.string()).min(1),
    fallback: z.enum(['auto', 'report']),
    tools: z.array(z.string()).optional(),
    budget: PartialBudgetSpecSchema.optional(),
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

export const VerifyCommandSchema = z
  .object({
    command: z.string(),
    win: z.string().optional(),
    posix: z.string().optional(),
  })
  .strict();

export const VerifySpecSchema = z
  .object({
    build: z.union([z.string(), VerifyCommandSchema]).optional(),
    test: z.union([z.string(), VerifyCommandSchema]).optional(),
    lint: z.union([z.string(), VerifyCommandSchema]).optional(),
    timeoutMs: z.number().int().positive().optional(),
    shell: z.string().optional(),
  })
  .strict();

export const RestrictSchema = z
  .object({
    workers: z.array(z.string()).optional(),
    tiers: z.array(z.string()).optional(),
  })
  .strict();

export const NormalizedDelegatorConfigSchema = z
  .object({
    version: z.literal(1),
    defaults: z
      .object({
        policy: z.enum(['auto', 'review', 'plan-first']),
        model: z.string().optional(),
        tools: z.array(z.string()).optional(),
        budget: BudgetSpecSchema,
        checkpointSeconds: z.number().int().positive(),
        stallSeconds: z.number().int().positive(),
        silenceKillSeconds: z.number().int().positive(),
        keepRuns: z.number().int().nonnegative(),
        worktreeRetention: z.enum(['keep-unfinished', 'on-finish', 'keep']).default('keep-unfinished'),
        deps: z
          .object({
            mode: z.enum(['copy', 'none']),
            copyConcurrency: z.number().int().min(1).max(64),
          })
          .strict(),
        continue: z
          .object({
            keepWorktreeMs: z.number().int().nonnegative(),
            cacheTtlWarnMs: z.number().int().positive(),
          })
          .strict(),
        worktrees: z
          .object({
            maxBytes: z.number().int().nonnegative().nullable(),
            gcIntervalMs: z.number().int().nonnegative(),
            abandonedUnfinishedMs: z.number().int().positive(),
            autoGc: z.boolean(),
          })
          .strict(),
        queueTimeoutSeconds: z.number().int().positive(),
        queuePollSeconds: z.number().int().positive(),
        autoApply: z.object({ maxFiles: z.number().int().positive(), maxLines: z.number().int().positive() }).strict(),
        retries: z
          .object({ rateLimit: z.number().int().nonnegative(), server: z.number().int().nonnegative() })
          .strict(),
        breaker: z
          .object({ failures: z.number().int().positive(), cooldownMs: z.number().int().nonnegative() })
          .strict(),
        keyCooldownMs: z.number().int().nonnegative(),
      })
      .strict(),
    privacy: z
      .object({
        sensitivePaths: z.array(z.string()),
      })
      .strict(),
    providers: z.record(NormalizedProviderConfigSchema),
    workers: z.record(NormalizedWorkerConfigSchema),
    tiers: z.record(NormalizedTierConfigSchema),
    runtimes: z.record(RuntimeDescriptorSchema).optional(),
    verify: VerifySpecSchema.optional(),
    restrict: RestrictSchema.optional(),
    warnings: z.array(z.string()).optional(),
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
    deps: z
      .object({
        mode: z.enum(['copy', 'none']).optional(),
        copyConcurrency: z.number().int().min(1).max(64).optional(),
      })
      .strict()
      .optional(),
    continue: z
      .object({
        keepWorktree: z.union([z.literal(0), durationSchema]).optional(),
        cacheTtlWarn: durationSchema.optional(),
      })
      .strict()
      .optional(),
    worktrees: z
      .object({
        maxBytes: z.union([z.null(), bytesSchema]).optional(),
        gcInterval: z.union([z.literal(0), durationSchema]).optional(),
        abandonedUnfinished: durationSchema.optional(),
        autoGc: z.boolean().optional(),
      })
      .strict()
      .optional(),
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

const RawGlobalYamlSchema = z.object({
  version: z.literal(1).optional(),
  defaults: RawDefaultsSchema.optional(),
  privacy: RawPrivacySchema.optional(),
  runtimes: z.record(RuntimeDescriptorSchema).optional(),
  providers: z.record(AnyProviderConfigSchema).optional(),
  workers: z.record(WorkerConfigSchema).optional(),
  tiers: z.record(TierConfigSchema).optional(),
  verify: VerifySpecSchema.optional(),
  restrict: RestrictSchema.optional(),
});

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

type WarningOptions = Pick<DiscoveryPorts, 'warn'>;

function knownConfigInput(
  schemas: z.ZodTypeAny[],
  raw: unknown,
  context: string,
  warn: (message: string) => void,
  at: string[] = [],
): unknown {
  const choices = schemas.flatMap(inputSchemas);
  if (Array.isArray(raw)) {
    const elements = choices
      .filter((s): s is z.ZodArray<z.ZodTypeAny> => s instanceof z.ZodArray)
      .map((s) => s.element);
    return elements.length
      ? raw.map((value, i) => knownConfigInput(elements, value, context, warn, [...at, String(i)]))
      : raw;
  }
  if (raw === null || typeof raw !== 'object') return raw;
  if (choices.some((s) => s instanceof z.ZodUnknown || s instanceof z.ZodAny)) return raw;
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
    const fieldSchemas = [...(fields.get(key) ?? []), ...records.map((s) => s.valueSchema)];
    if (fieldSchemas.length) {
      entries.push([key, knownConfigInput(fieldSchemas, value, context, warn, [...at, key])]);
    } else {
      warn(
        `warning: ${context}: unknown key ${JSON.stringify([...at, key].join('.'))} ignored; ` +
          'possibly a typo or a config from another version of dlg',
      );
    }
  }
  return Object.fromEntries(entries);
}

function parseUserConfig<Schema extends z.ZodTypeAny>(
  schema: Schema,
  raw: unknown,
  context: string,
  options: WarningOptions = {},
): z.output<Schema> {
  const parsed = schema.safeParse(knownConfigInput([schema], raw, context, options.warn ?? console.error));
  if (!parsed.success) throw zodError(parsed.error, context);
  return parsed.data;
}

function parseYamlFile(filePath: string, label: string, fs: FsPort = defaultFs): unknown {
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

let packagedRuntimes: { raw: string; descriptors: Record<string, RuntimeDescriptor> } | undefined;

export function loadPackagedRuntimes(fs: FsPort = defaultFs): Record<string, RuntimeDescriptor> {
  const url = new URL('../runtimes.default.yaml', import.meta.url);
  let raw: string;
  try {
    raw = fs.readFileSync(url, 'utf8');
  } catch {
    throw new ConfigError('runtimes.default.yaml not found next to the package — reinstall');
  }
  if (packagedRuntimes?.raw === raw) return structuredClone(packagedRuntimes.descriptors);
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (e) {
    throw new ConfigError(`Failed to parse packaged runtimes.default.yaml: ${(e as Error).message}`);
  }
  const descriptors = normalizeRuntimeDescriptors(parsed, 'packaged runtimes.default.yaml');
  packagedRuntimes = { raw, descriptors };
  return structuredClone(descriptors);
}

export function loadUserRuntimes(ports: DiscoveryPorts = {}): Record<string, RuntimeDescriptor> {
  const fs = ports.fs ?? defaultFs;
  const p = runtimesConfigPath(ports.configHome);
  if (!fs.existsSync(p)) return {};
  const parsed = parseYamlFile(p, 'user runtimes config', fs);
  const context = `User runtimes config (${p})`;
  return normalizeRuntimeDescriptors(
    knownConfigInput([RuntimeDescriptorsFileSchema], parsed ?? {}, context, ports.warn ?? console.error),
    context,
  );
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

export function loadSecretPools({ fs = defaultFs, configHome: home }: DiscoveryPorts = {}): SecretPools {
  const p = secretsPath(home);
  if (!fs.existsSync(p)) return {};
  try {
    const parsed = parseYaml(fs.readFileSync(p, 'utf8')) as unknown;
    if (parsed === null || typeof parsed !== 'object') return {};
    return poolsFromParsed(parsed as Record<string, unknown>);
  } catch {
    return {};
  }
}

function loadSecretPoolsStrict(fs: FsPort, p: string): SecretPools {
  let raw: string;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (e) {
    if (isFsErrorCode(e, 'ENOENT')) return {};
    throw new ConfigError(`cannot read ${p} — refusing to overwrite it and risk losing existing keys`);
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    throw new ConfigError(`${p} is present but not valid YAML — refusing to overwrite and lose existing keys`);
  }
  if (parsed === null) return {};
  const map = z.record(z.union([z.string(), z.array(z.string())])).safeParse(parsed);
  if (!map.success) {
    throw new ConfigError(`${p} does not contain a provider→key map — refusing to overwrite it`);
  }
  return poolsFromParsed(map.data);
}

export function loadSecrets(ports: DiscoveryPorts = {}): SecretsMap {
  const pools = loadSecretPools(ports);
  const out: SecretsMap = {};
  for (const [k, v] of Object.entries(pools)) {
    if (v[0] !== undefined) out[k] = v[0];
  }
  return out;
}

export function saveSecret(
  providerId: string,
  key: string,
  {
    append = false,
    fs = defaultFs,
    clock = defaultClock,
    proc,
    configHome: home = configHome(),
  }: DiscoveryPorts & { append?: boolean } = {},
): void {
  const k = key.trim();
  if (!k) {
    throw new ConfigError(`refusing to store an empty key for "${providerId}" — that would wipe the existing key pool`);
  }
  fs.mkdirSync(home, { recursive: true });
  const file = secretsPath(home);
  withFileLock(
    file,
    fs,
    clock,
    () => {
      const pools = loadSecretPoolsStrict(fs, file);
      const existing = pools[providerId] ?? [];
      pools[providerId] = append ? (existing.includes(k) ? existing : [...existing, k]) : [k];
      const body =
        '# delegator secrets - API key pools by provider id. Only the delegator core\n' +
        '# reads this file; agents and LLMs must NEVER read it.\n' +
        '# Managed by: dlg key set <provider> (replace) / dlg key add <provider> (pool)\n' +
        Object.entries(pools)
          .map(([pid, keys]) =>
            keys.length === 1 ? `${pid}: ${JSON.stringify(keys[0])}` : `${pid}: ${JSON.stringify(keys)}`,
          )
          .join('\n') +
        '\n';
      writeAtomic(file, body, fs, clock, 0o600);
    },
    proc,
  );
}

export function nextPoolKey(providerId: string, pool: string[], ports: DiscoveryPorts = {}): string {
  if (pool.length === 1) return pool[0]!;
  return mutateState(
    (state) => {
      const now = (ports.clock ?? defaultClock).now();
      const parked = activeParkedHashes(state, providerId, now);
      const cursor = state.keyCursor ?? {};
      let idx = cursor[providerId] ?? -1;

      let chosen = -1;
      for (let step = 0; step < pool.length; step++) {
        idx = (idx + 1) % pool.length;
        if (!parked.has(hashKey(pool[idx]!))) {
          chosen = idx;
          break;
        }
      }

      if (chosen === -1) {
        const entries = state.keyCooldown?.[providerId] ?? [];
        let bestUntil = Infinity;
        for (let i = 0; i < pool.length; i++) {
          const e = entries.find((x) => x.hash === hashKey(pool[i]!));
          const until = e ? e.until : 0;
          if (until < bestUntil) {
            bestUntil = until;
            chosen = i;
          }
        }
        if (chosen === -1) chosen = (idx + 1) % pool.length;
      }

      cursor[providerId] = chosen;
      state.keyCursor = cursor;
      return pool[chosen]!;
    },
    ports.fs,
    ports.clock,
    ports.proc,
    ports.configHome,
  );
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
    case 'anthropic':
      return { protocol: 'anthropic', auth: 'subscription' };
    case 'anthropic-compatible':
      return { protocol: 'anthropic', auth: 'api-key' };
    case 'codex-cli':
      return { protocol: 'openai', auth: 'subscription' };
    case 'opencode':
      return { protocol: 'opencode', auth: 'subscription' };
    case 'openai-compatible':
      return { protocol: 'openai', auth: 'api-key' };
  }
}

function kindFromProtocolAuth(protocol?: ProviderProtocol, auth?: ProviderAuth): ProviderConfig['kind'] {
  if (protocol === 'anthropic' && auth === 'subscription') return 'anthropic';
  if (protocol === 'anthropic') return 'anthropic-compatible';
  if (protocol === 'openai' && auth === 'subscription') return 'codex-cli';
  if (protocol === 'opencode') return 'opencode';
  return 'openai-compatible';
}

function normaliseModelConfig(raw: z.infer<typeof ModelConfigSchema>): ModelConfig {
  const { budget, ...rest } = raw;
  return {
    ...rest,
    ...(budget !== undefined ? { budget: normalisePartialBudget(budget) } : {}),
  };
}

export function effortLevels(spec: ModelConfig['reasoningEffort'] | undefined): { levels: string[]; default?: string } {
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
): Record<string, ModelConfig> | undefined {
  if (raw === undefined) return undefined;
  const entries = Array.isArray(raw)
    ? raw.map((modelId) => [modelId, {} as z.infer<typeof ModelConfigSchema>] as const)
    : Object.entries(raw);
  return Object.fromEntries(
    entries.map(([m, model]) => {
      if (usingNewShape) assertNoEmptyHandleSegments(`model ${providerId}`, m);
      return [m, normaliseModelConfig(model)];
    }),
  );
}

function mergeCards(base?: WorkerConfig['card'], override?: WorkerConfig['card']): WorkerConfig['card'] | undefined {
  if (!base) return override;
  if (!override) return base;
  return { ...base, ...override };
}

function applyModelFieldDefaults(base: WorkerConfig, modelDefaults: ModelConfig): WorkerConfig {
  const w: WorkerConfig = { ...base };
  const keys = ['contextWindow', 'fallback', 'limits', 'tools', 'price'] as const;
  for (const key of keys) {
    if (modelDefaults[key] !== undefined && w[key] === undefined) {
      Object.assign(w, { [key]: modelDefaults[key] });
    }
  }
  if (modelDefaults.budget !== undefined && w.budget === undefined) {
    w.budget = normalisePartialBudget(modelDefaults.budget);
  }
  return w;
}

export function withModelDefaults(
  base: WorkerConfig,
  provider: ProviderConfig | undefined,
  ports: DiscoveryPorts = {},
): WorkerConfig {
  const modelDefaults = base.model !== undefined ? provider?.models?.[base.model] : undefined;
  if (modelDefaults === undefined) return base;
  const card = mergeCards(modelDefaults.card, base.card);
  const runtimeEffort = runtimeDescriptorFor(base.runtime, mergedRuntimeDescriptors({}, ports))?.effortLevels;
  const resolvedEffort = effectiveEffortLevels(modelDefaults.reasoningEffort, runtimeEffort);
  const withFields = applyModelFieldDefaults(base, modelDefaults);
  if (withFields.reasoningEffort === undefined && resolvedEffort.default !== undefined) {
    withFields.reasoningEffort = resolvedEffort.default;
  }
  if (withFields.reasoningEffortLevels === undefined && resolvedEffort.levels.length > 0) {
    withFields.reasoningEffortLevels = resolvedEffort.levels;
  }
  if (card !== undefined) withFields.card = card;
  return withFields;
}

const warnedRuntimeArgs = new Set<string>();

function warnArgsOverride(
  id: string,
  base: RuntimeDescriptor,
  override: RuntimeDescriptor,
  ports: DiscoveryPorts,
): void {
  if (override.args === undefined || override.session !== undefined || !base.session) return;
  if (isDeepStrictEqual(override.args, base.args)) return;
  const key = JSON.stringify([ports.configHome ?? configHome(), id, override.args]);
  if (warnedRuntimeArgs.has(key)) return;
  warnedRuntimeArgs.add(key);
  (ports.warn ?? console.error)(
    `warning: runtime "${id}" overrides args but inherits session; ` +
      'check session.resumeArgs or set session: null to disable continue',
  );
}

function mergeRuntimeLayer(
  merged: Record<string, RuntimeDescriptor>,
  layer: Record<string, RuntimeDescriptor>,
  ports: DiscoveryPorts,
): void {
  for (const [id, override] of Object.entries(layer)) {
    const base = merged[id];
    if (!base) {
      merged[id] = override;
      continue;
    }
    warnArgsOverride(id, base, override, ports);
    const env = { ...(base.env ?? {}), ...(override.env ?? {}) };
    const authEnv = override.authEnv ?? base.authEnv;
    merged[id] = {
      ...base,
      ...override,
      ...(Object.keys(env).length ? { env } : {}),
      ...(authEnv !== undefined ? { authEnv } : {}),
    };
  }
}

export function mergedRuntimeDescriptors(
  cfg: Pick<DelegatorConfig, 'runtimes'>,
  ports: DiscoveryPorts = {},
): Record<string, RuntimeDescriptor> {
  const merged: Record<string, RuntimeDescriptor> = { ...loadPackagedRuntimes(ports.fs) };
  mergeRuntimeLayer(merged, loadUserRuntimes(ports), ports);
  mergeRuntimeLayer(
    merged,
    normalizeRuntimeDescriptors({ runtimes: cfg.runtimes ?? {} }, 'configured runtime descriptors'),
    ports,
  );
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
  return Array.isArray(declaredAuth) ? declaredAuth.includes(provider.auth) : declaredAuth === provider.auth;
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
    throw new ConfigError(`Provider "${providerId}" matches multiple runtimes for protocol/auth; set defaultRuntime`);
  }
  throw new ConfigError(
    `Provider "${providerId}" has no runtime compatible with protocol/auth ${provider.protocol}/${provider.auth}`,
  );
}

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
  ports: DiscoveryPorts = {},
): RuntimeId | undefined {
  if (provider.defaultRuntime !== undefined) return normalizeRuntimeId(provider.defaultRuntime);
  if (cfg.runtimes !== undefined) {
    const preferred = new Set(Object.keys(cfg.runtimes).map(normalizeRuntimeId));
    return inferRuntimeForProvider(providerId, provider, mergedRuntimeDescriptors(cfg, ports), preferred);
  }
  return RUNTIME_BY_KIND[provider.kind];
}

function declaredRuntimeIds(cfg: DelegatorConfig, ports: DiscoveryPorts): Set<string> {
  const ids = new Set<string>(Object.keys(mergedRuntimeDescriptors(cfg, ports)).map(normalizeRuntimeId));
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
  ports: DiscoveryPorts = {},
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
  const runtimes = declaredRuntimeIds(cfg, ports);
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

function tierChainEntryResolves(id: string, cfg: DelegatorConfig, ports: DiscoveryPorts): boolean {
  if (cfg.workers[id] !== undefined) return true;
  let parsed: ReturnType<typeof parseHandle>;
  try {
    parsed = parseHandle(id, cfg, ports);
  } catch {
    return false;
  }
  if ('profileAlias' in parsed) return false;
  const provider = cfg.providers[parsed.provider];
  if (provider === undefined || parsed.model.trim() === '') return false;
  try {
    const runtime = normalizeRuntimeId(
      parsed.runtime ?? inferRuntimeForProviderConfig(parsed.provider, provider, cfg, ports) ?? '',
    );
    return runtime !== '';
  } catch {
    return false;
  }
}

function tierChainWarnings(cfg: DelegatorConfig, ports: DiscoveryPorts): string[] {
  const warnings: string[] = [];
  for (const [tierId, tier] of Object.entries(cfg.tiers)) {
    for (const entry of tier.chain) {
      if (!tierChainEntryResolves(entry, cfg, ports)) {
        warnings.push(
          `tier-chain: tiers.${tierId}.chain entry "${entry}" is not a declared worker id ` +
            'or resolvable [runtime/]provider/model handle',
        );
      }
    }
  }
  return warnings;
}

type RawDefaults = z.infer<typeof RawDefaultsSchema>;
type RawProvider = z.infer<typeof AnyProviderConfigSchema>;
type RawWorker = z.infer<typeof WorkerConfigSchema>;
type RawTier = z.infer<typeof TierConfigSchema>;

function loadProjectConfig(cwd: string, options: DiscoveryPorts): z.infer<typeof RawProjectYamlSchema> | undefined {
  const fs = options.fs ?? defaultFs;
  const projectPath = projectConfigPath(cwd);
  if (!fs.existsSync(projectPath)) return undefined;
  let projectText: string;
  try {
    projectText = fs.readFileSync(projectPath, 'utf8');
  } catch (e) {
    throw new ConfigError(`Cannot read project config: ${(e as Error).message}`);
  }
  if (/\bapiKey\s*:/.test(projectText)) {
    throw new ConfigError('secrets are not allowed in project config (.delegator.yaml)');
  }
  const projectRaw = parseYaml(projectText) as unknown;
  return parseUserConfig(RawProjectYamlSchema, projectRaw, `Project config (${projectPath})`, options);
}

function mergeBudgetDefaults(gDef: RawDefaults, pDef: RawDefaults): BudgetSpec {
  const gBudget = gDef.budget ? normaliseBudget(gDef.budget) : undefined;
  const pBudget = pDef.budget ? normaliseBudget(pDef.budget) : undefined;
  return { wallClockMs: pBudget?.wallClockMs ?? gBudget?.wallClockMs ?? 900_000 };
}

function mergeDepsDefaults(gDef: RawDefaults, pDef: RawDefaults): DelegatorConfig['defaults']['deps'] {
  return {
    mode: pDef.deps?.mode ?? gDef.deps?.mode ?? 'copy',
    copyConcurrency: pDef.deps?.copyConcurrency ?? gDef.deps?.copyConcurrency ?? 16,
  };
}

function mergeContinueDefaults(gDef: RawDefaults, pDef: RawDefaults): DelegatorConfig['defaults']['continue'] {
  return {
    keepWorktreeMs: pDef.continue?.keepWorktree ?? gDef.continue?.keepWorktree ?? parseDuration('1h'),
    cacheTtlWarnMs: pDef.continue?.cacheTtlWarn ?? gDef.continue?.cacheTtlWarn ?? parseDuration('5m'),
  };
}

function mergeWorktreeDefaults(gDef: RawDefaults, pDef: RawDefaults): DelegatorConfig['defaults']['worktrees'] {
  const pWt = pDef.worktrees ?? {};
  const gWt = gDef.worktrees ?? {};
  const maxBytes =
    pWt.maxBytes !== undefined ? pWt.maxBytes : gWt.maxBytes !== undefined ? gWt.maxBytes : 20 * 1024 ** 3;
  return {
    maxBytes,
    gcIntervalMs: pWt.gcInterval ?? gWt.gcInterval ?? parseDuration('1h'),
    abandonedUnfinishedMs: pWt.abandonedUnfinished ?? gWt.abandonedUnfinished ?? parseDuration('72h'),
    autoGc: pWt.autoGc ?? gWt.autoGc ?? true,
  };
}

function mergeQueueAndAutoApplyDefaults(
  gDef: RawDefaults,
  pDef: RawDefaults,
): Pick<DelegatorConfig['defaults'], 'queueTimeoutSeconds' | 'queuePollSeconds' | 'autoApply'> {
  const gAutoApply = gDef.autoApply ?? {};
  const pAutoApply = pDef.autoApply ?? {};
  return {
    queueTimeoutSeconds: pDef.queueTimeoutSeconds ?? gDef.queueTimeoutSeconds ?? 1800,
    queuePollSeconds: pDef.queuePollSeconds ?? gDef.queuePollSeconds ?? 3,
    autoApply: {
      maxFiles: pAutoApply.maxFiles ?? gAutoApply.maxFiles ?? 10,
      maxLines: pAutoApply.maxLines ?? gAutoApply.maxLines ?? 400,
    },
  };
}

function mergeResilienceDefaults(
  gDef: RawDefaults,
  pDef: RawDefaults,
): Pick<DelegatorConfig['defaults'], 'retries' | 'breaker' | 'keyCooldownMs'> {
  const pRetries = pDef.retries ?? {};
  const gRetries = gDef.retries ?? {};
  const pBreaker = pDef.breaker ?? {};
  const gBreaker = gDef.breaker ?? {};
  return {
    retries: {
      rateLimit: pRetries.rateLimit ?? gRetries.rateLimit ?? 3,
      server: pRetries.server ?? gRetries.server ?? 2,
    },
    breaker: {
      failures: pBreaker.failures ?? gBreaker.failures ?? 3,
      cooldownMs: pBreaker.cooldown ?? gBreaker.cooldown ?? 600_000,
    },
    keyCooldownMs: pDef.keyCooldown ?? gDef.keyCooldown ?? 900_000,
  };
}

function mergeTimingDefaults(
  gDef: RawDefaults,
  pDef: RawDefaults,
): Pick<
  DelegatorConfig['defaults'],
  'checkpointSeconds' | 'stallSeconds' | 'silenceKillSeconds' | 'keepRuns' | 'worktreeRetention'
> {
  return {
    checkpointSeconds: pDef.checkpointSeconds ?? gDef.checkpointSeconds ?? 90,
    stallSeconds: pDef.stallSeconds ?? gDef.stallSeconds ?? 120,
    silenceKillSeconds: pDef.silenceKillSeconds ?? gDef.silenceKillSeconds ?? 300,
    keepRuns: pDef.keepRuns ?? gDef.keepRuns ?? 0,
    worktreeRetention: pDef.worktreeRetention ?? gDef.worktreeRetention ?? 'keep-unfinished',
  };
}

function mergeDefaults(gDef: RawDefaults, pDef: RawDefaults): DelegatorConfig['defaults'] {
  const model = pDef.model ?? gDef.model;
  const tools = pDef.tools ?? gDef.tools;
  return {
    policy: pDef.policy ?? gDef.policy ?? 'review',
    ...(model ? { model } : {}),
    ...(tools ? { tools } : {}),
    budget: mergeBudgetDefaults(gDef, pDef),
    ...mergeTimingDefaults(gDef, pDef),
    deps: mergeDepsDefaults(gDef, pDef),
    continue: mergeContinueDefaults(gDef, pDef),
    worktrees: mergeWorktreeDefaults(gDef, pDef),
    ...mergeQueueAndAutoApplyDefaults(gDef, pDef),
    ...mergeResilienceDefaults(gDef, pDef),
  };
}

function warnInlineProviderKey(providerId: string, raw: RawProvider, ports: DiscoveryPorts): void {
  const inlineKey = raw.apiKey?.trim();
  const misplacedKey = raw.apiKeyEnv?.trim();
  if (inlineKey || (misplacedKey && !ENV_NAME_RE.test(misplacedKey))) {
    const message =
      `delegator: legacy inline key for provider "${providerId}"; ` +
      `run "dlg key set ${providerId}" with the key on stdin, then remove the inline key from providers.yaml`;
    if (ports.warn) ports.warn(message);
    else process.stderr.write(message + '\n');
  }
}

function buildProviderBase(raw: RawProvider): Omit<ProviderConfig, 'kind' | 'models'> {
  const { keyEnv, apiKeyEnv, defaultRuntime, ...rest } = raw;
  const normalizedApiKeyEnv = keyEnv ?? apiKeyEnv;
  const base: Record<string, unknown> = { ...rest };
  delete base.models;
  if (defaultRuntime !== undefined) base.defaultRuntime = normalizeRuntimeId(defaultRuntime);
  if (normalizedApiKeyEnv !== undefined) base.apiKeyEnv = normalizedApiKeyEnv;
  return base as Omit<ProviderConfig, 'kind' | 'models'>;
}

function normalizeLegacyProvider(
  providerId: string,
  raw: z.infer<typeof RawProviderConfigSchema>,
  usingNewShape: boolean,
): ProviderConfig {
  const pa = protocolAuthFromKind(raw.kind);
  const models = normaliseModels(providerId, raw.models, usingNewShape);
  const base = buildProviderBase(raw);
  return {
    ...base,
    kind: raw.kind,
    protocol: base.protocol ?? pa.protocol,
    auth: base.auth ?? pa.auth,
    ...(models !== undefined ? { models } : {}),
  };
}

function normalizeProtocolProvider(providerId: string, raw: z.infer<typeof NewProviderConfigSchema>): ProviderConfig {
  const models = normaliseModels(providerId, raw.models, true);
  const base = buildProviderBase(raw);
  return {
    ...base,
    kind: kindFromProtocolAuth(raw.protocol, raw.auth),
    ...(models !== undefined ? { models } : {}),
  };
}

function normalizeRuntimesAndProviders(
  rawRuntimes: Record<string, RuntimeDescriptor> | undefined,
  rawProviders: Record<string, RawProvider>,
  rawWorkers: Record<string, RawWorker> | undefined,
  usingNewShape: boolean,
  ports: DiscoveryPorts,
): {
  runtimes: Record<string, RuntimeDescriptor>;
  providers: Record<string, ProviderConfig>;
  descriptors: Record<string, RuntimeDescriptor>;
  preferredIds: Set<string>;
} {
  const runtimes: Record<string, RuntimeDescriptor> = {};
  for (const [runtimeId, runtime] of Object.entries(rawRuntimes ?? {})) {
    if (usingNewShape) assertConfigId('runtime', runtimeId);
    runtimes[normalizeRuntimeId(runtimeId)] = runtime;
  }
  if (usingNewShape) {
    for (const providerId of Object.keys(rawProviders)) assertConfigId('provider', providerId);
    for (const profileId of Object.keys(rawWorkers ?? {})) assertConfigId('profile', profileId);
  }
  const providers: Record<string, ProviderConfig> = {};
  for (const [providerId, raw] of Object.entries(rawProviders)) {
    warnInlineProviderKey(providerId, raw, ports);
    providers[providerId] =
      'kind' in raw
        ? normalizeLegacyProvider(providerId, raw, usingNewShape)
        : normalizeProtocolProvider(providerId, raw);
  }
  const descriptors = mergedRuntimeDescriptors({ runtimes }, ports);
  const preferredIds = new Set(Object.keys(runtimes).map(normalizeRuntimeId));
  return { runtimes, providers, descriptors, preferredIds };
}

function validateProviderRuntimes(
  providers: Record<string, ProviderConfig>,
  descriptors: Record<string, RuntimeDescriptor>,
  preferredIds: Set<string>,
): void {
  for (const [providerId, provider] of Object.entries(providers)) {
    if (provider.defaultRuntime !== undefined) {
      const runtime = runtimeDescriptorFor(provider.defaultRuntime, descriptors);
      if (runtime === undefined) {
        throw new ConfigError(`Provider "${providerId}" defaultRuntime "${provider.defaultRuntime}" is not declared`);
      }
      if (!runtimeMatchesProvider(provider.defaultRuntime, runtime, provider)) {
        throw new ConfigError(
          `Provider "${providerId}" defaultRuntime "${provider.defaultRuntime}" ` +
            `does not match protocol/auth ${provider.protocol}/${provider.auth}`,
        );
      }
    }
    if (provider.protocol === undefined || provider.auth === undefined) continue;
    const matches = compatibleRuntimes(providerId, provider, descriptors, preferredIds);
    if (matches.length > 1 && provider.defaultRuntime === undefined) {
      throw new ConfigError(`Provider "${providerId}" matches multiple runtimes for protocol/auth; set defaultRuntime`);
    }
  }
}

function selectProviderRuntime(
  providerId: string,
  provider: ProviderConfig,
  usingNewShape: boolean,
  descriptors: Record<string, RuntimeDescriptor>,
  preferredIds: Set<string>,
): string | undefined {
  if (provider.defaultRuntime !== undefined) return normalizeRuntimeId(provider.defaultRuntime);
  return usingNewShape
    ? tryInferRuntimeForProvider(providerId, provider, descriptors, preferredIds)
    : RUNTIME_BY_KIND[provider.kind];
}

function collectEffortWarnings(
  providers: Record<string, ProviderConfig>,
  usingNewShape: boolean,
  descriptors: Record<string, RuntimeDescriptor>,
  preferredIds: Set<string>,
): string[] {
  const warnings: string[] = [];
  for (const [providerId, provider] of Object.entries(providers)) {
    const missingProtoAuth = provider.protocol === undefined || provider.auth === undefined;
    if (usingNewShape && provider.defaultRuntime === undefined && missingProtoAuth) continue;
    const selectedRuntime = selectProviderRuntime(providerId, provider, usingNewShape, descriptors, preferredIds);
    if (selectedRuntime === undefined) continue;
    const runtimeEffort = runtimeDescriptorFor(selectedRuntime, descriptors)?.effortLevels;
    if (runtimeEffort === undefined) continue;
    for (const [modelId, model] of Object.entries(provider.models ?? {})) {
      if (model.reasoningEffort === undefined) continue;
      for (const level of effortLevels(model.reasoningEffort).levels) {
        if (runtimeEffort.levels.includes(level)) continue;
        warnings.push(
          `model "${providerId}/${modelId}" declares reasoningEffort level "${level}" ` +
            `outside runtime "${selectedRuntime}" effortLevels [${runtimeEffort.levels.join(', ')}]`,
        );
      }
    }
  }
  return warnings;
}

function detectLegacyDrift(
  workerId: string,
  worker: WorkerConfig,
  provider: ProviderConfig | undefined,
  seen: Set<string>,
  warnings: string[],
): void {
  if (provider?.kind !== 'opencode') return;
  const model = worker.model ?? '';
  const prefix = `${worker.provider}/`;
  const driftHandle = workerId.startsWith(prefix) ? workerId : model.startsWith(prefix) ? model : undefined;
  if (driftHandle === undefined || seen.has(driftHandle)) return;
  seen.add(driftHandle);
  warnings.push(
    `identity-drift: old handle "${driftHandle}" changes meaning under the new / grammar; ` +
      'declare it as an explicit profile alias',
  );
}

function applyWorkerBudget(worker: WorkerConfig, rawWorker: RawWorker, modelDefaults: ModelConfig | undefined): void {
  const fromWorker = rawWorker.budget !== undefined ? normalisePartialBudget(rawWorker.budget) : undefined;
  const fromModel = modelDefaults?.budget !== undefined ? normalisePartialBudget(modelDefaults.budget) : undefined;
  if (fromModel !== undefined || fromWorker !== undefined) {
    worker.budget = { ...(fromModel ?? {}), ...(fromWorker ?? {}) };
  }
}

function resolveWorkerEffort(
  v: RawWorker,
  modelDefaults: ModelConfig | undefined,
  selectedRuntime: string | undefined,
  descriptors: Record<string, RuntimeDescriptor>,
): { reasoningEffort?: string; reasoningEffortLevels?: string[] } {
  const runtimeEffort =
    selectedRuntime !== undefined ? runtimeDescriptorFor(selectedRuntime, descriptors)?.effortLevels : undefined;
  const resolved =
    modelDefaults !== undefined ? effectiveEffortLevels(modelDefaults.reasoningEffort, runtimeEffort) : { levels: [] };
  const out: { reasoningEffort?: string; reasoningEffortLevels?: string[] } = {};
  if (v.reasoningEffort === undefined && resolved.default !== undefined) out.reasoningEffort = resolved.default;
  if (v.reasoningEffortLevels === undefined && resolved.levels.length > 0) out.reasoningEffortLevels = resolved.levels;
  return out;
}

function validateAndApplyWorkerRuntime(
  workerId: string,
  worker: WorkerConfig,
  provider: ProviderConfig | undefined,
  selectedRuntime: string | undefined,
  usingNewShape: boolean,
  descriptors: Record<string, RuntimeDescriptor>,
): void {
  if (!usingNewShape) {
    if (worker.runtime === undefined && selectedRuntime) worker.runtime = selectedRuntime;
    return;
  }
  if (selectedRuntime === undefined) return;
  const runtime = runtimeDescriptorFor(selectedRuntime, descriptors);
  if (runtime === undefined) {
    throw new ConfigError(`Worker profile "${workerId}" runtime "${selectedRuntime}" is not declared`);
  }
  if (provider !== undefined && !runtimeMatchesProvider(selectedRuntime, runtime, provider)) {
    throw new ConfigError(
      `Worker profile "${workerId}" runtime "${selectedRuntime}" ` +
        `does not match provider protocol/auth ${provider.protocol}/${provider.auth}`,
    );
  }
  worker.runtime = selectedRuntime;
}

function buildWorkerEntry(
  workerId: string,
  v: RawWorker,
  providers: Record<string, ProviderConfig>,
  usingNewShape: boolean,
  descriptors: Record<string, RuntimeDescriptor>,
  preferredIds: Set<string>,
  ports: DiscoveryPorts,
): WorkerConfig {
  const provider = providers[v.provider];
  if (usingNewShape && provider === undefined) {
    throw new ConfigError(`Worker profile "${workerId}" references unknown provider "${v.provider}"`);
  }
  if (usingNewShape && v.model !== undefined) {
    assertNoEmptyHandleSegments(`model for profile ${workerId}`, v.model);
  }
  const modelDefaults = v.model !== undefined ? provider?.models?.[v.model] : undefined;
  const selectedRuntime =
    v.runtime !== undefined
      ? normalizeRuntimeId(v.runtime)
      : provider
        ? selectProviderRuntime(v.provider, provider, usingNewShape, descriptors, preferredIds)
        : undefined;
  const effort = resolveWorkerEffort(v, modelDefaults, selectedRuntime, descriptors);
  const base = {
    ...v,
    ...(selectedRuntime !== undefined ? { runtime: selectedRuntime } : {}),
    ...effort,
    card: mergeCards(modelDefaults?.card, v.card),
  } as WorkerConfig;
  const w = withModelDefaults(base, provider, ports);
  applyWorkerBudget(w, v, modelDefaults);
  validateAndApplyWorkerRuntime(workerId, w, provider, selectedRuntime, usingNewShape, descriptors);
  return w;
}

function normalizeWorkers(
  rawWorkers: Record<string, RawWorker> | undefined,
  providers: Record<string, ProviderConfig>,
  usingNewShape: boolean,
  descriptors: Record<string, RuntimeDescriptor>,
  preferredIds: Set<string>,
  warnings: string[],
  ports: DiscoveryPorts,
): Record<string, WorkerConfig> {
  const workers: Record<string, WorkerConfig> = {};
  const driftSeen = new Set<string>();
  for (const [workerId, v] of Object.entries(rawWorkers ?? {})) {
    const w = buildWorkerEntry(workerId, v, providers, usingNewShape, descriptors, preferredIds, ports);
    if (!usingNewShape) detectLegacyDrift(workerId, w, providers[v.provider], driftSeen, warnings);
    workers[workerId] = w;
  }
  return workers;
}

function normalizeTiers(rawTiers: Record<string, RawTier> | undefined): Record<string, TierConfig> {
  const out: Record<string, TierConfig> = {};
  for (const [k, v] of Object.entries(rawTiers ?? {})) {
    out[k] = {
      ...v,
      ...(v.budget !== undefined ? { budget: normalisePartialBudget(v.budget) } : {}),
    } as TierConfig;
  }
  return out;
}

function assembleAndValidateConfig(
  assembled: DelegatorConfig,
  loadWarnings: string[],
  ports: DiscoveryPorts,
): DelegatorConfig {
  const finalCheck = NormalizedDelegatorConfigSchema.safeParse(assembled);
  if (!finalCheck.success) throw zodError(finalCheck.error, 'Config validation failed');
  const out: DelegatorConfig = finalCheck.data;
  loadWarnings.push(...tierChainWarnings(out, ports));
  if (loadWarnings.length) out.warnings = loadWarnings;
  return out;
}

export function narrowRestrictions(global?: readonly string[], project?: readonly string[]): string[] | undefined {
  if (global === undefined) return project?.slice();
  if (project === undefined) return global.slice();
  const allowed = new Set(project);
  return [...new Set(global)].filter((id) => allowed.has(id));
}

function mergeRestrictions(global: DelegatorConfig['restrict'], project: DelegatorConfig['restrict']) {
  const workers = narrowRestrictions(global?.workers, project?.workers);
  const tiers = narrowRestrictions(global?.tiers, project?.tiers);
  return { ...(workers !== undefined ? { workers } : {}), ...(tiers !== undefined ? { tiers } : {}) };
}

function buildMergedConfig(
  g: z.infer<typeof RawGlobalYamlSchema>,
  p: z.infer<typeof RawProjectYamlSchema> | undefined,
  providers: Record<string, ProviderConfig>,
  workers: Record<string, WorkerConfig>,
  runtimes: Record<string, RuntimeDescriptor>,
  usingNewShape: boolean,
): DelegatorConfig {
  const proj = p ?? {};
  const defaults = mergeDefaults(g.defaults ?? {}, proj.defaults ?? {});
  const sensitivePaths = proj.privacy?.sensitivePaths ?? g.privacy?.sensitivePaths ?? ['**/.env', '**/.env.*'];
  const tiers = { ...normalizeTiers(g.tiers), ...normalizeTiers(proj.tiers) };
  const out: DelegatorConfig = { version: 1, defaults, privacy: { sensitivePaths }, providers, workers, tiers };
  if (usingNewShape) out.runtimes = runtimes;
  const verify: VerifySpec | undefined = proj.verify ?? g.verify;
  if (verify !== undefined) out.verify = verify;
  if (g.restrict || proj.restrict) out.restrict = mergeRestrictions(g.restrict, proj.restrict);
  return out;
}

export function loadConfig(cwd: string, options: DiscoveryPorts = {}): DelegatorConfig {
  const globalPath = globalConfigPath(options.configHome);
  const globalRaw = parseYamlFile(globalPath, 'global config', options.fs);
  if (globalRaw === undefined) {
    throw new ConfigError(`Global config not found: ${globalPath}`, 'run: dlg init');
  }
  const g = parseUserConfig(RawGlobalYamlSchema, globalRaw, `Global config (${globalPath})`, options);
  const p = loadProjectConfig(cwd, options);
  const rawProviders = g.providers ?? {};
  const usingNewShape =
    g.runtimes !== undefined || Object.values(rawProviders).some((v) => !('kind' in (v as Record<string, unknown>)));
  const { runtimes, providers, descriptors, preferredIds } = normalizeRuntimesAndProviders(
    g.runtimes,
    rawProviders,
    g.workers,
    usingNewShape,
    options,
  );
  if (usingNewShape) validateProviderRuntimes(providers, descriptors, preferredIds);
  const loadWarnings = collectEffortWarnings(providers, usingNewShape, descriptors, preferredIds);
  const workers = normalizeWorkers(
    g.workers,
    providers,
    usingNewShape,
    descriptors,
    preferredIds,
    loadWarnings,
    options,
  );
  return assembleAndValidateConfig(
    buildMergedConfig(g, p, providers, workers, runtimes, usingNewShape),
    loadWarnings,
    options,
  );
}
