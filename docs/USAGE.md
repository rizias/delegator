# Using delegator from any host (and several at once)

The core insight: **delegator is one CLI on your machine.** Every orchestrator — Claude Code, Codex, OpenCode, Pi — drives the _same_ `dlg` binary (`delegator` is the same command) and the _same_ `~/.delegator/` config. The host is just the brain that decides; the dispatch, isolation, and bounding are identical everywhere.

See [GLOSSARY.md](GLOSSARY.md) for the public terms used here.

## Authenticate your workers first

Each worker CLI owns its **own** login. delegator only spawns that CLI; it does not log in for it.
Before first use, open the worker CLI in its own terminal and authenticate there: `claude` then
`/login`, `codex login`, `opencode auth login`, or the equivalent for your runtime.

A binary shown as found by `dlg doctor` is not the same as a logged-in worker. A missing login surfaces
as a 401 / "not logged in", and sometimes as a timeout while the CLI retries.
When several CLI installations exist, command names follow PATH order across executable extensions.
Set the runtime's `command` to an absolute executable path to select a specific installation.

Keep keys in `secrets.yaml` or a provider-specific environment variable. Legacy inline keys in
`providers.yaml` produce a warning without rewriting either file. Store the key explicitly with
`dlg key set <provider>` using stdin, then remove the inline value.

## How a host "uses" delegator

There is nothing to connect. If the host can run a shell command, it can delegate:

```bash
dlg providers --json                       # what can I use here?
dlg run -w zai/glm-5.3 -f brief.md --json  # -w is a [runtime/]provider/model handle
dlg apply <runId>                          # for patch-producing runs (not --dirty)
dlg run -w zai/glm-5.3 --dirty -f brief.md # review your UNCOMMITTED working tree (isolated snapshot; review-only)
```

Handles shown here are examples; yours depend on your config.
An optional named `workers:` profile is also accepted by `-w`. It inherits its provider/model's
limits, tools, fallback, and other model defaults; explicit profile values take precedence.

Two levels of integration, both optional:

1. **Bare CLI** — works in any agent today, zero setup. The brain runs `dlg …` like any tool.
2. **Host adapter (skill)** — teaches that specific host _when_ and _how_ to delegate, in its native format. Same CLI underneath.

| Target                                | Command                          | Where it goes                                                                            |
| ------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------- |
| Claude Code                           | `dlg skill install claude-code`  | `~/.claude/skills/delegator/`                                                            |
| Codex                                 | `dlg skill install codex`        | `~/.codex/skills/delegator/`                                                             |
| **Any Agent Skills-compatible agent** | `dlg skill install agent-skills` | `~/.agents/skills/delegator/`                                                            |
| **Literally anything else**           | `dlg skill show`                 | prints the skill — paste it into that agent's instruction file (rules, system prompt, …) |

So "I have 50 different agents" needs no 50 integrations: one `dlg skill install agent-skills` writes a host-neutral skill into `~/.agents/skills/` that every Agent Skills-compatible agent discovers, and the escape hatch `dlg skill show` covers every other format by copy-paste. The adapter is just text. The guarantee that delegator _works_ comes from the CLI; the adapter only improves _when the brain reaches for it_.

**Skills stay current on their own.** Installed skills are tracked in `~/.delegator/skills-registry.json` and carry a version stamp (`delegator-skill-version`) matching the package version. When you update the `dlg` binary, the next `dlg` command refreshes registered copies (and adopts existing global copies from earlier releases that contain a `delegator-skill-version` frontmatter stamp) without touching user files in the skill folder. Running `CI=1 dlg skill install <host>` also upgrades an existing stamped copy while leaving unrelated user files untouched. Existing user files that conflict with shipped filenames are skipped instead of overwritten. To customize the skill for one project, keep your own notes alongside `SKILL.md` or place a project skill in that project's skills folder.

## Several agents at once

Open Claude Code, Codex, and OpenCode in the same repo simultaneously — all three can delegate, because:

