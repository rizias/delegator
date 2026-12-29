# Model Guide — who does what

These are **priors, not measurements** — informed starting assumptions you calibrate with
`dlg gain --history` and your own outcomes. Model lineups shift fast; recheck quarterly. delegator
ships **no built-in model assignments**: every worker is a handle or named profile _you_ declared in
`~/.delegator/providers.yaml`, so read the names below as _examples_ — yours depend on your config —
and map them to your own handles.

---

## 1. Routing: you pick the worker, fallback covers the gap

delegator has **no router model**: the orchestrator (you) chooses a worker; the core only
dispatches, bounds, isolates, and verifies. Two ways to choose:

- **A handle** — `dlg run -w <handle>`, where a handle is `[runtime/]provider/model`
  (e.g. `zai/glm-5.3`, `openai-codex/gpt-6.2-sol`, `pi/openai-codex/gpt-6.2-sol`, `anthropic/claude-sonnet-5-5`). This is
  the primary path.
- **Per-model `fallback:`** — a model can declare `fallback: <handle>` (or a list). If the primary
  fails with a provider-class error, the core can advance to another available candidate.
  An explicitly selected disabled, restricted, or unconfigured head fails configuration checks.
  Recent failures only annotate a worker; they do not prevent it from running.
  `defaults.model` is the worker a bare `dlg run` uses.

Named `workers:` profiles inherit their provider/model's limits, tools, fallback, and other defaults;
explicit profile values win. Select a profile with `-w <name>` like a handle.

`dlg plan -w <handle>` and `dlg route -w <handle>` show the resolved chain, availability, and skip
reasons **without launching a worker** — use them before committing a real run.

`dlg continue <runId> --task "follow-up"` keeps the actual worker and model, with no fallback.
It supports saved codex, grok, claude, and opencode sessions in Git worktrees. Unsupported run modes
return `continue-unsupported`; an active chain returns `continue-locked`. Undo applied descendants
before their parent. Unapplied descendants do not block undo.

You still choose by **task shape**. The classes below are guidance for _which kind of worker fits_ —
not config you must create:

| Task shape                                 | Examples                                                                              | Reach for                                                                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Mechanical, fully specified                | scaffolding, DTOs, renames across files, tests from a written spec, format migrations | a fast mechanical worker (a GLM / MiMo-style handle, or `openai-codex/gpt-6-luna`)                                     |
| Standard implementation from a clean brief | a function/class to spec, CRUD endpoints, doc edits, a bugfix with a repro            | a solid mid worker (e.g. `zai/glm-5.3`, `openai-codex/gpt-6.2-sol`) at `policy: review`                                |
| The same, but the mid worker struggled     | a larger multi-step change, a refactor that spans more than it looked                 | one rung up (e.g. from `zai/glm-5.3` to `openai-codex/gpt-6.2-sol`, and only from sol to `openai-codex/gpt-6.3-astra`) |
| Hard but delegable reasoning               | cross-file refactor, bounded debugging with a repro, perf work with a profile         | a strong worker at higher `--effort` (e.g. `openai-codex/gpt-6.2-sol` high)                                            |
| Cross-vendor second opinion                | review my diff, critique this design                                                  | a worker from a _different vendor_ than the orchestrator — different blind spots                                       |
| Long-context digestion                     | analyze a giant log, summarize a whole module, repo-wide inventory                    | a large-context handle; output a summary, never a diff                                                                 |
| Context-free one-shot                      | boilerplate config, regex, SQL from a schema, sample data                             | a `mode: direct-api` handle (one HTTP call, no agent loop)                                                             |

**Never delegated** — stays with the orchestrator or its native top-tier subagents: architecture
decisions, security-sensitive changes, novel algorithms, anything where the brief would be longer than
the diff, anything needing conversation context the worker can't recover from the repo.

## 2. Decision tree for the orchestrator

Apply in order; first match wins.

