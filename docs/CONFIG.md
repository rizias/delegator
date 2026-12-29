# Config reference

This page documents the shipped provider-first config shape. It is the shape users should write in
`~/.delegator/providers.yaml`. All handles below are examples; yours depend on your config:

```yaml
version: 1

defaults:
  model: anthropic/claude-opus-5-5
  policy: review
  budget: { wallClock: 15m }
  checkpointSeconds: 90
  stallSeconds: 300
  silenceKillSeconds: 600
  retries: { rateLimit: 3, server: 2 }
  breaker: { failures: 3, cooldown: 10m }

privacy:
  sensitivePaths:
    - '**/.github/workflows/**'
    - '**/*.lock'

providers:
  anthropic:
    protocol: anthropic
    auth: subscription
    models:
      claude-opus-5-5: {}
```

Top-level config keys are `version`, `defaults`, `privacy`, `providers`, `workers`, `tiers`, `verify`,
`restrict`, and `runtimes`. Provider/model handles are the primary routing form. Named `workers:`
profiles and ordered `tiers:` chains are optional supported forms. Legacy provider `kind:` also loads.

Unknown keys in user configuration are ignored with a warning on stderr: they may be typos or come
from another version of `dlg`. Invalid values for known keys still stop the command. Loading does not
rewrite the file.

| Field                                        | Values                                        | Meaning                                                                                                                                |
| -------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `verify.build`, `verify.test`, `verify.lint` | command string or `{ command, win?, posix? }` | Verification commands.                                                                                                                 |
| `verify.timeoutMs`                           | positive integer                              | Verification timeout in milliseconds.                                                                                                  |
| `verify.shell`                               | string                                        | Shell used for verification commands.                                                                                                  |
| `restrict.workers`, `restrict.tiers`         | string list                                   | Project allow-lists narrow global lists by intersection. An empty list (`[]`) or empty intersection denies all entries for that field. |

Durations accept `500ms`, `90s`, `10m`, `2h`, or a plain millisecond number.

## Files

- `~/.delegator/providers.yaml` - provider/model registry; it should contain no secret values.
- `~/.delegator/runtimes.yaml` - optional runtime overrides/additions; `dlg init` writes a commented template.
- packaged `runtimes.default.yaml` - built-in descriptors loaded before user overrides.
- `~/.delegator/secrets.yaml` - API keys only. Agents must never read it.
- `<repo>/.delegator.yaml` - project overrides for defaults/privacy/tiers/verify/restrict; it cannot define providers.

## Minimal viable config

```yaml
version: 1

defaults:
  model: local/qwen3-coder
  policy: review
  budget: { wallClock: 15m }

privacy:
  sensitivePaths: []

providers:
  local:
    protocol: openai
    auth: none
    baseUrl: http://localhost:1234/v1
    models:
      qwen3-coder:
        contextWindow: 65536
```

`dlg run` with no `-w` uses `defaults.model`.

- **Account safety note — do not configure Antigravity as a worker.** Do not wire console
  Antigravity, Antigravity OAuth tokens, or third-party Antigravity proxies as a worker in
  `providers.yaml` or `runtimes.yaml`. Use Antigravity only as a host calling `dlg`: routing
  Antigravity accounts through external harnesses or proxies violates Section 6 of the Antigravity
  Additional Terms of Service and triggered ban waves suspending Antigravity, Gemini CLI, and Code
  Assist access (`403 PERMISSION_DENIED`).

## Providers

A provider is where a model comes from: protocol, auth, endpoint, concurrency, and its model list.

```yaml
providers:
  openai:
    protocol: openai
    auth: api-key
    baseUrl: https://api.openai.com/v1
    keyEnv: OPENAI_API_KEY
    defaultRuntime: api
    maxConcurrent: 2
    concurrencyGroup: paid-openai
    models:
      gpt-6.2-sol:
        contextWindow: 128000
```

Current provider fields:

