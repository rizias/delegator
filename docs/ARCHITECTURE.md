# Delegator architecture

Status: the shipped config/runtime model.

---

## 1. Roles

Delegator splits work into three roles:

| Role     | Responsibility                                                                                                               |
| -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Brain    | The current host agent writes the brief, chooses the model handle, reviews the result, and applies or rejects patches.       |
| Dispatch | `delegator` creates bounded runs, isolates work, launches runtimes, watches progress, verifies output, and writes envelopes. |
| Hands    | A command-line agent or direct API call executes one bounded task in its run context.                                        |

Core invariants:

- The core makes no LLM routing or planning decisions.
- Every run is bounded by a wall-clock budget. Spawned command runtimes additionally get stall and
  silence detection from a checkpoint watchdog; a `direct-api` run is a single abortable HTTP call,
  so wall-clock is its only bound.
- Workers are untrusted: verification and apply decisions belong to the core and the Brain, not to worker self-report.
- The common interface is the CLI plus host skills for agents.

---

## 2. Config model

The shipped user-facing registry is provider-first. The handles below are examples; yours depend on
your config:

```yaml
version: 1

defaults:
  model: anthropic/claude-opus-5-5
  policy: review
  budget: { wallClock: 15m }

privacy:
  sensitivePaths: []

providers:
  anthropic:
    protocol: anthropic
    auth: subscription
    models:
      claude-opus-5-5:
        fallback: openai/gpt-6.2-sol
```

Models live under providers and are addressed as `[runtime/]provider/model`. Routing fallback is a
per-model property:

```yaml
providers:
  openai:
    protocol: openai
    auth: api-key
    keyEnv: OPENAI_API_KEY
    models:
      gpt-6.2-sol:
        fallback:
          - opencode/opencode/big-pickle
          - local/gpt-6.2-sol
```

Provider/model handles plus `defaults.model` are the primary routing form. Optional named `workers:`
profiles inherit model defaults, including limits, tools, and fallback; explicit profile values win.
Optional `tiers:` contain an ordered `chain` with their own `fallback` mode, selected with
`dlg run --tier <name>`. Legacy provider `kind:` also loads.

`trust` and `privacy.externalWorkers` are removed. Privacy uses `privacy.sensitivePaths`; provider
selection is explicit in the Brain's chosen handle and optional model fallback chain.

### Parking a provider or model

A provider or a single model may carry `disabled: true`. A parked entry keeps its configuration and
comments but receives no work:

```yaml
providers:
  zai:
    disabled: true # whole provider parked
    models:
      glm-5.3: {}
  openai-codex:
    models:
      gpt-6.3-astra:
        disabled: true # one model parked, siblings stay live
```

Parked entries are excluded from selection, fallback chains, council membership, model discovery and
queue capacity, and a direct run against one fails with a config error naming the re-enable command.
They remain **visible** in `dlg providers` with status `disabled` — parking hides a worker from
routing, not from inspection. `dlg provider disable|enable <provider> [model]` edits the toggle line
in place; formatting and comments are preserved, except that disabling a model inside a shorthand
`models: [a, b]` list converts that list into a mapping, which is the one case that reflows.

Keys never belong in provider config. A raw `apiKey:` value, or an `apiKeyEnv:` value that is not a
valid environment variable name, in the **global** `providers.yaml` produces a warning. Loading never changes
the registry or secrets file. Move the key explicitly with `dlg key set <provider>` (key on stdin),
then remove the inline value. A project config that carries a secret is rejected outright.

---

## 3. Runtime descriptors

Runtimes are descriptors, not a hardcoded TypeScript map. The loader merges, in order:

1. packaged `runtimes.default.yaml`;
2. user `~/.delegator/runtimes.yaml`;
3. `runtimes:` declared in the loaded config.

Overrides merge by field over the packaged runtime, so omitted fields keep their built-in values.
The `env` map merges by variable name; `authEnv` inherits unless explicitly supplied (including `[]`).
An explicit `session` block replaces the whole block, and `session: null` disables continuation.
Changing `args` while inheriting `session` warns that the resume arguments may need updating too.

Built-in command runtimes are `claude`, `codex`, `opencode`, `pi`, and `grok`; `api` is the direct-api runtime.