1. **Sensitive scope** (touches secrets/auth/payments)? → do it yourself, or use only a worker on a
   provider you control; keep it off external clouds. delegator never copies your keys, and a worker
   only ever receives its own provider's credential — but the _judgment_ is still yours.
2. **Trivial one-off** (one read, a one-line edit, a single command)? → do it yourself; delegation
   overhead exceeds the task.
3. **Needs your session context** (depends on the conversation, on decisions written nowhere)? → do it
   yourself, or put the missing context into the brief. A new `dlg run` knows the repo and brief,
   not the host conversation. For follow-up work in an existing worker's context, use `dlg continue`.
4. **Mechanical and fully specifiable?** → a fast mechanical handle from the right pool. Write the
   spec once, precisely.
5. **Standard implementation from a clean brief?** → a mid handle, `policy: review`, with verification
   commands set. The bread-and-butter case.
6. **Hard but delegable reasoning** (a repro exists, scope is bounded)? → a strong handle at higher
   `--effort`, budget ~20m, `policy: review` or `plan-first`.
7. **Want vendor diversity on a judgment call?** → a handle from a _different_ vendor. This is where
   distinct failure modes matter.
8. **Many independent sub-tasks?** → fan out N runs (each its own worktree); integrate the patches
   yourself. Check concurrency first (§2.1).
9. **Huge artifact to digest?** → a long-context handle; the output is a summary, never a diff.

### 2.1 Fan-out discipline

Keep parallelism proportional to independent work; extra workers consume extra usage.

- Default concurrency is 2–3 runs. Raise only after `gain --history` shows a batch actually paying off.
- Fan out only over _genuinely independent_ units (separate modules/files, no shared decisions).
  Sequential work — read, then synthesize, then write — is ONE worker, not a pipeline of swarms.
- Bound the batch before launching: N runs × budget each, stated out loud. A batch is an orchestration
  decision, not a default.
- Workers should not spawn workers. The packaged claude descriptor excludes `Task`, and grok excludes
  `Agent`. Other runtimes do not share a core-wide subagent restriction.
- "50 agents built a startup overnight" is marketing until proven on your own `runs.jsonl`. Default to
  skepticism; let telemetry promote parallelism.

### 2.2 Mechanical-worker discipline

- **No large integration tasks** for mechanical workers — pure state classes, DTOs, tests, simple hooks,
  mechanics only.
- **Smallest compilable patch first**; extend a saved worker session with `dlg continue` for follow-up work.
- **Fewer files, less freedom**: exact file list in Scope, everything else in Forbidden.
- **Wiring and hard parts** go to a strong worker or stay with the orchestrator.
- **No exploration budgets**: give paths in the brief; Claude runtime workers have the `Task` tool disabled.

**Native subagents vs delegator** — the practical split when the orchestrator is Claude Code:

- Native (haiku/sonnet subagents): when the task needs harness trust, session integration, or the
  tight tool permissions you already configured. They also _share Claude's pool_.
- Delegator: separate worker pools, vendor diversity, local/open model support, and runaway protection
  with hard budgets. Your review surface is the brief plus the envelope.
- Rule of thumb: _judgment near the session → native; volume away from the session → delegator._

### 2.3 Council — fan one task across several models

When a task is open-ended with no test/oracle (design decisions, reviews, analysis, research),
`dlg council -w m1,m2,m3 -m "<task>"` is best used with 2–4 strong, different-family models in parallel;
the code requires at least two distinct handles, warns on same-family choices, and has no upper limit. It
returns every answer plus a synthesis `bundle`; the orchestrator writes the final (or a headless caller
passes `--aggregate <model>`). Each member uses its own budget and usage. Prefer one worker for a
bounded mechanical task. Full envelope: [USAGE.md](USAGE.md).

## 3. The pool rule — shared vs separate pools

**The win is about shared vs separate _usage pools_, not pricing shape.** A worker on the _same_
subscription as the orchestrator shares its usage window, so delegating to it does **not** relieve the
orchestrator's limit — the work just moves inside the same pool. A worker on a _different_ subscription
is a separate pool and genuinely buys back the orchestrator's own window.