| Field              | Values                                    | Meaning                                                                      |
| ------------------ | ----------------------------------------- | ---------------------------------------------------------------------------- |
| `protocol`         | `anthropic`, `openai`, `opencode`, `none` | Wire/API compatibility. It is not a CLI brand.                               |
| `auth`             | `subscription`, `api-key`, `none`         | How this provider authenticates.                                             |
| `disabled`         | `true` only                               | Park this provider so it remains configured but receives no work.            |
| `baseUrl`          | URL string                                | API endpoint for HTTP-compatible providers.                                  |
| `keyEnv`           | env var name                              | Optional environment-variable fallback. This is the name, not the key value. |
| `defaultRuntime`   | runtime id                                | Pin the harness when `protocol` + `auth` matches more than one runtime.      |
| `maxConcurrent`    | non-negative integer                      | Provider-level concurrency cap; extra runs queue.                            |
| `concurrencyGroup` | string                                    | Shared concurrency bucket for several providers.                             |
| `models`           | mapping or list                           | Models owned by this provider.                                               |

Accepted compatibility/support fields in the zod schema:

| Field          | Status                                                                                                                                               |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`         | Legacy provider shorthand; it still loads and is normalized to `protocol`/`auth`. Do not use it in new config.                                       |
| `apiKey`       | Legacy inline secret field. Loading only warns; use `dlg key set <provider>` with the key on stdin, then remove this field.                          |
| `apiKeyEnv`    | Legacy spelling of `keyEnv`. A value that is not a valid environment variable name produces the same warning as `apiKey`; loading never migrates it. |
| `modelCatalog` | Optional catalog descriptor for model listing.                                                                                                       |
| `notes`        | Human metadata.                                                                                                                                      |

Local inference providers need no key when `baseUrl` host is `localhost`, `127.0.0.1`, `[::1]`, or
`::1`, even if their compatible protocol would normally use API keys.

```yaml
providers:
  lmstudio:
    protocol: openai
    auth: api-key
    baseUrl: http://127.0.0.1:1234/v1
    models:
      liquid/lfm2.5-1.2b: {}
```

## Models

Models live under `providers.<provider>.models.<model>`.

```yaml
providers:
  openai:
    protocol: openai
    auth: api-key
    keyEnv: OPENAI_API_KEY
    models:
      gpt-6.2-sol:
        contextWindow: 128000
        budget:
          wallClock: 15m
        limits:
          concurrent: 1
        tools: [Read, Edit, Bash]
        reasoningEffort:
          levels: [minimal, low, medium, high]
          default: medium
        fallback:
          - opencode/opencode/big-pickle
          - local/gpt-6.2-sol