A descriptor declares mechanism:

```yaml
runtimes:
  codex:
    mode: command
    command: codex
    protocol: openai
    auth: subscription
    args:
      - exec
      - --json
      - --sandbox
      - workspace-write
      - - -m
        - '{{model.id}}'
      - - -c
        - model_reasoning_effort="{{reasoningEffort:medium}}"
      - '-'
    prompt: { mode: stdin }
    parser: builtin:codex-exec-json-events
```

Runtime modes:

- `mode: command` spawns a process with rendered `args`, rendered `env`, an isolated `cwd`, and a
  prompt delivered by `stdin`, `argv-last`, or a temp `file`.
- `mode: direct-api` represents an in-process HTTP call using a descriptor `request` block
  (`method`, `path`, `headers`, `json`).

Parser presets are named code hooks for output formats. The shipped preset ids are:

```text
builtin:generic-lines
builtin:claude-stream-json-events
builtin:codex-exec-json-events
builtin:opencode-run-json-events
builtin:pi-json-events
builtin:grok-streaming-json-events
builtin:openai-chat        # response parser for the direct-api (openai-compatible) runtime
```

Adding a typical command-line agent is a `runtimes.yaml` block. If it can be parsed as generic line
output, `builtin:generic-lines` needs no code. A new parser preset is only needed for a novel event
format.

The trust fabric is outside runtime adapters: isolation, verification, circuit breakers, key
cooldown, concurrency, retry, fallback planning, envelopes, and apply policy are core behavior.
A runtime descriptor can launch a tool; it does not decide whether the result is trusted.

---

## 4. Routing and availability

The Brain selects a handle directly, names a tier, or lets `dlg run` use `defaults.model`.

```text
provider/model
runtime/provider/model
```

Handle resolution is provider-greedy so slash-bearing model ids address directly:

```text
opencode/opencode/big-pickle
lmstudio/liquid/lfm2.5-1.2b
pi/openai-codex/gpt-6.2-sol
grok/grok-4.7
```

Per-model `fallback` expands into an ordered candidate chain. The chain is transitive and cycle-safe;
parked (`disabled`) entries are dropped from it. The envelope records the candidate that actually ran
and any skipped candidates.

Fallback is attempted when a candidate cannot run — provider, key, runtime, or binary unavailable — and
when a run fails with a classified provider failure. A recent failure is **not** such a reason: the
circuit breaker annotates a worker, it never withholds it. **Concurrency saturation is
not a fallback trigger**: a run waits for a slot in its scope, and if the queue times out the run
ends `rejected` rather than moving down the chain. A handle that is explicitly selected but
unconfigured or disabled fails immediately with a config error instead of silently falling over.

Availability combines config validation, the `disabled` toggle, key presence, local-provider
detection, binary presence, and provider/model concurrency. Breaker state rides along as a `degraded`
annotation with its reason, and never removes a worker from selection. Local OpenAI-compatible
providers on `localhost`, `127.0.0.1`, `[::1]`, or `::1` do not require a key.

---

## 5. Run lifecycle

A run record moves through these states:

```text
queued -> preparing -> running -> collecting -> verifying -> done
```

- `preparing`: resolve handle/fallback chain, create the isolated work area (spawned runtimes only —
  a direct-api run skips it), write the brief, render runtime descriptor inputs.
- `running`: execute the command runtime or direct-api runtime, stream events, update heartbeat. For
  spawned runtimes a checkpoint watchdog runs alongside, enforcing the wall-clock budget, stall
  detection, silence detection, and process cleanup. Checkpointing is that watchdog, not a state.
- `collecting`: gather final summary, usage, diff, and stop reason.
- `verifying`: run configured build/test/lint commands in the worker's work area.
- `done`: write the envelope with status, attempts, diff, verification, usage, errors, and stop reason.

`awaiting-approval` also exists in the state vocabulary but is never entered today — see §8.

Terminal statuses include `completed`, `partial`, `requires-review`, `failed`, `killed-timeout`,
`killed-no-progress`, `killed-manual`, and `rejected`.

