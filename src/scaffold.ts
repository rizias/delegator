import fs from 'node:fs';
import { defaultFs, type DiscoveryPorts } from './ports.js';
import path from 'node:path';
import { spawnChildSync } from './node-spawn.js';
import { normalizeEnvPath } from './proc.js';
import { configHome, globalConfigPath, projectsRoot, runtimesConfigPath, secretsPath, ensureDir } from './paths.js';

export function minimalProvidersYaml(): string {
  return `# delegator provider registry - YOUR config. Full reference: docs/CONFIG.md
#
# Shape:
#   provider = where requests go (endpoint, auth type, model list).
#   model    = one model id declared under exactly one provider entry.
#   handle   = provider/model, for example anthropic/claude-opus-5-5.
#   runtime  = what launches the work; inferred from protocol/auth or defaultRuntime.
#
# This is an EMPTY registry on purpose. No providers and no default model are
# shipped — a new user may have none of the providers someone else picked, so the
# file would be dead on arrival. Add your own below, or let your agent draft it
# via discovery (dlg doctor + dlg models).
#
# API keys do NOT belong here. Put key values in ~/.delegator/secrets.yaml.
# keyEnv is only the NAME of an environment variable, not the key value.
#
# Per-model fallback is tried only when the selected model cannot run because the
# provider/key/runtime is unavailable. The fallback can point to another provider.
# dlg init also creates a commented ~/.delegator/runtimes.yaml override template.

version: 1                  # schema version; keep 1

defaults:
  # No default model is pinned: a bare "dlg" run with no providers yet will tell
  # you to add one. Set "model: provider/model" here once you declare a provider.
  policy: review            # auto | review | plan-first; review means inspect before apply
  isolation: worktree        # current isolation mode; runs in a separate git worktree
  budget:
    wallClock: 15m           # the run budget — the only limit you normally set; the worker stops at this time.
                             # (A high runaway backstop on model turns applies automatically; you don't tune it.)
  checkpointSeconds: 90      # progress check interval
  stallSeconds: 300          # stop if progress is stale this long
  silenceKillSeconds: 600    # stop if the worker prints nothing this long
  keepRuns: 0                # finished run receipts kept per project; ${
    '0 = keep all ' + '(patch.diff/envelope stay tiny), N = prune beyond N'
  }
  worktreeRetention: keep-unfinished  # fate of a run's heavy git checkout ${
    '(often 100s of MB); ' + 'patch.diff is kept either way:'
  }
                             #   keep-unfinished  ${
                               'drop at once for completed non-continuable runs, ' +
                               'KEEP unfinished/continuable checkouts (default)'
                             }
                             #   on-finish        always drop the checkout when the run ends
                             #   keep             keep unapplied checkouts until manual clean or dlg apply
  deps:
    mode: copy               # copy | none — full isolated copy (parallel, CoW where supported) or skip (--no-deps)
    copyConcurrency: 16      # parallel file copy workers (1-64)
  continue:
    keepWorktree: 1h         # keep a finished continuable worktree warm for dlg continue; 0 disables extra retention
    cacheTtlWarn: 5m         # warn when resuming a session idle longer than this
  worktrees:
    maxBytes: 20GB           # global disk budget for old inactive checkouts across all projects (null = unlimited)
    gcInterval: 1h           # run automatic cross-project cleanup at most once per interval (0 = every run)
    abandonedUnfinished: 72h # expire dead unfinished checkouts after this age so crashed runs do not leak forever
    autoGc: true             # enable automatic cross-project worktree cleanup at command boundaries
  queueTimeoutSeconds: 1800  # max wait for a provider/concurrency slot
  queuePollSeconds: 3        # how often a queued run checks for a free slot
  retries:
    rateLimit: 3             # retries for 429/rate-limit responses
    server: 2                # retries for 5xx/network failures
  breaker:
    failures: 3              # hard failures before this provider is treated as down
    cooldown: 10m            # wait before probing a failed provider again
  keyCooldown: 15m           # park a failed key from a key pool for this long

privacy:
  sensitivePaths:            # touching these paths forces manual review
    - "**/.github/workflows/**"  # CI can change what "tests pass" means
    - "**/package.json"          # dependency/script manifest
    - "**/pom.xml"               # dependency/script manifest
    - "**/*.lock"                # dependency lockfiles

providers: {}
  # example — delete and replace with YOUR providers; your agent fills this via
  # discovery (dlg doctor + dlg models). This is a comment-only template. To
  # activate it: delete the {} on the line above, then uncomment the block.
  #
  # my-openai:                            # provider id; one entry per endpoint/subscription
  #   protocol: openai                    # anthropic | openai | opencode | none (the API dialect)
  #   auth: api-key                       # api-key | subscription | none (how the worker logs in)
  #   baseUrl: https://api.openai.com/v1  # OpenAI-compatible endpoints only (not anthropic/opencode)
  #   keyEnv: OPENAI_API_KEY              # NAME of the env var holding the key (NOT the value);
  #                                       # key VALUES live in ~/.delegator/secrets.yaml
  #   maxConcurrent: 2                    # optional: cap simultaneous runs for this provider
  #   models:
  #     gpt-6.2-sol:                          # model id declared under this provider
  #       contextWindow: 128000           # optional: token budget the runner plans against
  #       reasoningEffort:                # optional: provider/model reasoning effort
  #         levels: [low, medium, high]
  #         default: medium
  #       fallback: local/gpt-6.2-sol         # optional: try this provider/model if this one can't run
  #
  # Safety note: Antigravity may call dlg as a host, but do NOT configure console
  # Antigravity or its OAuth/proxies as a worker (risks ToS suspension).
  #
  # Codex worker:  protocol: openai + auth: subscription + defaultRuntime: codex
  #   (openai+subscription also matches the 'pi' runtime, so pin defaultRuntime).
  #   Codex speaks ONLY the OpenAI Responses API: a Chat-Completions-only provider (z.ai/GLM, etc.)
  #   CANNOT run through the codex runtime — use protocol: anthropic (claude runtime) or an openai
  #   api-key provider (api runtime) for those.
  #
  # Fuller annotated recipe with more providers: examples/providers.example.yaml
`;
}

