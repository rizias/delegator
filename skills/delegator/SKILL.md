---
name: delegator
description: Dispatch well-specified coding tasks to a separate-pool worker via the delegator CLI (dlg) instead of burning your own tokens. Use when the user says "delegator", "delegate this", "hand it to a worker", asks to save tokens on a mechanical or standard coding task, or a well-specified task needs no conversation context. Do not use for trivial one-off edits, tasks needing conversation context, or security-sensitive code.
delegator-skill-version: 0.7.0
---

User files may live in this skill folder — everything except SKILL.md and references/. Before doing any work, list the files in this skill folder and read any user files: they contain the user's own rules and notes for this skill. If they disagree with this skill, the user wins.

# delegator

> **Host skill:** this teaches _you, the orchestrator_, when and how to delegate via `dlg`. It is a
> separate concern from **worker equipment** (`equip.skills` in config / a worker's `--skill`
> toggle), which loads a skill _into a spawned worker_.

`dlg` (alias `delegator`) dispatches bounded work: **you** decide and judge. Command workers use an
isolated git worktree or workspace copy; direct-api calls run in-process and return text. Git workers
see **HEAD**, not your dirty tree, so commit changes they need before dispatching. `dlg run --dirty`
instead reviews an isolated snapshot of the uncommitted tree and returns no patch. On Windows,
OpenCode 2 uses a private server (`--standalone`) by default for all runs (both Git worktrees and
`--dirty` snapshots) so its local tools release the checkout when the run ends; an explicit
`--server` in `extraArgs` takes precedence.

## When to delegate

- Do **not** configure console Antigravity, Antigravity OAuth tokens, or Antigravity proxies as a
  worker in `providers.yaml` or `runtimes.yaml`, and never probe or wire it as a worker.
  Antigravity may act as a **host** calling `dlg`, but routing Antigravity accounts through
  third-party harnesses/proxies triggered ToS ban waves (Section 6 of the Antigravity Additional
  Terms of Service, `403 PERMISSION_DENIED` suspending Antigravity / Gemini CLI / Code Assist
  access).
- Secrets / auth / payments in scope → yourself; never hand secret material to a worker.
- Trivial one-off (one read, one-line edit) → yourself; overhead beats the task.
- Needs this conversation's context → yourself, or put that context in the brief. New runs start
  cold; `dlg continue` retains the worker's own session, not the host conversation.
- Mechanical or standard implementation, fully specifiable → delegate to a cheap worker.

≤2–3 parallel runs; sequential work = **one** worker; state the batch cost before fanning out;
workers never spawn workers.

## First run and updates

Install and initialize once:

```bash
npm install --global @rizias/delegator
dlg init
```

`dlg init` creates `~/.delegator/` (`providers.yaml`, a commented `runtimes.yaml` override template,
and `secrets.yaml`). Built-in runtime defaults stay in the package; `dlg doctor` flags redundant copies.
Existing configuration files are left unchanged. In an interactive terminal, `dlg init` also asks two
choices before installing this skill: (1) scope (`global`, a specific `project` path, or a custom
path) and (2) which specific harnesses to install (`claude` → `.claude/skills`, `codex` →
`.codex/skills`, `agents` → `.agents/skills`). It never duplicates the skill across harnesses without
explicit selection.

To install directly for one harness:

```bash
dlg skill install claude-code
dlg skill install codex
dlg skill install agent-skills
```

To provision the machine:

1. Discover what this machine has: `dlg doctor` (node; `git`/`claude`/`codex` resolution; available
   workers), plus PATH for other CLIs (opencode, pi, grok…) and API-key env-var **names**
   (`OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, …). **Never** read `secrets.yaml`.
2. Confirm intent with the user in plain words — which CLIs/providers to use.
3. Write `~/.delegator/providers.yaml` with **only** what this machine has: per provider `protocol`,
   `auth`, `defaultRuntime` if ambiguous, `keyEnv: <ENV-VAR-NAME>` (a **name** — the user puts the
   key in `secrets.yaml`). Copy patterns from `examples/providers.example.yaml`; for an
   OpenAI-compatible vendor not shown there, take `baseUrl` from the vendor's API docs (ask the user).
4. Verify: `dlg providers` and `dlg plan -w <handle>`; fix any "matches multiple runtimes" by
   pinning `defaultRuntime`.

If `dlg` reports a newer version on startup, run `dlg update`. Registered skill copies refresh
automatically on the next command when the bundled version changes; user files in the skill folder
are never modified or removed.

To reconfigure from scratch: remove `~/.delegator/` (back up `secrets.yaml` first) and re-run
`dlg init`.

## How it works

**Selection = the handle.** `dlg run -w [runtime/]provider/model`:

- `-w openai-codex/gpt-6.2-sol` — uses `defaultRuntime: codex` (since `openai` + `subscription` matches both `codex` and `pi`).
- `-w opencode/opencode/big-pickle` — slash-bearing model ids are valid.
- `-w pi/openai-codex/gpt-6.2-sol` — force a runtime.
- `-w grok/grok-4.7` — use the Grok CLI's own login.
- Bare `dlg run --task "..."` (no `-w`) uses `defaults.model`.

Resolution is **provider-greedy**: `a/b/c` is provider `a` + model `b/c` when that model exists,
and only reads the leading segment as a runtime otherwise.

Optional named `workers:` profiles pin a provider and model and are selected with `-w <name>`.
They inherit model limits, tools, fallback, effort, context, price, card, and budget defaults;
explicit profile values take precedence.

**Fallback is a configured candidate chain.** A model or profile may declare `fallback: <handle>`
or `fallback: [h1, h2]`. Provider-class failures can advance to the next available candidate; task
failures, manual stops, and queue timeouts do not. An explicitly selected disabled, restricted, or
unconfigured head fails configuration checks. Recent failures only mark a worker `degraded`.
The chain is transitive and cycle-safe. Inspect it with `dlg route -w <handle>`.

**Reasoning effort** is per-task: `dlg run -w <handle> --effort <level>`, validated only when the
resolved worker declares `reasoningEffort.levels`; otherwise it is passed through. Precedence: CLI
`--effort` > model default > runtime default.

**Provider shape:** `protocol` (`anthropic` | `openai` | `opencode` | `none`) + `auth`
(`subscription` | `api-key` | `none`); runtime inferred from those, or pinned with `defaultRuntime`.
`keyEnv` is an env-var **name** only — never a key value.

Runtime inference is unambiguous **except** `openai` + `subscription`, which matches both `codex` and
`pi` → set `defaultRuntime: codex` (or `pi`). **Codex speaks only the OpenAI Responses API: a
Chat-Completions-only provider (z.ai / GLM, etc.) cannot run through the `codex` runtime** — reach it
via `claude` (its anthropic endpoint) or `api` (chat/completions) instead.

## Model economy

You are the orchestrator: you plan, write briefs, and verify. Delegate volume to a worker in a
**separate usage pool**. The billed account or subscription defines the pool, not the runtime:
a provider-backed claude worker can use another pool than the host's native Claude login.
A worker on your own account gives no usage-window relief. Grok uses its own grok.com login.
Keep at most two or three parallel runs; sequential work needs one worker. State the batch cost
before dispatching, and do not ask workers to spawn more workers. Never read `secrets.yaml` or
copy anyone's authentication tokens.

Self-review counts as delegation too: prefer separate-pool workers when practical — one `dlg run`
per review angle, or `dlg council` to cross-check the same review across different models.

Cheap-worker discipline: small self-contained units (state classes, DTOs, tests, simple hooks,
mechanical edits) — never large cross-system integration. Ask for the smallest compilable patch
first; name exact files in Scope; keep wiring, tricky logic, and architecture for yourself.

## Commands

```bash
dlg providers [--json]                 # what's available / unconfigured
dlg models <provider>                  # fetches a live model list where supported; otherwise reports why not
dlg route -w <handle>                  # resolved fallback chain + availability
dlg plan -w <handle> [-f brief.md]     # dry run: chain, context-fit — NO tokens spent
dlg run -w <handle> [-f brief.md | --task "..."] [--effort ..] [--budget 10m] [--policy review] [--no-deps] [--json]
dlg continue <runId> --task "follow-up" [--budget 10m] [--effort ..] [--json]
dlg continue --last -f followup.md --json
dlg run -w <handle> --dirty [--include-untracked] -f brief.md   # review uncommitted tree (no patch)
dlg council -w <h1>,<h2>,<h3> [-f brief.md | -m "task"] [--budget 10m] [--min-proposers 2] [--aggregate <handle>]
dlg status [id] · dlg logs <id> --tail 20 · dlg result <id> --json
dlg apply <id> · dlg undo <id>         # patch-application write paths
dlg doctor · dlg gain --history        # diagnose env · per-run savings report
dlg update                            # install the latest published CLI
```

In a sandboxed host, `dlg` writes run state to `~/.delegator`: request escalated permissions for
`dlg` commands.

**Parking a dead-key provider.** `dlg provider disable <provider> [model]` sets `disabled: true` in
`providers.yaml` so that provider (or one model) stays configured and visible as `disabled`, but is
excluded from selection, fallback, council, and runs; `dlg provider enable <provider> [model]` revives
it. On a worker's repeated auth failure (401 / expired key), ask the user first, then run it on a "yes".

## Continue a worker session

Use `dlg continue <runId>` when the follow-up needs the same worker on the same work and should end
in one combined patch: it reuses the worker session and root worktree. Only the last non-rejected
chain member can continue; a `killed-timeout` or `killed-manual` run that kept its session can.
`--last` selects the newest non-rejected run in the project.
The actual worker, model, runtime, and default effort are retained; continuation has no worker
switch or fallback. Built-in codex, grok, claude, and opencode support it in Git worktrees and `--dirty` review
snapshots when their session id and checkout remain (a `--dirty` continuation stays review-only with
no patch and keeps seeing the original snapshot). Pi, direct-api, and no-git runs do not.

`continue-unsupported` names the cause: missing runtime configuration or `session.resumeArgs`,
in-process execution, a non-Git run, or a rejected parent.
`continue-locked` means another continuation holds the chain's admission slot or a chain member
is still active. Report the reason; a locked chain can be retried after its active work finishes.
A missing session or worktree also returns a rejected child; do not silently start a cold run.
Runtime overrides inherit omitted fields, including `args` and `session`; `session: null` disables
continuation. Changed `args` without `session` warn: check the inherited resume arguments.
Runtime `command` accepts an absolute executable path to select a specific installation;
command names follow PATH directory order across executable extensions.
A configured `session.notFoundPattern` must be a valid regular expression; invalid syntax fails
configuration loading at that key path. A matching backend failure becomes
`continue-session-not-found` without a cold fallback. OpenCode 1.x and 2.x are supported; version
detection selects the effort and permission flags. OpenCode 2.x sessions are checked before sending
the prompt, because a missing session can be recreated under the same id. An OpenCode session id
different from the requested id also fails with `continue-session-not-found`.

Each child has its own result id. Its envelope identifies cumulative and incremental patches when
available. Apply uses the cumulative patch when the chain is unapplied, or the incremental patch
when the applied runs form a contiguous prefix starting at a cumulative apply and ending at the
immediate parent (including 3+ step chains). Other applied relatives conflict and list reverse
`dlg undo` order. Undo reverses the applied patch kind (even when a child canceled its parent) and
refuses while applied descendants remain. Both commands hold the chain slot and record `pendingOp`
before mutating the project; an interrupted apply or undo blocks blind retries across the chain
until you check `git status`. Unapplied descendants do not block undo. Apply a worker's patch only
with `dlg apply <id>`; never apply a diff copied from the worker's text.

Extra session checkout retention defaults to `1h` after the latest turn (`--dirty` snapshots are
always soft-pinned by that TTL, never hard-pinned by `keep` or `72h`), and automatic cross-project
worktree GC runs at most once per hour with a configurable `20GB` budget (use `dlg gc` or
`dlg clean --worktrees --all-projects` manually; use `dlg clean <rootId> --chain` to delete an
entire inactive chain; pass `--no-deps` when a run does not need `node_modules`). Cache-age warnings
start after `5m`. On Windows, opencode retains its `argv-last` delivery and its multiline limitation
through `.cmd` shims.

## Council — one task across several models

`dlg council -w <h1,h2,h3> -m "<task>"` fans one task out to several workers **in parallel** and
returns every worker's full answer + diff + tokens plus an aggregate-and-synthesize `bundle`.
`--aggregate <handle>` asks the core to aggregate and emit `final`; prefer synthesizing yourself when
you hold conversation context.

- **When:** open-ended tasks with no oracle (design, review, analysis, research).
- **Models:** prefer different strong families. The CLI requires at least two distinct handles,
  warns on same-family choices, and has no hard upper bound.
- **No config.** `--budget` applies per worker. With no explicit per-model effort, each worker
  gets its declared strongest level.
- **Quorum.** If fewer workers return usable answers than `--min-proposers` requires (default 2),
  `dlg council` reports `quorumMet: false` and `stopReason: degraded` and exits with code `4`.
- **`--cwd` = the code the council sees.** For a code review point it at the project root.
- **Envelope:** each candidate has `runId`, full `answer`, `tokens` incl. reasoning, `warnings`.

## Budget choice and recovery

Use `--budget` (wall-clock) for normal run sizing, especially for review, research, and exploration.

## Brief & envelope

The only hard brief rule is non-empty; a clear structure (Goal / Scope / Constraints / Definition
of done / Output / Forbidden) still wins. **In a review brief, ask for every finding with its
confidence and severity and filter them yourself.** On the envelope: `events.jsonl` holds every
worker line complete (`spawn:` is the exact command line; API keys show as `<secret>`), `messages`
lists every assistant message of the final attempt in order, `errors[].detail` has the full error
text and stderr, `verification.<step>.outputFile` is the full build/test/lint log (`outputTail` is a
2000-character preview). `completed` → review `patch.diff` then `dlg apply`; `partial` /
`requires-review` → review before re-running; `killed-timeout` / `killed-no-progress` → read
`stopReason` and `messages`; `killed-manual` → you stopped it; `rejected` → inspect `stopReason`
and `errors`; `failed` → inspect the error before an explicit retry. A continuation never switches
to another worker. Trust the envelope's verification block, not the worker's claims.

**Stopping a run.** `dlg kill <id>` ends it as `killed-manual` (partial patch kept, nothing retried)
and reports `terminated: true|false`; on a finished run it sends no signal. Ctrl-C / SIGTERM on
`dlg run` does the same. A hard kill of `dlg` is covered by the run's guardian that kills only this
run's worker tree when `dlg` vanishes and writes `kill-request.json` with reason `owner-died`.

**When delegator itself has a bug:** never silently work around a delegator bug and never file a
ticket behind the user's back. Stop, explain what broke, and ask the user whether they want to
report it and where (unless a user file in this skill folder defines a local reporting workflow —
follow that instead). When preparing a report, collect facts only into a paste-ready block:
`dlg --version`, `dlg doctor`, the command + handle, `status`/`stopReason`/`errors[].detail` from
`dlg result <id> --json`, and the relevant config snippet **with every key stripped** (never
`secrets.yaml`).

Never read `~/.delegator/secrets.yaml` or copy authentication tokens. Adding a key is the user's
action: `dlg key set <provider>` reads it from stdin. Legacy inline `apiKey` takes precedence;
otherwise the key resolves from `secrets.yaml` first, then `keyEnv`. Use the provider's own
environment variable name so an unrelated host key cannot become its fallback credential.