```

Current model fields:

| Field                                     | Values                          | Meaning                                                                                                                             |
| ----------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `contextWindow`                           | positive integer                | Model context size in tokens.                                                                                                       |
| `budget.wallClock` / `budget.wallClockMs` | duration or milliseconds        | Model-level time budget override.                                                                                                   |
| `limits.concurrent`                       | positive integer                | Model-level concurrency cap.                                                                                                        |
| `tools`                                   | string list                     | Optional model-level tool allowlist.                                                                                                |
| `reasoningEffort`                         | string or `{ levels, default }` | Supported reasoning levels for this model. Use the model's own level names.                                                         |
| `fallback`                                | handle or handle list           | Ordered fallback candidates for provider failures or skipped candidates; explicit head configuration errors still stop the command. |
| `disabled`                                | `true` only                     | Park only this model while leaving sibling models enabled.                                                                          |

Accepted compatibility/metadata fields in the zod schema:

| Field                                         | Status                                                                             |
| --------------------------------------------- | ---------------------------------------------------------------------------------- |
| `card.goodFor`, `card.avoidFor`, `card.notes` | Advisory metadata accepted by the schema; not part of the current routing surface. |
| `price.inPerMtok`, `price.outPerMtok`         | Cost metadata accepted by the schema.                                              |

`disabled: true` may be set on a provider or one model. An absent `disabled` field means enabled;
`disabled: false` is not accepted. Parked entries remain visible in `dlg providers` with status
`disabled`, but are excluded from runs, routes, fallbacks, councils, and model discovery. Disabled
providers are also excluded from queue capacity. Use the dedicated commands so comments in the
hand-maintained YAML are kept:

```text
dlg provider disable <provider> [model]
dlg provider enable <provider> [model]
```

For example, `dlg provider enable zai glm-5.3` removes the model's `disabled` field. Re-enabling does
not reset circuit-breaker or key-cooldown state.

Optional named profiles in `workers:` select a `provider` and `model`, with an optional `runtime`.
Use `dlg run -w <profile>`. Profiles inherit model limits, tools, fallback, reasoning effort,
context window, price, card, and budget defaults through the same merge as bare handles.
Explicit profile values take precedence.

`fallback` is transitive and cycle-safe. A provider-class failure can advance to the next available
candidate. A disabled, restricted, or unconfigured explicitly selected head fails configuration
checks instead. Recent failures annotate a worker without making it unrunnable. Task failures,
manual stops, and queue timeouts do not trigger fallback. A continuation retains its actual worker
and never follows another candidate.

```yaml
providers:
  anthropic:
    protocol: anthropic
    auth: subscription
    models:
      claude-opus-5-5:
        fallback: openai/gpt-6.2-sol
  openai:
    protocol: openai
    auth: api-key
    keyEnv: OPENAI_API_KEY
    models:
      gpt-6.2-sol:
        fallback: local/gpt-6.2-sol
```

## Handles

A runnable model handle is:

```text
[runtime/]provider/model
```

Examples:

```yaml
defaults:
  model: anthropic/claude-opus-5-5

providers:
  opencode:
    protocol: opencode
    auth: subscription
    models:
      opencode/big-pickle: {}
```

- `provider/model` lets delegator infer the runtime from the provider's `protocol` and `auth`.
- `runtime/provider/model` forces a runtime, for example `pi/openai-codex/gpt-6.2-sol`.
- Resolution is provider-greedy: if `opencode/opencode/big-pickle` matches provider
  `opencode` and model id `opencode/big-pickle`, it is treated as that provider/model, not
  as runtime `opencode`.
- Slash-bearing model ids such as `opencode/big-pickle` and `liquid/lfm2.5-1.2b` are valid.

**Council takes a list of handles, with no config of its own.** `dlg council -w h1,h2,h3` accepts a
comma-separated list of these same handles; the line-up is chosen per invocation (there is no council
config file). See [USAGE.md](USAGE.md) and the `Council` entry in [GLOSSARY.md](GLOSSARY.md).

## Reasoning effort

Reasoning effort is a per-**runtime** catalog. A runtime descriptor declares which levels its CLI's
reasoning flag accepts plus a default; a model **inherits** that catalog unless it narrows it. Each
built-in runtime maps its `effortLevels` to a different flag and vocabulary:

| Runtime    | CLI surface                                        | `effortLevels.levels`                      | `default`                     |
| ---------- | -------------------------------------------------- | ------------------------------------------ | ----------------------------- |
| `codex`    | `-c model_reasoning_effort=`                       | `minimal, low, medium, high, xhigh`        | `medium`                      |
| `claude`   | `--effort`                                         | `low, medium, high, xhigh, max, ultracode` | `medium`                      |
| `opencode` | 1.x: `--variant`; 2.x: `-m provider/model#variant` | `low, medium, high, xhigh`                 | none (OpenCode model default) |
| `pi`       | `--thinking`                                       | `low, medium, high, xhigh`                 | `medium`                      |
| `grok`     | `--reasoning-effort`                               | `low, medium, high`                        | `high`                        |
| `api`      | request body `reasoning.effort`                    | `minimal, low, medium, high`               | `medium`                      |