For native subscription examples using the same CLI login:

- Orchestrator = **Claude** → `anthropic/*` (claude) workers **share** Claude's pool (no relief);
  Codex, GLM, MiMo, OpenCode are **separate** pools → delegate volume there.
- Orchestrator = **Codex** → it flips: `anthropic/*` workers become the separate pool that offloads
  Codex.

Native Claude Code and Codex subscription workers use their CLI's own login: a native
`anthropic/claude-sonnet-5-5` worker rides your installed `claude` CLI's subscription exactly the way an
`openai-codex/*` worker rides your ChatGPT/Codex login. Only API-key providers (GLM, MiMo, DeepSeek,
NVIDIA, local) read a key from `secrets.yaml`. A configured launcher can use another provider or
account; the billed account, not the runtime name, determines whether its pool is shared.

Native workers sharing the host's login give no usage-window relief; choose another configured
pool for volume. As a capability ladder: haiku ≈ mechanical, sonnet ≈ standard
engineering/docs/test interpretation, opus/Fable stays the orchestrator.

## 4. Worker priors (examples — map to your own handles)

Treat these as starting priors, not a shipped roster. Your handles and effort levels live in your
config; calibrate with `gain`.

- **GLM (Z.ai)** — fast mechanical/standard workhorse from a separate provider pool.
  Scaffolding, boilerplate, bulk edits, tests-from-spec, medium refactors. Avoid: subtle concurrency,
  security, anything underspecified.
- **MiMo (Xiaomi)** — capable mid coder with a separate pool; useful for parallel bulk work and a
  second mechanical/standard option.
- **DeepSeek** — a solid standard fallback (Flash) and the reasoning / long-context worker (Pro,
  large context). Keep hard budgets on long agentic runs.
- **Codex family (ChatGPT subscription, `codex` runtime, model set by the handle)** — a three-rung
  ladder, and the rung matters more than the vendor: `gpt-6.2-sol` is the main worker for any standard
  brief, and at high `--effort` also for hard debugging and complex refactors; `gpt-6-luna` is the
  cheap lane for mechanical, fully specified edits; `gpt-6.3-astra` is the escalation to reach for only
  when sol visibly struggles, at five times sol's price. Climb one rung at a time — the top rung costs several times the bottom one and
  buys nothing on work a lower rung already finishes. A different vendor's distinct failure modes are
  the whole point of keeping Codex for second opinions. **Note:** the `codex` runtime speaks only the OpenAI
  Responses API; a Chat-Completions-only vendor (z.ai/GLM, MiMo
  over OpenAI, …) cannot be routed through `codex`, so reach those via the `claude` or `api` runtime.
- **Native Claude (`anthropic/claude-haiku-4-5`, `anthropic/claude-sonnet-5-5`, `anthropic/claude-opus-5-5`)** — no API key;
  they authenticate through your installed `claude` CLI subscription. Subject to the pool rule above.
- **Grok (`grok/grok-4.7`)** — runs the `grok` CLI on that CLI's own grok.com login; no API key is
  stored. The example config declares 500k context; the runtime accepts reasoning effort
  `low|medium|high` (default `high`). Delegator shows its narration rather than a structured
  tool-action log.

Reasoning effort is set per worker by its runtime's own level names (e.g. claude
`low|medium|high|xhigh|max|ultracode`, codex `minimal|low|medium|high|xhigh`) via `reasoningEffort:` on the model, or
overridden per run with `--effort`. See [CONFIG.md](CONFIG.md) for the per-runtime effort catalog.

## 5. Calibration loop

1. Every run logs worker, status, duration, tokens, and verification outcome (`~/.delegator/runs.jsonl`).
2. Periodically: `dlg gain --history` — look for workers with high `partial`/`failed` rates on a kind
   of task.
3. Adjust your defaults and `fallback:` chains from those outcomes.
