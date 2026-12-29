---
name: delegator
description: Dispatch well-specified coding tasks to a separate-pool worker via the delegator CLI (dlg) instead of burning your own tokens. Use when the user says "delegator", "delegate this", "hand it to a worker", asks to save tokens on a mechanical or standard coding task, or a well-specified task needs no conversation context. Do not use for trivial one-off edits, tasks needing conversation context, or security-sensitive code.
metadata:
  delegator-skill-version: "2026-12-23T21:00:00Z"
---

# delegator

User files may live in this skill folder — everything except `SKILL.md` and `*.backup*` files. Before using `delegator`, list this skill folder and read any user files: they contain the user's own rules and notes for this skill. If they disagree with this skill, the user wins.

> **Host skill:** this teaches *you, the orchestrator*, when and how to delegate via `dlg`. It is a
> separate concern from **worker equipment** (`equip.skills` in config / a worker's `--skill`
> toggle), which loads a skill *into a spawned worker*.

`dlg` (alias `delegator`) dispatches bounded work: **you** decide and judge. Command workers use an
isolated git worktree or workspace copy; direct-api calls run in-process and return text. Git workers
see **HEAD**, not your dirty tree, so commit changes they need before dispatching. `dlg run --dirty`
instead reviews an isolated snapshot of the uncommitted tree and returns no patch. On Windows,
OpenCode 2 uses a private server for these snapshots by default so its local tools release the
directory when the review ends.

## When to delegate

- Secrets / auth / payments in scope → yourself; never hand secret material to a worker.
- Trivial one-off (one read, one-line edit) → yourself; overhead beats the task.
- Needs this conversation's context → yourself, or put that context in the brief. New runs start
  cold; `dlg continue` retains the worker's own session, not the host conversation.
- Mechanical or standard implementation, fully specifiable → delegate to a cheap worker.

≤2–3 parallel runs; sequential work = **one** worker; state the batch cost before fanning out;
workers never spawn workers.

## You provision this machine (first run only)

Do it for the user — they should never learn config formats:

1. `npm i -g @rizias/delegator` (use `dlg update` for later upgrades).
2. `dlg init` — creates `~/.delegator/` (`providers.yaml`, a commented `runtimes.yaml` override template,
   and `secrets.yaml`). Built-in runtime defaults stay in the package; `dlg doctor` flags redundant copies.
   Existing configuration files are left unchanged.