- They share `~/.delegator/` (providers, secrets, key pools) — one place to configure.
- Runs are grouped per project: spawned CLI runs in git projects get their own worktree, non-git CLI runs get a workspace copy, and direct-API runs have neither.
- A _provider_ runs **unbounded by default** — cap it with `maxConcurrent` (e.g. `maxConcurrent: 1` for one run at a time; a model can also cap itself with `limits.concurrent` — see [verification-model.md](verification-model.md) §1). Dispatches past a cap queue rather than overlap. Parallelism across _different_ providers/hosts is always free.
- A run id is global; `dlg status` from any host sees all runs for that project. Listing reaps a run whose owner PID is dead into terminal `failed`; it does not kill a worker process that outlived its owner.

So "I want each of them to use delegator" = install each host's adapter once (or just rely on the bare CLI). No per-host servers, no coordination.

## Council: one task, several models

For open-ended questions with no test to prove the answer (design calls, reviews, analysis), fan one
task out to several workers in parallel and let the calling agent synthesize the final answer:

```shell
dlg council -w openai-codex/gpt-6.2-sol,zai/glm-5.3,opencode/opencode/big-pickle \
  -m "Which retry strategy fits an unattended CLI?" --budget 10m --json
```

The envelope carries every worker's FULL answer, diff (if it wrote files), per-worker tokens
(including reasoning tokens) and its own run id, plus a ready synthesis prompt (`bundle`). The
command never picks a winner — the orchestrating agent (or you) reads the candidates and writes the
final. There is no council config: the model list is an argument, chosen per task. A plain folder
without git works. Headless callers can add `--aggregate <model>` to have one more worker synthesize a `final`.

If fewer workers return usable answers than `--min-proposers` requires (default 2), the envelope
reports `quorumMet: false` and `stopReason: degraded`. The command exits with code `4`, matching
other non-completed runs. Treat a lone answer as one model's opinion.

## Restricting a project to specific models

Drop a `.delegator.yaml` in the repo root (config-first; or run `dlg restrict`):

```yaml
# Only these worker handles may run in this repo
restrict:
  workers: [openai-codex/gpt-6.2-sol, zai/glm-5.3] # entries are [runtime/]provider/model handles
```

`dlg providers` marks every other worker as `restricted`. If you try to run one, `dlg run` refuses
and lists the allowed workers. Use `restrict.tiers` to limit legacy tiers.

When both global and project allow-lists are set, only entries in their intersection are allowed.
An empty list (`[]`) or two lists with no common entries deny all workers or all tiers, depending
on the field. Omitting a project list leaves the global restriction in place.

## Continue a worker session

Use `dlg continue` to correct or extend a worker's result while keeping its session and worktree:

```shell
dlg continue <runId> --task "Add the missing validation" --budget 10m --json
dlg continue --last -f followup.md --effort high
```

Pass exactly one run id or `--last`, and exactly one of `-m`, `--task`, or `-f`.
`--last` selects the newest non-rejected run in the current project. Use `--cwd <dir>` for another
project. The command also accepts `--budget`, `--effort`, `--policy`, and `--json`.

Each continuation gets a new run id linked to its parent and root. Only the chain head can continue;
a rejected attempt does not become the head. The model, runtime, worker, and default effort come from
the parent's actual result, including a worker reached through fallback. There is no `-w` or `--tier`
flag, and continuation does not fall back to another worker or a fresh session.