function defaultSecretsYaml(): string {
  return `# delegator secrets - API keys by PROVIDER id (matches providers.yaml).
# EDIT THIS FILE BY HAND: uncomment a line and paste your key. That is the
# normal flow. (CLI alternative: echo <KEY> | dlg key set <provider>.)
#
# Agents/LLMs must NEVER read this file. It is git-ignored and chmod 600.
# Keys are mapped by provider id - the SAME key serves every worker on that provider.

# --- one key per provider (the common case) ---
# openai: "your-openai-key"

# --- key POOL: a YAML list. Runs rotate round-robin through it.
# ANY provider may use a pool.
# openai:
#   - "sk-...key-1"
#   - "sk-...key-2"
`;
}

export function initConfigHome({ fs = defaultFs, configHome: home = configHome(), proc }: DiscoveryPorts = {}): {
  created: boolean;
  path: string;
  runtimesCreated: boolean;
  runtimesPath: string;
  secretsCreated: boolean;
  secretsPath: string;
} {
  const platform = proc?.platform ?? process.platform;
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(projectsRoot(home), { recursive: true });

  const yamlPath = globalConfigPath(home);
  let created = false;
  if (!fs.existsSync(yamlPath)) {
    fs.writeFileSync(yamlPath, minimalProvidersYaml(), 'utf8');
    if (platform !== 'win32') fs.chmodSync(yamlPath, 0o600);
    created = true;
  }

  const rtPath = runtimesConfigPath(home);
  let runtimesCreated = false;
  if (!fs.existsSync(rtPath)) {
    fs.writeFileSync(
      rtPath,
      `# Optional runtime overrides. Built-in defaults update with delegator.
# Set only the fields you want to change; see docs/CONFIG.md.
# runtimes:
#   codex:
#     command: custom-codex
# Use session: null to disable continuation for an overridden runtime.
`,
      'utf8',
    );
    if (platform !== 'win32') fs.chmodSync(rtPath, 0o600);
    runtimesCreated = true;
  }

  const examplePath = path.join(home, 'secrets.example.yaml');
  fs.writeFileSync(examplePath, defaultSecretsYaml(), 'utf8');

  const sPath = secretsPath(home);
  let secretsCreated = false;
  if (!fs.existsSync(sPath)) {
    fs.writeFileSync(sPath, defaultSecretsYaml(), 'utf8');
    if (platform !== 'win32') fs.chmodSync(sPath, 0o600);
    secretsCreated = true;
  }

  return { created, path: yamlPath, runtimesCreated, runtimesPath: rtPath, secretsCreated, secretsPath: sPath };
}

export function initProject(cwd: string): { excluded: boolean } {
  const gitEntry = path.join(cwd, '.git');
  let isGitRepo = false;
  try {
    fs.accessSync(gitEntry);
    isGitRepo = true;
  } catch {
    isGitRepo = false;
  }

  if (!isGitRepo) {
    return { excluded: false };
  }

  const result = spawnChildSync('git', ['rev-parse', '--git-common-dir'], {
    cwd,
    env: normalizeEnvPath(process.env),
    encoding: 'utf8',
    windowsHide: true,
  });

  if (result.status !== 0) {
    return { excluded: false };
  }

  const gitCommonDir = result.stdout.trim();
  if (!gitCommonDir) {
    return { excluded: false };
  }

  const resolvedCommonDir = path.isAbsolute(gitCommonDir) ? gitCommonDir : path.resolve(cwd, gitCommonDir);

  const infoDir = path.join(resolvedCommonDir, 'info');
  const excludeFile = path.join(infoDir, 'exclude');

  const marker = '.delegator/';

  let existing = '';
  try {
    existing = fs.readFileSync(excludeFile, 'utf8');
  } catch {}

  const lines = existing.split('\n');
  const alreadyPresent = lines.some((l) => l.trim() === marker);

  if (!alreadyPresent) {
    try {
      ensureDir(infoDir);
      const toWrite =
        existing.length > 0 && !existing.endsWith('\n') ? `${existing}\n${marker}\n` : `${existing}${marker}\n`;
      fs.writeFileSync(excludeFile, toWrite, 'utf8');
    } catch {
      return { excluded: false };
    }
  }

  return { excluded: true };
}
