---
name: delegator
description: Dispatch well-specified coding tasks to a separate-pool worker via the delegator CLI (dlg) instead of burning your own tokens. Use when the user says "delegator", "delegate this", "hand it to a worker", asks to save tokens on a mechanical or standard coding task, or a well-specified task needs no conversation context. Do not use for trivial one-off edits, tasks needing conversation context, or security-sensitive code.
metadata:
  delegator-skill-version: "2026-09-22T21:42:38Z"
---

# delegator — for a Codex orchestrator

> **Host skill:** this teaches *you, the orchestrator*, when and how to delegate via `dlg`. It is a
> separate concern from **worker equipment** (`equip.skills` in config / a worker's `--skill`
> toggle), which loads a skill *into a spawned worker*.

`dlg` (alias `delegator`) is a brainless dispatcher: **you** decide and judge; it spawns a bounded
worker in an isolated worktree for git projects or workspace copy for plain directories and returns a
result envelope. For git projects a worker sees **HEAD**, not your dirty tree, so commit before delegating work you
want a patch from — the one exception is `dlg run --dirty`, which snapshots the uncommitted tree for
review only and returns no patch.

## When to delegate

- Secrets / auth / payments in scope → yourself; never hand secret material to a worker.
- Trivial one-off (one read, one-line edit) → yourself; overhead beats the task.
- Needs this conversation's context → yourself; workers start cold (repo + brief only).
- Mechanical or standard implementation, fully specifiable → delegate to a cheap worker.

≤2–3 parallel runs; sequential work = **one** worker; state the batch cost before fanning out;
workers never spawn workers.

## You provision this machine (first run only)

Do it for the user — they should never learn config formats:

1. `npm i -g @rizias/delegator` (same command upgrades later).
2. `dlg init` — creates `~/.delegator/` (`providers.yaml`, `runtimes.yaml`, `secrets.yaml`).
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
7. `dlg skill install codex` (and `… claude-code` for the other orchestrators they use).

To reconfigure from scratch: `rm -rf ~/.delegator && dlg init`, then redo discovery (this also
removes `secrets.yaml`, so the user re-adds keys).

## How it works

**Selection = the handle.** `dlg run -w [runtime/]provider/model`:
- `-w openai-codex/gpt-5.6-luna` — runtime inferred from the provider's `protocol` + `auth`.
- `-w opencode/opencode/north-mini-code-free` — slash-bearing model ids are valid.
- `-w pi/openai-codex/gpt-5.6-luna` — force a runtime.
- `-w grok/grok-4.5` — use the Grok CLI's own login.
- Bare `dlg run --task "..."` (no `-w`) uses `defaults.model`.

  Resolution is **provider-greedy**: `a/b/c` is provider `a` + model `b/c` when that model exists,
  and only reads the leading segment as a runtime otherwise.

**Fallback is a property of the model.** A model may declare `fallback: <handle>` or
`fallback: [h1, h2]` in `providers.yaml`, tried **only** when the primary cannot run — missing key,
binary absent, disabled, or out of project scope. A recently failed worker is shown `degraded` and still
runs, so past failures never trigger it. Transitive and cycle-safe. No `fallback` →
runs or fails; then you re-dispatch. Inspect any chain with `dlg route -w <handle>`.

**Reasoning effort** is per-task: `dlg run -w <handle> --effort <level>`, validated only when the
resolved worker declares `reasoningEffort.levels`; otherwise it is passed through. Precedence: CLI
`--effort` > model default > runtime default.
For a codex-routed model, delegator turns `--effort` into codex's own flag
(`-c model_reasoning_effort="<level>"`) — you still pass `--effort`, never the `-c` flag yourself.

**Provider shape:** `protocol` (`anthropic` | `openai` | `opencode` | `none`) + `auth`
(`subscription` | `api-key` | `none`); runtime inferred from those, or pinned with `defaultRuntime`.
`keyEnv` is an env-var **name** only — never a key value.

Runtime inference is unambiguous **except** `openai` + `subscription`, which matches both `codex` and
`pi` → set `defaultRuntime: codex` (or `pi`). **Codex speaks only the OpenAI Responses API: a
Chat-Completions-only provider (z.ai / GLM, etc.) cannot run through the `codex` runtime** — reach it
via `claude` (its anthropic endpoint) or `api` (chat/completions) instead.