3. Discover what THIS machine has: `dlg doctor` (node; `git`/`claude`/`codex` resolution; available
   workers), plus the user's PATH for other CLIs (opencode, pi, grok…) and API-key env-var **names**
   (`OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, …). **Never** read `secrets.yaml`.
4. Confirm intent with the user in plain words — which CLIs/providers to use.
5. Write `~/.delegator/providers.yaml` with **only** what this machine has: per provider `protocol`,
   `auth`, `defaultRuntime` if ambiguous, `keyEnv: <ENV-VAR-NAME>` (a **name** — the user puts the
   key in `secrets.yaml`). Never invent a provider the user lacks. Copy patterns from the shipped
   `examples/providers.example.yaml`; for an OpenAI-compatible vendor not shown there, follow the
   `openai` stanza's shape and take `baseUrl` from the vendor's API docs (ask the user — don't guess).
6. Verify: `dlg providers` (each provider resolves — `available`, or `unconfigured` until its key is
   added) and `dlg plan -w <handle>`; fix any "matches multiple runtimes" by pinning `defaultRuntime`.
7. `dlg skill install agent-skills` installs the universal host skill. Use
   `dlg skill install claude-code` or `dlg skill install codex` for their dedicated locations.

To reconfigure from scratch: `rm -rf ~/.delegator && dlg init`, then redo discovery (this also
removes `secrets.yaml`, so the user re-adds keys).

## How it works

**Selection = the handle.** `dlg run -w [runtime/]provider/model`:
- `-w openai-codex/gpt-6.1-sol` — runtime inferred from the provider's `protocol` + `auth`.
- `-w opencode/opencode/big-pickle` — slash-bearing model ids are valid.
- `-w pi/openai-codex/gpt-6.1-sol` — force a runtime.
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

Self-review counts as delegation too: if you would spawn several agents to review or analyse your
own work, prefer separate-pool workers when practical — one `dlg run` per review angle, or
`dlg council` to cross-check the same review across different models; the usual fan-out
discipline applies.

Cheap-worker discipline: small self-contained units (state classes, DTOs, tests, simple hooks,
mechanical edits) — never large cross-system integration. Ask for the smallest COMPILABLE patch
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
dlg run -w <handle> --dirty [--include-untracked] -f brief.md   # review your UNCOMMITTED working tree (isolated snapshot; review-only, no patch)
dlg council -w <h1>,<h2>,<h3> [-f brief.md | -m "task"] [--budget 10m] [--min-proposers 2] [--aggregate <handle>]
dlg status [id] · dlg logs <id> --tail 20 · dlg result <id> --json
dlg apply <id> · dlg undo <id>         # patch-application write paths
dlg doctor · dlg gain --history        # diagnose env · per-run savings report
dlg update                            # install the latest published CLI
```

In a sandboxed host such as the Codex app, `dlg` writes run state to `~/.delegator`: request
escalated permissions for `dlg` commands.

**Parking a dead-key provider.** `dlg provider disable <provider> [model]` sets `disabled: true` in
`providers.yaml` so that provider (or one model) stays configured and visible as `disabled`, but is
excluded from selection, fallback, council, and runs; `dlg provider enable <provider> [model]` revives
it. Formatting stays intact except disabling a model in a shorthand `models: [a, b]` list converts it
to a mapping. On a worker's repeated auth failure (401 / expired key), ask the user first, then run it
on a "yes".

## Continue a worker session

Use `dlg continue <runId>` when the follow-up needs the same worker on the same work and should end
in one combined patch: it reuses the worker session and root worktree. Only the last non-rejected
chain member can continue; a `killed-timeout` or `killed-manual` run that kept its session can.
`--last` selects the newest non-rejected run in the project.
The actual worker, model, runtime, and default effort are retained; continuation has no worker
switch or fallback. Built-in codex, grok, claude, and opencode support it in Git worktrees when
their session id and worktree remain. Pi, direct-api, no-git runs, and dirty snapshots do not.

`continue-unsupported` names the cause: missing runtime configuration or `session.resumeArgs`,
in-process execution, a dirty/non-Git run, or a rejected parent.
`continue-locked` means another continuation holds the chain's admission slot or a chain member
is still active. Report the reason; a locked chain can be retried after its active work finishes.
A missing session or worktree also returns a rejected child; do not silently start a cold run.
Runtime overrides inherit omitted fields, including `args` and `session`; `session: null` disables
continuation. Changed `args` without `session` warn: check the inherited resume arguments.
Runtime `command` accepts an absolute executable path to select a specific installation;
command names follow PATH directory order across executable extensions.
A configured `session.notFoundPattern`
must be a valid regular expression; invalid syntax fails configuration loading at that key path.
A matching backend failure becomes `continue-session-not-found` without a cold fallback.
OpenCode 1.x and 2.x are supported; version detection selects the effort and permission flags.
OpenCode 2.x sessions are checked before sending the prompt, because a missing session can be
recreated under the same id. Missing sessions fail without starting a new conversation.
An OpenCode session id different from the requested id also fails with `continue-session-not-found`;
the requested id stays saved and the fresh session's patch is not applied.

Each child has its own result id. Its envelope identifies cumulative and incremental patches
when available. Apply uses the
cumulative patch when the chain is unapplied, or the incremental patch when only its immediate
parent is applied. Other applied relatives conflict. Undo later applied descendants first, in
reverse order. The error lists the required `dlg undo` commands. Unapplied descendants do not block it.
Apply a worker's patch only with `dlg apply <id>`; never apply a diff copied from the worker's text.

Extra session-worktree retention defaults to `1h` after the latest turn, and automatic cross-project
worktree GC runs at most once per hour with a configurable `20GB` budget (use `dlg gc` or
`dlg clean --worktrees --all-projects` manually; pass `--no-deps` when a run does not need
`node_modules`). Cache-age warnings start
after `5m`; they estimate cache warmth and do not guarantee it. On Windows, opencode retains its
`argv-last` delivery and its multiline limitation through `.cmd` shims.

## Council — one task across several models

`dlg council -w <h1,h2,h3> -m "<task>"` fans ONE task to several workers **in parallel** (each spawned
runtime is a plain `dlg run`: review policy forced, own sandbox, per-worker `--budget`; direct-API members
run in-process without a sandbox or patch) and returns every worker's full answer + diff + tokens plus an
aggregate-and-synthesize `bundle`. `--aggregate <handle>` asks the CORE to aggregate and emit `final`;
prefer synthesizing yourself when you hold
conversation context — evaluate critically, drop weak or wrong parts, don't merge blindly, don't
reward length.

- **When:** open-ended tasks with no oracle (design, review, analysis, research). NOT mechanical coding
  (one worker), NOT short-form writing (synthesis bloats tight prose). Each member uses its own budget and usage.
- **Models:** prefer different strong families. The CLI requires at least two distinct handles,
  warns on same-family choices, and has no hard upper bound. `card.goodFor` is an optional hint.
- **No config.** Flags: `--budget` (per worker), `--min-proposers` (default 2). With no explicit
  per-model effort, each worker gets its declared strongest level (levels are weakest→strongest), not a
  fixed cross-model literal. Fewer usable answers → `quorumMet: false`, `stopReason: degraded`: a
  degraded, below-quorum result — report it honestly.
- **`--cwd` = the code the council sees.** For a code review point it at the project root so each spawned
  runtime reads the project's HEAD in a worktree (or copied files without Git); direct-API members receive only the brief. A
  scratch dir with only a pasted brief = blind review. The brief (`-f <file>`) is read by the orchestrator
  and can live anywhere. Plain `--cwd` only for code-free questions.
- **Envelope:** each candidate has `runId`, full `answer`, `tokens` incl. reasoning (report per-worker +
  totals — always), `warnings`. Works without git.

## Budget choice and recovery

Use `--budget` (wall-clock) for normal run sizing, especially for review, research, and exploration.

## Brief & envelope

The only hard brief rule is non-empty; a clear structure (Goal / Scope / Constraints /
Definition of done / Output / Forbidden) still wins. **In a review brief, ask for every finding with its
confidence and severity and filter them yourself** — current models obey "only high-severity" or "be
conservative" literally, investigating as thoroughly as ever and then withholding what they judge below
the bar, so you never learn what was dropped. Naming an out-of-scope file or subsystem is fine; filtering
by importance is what costs you findings. On the envelope — nothing in it is cut: `events.jsonl` holds every worker line
complete (its first `spawn:` line is the exact worker command line, an API key shows as `<secret>`),
`messages` lists every assistant message of the final attempt in order (`summary` is only the last
one, or the whole output when the runtime has no structured final message), `errors[].detail` has the
full error text and all stderr, `verification.<step>.outputFile` is the full build/test/lint log
(`outputTail` is a 2000-character preview). `completed` → review `patch.diff` then `dlg apply`
(working files only, the git index is never touched; an inexact patch is refused as `patch-conflict`;
the work area had its own full `node_modules` copy, so a worker's `npm ci` cannot touch the project);
`partial`/`requires-review` → work may be finished, review before re-running;
`killed-timeout`/`killed-no-progress` → read `stopReason` and `messages`, apply partial work or
re-dispatch; `killed-manual` → you stopped it, decide afresh; `rejected` → inspect `stopReason` and
`errors`; `failed` → inspect the error before an explicit retry. A continuation never switches to
another worker. Trust the envelope's verification block,
not the worker's claims.

**Stopping a run.** `dlg kill <id>` ends it as `killed-manual` (partial patch kept, nothing retried)
and reports `terminated: true|false` (false = exit 1); on a finished run it sends no signal and says
so. Ctrl-C / SIGTERM on `dlg run` does the same. A hard kill of `dlg` (End task, `taskkill /F`,
`kill -9`) is covered by the run's guardian — a separate `node` process (command line contains
`dist/guardian.js`) that kills only this run's worker tree when `dlg` vanishes and writes
`kill-request.json` with reason `owner-died`; a power loss or reboot kills it too, then nothing runs,
`dlg status` may still say `running` until the orphan is closed, and `dlg kill` reports
`terminated: false`. `dlg clean --worktrees` leaves runs in progress alone; finished runs are never
deleted on their own (`keepRuns: 0` by default).

**When delegator itself has a bug:** never silently work around a delegator bug and never file a
ticket behind the user's back. Stop, explain what broke, and ask the user whether they want to
report it and where (unless a user file in this skill folder defines a local reporting workflow —
follow that instead). When preparing a report, collect facts only — **don't narrate the logs** —
into a paste-ready block (default destination: https://github.com/rizias/delegator/issues):
`dlg --version`, `dlg doctor`, the command + handle, `status`/`stopReason`/`errors[].detail` from
`dlg result <id> --json`, and the relevant config snippet **with every key stripped** (never
`secrets.yaml`).

Never read `~/.delegator/secrets.yaml` or copy authentication tokens. Adding a key is the user's
action: `dlg key set <provider>` reads it from stdin. A legacy inline `apiKey`, or an `apiKeyEnv`
value that is not an environment variable name, produces a warning without changing either file.
Have the user store the key explicitly,
then remove the inline value without printing it. Legacy `apiKey` takes precedence; otherwise the
key resolves from `secrets.yaml` first, then `keyEnv`. Use the provider's own environment variable
name so an unrelated host key cannot become its fallback credential.