**Trace fidelity.** `events.jsonl` holds every line the worker wrote, each one complete: delegator
never shortens a line and never drops an event, neither in the file nor in the in-memory list the run
is judged from. The summary, token usage, failure classification and the sandbox check are computed
over all of the run's events. (Measured: the largest observed run — 29 214 events, 6.2 MB on disk —
costs 9.7 MB of memory held in full.)

The same rule covers everything derived from a run. Each verification command's complete output is
written to `verify-build.log` / `verify-test.log` / `verify-lint.log` in the run directory; the
envelope names that file in `outputFile` and keeps `outputTail` only as a 2000-character preview of
it, and a verify command is never killed for printing too much. An error entry's `detail` carries the
complete provider or worker error text, and a worker crash carries all of the worker's stderr. A
model's fallback chain is followed to its end, however long it is. When a parser has no structured
final message to report, the summary is the worker's whole standard output, not its last lines. A
failed git command reports its complete error output. Finished runs are never deleted on their own:
retention prunes only when `keepRuns` is set to a positive number. Failure classification reads the
run's whole output, not a tail of it.

**Worker messages.** Besides `summary` (the final message), the envelope carries `messages`: every
assistant message the worker produced during the final attempt, complete and in order — so a run
stopped by its budget or by `dlg kill` still hands over everything the worker had already said. A
runtime whose stream has no message boundaries (grok, opencode, generic lines) yields its text as it
arrived: one entry per uninterrupted stretch of text.

**Manual kill.** `dlg kill <runId>` first records the kill request in the run's directory and only
then terminates the worker's process tree, so the runner reports the run as `killed-manual` (never
as a worker crash), keeps the partial patch, and neither retries nor falls over to another worker.
On a run that has already finished, `dlg kill` sends no signal and says so. After killing, it checks
that the worker process is really gone and reports `terminated: true` or `false`; `false` exits 1.
On Linux and macOS, an exited process awaiting reaping by its parent is treated as terminated; a live process is not.

**Interrupt.** When the delegator process itself is asked to stop while a worker is running — Ctrl-C,
Ctrl-Break, `SIGTERM` or `SIGHUP` — it terminates the worker's process tree, keeps the partial
patch, and ends the run as `killed-manual` with the signal named in `stopReason`; nothing is retried.
This covers a stop the process can observe.

**Guardian.** A hard kill of the delegator process (Task Manager "End task", `taskkill /F`,
`kill -9`) runs no handler, and on Windows a worker started through a `.cmd` shim outlives it
(measured). So every worker spawn gets a guardian: a small separate `node` process that knows only
this run's delegator pid and this run's worker pid, checks twice a second that the delegator is
alive, and when it is gone kills the worker's process tree — on Windows including the descendants
of an already-dead shell — and records `kill-request.json` with reason `owner-died`. It exits on its
own when the worker exits. It never touches any other run, session or council member. If the
delegator and its guardian are killed together, the worker survives.

**Spawn record.** Every worker spawn is recorded in `events.jsonl` as a `system` event
`spawn: <command> <args…> (cwd: <dir>)`, written before the process starts and repeated on each
retry. The value substituted for `{{secret}}` appears as `<secret>`; every other argument is written
verbatim.

**Finalization guarantee.** Once the run record exists, it always reaches a terminal state. Any
unexpected throw is recorded as a terminal `rejected` envelope rather than leaving the run stranded
in `preparing`; a config error still propagates to the caller (exit 2) but only after the run is
closed. An explicit `--effort` level the resolved worker does not declare is a clean skipped
candidate, not a crash.

**Orphan reaping.** Every run is stamped with its owning delegator process id at creation. If that
process exits before the run finishes (crash, Ctrl-C, a killed `dlg council` parent), the next run
listing (`dlg status`) closes the run as `failed` (reason: orphaned), so a dead process never leaves
a run stuck in a non-terminal state. Reaping closes the run _record_ only; stopping a worker that
outlived its owner is the guardian's job (above).

### Worker session continuation