## Model economy

You are the orchestrator: you plan, write briefs, and verify. Delegate the **volume** to a worker in
a **separate usage pool** from your own — a worker on the same subscription as you gives zero relief.
Under a Codex orchestrator that means Claude / GLM / Grok / local / API-key models — **not** `codex/*` (same
OAuth pool). Grok uses its own grok.com login, so `grok/grok-4.5` is a separate usage pool from both
Claude and Codex. Keep ≤2–3 parallel runs; sequential work = one worker; state the batch cost before
fanning out; workers never spawn workers. Never read `secrets.yaml`; never copy anyone's auth tokens.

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
dlg run -w <handle> [-f brief.md | --task "..."] [--effort ..] [--budget 10m] [--policy review] [--json]
dlg run -w <handle> --dirty [--include-untracked] -f brief.md   # review your UNCOMMITTED working tree (isolated snapshot; review-only, no patch)
dlg council -w <h1>,<h2>,<h3> [-f brief.md | -m "task"] [--budget 10m] [--min-proposers 2] [--aggregate <handle>]
dlg status [id] · dlg logs <id> --tail 20 · dlg result <id> --json
dlg apply <id> · dlg undo <id>         # patch-application write paths
dlg doctor · dlg gain --history        # diagnose env · per-run savings report
```

**Parking a dead-key provider.** `dlg provider disable <provider> [model]` sets `disabled: true` in
`providers.yaml` so that provider (or one model) stays configured and visible as `disabled`, but is
excluded from selection, fallback, council, and runs; `dlg provider enable <provider> [model]` revives
it. Formatting stays intact except disabling a model in a shorthand `models: [a, b]` list converts it
to a mapping. On a worker's repeated auth failure (401 / expired key), ask the user first, then run it
on a "yes".

## Council — one task across several models

`dlg council -w <h1,h2,h3> -m "<task>"` fans ONE task to several workers **in parallel** (each spawned
runtime is a plain `dlg run`: review policy forced, own sandbox, per-worker `--budget`; direct-API members
run in-process without a sandbox or patch) and returns every worker's full answer + diff + tokens plus an
aggregate-and-synthesize `bundle`. `--aggregate <handle>` asks the CORE to aggregate and emit `final`;
prefer synthesizing yourself when you hold
conversation context — evaluate critically, drop weak or wrong parts, don't merge blindly, don't
reward length.

- **When:** open-ended tasks with no oracle (design, review, analysis, research). NOT mechanical coding
  (one worker), NOT short-form writing (synthesis bloats tight prose). ~4x pool tokens vs one model.
- **Models:** 2–4 DIFFERENT strong families, per task (diversity = different families; self-ensembling
  one model adds nothing measurable — 2026-07-03 evals). `card.goodFor` is an optional hint; avoid weak members (they drag the aggregate down).
- **No config.** Flags: `--budget` (per worker), `--min-proposers` (default 2). With no explicit
  per-model effort, each worker gets its declared strongest level (levels are weakest→strongest), not a
  fixed cross-model literal. Fewer usable answers → `quorumMet: false`, `stopReason: degraded`: a
  degraded, below-quorum result — report it honestly.
- **`--cwd` = the code the council sees.** For a code review point it at the project root so each spawned
  runtime reads the LIVE source in its own worktree/copy; direct-API members receive only the brief. A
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
`errors`; `failed` → one retry on a fallback, then escalate. Trust the envelope's verification block,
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

**Filing a bug (optional):** if the user wants to report a failure, collect facts only — **don't
narrate the logs** — into a paste-ready block for https://github.com/rizias/delegator/issues:
`dlg --version`, `dlg doctor`, the command + handle, `status`/`stopReason`/`errors[].detail` from
`dlg result <id> --json`, and the relevant config snippet **with every key stripped** (never
`secrets.yaml`). Filing is the user's choice, never automatic.

Keys live in `~/.delegator/secrets.yaml` — **never** read it. Adding a key is the user's action:
`echo <KEY> | dlg key set <provider>`.