Grok's three levels come from the CLI's own model metadata rather than from a published table, so a
future grok release could widen them; delegator validates against the catalog above.

A descriptor carries the catalog as `effortLevels` (in `runtimes.yaml`, or the packaged
`runtimes.default.yaml`):

```yaml
runtimes:
  codex:
    effortLevels:
      levels: [minimal, low, medium, high, xhigh]
      default: medium
```

A model **inherits** its runtime's `effortLevels` and default — declare nothing and the model accepts
the full runtime catalog:

```yaml
providers:
  openai-codex:
    protocol: openai
    auth: subscription
    defaultRuntime: codex
    models:
      gpt-6.2-sol: {} # inherits codex's [minimal…xhigh]; default medium
```

A model MAY narrow the catalog with its own `reasoningEffort: { levels, default }`. It must be a
**subset** of the runtime catalog: a level outside the runtime catalog is a load warning, not an
error:

```yaml
models:
  gpt-6.2-sol:
    reasoningEffort:
      levels: [minimal, low, medium, high] # narrows codex's catalog (drops xhigh)
      default: low # overrides the runtime default of medium
```

For a fixed single-level model, use a plain string — the model accepts exactly that one level:

```yaml
reasoningEffort: high
```

Precedence is three tiers. The **effective level set** is the model's `levels` when it declares
`reasoningEffort`, otherwise the runtime catalog; `--effort` is validated against that set and a value
outside it is rejected at run time:

```text
CLI --effort <level>  >  model reasoningEffort.default  >  runtime effortLevels.default
```

Level lists (`effortLevels.levels`, and any model `reasoningEffort.levels` that narrows the catalog)
are ordered **weakest → strongest** by contract. `dlg council`'s default `highest` effort intent
resolves to the LAST entry, so keep hand-written lists in ascending strength.