`dlg continue` creates a child run and reuses the root's exact recorded worktree path. The actual
parent worker, model, runtime, and effective effort are retained; the child has one candidate and no
fallback. Only the last non-rejected descendant can continue. Unsupported modes, missing sessions or
worktrees, unavailable workers, and busy chains create rejected child receipts.
Packaged codex, grok, claude, and opencode descriptors support continuation in Git worktrees and
`--dirty` review snapshots (inheriting `review`-only mode with no patches, verification, or apply).
Pi, direct-api, no-git runs, and descriptors without resume arguments return
`continue-unsupported`. Its message distinguishes missing resume arguments from unsupported run
modes, missing runtime configuration, and rejected parents.

Command descriptors own session creation and resumption through `session.preassign` and full
`session.resumeArgs`. Parsers expose backend ids. A preassigned id is persisted before spawn, and a
parsed id at its first event, so failed or killed runs can retain a usable session. Isolated claude
config directories remain in the root run area and are reused without copying a host login.
`session.notFoundPattern` must compile as a regular expression or configuration loading fails at
the full key path. A matching backend failure becomes `continue-session-not-found`.
OpenCode continuation also compares streamed session ids with the requested id; a mismatch fails
without replacing the saved session or applying the patch. Its command version is cached per process
to choose 1.x flags or 2.x model variants and automatic permissions.
For 2.x, a sanitized session export first checks existence; its stdout is discarded. This blocks
recreation under the requested id before the worker receives the follow-up prompt.

The process-safe admission slot `continue-<projectKey>-<rootId>` serializes the whole continuation
and is released in `finally`. A held slot or active chain member returns `continue-locked`.
Ordinary worker slots, retries, interruption handling, guardian processes, and orphan reaping
still apply.

For Git continuations, before spawn, the runner saves the worktree's staged Git tree as `parentTree`.
The child keeps a cumulative `patch.diff` from the root base and a `patch.incremental.diff` relative
to that tree. Dirty continuations skip `parentTree`, patch extraction, verification, and apply.
Transient retry's empty-patch gate uses the incremental patch for Git continuations. Verification
checks the cumulative worktree. Apply selects the cumulative patch for an unapplied chain, or the
incremental patch when applied runs form a contiguous prefix starting at a cumulative apply and
ending at the immediate parent (supporting 3+ step chains); other applied relatives cause
`apply-chain-conflict` listing reverse undo order. Undo resolves the patch path from
`changes.appliedPatchKind` before checking existence (so a child canceling its parent reverses cleanly).
Applied descendants block ancestor undo with the same reverse-order helper. Unapplied descendants do
not block it. Both `apply` and `undo` acquire the chain slot synchronously, reject blind retries if
any chain member records `changes.pendingOp`, and release the slot before running auto-GC.

Record and journal writes retry transient Windows lock errors (`EBUSY`/`EPERM`/`EACCES`) with bounded
backoff and remove failed `.tmp` files and meta-less directories. Streaming event appends use a short
retry budget plus cooldown so locked `events.jsonl` files never stall timers or crash callbacks;
dropped counts surface as one warning in stderr and the final envelope. The 15-second final-turn
watchdog issues `killTree` before logging. Failed `runs.jsonl` writes never overwrite a saved
terminal envelope. In `auto` mode, the terminal envelope is persisted with `pendingOp: 'applying'`
before patching and updated once after patching and cleanup before a single `runs.jsonl` append.

Run metadata stores parent/root links, session id and source, optional session config directory,
effective effort, and the parent tree. Version-1 envelopes add optional `sessionId`, `continuation`
(parent, root, depth, age, cache estimate), incremental patch fields, and applied patch kind.
Each child's event file contains only its own turn and starts with a `continue:` system event.
Metadata and envelopes are published through uniquely named temporary files and rename. If a run
record is unreadable, project worktree cleanup is skipped because it may hide a live continuation.