Built-in codex, grok, claude, and opencode sessions support continuation in git worktrees and
`--dirty` review snapshots. A completed, applied, failed, partial, or killed run can continue when
its saved session and checkout remain. Pi, direct-api, and no-git runs do not support continuation.
A `--dirty` continuation inherits `review`-only mode (no patches, verification, or apply), keeps
seeing the original snapshot even if the real project changes, and expires strictly by
`defaults.continue.keepWorktree` (never pinned by `keep` or the 72h unfinished limit). Custom command
runtimes need a `session` descriptor; see [CONFIG.md](CONFIG.md#runtime-descriptors).
OpenCode 1.x and 2.x are supported; Delegator selects the matching effort and permission flags.
Before resuming OpenCode 2.x, it verifies that the session exists without sending the new prompt.
This prevents the CLI from silently recreating a deleted session under the same id.
If OpenCode creates a new session instead of resuming the requested id, the child fails with
`continue-session-not-found`, keeping the requested session id and leaving the patch unapplied.

Human-readable output prints the session age since the parent ended. After `cacheTtlWarn` (default
`5m`), stderr warns that the provider's prompt cache may have expired. This is an estimate, not a
cache guarantee. JSON reports `continuation.sessionAgeMs` and `cacheLikelyWarm` without that warning.
On Windows, opencode keeps its existing `argv-last` prompt delivery; multiline prompts through
`.cmd` shims remain a known limitation.

The child stores two patches:

- `patch.diff` contains the whole result from the root's base commit.
- `patch.incremental.diff` contains only this continuation's changes.

`dlg apply <child>` uses the cumulative patch when the chain is unapplied. If the applied runs form a
contiguous prefix starting from a cumulative apply and ending at the immediate parent, it uses the
incremental patch (including chains of 3 or more steps). Any other applied ancestor or descendant
causes `apply-chain-conflict` and lists the required `dlg undo` commands in reverse order. `dlg undo`
reverses the patch kind that was applied (even when a child cancels its parent and the cumulative
patch is empty). It refuses to undo a run while applied descendants remain and lists their
`dlg undo` commands in reverse chain order. Unapplied descendants do not block it. An order conflict
leaves the working tree and applied flags unchanged. Both `apply` and `undo` hold the chain slot and
record an intent flag (`changes.pendingOp`) before modifying the project; if a previous apply or undo
was interrupted, both commands refuse blind retry on any chain member until you inspect `git status`
and resolve it manually.

`dlg status <id>` shows the chain and applied flags. `dlg result <id>` shows continuation metadata and
both diff statistics. `dlg logs <child>` contains only that turn's events, beginning with `continue:`
and including its `spawn:` record.

With default `keep-unfinished` retention, completed continuable worktrees remain warm for `1h`
after the latest turn ends (`defaults.continue.keepWorktree`). Automatic cross-project garbage
collection runs at most once per `worktrees.gcInterval` (`1h` default) after `dlg run`, `dlg apply`,
or `dlg council` to drop expired worktrees, dead unfinished checkouts older than
`worktrees.abandonedUnfinished` (`72h`), and oldest warm checkouts if total disk usage exceeds
`worktrees.maxBytes` (`20GB`). Run `dlg gc [--dry-run]` to invoke policy GC manually, or
`dlg clean --worktrees [--all-projects] [--dry-run]` to immediately drop all inactive checkouts while
keeping receipts (`meta.json`, `envelope.json`, `patch.diff`) usable for `dlg result`, `dlg apply`,
`dlg undo`, and `dlg gain`. Pass `--no-deps` (or `--deps none`) to `dlg run` or `dlg council` to skip
copying `node_modules` when dependencies are not needed. `keepWorktree: 0` disables extra retention,
while `on-finish` removes the worktree immediately. `dlg clean <id>` deletes a standalone finished run (along with any rejected continuation attempts
attached to it) or a single rejected continuation receipt without touching a live chain's shared
checkout. For a root or non-rejected member of a multi-step chain it refuses and points to
`dlg clean <rootId> --chain` (to remove the entire inactive chain) or `dlg clean --worktrees`
(to drop only checkouts and keep receipts). `dlg clean --all` removes inactive chains as units and
reports any skipped active chains.
A positive `keepRuns` cap prunes older finished receipt chains as whole units, but an unexpired
`continue.keepWorktree` TTL takes priority.

An impossible continuation creates a rejected child and exits `3`:

| Error type                    | Meaning                                                                                                                                  |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `continue-worktree-gone`      | The worktree was removed; start a new run.                                                                                               |
| `continue-no-session`         | No backend session id was saved.                                                                                                         |
| `continue-unsupported`        | The message names the reason: unconfigured runtime, in-process execution, missing `session.resumeArgs`, non-Git run, or rejected parent. |
| `continue-worker-unavailable` | The parent's actual worker cannot run now.                                                                                               |
| `continue-locked`             | A continuation holds the chain's admission slot, or a chain member is still active. Retry after it finishes.                             |
| `continue-not-chain-head`     | Continue the head id named in the message.                                                                                               |

If the backend no longer knows the session, the child starts and fails with exit `4`. A matching
runtime `notFoundPattern` classifies it as `continue-session-not-found`; otherwise normal worker
failure classification applies. The pattern must be a valid regular expression; invalid syntax
stops configuration loading at `runtimes.<id>.session.notFoundPattern`. It never retries as a cold run.

## Run statuses and exit codes

`dlg run` and `dlg continue` (blocking) exit with:

| Exit code | Meaning                                                                                                                      |
| --------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `0`       | Run completed; under `auto`, it is applied only when eligible                                                                |
| `1`       | Internal CLI error                                                                                                           |
| `2`       | Usage / config error                                                                                                         |
| `3`       | Terminal `rejected` result before completion (for example, no available worker or validation)                                |
| `4`       | Run finished with a NON-success status — `partial`, `requires-review`, `failed`, or `killed-*` (the envelope is still valid) |

`dlg council` exits with code `0` when quorum is met and `4` when the result is `degraded`.

**`requires-review` (exit 4):** the patch is kept but is **never auto-applied**. This happens when the worker edited a judge file — test sources, test config, CI workflows, snapshots, or fixtures — making the verification result untrustworthy (see judge-path detection in [verification-model.md](verification-model.md)). Under `policy: auto` the apply is refused. Inspect the kept worktree/patch, then `dlg apply <id>` to apply manually after review.

**Patch-loss protection:** if patch extraction fails after the worker exits cleanly, the run is `failed` (not silently `completed` with an empty diff) and the worktree is preserved for manual recovery; `dlg apply <id>` cannot apply a run with no saved patch.

Whether the heavy git checkout survives is governed by `defaults.worktreeRetention`
(default `keep-unfinished`); when extraction produces a non-empty patch, `patch.diff` is persisted
either way, so `dlg apply <id>` can apply it regardless.

| Status                                  | What it means                                                                 | Worktree kept? (default `keep-unfinished`)                                                                                            |
| --------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `completed`                             | Worker finished; auto-apply needs a saved patch and eligibility               | Continuable git sessions: kept until the continuation TTL permits cleanup. Other runs: checkout dropped, non-empty `patch.diff` kept. |
| `partial`                               | Worker exited but verification failed                                         | Yes — kept for inspection/recovery                                                                                                    |
| `requires-review`                       | Patch exists; verification not trustworthy (judge-tampered)                   | Yes                                                                                                                                   |
| `failed`                                | No usable patch, or a hard error                                              | Yes                                                                                                                                   |
| `killed-timeout` / `killed-no-progress` | Killed by a control bound                                                     | Yes                                                                                                                                   |
| `killed-manual`                         | You stopped it with `dlg kill`; the partial patch is kept, nothing is retried | Yes                                                                                                                                   |
| `rejected`                              | Terminal result before completion                                             | May be kept if work already started                                                                                                   |

## Run statistics

Every run reports statistics in `envelope.usage`: wall-clock duration (`wallClockMs`), top-level
model turns (`iterations`, when available), and token usage (`tokens.total`, including
`tokens.reasoning` when the runtime reports it). `dlg run` prints the same summary, and
`dlg result <id> [--json]` shows the stored usage for any run.

## Can a host refuse to use the skill?

Honestly: a model _can_ ignore a skill — skill/MCP invocation is probabilistic. Delegator mitigates this in layers, strongest last:

1. **The CLI is always there.** Even with no skill, the brain can run `dlg` — and the user can say "use delegator" explicitly.
2. **Adapter instruction** raises the odds the brain reaches for it on the right tasks.
3. **Project rule** (`CLAUDE.md` / `AGENTS.md` line: "for mechanical/standard coding, delegate via `dlg run`") makes it a standing instruction, not a suggestion.
4. **Hook (hard guarantee, Claude Code).** A `PreToolUse`/prompt hook can _require_ delegation for matching tasks — the harness enforces it, not the model. This is the only true guarantee and works in hosts that support hooks.

Pick the level you want per host; the CLI floor means delegator is never unavailable, only under-used at worst.