> **Caution — delegator validates a level against the catalog, but does NOT verify the provider honors
> it distinctly.** A valid level is passed verbatim to the worker. Most providers (OpenAI, native
> Anthropic) _reject_ an unsupported level with an HTTP error, so a wrong level fails loudly. But some
> _map_ several levels onto fewer real modes silently — notably **z.ai / GLM-5.3 has only two reasoning
> modes (high, max)**. z.ai accepts all six Claude-Code levels and folds them
> ([z.ai docs](https://docs.z.ai/devpack/tool/claude)): `low`/`medium`/`high` → GLM `high`, and
> `xhigh`/`max`/`ultracode` → GLM `max`. This is NOT an error — z.ai does the mapping. The shipped z.ai
> example declares all six levels (so `--effort max` is accepted, matching z.ai's table) and sets
> `default: xhigh` (= GLM `max`) so a bare run gets GLM's deepest mode; `--effort low`/`medium`/`high`
> simply run GLM `high`. (A general, provider-aware level translation is tracked as a future `effortMap`.)

## Defaults

`defaults` supplies run-level behavior and the bare `dlg run` target.

```yaml
defaults:
  model: anthropic/claude-opus-5-5
  policy: review
  tools: [Read, Edit, Bash]
  budget:
    wallClock: 15m
  checkpointSeconds: 90
  stallSeconds: 300
  silenceKillSeconds: 600
  deps:
    mode: copy
    copyConcurrency: 16
  continue:
    keepWorktree: 1h
    cacheTtlWarn: 5m
  worktrees:
    maxBytes: 20GB
    gcInterval: 1h
    abandonedUnfinished: 72h
    autoGc: true
  retries:
    rateLimit: 3
    server: 2
  breaker:
    failures: 3
    cooldown: 10m
```

Current defaults fields:

| Field                                     | Values                                                     | Meaning                                                                                                                                                                                                                                                                                       |
| ----------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`                                   | handle                                                     | Target for bare `dlg run`.                                                                                                                                                                                                                                                                    |
| `policy`                                  | `auto`, `review`, `plan-first`                             | Apply/review behavior for results.                                                                                                                                                                                                                                                            |
| `tools`                                   | string list                                                | Optional global tool allowlist.                                                                                                                                                                                                                                                               |
| `budget.wallClock` / `budget.wallClockMs` | duration or milliseconds                                   | Default wall-clock budget; use this for normal run sizing.                                                                                                                                                                                                                                    |
| `checkpointSeconds`                       | positive integer                                           | Progress check interval.                                                                                                                                                                                                                                                                      |
| `stallSeconds`                            | positive integer                                           | Stop threshold for stale progress.                                                                                                                                                                                                                                                            |
| `silenceKillSeconds`                      | positive integer                                           | Stop threshold for total worker silence.                                                                                                                                                                                                                                                      |
| `deps.mode`                               | `copy`, `none`                                             | How repository root `node_modules` is provisioned into git worktrees. Default `copy` (full isolated parallel copy with opportunistic `COPYFILE_FICLONE`). `none` skips dependency copying (also `--no-deps`).                                                                                 |
| `deps.copyConcurrency`                    | integer `1`–`64`                                           | Maximum parallel file copy workers when `deps.mode` is `copy`. Default `16`.                                                                                                                                                                                                                  |
| `continue.keepWorktree`                   | duration or milliseconds; also numeric `0`                 | Extra retention for continuable git worktrees and `--dirty` snapshots after the chain head ends. Default `1h`; `0` restores immediate cleanup on completion. `--dirty` snapshots never stay pinned beyond this TTL (even under `worktreeRetention: keep` or `worktrees.abandonedUnfinished`). |
| `continue.cacheTtlWarn`                   | positive duration or milliseconds                          | Idle-age threshold for the prompt-cache warning. Default `5m`; this does not guarantee provider cache availability.                                                                                                                                                                           |
| `worktrees.maxBytes`                      | byte size (e.g. `20GB`, `500MB`), integer bytes, or `null` | Global disk budget across all projects for inactive checkouts. Default `20GB`; `null` disables budget eviction.                                                                                                                                                                               |
| `worktrees.gcInterval`                    | duration or milliseconds; also numeric `0`                 | Minimum interval between automatic cross-project worktree GC sweeps. Default `1h`; `0` checks after every run.                                                                                                                                                                                |
| `worktrees.abandonedUnfinished`           | positive duration or milliseconds                          | Maximum age before dead unfinished checkouts (`keep-unfinished`) become eligible for GC. Default `72h`.                                                                                                                                                                                       |
| `worktrees.autoGc`                        | boolean                                                    | Enable or disable automatic cross-project worktree GC at command boundaries. Default `true`.                                                                                                                                                                                                  |
| `retries.rateLimit`                       | non-negative integer                                       | Retry count for rate-limit failures.                                                                                                                                                                                                                                                          |
| `retries.server`                          | non-negative integer                                       | Retry count for server/network failures.                                                                                                                                                                                                                                                      |
| `breaker.failures`                        | positive integer                                           | Consecutive hard failures before the worker is flagged as troubled in discovery. It is never blocked from running.                                                                                                                                                                            |
| `breaker.cooldown`                        | duration or milliseconds                                   | How long that flag keeps showing an estimated recovery time (a provider's own `Retry-After` overrides it). It does not delay anything.                                                                                                                                                        |

Accepted compatibility/operations fields in the zod schema:

| Field                                      | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `isolation`                                | Tolerated input field; current shipped isolation is worktree-based.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `keepRuns`                                 | Finished receipts (`meta.json`, `envelope.json`, `patch.diff`) kept per project, oldest pruned by latest chain activity; a continuation chain counts as one unit. Active chains and chains protected by an unexpired `continue.keepWorktree` TTL (or `worktreeRetention: keep`) are skipped. Default `0` keeps every receipt; heavy `worktree/` directories are managed separately by `worktreeRetention`, `continue.keepWorktree`, and `worktrees.*`.                                                                                                                                                    |
| `worktreeRetention`                        | Fate of a run's heavy git checkout; saved patches remain usable after reclamation. `keep-unfinished` (default) drops completed non-continuable worktrees and keeps unfinished ones (until `worktrees.abandonedUnfinished`). A continuable git session keeps completed worktrees warm until `continue.keepWorktree` expires (`1h` default) or global `worktrees.maxBytes` evicts the oldest warm checkout. `on-finish` removes immediately; `keep` pins unapplied worktrees against policy GC. `dlg clean --worktrees` reclaims every non-active checkout immediately (`--all-projects` sweeps all repos). |
| `queueTimeoutSeconds`                      | Queue wait timeout.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `queuePollSeconds`                         | Queue poll interval.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `keyCooldown`                              | Duration a failed key is parked after key-specific failures.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `escapeIgnore`                             | Legacy ignored field. Do not use it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `autoApply.maxFiles`, `autoApply.maxLines` | Legacy auto-apply thresholds accepted by schema; not part of the current documented shape.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

Precedence summary:

```text
CLI flag > model field > defaults field
```

This applies to budget, tool allowlists, and reasoning effort where the runtime supports them.

The `continue` block is accepted globally and in project `.delegator.yaml`; each project field
overrides that field globally. Both values are normalized to milliseconds internally. The worktree
TTL starts at the latest non-rejected turn's `endedAt`, not at the root's completion time.

## Privacy

```yaml
privacy:
  sensitivePaths:
    - '**/.github/workflows/**'
    - '**/package.json'
    - '**/*.lock'
```

`privacy.sensitivePaths` is a list of glob strings. If a diff touches a matching path, delegator
forces manual review. The removed `privacy.externalWorkers` and provider `trust` keys are ignored
with a warning.

## Secrets

API key values live in `~/.delegator/secrets.yaml`, keyed by provider id:

```yaml
openai: 'sk-...'
deepseek:
  - 'key-1'
  - 'key-2'
```

`keyEnv` in `providers.yaml` is only an environment variable name:

```yaml
providers:
  openai:
    protocol: openai
    auth: api-key
    keyEnv: OPENAI_API_KEY
```

Never put raw keys in `providers.yaml`, project `.delegator.yaml`, docs, logs, or worker briefs.

## Runtime descriptors

On Windows, an OpenCode 2 worker uses a private server (`--standalone`) by default for all runs
(both Git worktrees and `--dirty` snapshots) so its local tools release the checkout when the worker
exits. An explicit `--server`, `--server=<url>`, or `--standalone` in the runtime arguments or worker
`extraArgs` takes precedence. A shared server can retain the checkout and cause `EBUSY` on cleanup.
Worker `extraArgs` are passed verbatim. If they set the model, use OpenCode 2's native
`-m provider/model#variant` syntax to select an effort level.

Runtime descriptors are loaded from packaged `runtimes.default.yaml`, then optional
`~/.delegator/runtimes.yaml`, then any legacy global runtime block. A runtime says how to execute a
model; the trust fabric sits outside it.

Overrides merge by field over the built-in descriptor. Omitted fields, including `args`, `parser`,
and `session`, stay inherited. `env` merges by variable name; explicit `authEnv` replaces the list.
If a custom descriptor changes the provider's authentication mode, set `auth` explicitly too.
`dlg doctor` warns about user entries that exactly duplicate a built-in descriptor. Remove redundant
entries to inherit future defaults; neither `doctor` nor `init` rewrites existing overrides.

`command` accepts an absolute executable path or a command name. Names follow PATH directory order;
on Windows, an earlier `.cmd`/`.bat`/`.com` takes precedence over a later `.exe`.
It can also point to a launcher that owns authentication, such as a Claude provider wrapper.
Include its fixed arguments in both `args` and `session.resumeArgs`; the wrapper must pass stdin and
the session flags through to the worker CLI. No launcher credentials belong in the descriptor.

> **Codex is Responses-API only.** The built-in `codex` runtime speaks the OpenAI Responses API
> exclusively — a Chat-Completions-only provider (z.ai/GLM, MiMo over OpenAI, …) cannot be driven
> through `codex`; route those via the `claude` runtime (anthropic endpoint) or the `api` runtime
> (chat/completions).

Built-in command runtimes include `claude`, `codex`, `opencode`, `pi`, and `grok`; `api` is the
direct-api runtime. Grok runs the `grok` CLI using its own `grok login` credentials, so delegator
stores no key for it.

OpenCode's command version is detected with `--version` and cached for the current process.
OpenCode 1.x uses `--variant`, `--dangerously-skip-permissions`, and (unless the profile is inherited)
`--pure`. OpenCode 2.x uses `model#variant` and `--auto`; it has no `--pure` flag and uses its configured
profile. With no effort value, model selection is kept without a variant. Explicit worker `extraArgs`
remain verbatim and must match the installed CLI version.
An OpenCode launcher wrapper must also forward `--version` and `session export`.

```yaml
runtimes:
  echo:
    mode: command
    command: node
    args:
      - -e
      - 'process.stdin.pipe(process.stdout)'
    prompt: { mode: stdin }
    parser: builtin:generic-lines
```

Descriptor fields:

| Field                               | Values                                    | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mode`                              | `command`, `direct-api`                   | Spawn a command or execute in-process HTTP. Default is `command`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `command`                           | string                                    | Command name found through PATH, or an absolute executable path, for `mode: command`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `protocol`                          | `anthropic`, `openai`, `opencode`, `none` | Provider compatibility used for runtime inference.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `auth`                              | auth value or list                        | Compatible provider auth modes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `args`                              | list of strings or string arrays          | argv template. Nested arrays are conditional groups.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `session.preassign`                 | `uuid`, `none`                            | Assign a UUID before the first spawn, or obtain the id from parser events. The whole `session` block is optional.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `session.resumeArgs`                | list of strings or string arrays          | Complete argv template for a continuation; replaces `args` for that turn. Without it, continuation is unsupported.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `session.notFoundPattern`           | valid regex string, optional              | Case-insensitive match against backend output to classify a failed continuation as `continue-session-not-found`. Invalid regex syntax fails configuration validation with this key's full path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `prompt.mode`                       | `stdin`, `argv-last`, `file`              | How the brief is delivered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `env`                               | string map                                | Environment template. Empty rendered values are dropped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `authEnv`                           | list of name-prefixes                     | Host env var name-prefixes this runtime's CLI uses for its OWN subscription login (e.g. `[ANTHROPIC, CLAUDE]` for `claude`). Before spawning a worker, delegator strips credential-looking host env vars so a worker can't read other providers' keys; `authEnv` is the exception, preserved **only** for `auth: subscription` workers so the runtime's own login survives. An `api-key` worker still gets the host stripped — its key arrives via `env` — so one provider's login never leaks into another's worker. Conversely, a `subscription` worker whose provider sets **no** `baseUrl` of its own drops any ambient `<NS>_BASE_URL`/`_AUTH_TOKEN` in its `authEnv` namespace (a different provider's endpoint leaking from the caller's environment), so it always reaches its own endpoint + login. |
| `parser`                            | parser id or `none`                       | Output parser. `none` is used for in-process direct API descriptors.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `output.parser`                     | parser id                                 | Alternate parser location; normalized into `parser`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `output.itemsPath`, `output.idPath` | strings                                   | Optional catalog-output selectors.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `request.method`                    | string                                    | Direct-api HTTP method.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `request.path`                      | string                                    | Direct-api HTTP path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `request.headers`                   | string map                                | Direct-api headers template.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `request.json`                      | any JSON value                            | Direct-api JSON body template.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `equipment`                         | mapping                                   | Descriptor-owned equipment metadata; runtime-specific code may interpret it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Nested-array args are dropped as a group when any placeholder inside that group renders empty:

```yaml
args:
  - exec
  - --json
  - - -m
    - '{{model.id}}'
```

The closed placeholder set used by command descriptors is:

| Placeholder                  | Meaning                                                    |
| ---------------------------- | ---------------------------------------------------------- |
| `{{model.id}}`               | Selected model id.                                         |
| `{{session.id}}`             | Assigned or captured session id; empty when none is known. |
| `{{reasoningEffort}}`        | Resolved reasoning effort, if any.                         |
| `{{permissionMode}}`         | Resolved permission mode, if any.                          |
| `{{worktree}}`               | Run worktree path.                                         |
| `{{promptFile}}`             | Temp prompt file path for `prompt.mode: file`.             |
| `{{budget.wallClockMs}}`     | Wall-clock budget in milliseconds.                         |
| `{{provider.baseUrl}}`       | Provider base URL, if any.                                 |
| `{{provider.id}}`            | Provider id.                                               |
| `{{secret}}`                 | Resolved provider secret.                                  |
| `{{secret(provider.id)}}`    | Resolved provider secret.                                  |
| `{{tier.tools}}`             | Legacy tier tool list joined by commas, if present.        |
| `{{worktreeBoundaryPrompt}}` | Runtime-specific worktree boundary prompt.                 |

Defaulted token syntax is accepted; shipped descriptors use:

```yaml
args:
  - '{{reasoningEffort:medium}}'
  - '{{permissionMode:bypassPermissions}}'
```

Builtin parser preset ids in `src/parsers/registry.ts` are exactly:

```text
builtin:generic-lines
builtin:claude-stream-json-events
builtin:codex-exec-json-events
builtin:opencode-run-json-events
builtin:pi-json-events
builtin:grok-streaming-json-events
builtin:openai-chat        # response parser for the direct-api (openai-compatible) runtime
```

`parser: none` is not a preset; it marks an in-process direct-api descriptor in the shipped runtime
loader. A descriptor that names `builtin:generic-lines` needs no parser code. Adding an agent is a
`runtimes.yaml` block plus a new parser preset only when the output format is novel.

### Session descriptors

The packaged codex and opencode descriptors capture session ids from output. Grok and claude
preassign UUIDs and include their session-creation flag in a conditional group in first-turn `args`.
Their `resumeArgs` preserve model, effort, permissions, and worker-tool restrictions while selecting
the existing session. The prompt still uses the descriptor's `prompt.mode`.

An override inherits the built-in `session` unless it supplies its own block or `session: null`
to disable continuation. Changing `args` without specifying `session` emits a warning: check that
the inherited `session.resumeArgs` also fits your launcher. An explicit session block replaces the
whole block. `dlg init` does not overwrite an existing file.
Use a separate `DELEGATOR_HOME` for unreleased runtime fields when an older installation still shares
the usual config; older releases may reject fields they do not know.

Packaged missing-session patterns cover codex, grok, claude, and opencode using diagnostics verified
with their CLIs. A failed resume with a matching diagnostic returns `continue-session-not-found`.
OpenCode also returns this error if the emitted session id differs from the requested id, even when
the CLI exits successfully. The requested id is preserved; a fresh session is not accepted as a continuation.
For 2.x, Delegator first checks existence with `session export --sanitize` and discards its output:
the CLI can otherwise recreate a missing session under the same id. A failed check prevents the prompt
from being sent; service errors remain errors rather than being reported as a missing session.

The selected parser must expose a session id, unless the runtime preassigns one. Pi keeps
`--no-session` and has no continuation descriptor; direct-api is stateless and unsupported.
For isolated claude API-key sessions, the generated config directory stays in the root run area and
is reused by continuations. No host login or secret file is copied.