Continuable completed Git worktrees and `--dirty` snapshots stay warm for
`defaults.continue.keepWorktree` (`1h` default), measured from the latest turn's end; dirty snapshots
are always soft-pinned by that TTL and never hard-pinned by `keep` or the `72h` unfinished cap.
Both initial runs (including `--dirty`) and continuations hold the chain's admission slot
(`continue-<projectKey>-<rootId>`) while active, and GC, `clean`, `pruneRuns`, `apply`, and `undo`
coordinate through the same slot. Rejected continuation receipts carry no checkout path and can be
deleted singly. Multi-step chains require `dlg clean <rootId> --chain`. Two-phase reclamation moves
heavy checkouts to project-level `.reclaiming-*` trash so receipt directories delete inside the slot
while heavy removal runs outside it; pending trash retry handles both project-level and legacy
root-level trash directories. Throttled automatic cross-project GC (`worktrees.gcInterval`, default
`1h`) reclaims expired checkouts, dead unfinished Git checkouts older than
`worktrees.abandonedUnfinished` (`72h`), and oldest warm checkouts when total inactive checkout disk
exceeds `worktrees.maxBytes` (`20GB`) while keeping receipts usable. `dlg gc` triggers policy GC
manually; `dlg clean --worktrees [--all-projects] [--dry-run]` drops every non-active checkout
immediately while preserving receipts and active chains. `pruneRuns` respects active chains and
unexpired `keepWorktree` TTL before pruning older chains. `on-finish` and a zero continuation TTL
remove checkouts immediately. See [CONFIG.md](CONFIG.md#defaults) and
[USAGE.md](USAGE.md#continue-a-worker-session).

### Council fan-out

`dlg council` composes this same lifecycle N times in parallel — every member is a plain
`executeRun` (forced `review` policy, `skipPrune` so retention cannot delete an early-finished
sibling before gathering; pruning happens once after the gather). The command validates the model
list (≥2 distinct handles; same-family pairs warn), fails fast on unknown handles, and returns
candidates plus an aggregate-and-synthesize bundle.

Unless a member declares its own `reasoningEffort`, council asks each worker to think as hard as
**that worker** can: the intent resolves against the worker's own declared levels (ordered
weakest→strongest) rather than a fixed cross-model literal, so no member is sent a level its CLI
rejects.

By default the core produces no final answer — synthesis belongs to the calling agent, which holds
the conversation context. Naming an `--aggregate <handle>` runs one more worker to synthesize and
fills `final`; that is intended for headless callers, and avoiding it interactively is host policy,
not a core restriction. Hang protection is the ordinary per-run machinery; a dead member becomes a
`failed`/`killed-*` candidate with a warning, and a shortfall below `minProposers` is reported
(`quorumMet`, `stopReason: degraded`) — that degraded result may hold zero, one, or several usable
answers, and is never auto-repaired.

---

## 6. Isolation and verification

A spawned run works in an isolated copy of the target directory, never in the user's tree:

- a **git worktree** created from the current `HEAD` when the target is a git repository — workers
  see tracked files there and return a patch;
- a **copied workspace** plus a `pristine` baseline when it is not; the patch is the diff between the
  two.

`dlg apply` is the path back to the user's tree. It applies the saved patch to the working tree only
and never touches the git index: nothing is staged, and whatever was staged stays staged. If the
tree has moved so that the patch no longer applies exactly, apply changes nothing and reports
`patch-conflict`. `dlg undo` reverses the same patch the same way. A `direct-api` run is one HTTP call with no work
area and no patch.

Verification is core-owned. Project config may declare:

```yaml
verify:
  build: 'npm run build'
  test: 'npm test'
  lint: 'npm run lint'
```

Worker claims do not substitute for verification output. If a patch touches files that judge the run
itself — tests, test config, CI, snapshots, fixtures, package manifests or lockfiles — the run is
forced to `requires-review`.

Verification runs your configured build/test/lint commands inside the worker's work area. Isolation
is not an offline or network-sandbox guarantee.

Codex sandbox handling fails closed: codex runs with `--sandbox workspace-write`, and structured
file-change events are checked so paths outside the work area fail the run as isolation-unverified.
The runtime adapter does not own this policy; it is core safety behavior.

**Dependencies.** A git worktree has no `node_modules` (it is gitignored), so by default (`deps.mode: copy`)
delegator gives the work area its own **full isolated copy** of the repository root's `node_modules` —
never a link to it — using a bounded parallel copy pool (`deps.copyConcurrency`, default `16`) and
opportunistic copy-on-write (`COPYFILE_FICLONE` where the filesystem supports it). Nothing a worker or
verify command does inside the work area (`npm ci`, `rm -rf node_modules`, editing a dependency file)
can reach the project's installation. Links inside `node_modules` that point within it are recreated to
point within the copy; links that point into the repository are recreated to point at the same path
inside the work area; a link that points outside the repository (a pnpm global store, `npm link`) is
recreated as-is and named in a run warning. Pass `--no-deps` (or `--deps none` / `defaults.deps.mode: none`)
to skip copying `node_modules` altogether (0 ms, 0 bytes) for runs that do not need dependencies. The
copy is made before the worker starts; if it fails, the partial work area is removed and the run is
`rejected` with the reason `dependency copy failed: <error>`. The copied `node_modules` never enters the
patch. Only the repository root's `node_modules` is copied; nested `node_modules` of workspace packages
are not.

**Teardown safety.** Removing a work area must never follow a link out of it. Git-for-Windows
`git worktree remove --force` walks junctions and symlinks — a linked or pnpm-materialized
`node_modules` — into the real repository and deletes their targets, so delegator does **not** call
it. Teardown instead detaches every reparse point it finds (removing each as a link, never
descending into it), deletes the tree itself with `fs.rm`, and then prunes only git's admin metadata.
A containment guard refuses any path that is not a delegator worktree, and copied workspace/pristine
pairs are removed through their own lock-tolerant path. A directory held by a lock is left for a
later pass rather than failing cleanup.

---

## 7. Secrets and local state

Runtime state lives outside the repo under the delegator config/state home. API keys live in
`~/.delegator/secrets.yaml` or in environment variables named by provider `keyEnv`. Provider config
may name where to find a key; a raw key found in the global registry produces a warning with the
explicit key command (see §2), and a project config carrying a secret is rejected.

Worker environments receive only the resolved key for the selected provider. Keys are never printed
into docs, logs, envelopes, or worker briefs. Before spawning workers, verification commands, or
worktree git commands, `PATH` is deduplicated in original priority order (folding Windows case
variants such as `Path`/`PATH` into a single `PATH` key), and worker runs fail fast if the worker
CLI, `node`, `git`, attached `node_modules/.bin`, or the Windows `cmd.exe` `PATH` length limit fails
pre-flight validation.

Telemetry is local: run records and envelopes stay on the user's machine.

---

## 8. Policies

`defaults.policy` controls patch handling:

| Policy       | Behavior                                                                                              |
| ------------ | ----------------------------------------------------------------------------------------------------- |
| `review`     | Default. Never apply automatically; the Brain/user reviews and applies.                               |
| `auto`       | May apply only when verification and strict safety gates pass.                                        |
| `plan-first` | Accepted by the CLI and schema, but **not implemented** — it currently behaves exactly like `review`. |

`plan-first` is the reason `awaiting-approval` exists in the state vocabulary; no code path enters
that state today. To get a plan instead of a patch, say so in the brief — a worker told not to modify
files returns its analysis as the answer.

Sensitive-path matches, judge tampering, large diffs, verification failures, patch conflicts, and
isolation problems force manual review or failure. Threshold breaches suppress auto-apply; they do
not by themselves change a run's status.

---

## 9. Interfaces

Primary CLI commands:

```text
dlg init
dlg doctor
dlg providers [--json]
dlg models [provider]
dlg provider disable|enable <provider> [model]
dlg route [-w handle]
dlg plan [-w handle]
dlg run [-w handle] (-f brief.md | --task "text") [--budget 10m] [--effort level] [--policy p] [--no-deps] [--json]
dlg run -w handle --dirty [--include-untracked] -f brief.md    # review the UNCOMMITTED working tree (isolated snapshot; review-only)
dlg council -w <h1,h2,h3> (-f brief.md | -m "task") [--budget 10m] [--min-proposers N] [--no-deps] [--aggregate handle]
dlg status [runId]
dlg result <runId>
dlg logs <runId> [--tail N]
dlg compare-runs <runId...>
dlg apply <runId>
dlg undo <runId>
dlg kill <runId>
dlg gc [--dry-run] [--json]
dlg clean <runId | --all | --worktrees [--all-projects] [--dry-run]>

(plus key, restrict, skill, gain, queue, update — run `dlg --help` for the full set)
```
