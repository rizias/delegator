#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import packageInfo from '../package.json' with { type: 'json' };
import { getRuntimePorts } from './default-ports.js';
import type { RuntimePorts } from './ports.js';
import { Command, CommanderError } from 'commander';
import { stringify as stringifyYaml } from 'yaml';
import type {
  AnyRuntime,
  CouncilEnvelope,
  CouncilModelRef,
  DepsMode,
  Envelope,
  Policy,
  ReasoningEffort,
} from './types.js';
import { globalConfigPath, runsJournalPath } from './paths.js';
import {
  HOST_MAPPINGS,
  bundledSkillPath,
  installSkillForHost,
  keepInstalledSkillsFresh,
  runInteractiveSkillInstall,
  runUpdate,
} from './skills/setup.js';
import {
  ConfigError,
  loadConfig,
  loadPackagedRuntimes,
  loadUserRuntimes,
  loadSecretPools,
  parseDuration,
  saveSecret,
  updateProviderDisabled,
} from './config.js';
import { listWorkers, resolveRunPlan, buildPlanView, type PlanView } from './registry.js';
import { buildComparison, type ComparisonView } from './compare.js';
import { fetchProviderModels } from './models.js';
import { initConfigHome } from './scaffold.js';
import { scopeOccupancy } from './semaphore.js';
import { executeRun, executeContinue, applyRun, undoRun } from './runner.js';
import { runCouncil } from './council.js';
import { validateCleanOptions } from './worktree-gc.js';
import * as store from './runstore.js';

export interface CliDependencies {
  ports?: RuntimePorts;
  runtimes?: Record<string, AnyRuntime>;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

function cliConfigHome(base: RuntimePorts, env: NodeJS.ProcessEnv): string | undefined {
  const home = env.USERPROFILE ?? env.HOME;
  return base.configHome ?? env.DELEGATOR_HOME ?? (home ? path.join(home, '.delegator') : undefined);
}

function resolveCliDependencies(deps: CliDependencies) {
  const base = deps.ports ?? getRuntimePorts();
  const env = deps.env ?? process.env;
  const stdout =
    deps.stdout ??
    ((chunk: string) => {
      process.stdout.write(chunk);
    });
  const stderr =
    deps.stderr ??
    ((chunk: string) => {
      process.stderr.write(chunk);
    });
  const log = (message: string) => stdout(message + '\n');
  const report = (message: string) => stderr(message + '\n');
  const cwd = deps.cwd ?? process.cwd();
  const isTTY = deps.isTTY ?? Boolean(process.stdout.isTTY);
  const ports: RuntimePorts = {
    ...base,
    env,
    configHome: cliConfigHome(base, env),
    warn: base.warn ?? report,
  };
  const skillPorts = {
    fs: ports.fs,
    clock: ports.clock,
    proc: ports.proc,
    pid: ports.pid,
    warn: ports.warn,
    configHome: ports.configHome,
    homeDir: env.USERPROFILE ?? env.HOME,
    stdout,
  };
  return {
    ports,
    env,
    cwd,
    isTTY,
    stdinTTY: deps.isTTY ?? Boolean(process.stdin.isTTY),
    stdout,
    stderr,
    log,
    report,
    skillPorts,
    runtimes: deps.runtimes,
  };
}

function commandContext(deps: CliDependencies) {
  const resolved = resolveCliDependencies(deps);
  const { stdout, stderr, ports, cwd, log } = resolved;
  const program = new Command()
    .exitOverride()
    .configureOutput({ writeOut: stdout, writeErr: stderr })
    .name('dlg')
    .description(
      'delegator — dispatch bounded coding tasks from your main AI agent to separate model pools, ' +
        'then verify the patches locally (alias: delegator)',
    )
    .version(packageInfo.version, '-v, --version');
  const defineCommand = (nameAndArgs: string) =>
    program.command(nameAndArgs).option('--json', 'output machine-readable JSON');
  const emit = (data: unknown, human: () => void, json: boolean | undefined) => {
    if (json) log(JSON.stringify(data, null, 2));
    else human();
  };
  const resolveCwd = (dir: string) => path.resolve(cwd, dir);
  const readBrief = (file: string) => ports.fs.readFileSync(path.resolve(cwd, file), 'utf8');
  program.hook('preAction', (_program, action) => {
    store.setRunsProject(action.opts<{ cwd?: string }>().cwd ?? cwd, ports);
  });
  return { ...resolved, program, defineCommand, emit, resolveCwd, readBrief };
}

type CliContext = ReturnType<typeof commandContext>;

function exitWith(code: number): never {
  throw new CommanderError(code, 'dlg.exit', '');
}

function reportFailure(error: unknown, stderr: (chunk: string) => void): number {
  if (error instanceof CommanderError) return error.exitCode;
  if (error instanceof ConfigError) {
    stderr(`config error: ${error.message}\n`);
    if (error.hint) stderr(`hint: ${error.hint}\n`);
    return 2;
  }
  stderr(String(error instanceof Error ? error.message : error) + '\n');
  return 1;
}

function compareSemver(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((p) => Number.parseInt(p, 10));
  const pb = b.split(/[.-]/).map((p) => Number.parseInt(p, 10));
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

function formatTokens(total: number | undefined, reasoning: number | undefined): string {
  if (total === undefined) return '–';
  return reasoning !== undefined ? `${total} (incl. ${reasoning} reasoning)` : String(total);
}

function parseToolsList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseCouncilWorkers(value: string | undefined): CouncilModelRef[] {
  if (value === undefined) throw new ConfigError('council needs at least 2 different models — pass -w <h1,h2,...>');
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((handle) => ({ handle }));
}

function parseDepsOption(deps: string | boolean | undefined): DepsMode | undefined {
  if (deps === undefined || deps === true) return undefined;
  if (deps === false) return 'none';
  if (deps !== 'copy' && deps !== 'none') {
    throw new ConfigError(`bad --deps value "${deps}": expected copy or none`);
  }
  return deps;
}

function formatGcSkipped(skipped: store.GcReport['skipped']): string {
  const parts: string[] = [];
  if (skipped.active > 0) parts.push(`active=${skipped.active}`);
  if (skipped['continuation-ttl'] > 0) parts.push(`warm-ttl=${skipped['continuation-ttl']}`);
  if (skipped['pinned-keep'] > 0) parts.push(`pinned-keep=${skipped['pinned-keep']}`);
  if (skipped['pinned-unfinished'] > 0) parts.push(`unfinished=${skipped['pinned-unfinished']}`);
  if (skipped['unreadable-meta'] > 0) parts.push(`unreadable=${skipped['unreadable-meta']}`);
  if (skipped['legacy-unreadable-guard'] > 0) parts.push(`legacy-guard=${skipped['legacy-unreadable-guard']}`);
  if (skipped.locked > 0) parts.push(`locked=${skipped.locked}`);
  return parts.join(', ');
}

function parseNonNegativeInt(value: string, name: string): number {
  if (!/^\d+$/.test(value)) throw new ConfigError(`${name} must be a non-negative integer`);
  return Number(value);
}

function formatSessionAge(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return (
    `${Math.floor(seconds / 3600) ? `${Math.floor(seconds / 3600)}h` : ''}` +
    `${Math.floor(seconds / 60) % 60 ? `${Math.floor(seconds / 60) % 60}m` : ''}` +
    `${seconds % 60 ? `${seconds % 60}s` : seconds === 0 ? '0s' : ''}`
  );
}

function printEnvelopeHeader(env: Envelope, log: CliContext['log']): void {
  const tokens = env.usage.tokens;
  const t = tokens?.total ? `, tokens ${formatTokens(tokens.total, tokens.reasoning)}` : '';
  const it = env.usage.iterations ? `, iterations ${env.usage.iterations}` : '';
  const secs = Math.round(env.usage.wallClockMs / 1000);
  log(`run ${env.runId} — ${env.status} (worker ${env.workerId}, ${secs}s${t}${it})`);
  if (env.continuation) {
    const c = env.continuation;
    log('continuation:');
    log(`  parent: ${c.parentRunId}\n  root: ${c.rootRunId}\n  depth: ${c.depth}`);
    log(
      `  sessionId: ${c.sessionId}\n  sessionAge: ${formatSessionAge(c.sessionAgeMs)}\n` +
        `  cacheLikelyWarm: ${c.cacheLikelyWarm}`,
    );
  } else if (env.sessionId) {
    log(`session: ${env.sessionId}`);
  }
}

function printEnvelopeChanges(env: Envelope, log: CliContext['log']): void {
  if (env.changes.diffStat) log(`diff: ${env.changes.diffStat}`);
  if (env.changes.incrementalDiffStat !== undefined) {
    log(`incremental diff: ${env.changes.incrementalDiffStat || '(empty)'}`);
  }
  if (env.changes.filesTouched.length) log(`files: ${env.changes.filesTouched.join(', ')}`);
  const v = env.verification;
  log(`verification: build ${v.build.status} · test ${v.test.status} · lint ${v.lint.status}`);
  if (env.changes.patchFile) {
    log(`patch: ${env.changes.patchFile} (${env.changes.applied ? 'applied' : 'NOT applied'})`);
  }
  if (env.worktree) log(`worktree kept: ${env.worktree}`);
}

function printEnvelope(env: Envelope, log: CliContext['log']): void {
  printEnvelopeHeader(env, log);
  printEnvelopeChanges(env, log);
  for (const err of env.errors) log(`error[${err.type}]: ${err.message}`);
  log(`stop reason: ${env.stopReason}`);
  log('summary:');
  log(
    env.summary
      .split('\n')
      .map((l) => '  ' + l)
      .join('\n'),
  );
  if (env.messages && env.messages.length > 1) {
    log(
      `worker messages: ${env.messages.length} - all of them are in ` +
        `"dlg result ${env.runId} --json" under "messages"`,
    );
  }
  if (env.changes.patchFile && !env.changes.applied) log(`next: dlg apply ${env.runId}`);
}

function tokenLine(tokens: CouncilEnvelope['candidates'][number]['tokens']): string {
  return `tok ${tokens?.input ?? 0}/${tokens?.output ?? 0}/${tokens?.reasoning ?? 0}/${tokens?.total ?? 0}`;
}

function printCouncilEnvelope(env: CouncilEnvelope, log: CliContext['log']): void {
  const quorum = env.quorumMet ? 'met' : 'not met';
  log(`council ${env.councilId} — ${env.stopReason} (${env.candidates.length} workers, quorum ${quorum})`);
  for (const c of env.candidates) {
    log(`${c.workerId}  ${c.status}  ${c.durationMs}ms  ${tokenLine(c.tokens)}`);
  }
  const u = env.usage;
  log(
    `totals: calls ${u.calls}, ` +
      `tok ${u.inputTokens}/${u.outputTokens}/${u.reasoningTokens}/${u.totalTokens}, ${u.wallClockMs}ms`,
  );
  for (const w of env.warnings) log(`warning: ${w}`);
  log(env.bundle);
}

function registerSetup({ defineCommand, ports, cwd, log, emit, skillPorts, stdinTTY }: CliContext): void {
  defineCommand('init')
    .description('one-time setup: create ~/.delegator (registry + secrets templates)')
    .action(async (opts: { json?: boolean }) => {
      const r = initConfigHome(ports);
      ports.workspace.initProject(cwd);
      emit(
        {
          created: r.created,
          configPath: r.path,
          runtimesCreated: r.runtimesCreated,
          runtimesPath: r.runtimesPath,
          secretsCreated: r.secretsCreated,
          secretsPath: r.secretsPath,
        },
        () => {
          log(`config:  ${r.path} ${r.created ? '(created)' : '(already existed — left untouched)'}`);
          log(`runtimes: ${r.runtimesPath} ${r.runtimesCreated ? '(created)' : '(already existed — left untouched)'}`);
          const secretsMsg = r.secretsCreated
            ? '(created with commented examples)'
            : '(already existed — see secrets.example.yaml next to it for the format)';
          log(`secrets: ${r.secretsPath} ${secretsMsg}`);
          log('');
          log('next steps:');
          log('  1. dlg doctor                        # discovery data for agent-driven provider provisioning');
          log('  2. dlg providers                     # see which workers became available');
          log('  3. dlg skill install agent-skills    # universal skill (any Agent Skills-compatible agent)');
          log('     dlg skill install claude-code     # or: codex — for those specific orchestrators');
        },
        opts.json,
      );
      if (stdinTTY && !opts.json) {
        await runInteractiveSkillInstall(cwd, skillPorts);
      }
    });

  defineCommand('update')
    .description('self-update: npm i -g @rizias/delegator@latest')
    .action((opts: { json?: boolean }) => {
      const status = runUpdate({ ...opts, ports: skillPorts });
      if (status === 0) {
        emit(
          { updated: true, package: packageInfo.name },
          () => {
            log('updated; restart dlg');
          },
          opts.json,
        );
        return;
      }
      exitWith(status);
    });
}

function registerDiscovery({
  defineCommand,
  ports,
  cwd,
  env: environment,
  log,
  report,
  emit,
  resolveCwd,
}: CliContext): void {
  defineCommand('providers')
    .description('discovery: list workers and availability')
    .option('--cwd <dir>', "project root (applies that project's .delegator.yaml)", resolveCwd, cwd)
    .action((opts: { json?: boolean; cwd: string }) => {
      const cfg = loadConfig(opts.cwd, ports);
      for (const w of cfg.warnings ?? []) report(`warning: ${w}`);
      const infos = listWorkers(cfg, ports);
      emit(
        infos,
        () => {
          if (infos.length === 0) {
            log(
              'no workers — providers.yaml is empty. Run `dlg doctor` to see what this machine has, ' +
                'then add providers (or let your agent provision them).',
            );
            return;
          }
          for (const w of infos) {
            const reason = w.reason ? `  (${w.reason})` : '';
            const ctx = w.contextWindow ? `${Math.round(w.contextWindow / 1000)}k` : '';
            log(
              `${w.id.padEnd(13)} ${w.status.padEnd(13)} ${w.runtime.padEnd(16)} ` +
                `${(w.model ?? '').padEnd(20)} ${ctx.padEnd(6)}${reason}`,
            );
          }
        },
        opts.json,
      );
    });

  defineCommand('models [provider]')
    .description(
      'list the models a provider offers RIGHT NOW — fetched live ' +
        '(opencode CLI / provider /models API), never hardcoded',
    )
    .option('--filter <substr>', 'only show models whose id contains this substring')
    .option('--cwd <dir>', 'project root', resolveCwd, cwd)
    .action(async (provider: string | undefined, opts: { filter?: string; cwd: string; json?: boolean }) => {
      const cfg = loadConfig(opts.cwd, ports);
      const ids = provider
        ? [provider]
        : Object.entries(cfg.providers)
            .filter(([, p]) => p.disabled !== true)
            .map(([id]) => id);
      const results: Array<{ provider: string; kind: string; note?: string; models: string[] }> = [];
      for (const pid of ids) {
        const r = await fetchProviderModels(pid, cfg, { ports });
        const list = opts.filter ? r.models.filter((m) => m.includes(opts.filter!)) : r.models;
        results.push({ provider: r.provider, kind: r.kind, ...(r.note ? { note: r.note } : {}), models: list });
      }
      emit(
        results,
        () => {
          for (const r of results) {
            log(`\n# ${r.provider} (${r.kind})${r.note ? ` — ${r.note}` : ''}`);
            for (const m of r.models) log(`  ${m}`);
            if (!r.models.length && !r.note) log('  (no models returned)');
          }
        },
        opts.json,
      );
    });

  defineCommand('doctor')
    .description('diagnose environment')
    .action((opts: { json?: boolean }) => {
      const node = process.versions.node;
      const binaries = ['git', 'claude', 'codex', 'opencode', 'pi'].map((bin) => ({
        bin,
        path: ports.spawn.resolveBinary(bin),
      }));
      const env = ['OPENAI_API_KEY', 'ZAI_API_KEY', 'DEEPSEEK_API_KEY', 'NVIDIA_API_KEY'].map((name) => ({
        name,
        set: Boolean(environment[name]),
      }));
      const config = ports.fs.existsSync(globalConfigPath(ports.configHome))
        ? globalConfigPath(ports.configHome)
        : undefined;
      const loginReminder = binaries.some((b) => b.bin !== 'git' && b.path)
        ? 'A found worker CLI still needs its OWN login — delegator runs it, it does not log in for you. ' +
          'If a run fails with 401 / "not logged in" (or times out retrying), authenticate that CLI in ' +
          'your terminal first: run `claude` then /login, `codex login`, `opencode auth login`, etc.'
        : undefined;
      let doctorLoad: { warnings: string[]; infos: ReturnType<typeof listWorkers>; available: number } | undefined;
      let configError: string | undefined;
      try {
        const cfg = loadConfig(cwd, ports);
        const infos = listWorkers(cfg, ports);
        const avail = infos.filter((w) => w.status === 'available').length;
        const warnings = [...(cfg.warnings ?? [])];
        const packaged = loadPackagedRuntimes(ports.fs);
        for (const [source, entries] of [
          ['runtimes.yaml', loadUserRuntimes(ports)],
          ['providers.yaml runtimes', cfg.runtimes ?? {}],
        ] as const) {
          for (const [id, descriptor] of Object.entries(entries)) {
            if (packaged[id] && isDeepStrictEqual(descriptor, packaged[id])) {
              warnings.push(
                `runtime "${id}" in ${source} matches the built-in descriptor; ` +
                  'remove this redundant override to receive future defaults',
              );
            }
          }
        }
        doctorLoad = { warnings, infos, available: avail };
      } catch (e) {
        configError = String(e instanceof Error ? e.message : e);
      }
      emit(
        {
          node: { version: node, ok: Number(node.split('.')[0]) >= 20 },
          binaries,
          env,
          config: config ?? null,
          ...(loginReminder ? { loginReminder } : {}),
          ...(doctorLoad
            ? {
                warnings: doctorLoad.warnings,
                workers: {
                  available: doctorLoad.available,
                  total: doctorLoad.infos.length,
                  disabled: doctorLoad.infos.filter((i) => i.status === 'disabled'),
                  unavailable: doctorLoad.infos.filter((i) => i.status !== 'available' && i.status !== 'disabled'),
                },
              }
            : {}),
          ...(configError ? { configError } : {}),
        },
        () => {
          log(`node: ${node} ${compareSemver(node, '22.18') >= 0 ? 'ok' : 'TOO OLD (need >=22.18)'}`);
          for (const bin of ['git', 'claude', 'codex', 'opencode', 'pi']) {
            const p = binaries.find((b) => b.bin === bin)!.path;
            log(`${bin}: ${p ?? 'NOT FOUND'}`);
          }
          for (const name of ['OPENAI_API_KEY', 'ZAI_API_KEY', 'DEEPSEEK_API_KEY', 'NVIDIA_API_KEY']) {
            log(`${name}: ${environment[name] ? 'set' : 'not set'}`);
          }
          log(`config: ${config ?? 'missing — run: dlg init'}`);
          if (loginReminder) log(`\nlogin: ${loginReminder}`);
          if (doctorLoad) {
            for (const w of doctorLoad.warnings) log(`warning: ${w}`);
            log(`workers: ${doctorLoad.available}/${doctorLoad.infos.length} available`);
            for (const w of doctorLoad.infos.filter((i) => i.status === 'disabled')) {
              log(`  ${w.id}: disabled — ${w.reason ?? ''}`);
            }
            for (const w of doctorLoad.infos.filter((i) => i.status !== 'available' && i.status !== 'disabled')) {
              log(`  ${w.id}: ${w.status} — ${w.reason ?? ''}`);
            }
          } else {
            log(`config not loadable: ${configError}`);
          }
        },
        opts.json,
      );
    });
}

function registerProviders({ program, ports, log, emit }: CliContext): void {
  const providerCmd = program
    .command('provider')
    .description('park or revive an existing provider or model in providers.yaml');

  for (const action of ['disable', 'enable'] as const) {
    providerCmd
      .command(`${action} <provider> [model]`)
      .description(`${action} an existing provider or model without removing its config`)
      .option('--json', 'output machine-readable JSON')
      .action((provider: string, model: string | undefined, opts: { json?: boolean }) => {
        const configPath = updateProviderDisabled(provider, model, action === 'disable', ports);
        const target = model ? `model "${provider}/${model}"` : `provider "${provider}"`;
        emit(
          { action: action === 'disable' ? 'disabled' : 'enabled', provider, ...(model ? { model } : {}), configPath },
          () => {
            log(
              action === 'disable'
                ? `${target} disabled; it remains in providers.yaml but will not receive work.`
                : `${target} enabled; it is eligible for work again (existing health state is unchanged).`,
            );
          },
          opts.json,
        );
      });
  }
}

function registerKeys({ program, ports, cwd, log, report, emit, stdinTTY }: CliContext): void {
  const keyCmd = program
    .command('key')
    .description('manage provider API keys (secrets.yaml — never readable by agents)');

  function registryProviderIds(): string[] | null {
    try {
      return Object.keys(loadConfig(cwd, ports).providers);
    } catch {
      return null;
    }
  }

  function warnUnknownProvider(provider: string): void {
    const ids = registryProviderIds();
    if (ids && !ids.includes(provider)) {
      report(`warning: "${provider}" is not a provider id in providers.yaml (known: ${ids.join(', ')})`);
      report('the key is stored but will not be used until a provider with that id exists');
    }
  }

  function readKeyFromStdin(provider: string, verb: string): string {
    if (stdinTTY) {
      report(`no key on stdin. usage: echo <KEY> | dlg key ${verb} ${provider}`);
      report('(stdin keeps the key out of shell history and agent transcripts)');
      exitWith(2);
    }
    const data = ports.fs.readFileSync(0, 'utf8').trim();
    if (!data) {
      report(`empty stdin. usage: echo <KEY> | dlg key ${verb} ${provider}`);
      exitWith(2);
    }
    return data;
  }

  keyCmd
    .command('set <provider>')
    .description('replace the provider key pool with one key from stdin: echo <KEY> | dlg key set zai')
    .option('--json', 'output machine-readable JSON')
    .action((provider: string, opts: { json?: boolean }) => {
      saveSecret(provider, readKeyFromStdin(provider, 'set'), ports);
      emit(
        { provider, saved: true, mode: 'set' },
        () => {
          log(`key for "${provider}" saved to secrets.yaml (pool replaced). Never commit or share that file.`);
        },
        opts.json,
      );
      warnUnknownProvider(provider);
    });

  keyCmd
    .command('add <provider>')
    .description('append a key to the provider pool (runs rotate through the pool round-robin)')
    .option('--json', 'output machine-readable JSON')
    .action((provider: string, opts: { json?: boolean }) => {
      saveSecret(provider, readKeyFromStdin(provider, 'add'), { ...ports, append: true });
      const n = loadSecretPools(ports)[provider]?.length ?? 1;
      emit(
        { provider, saved: true, mode: 'add', keyCount: n },
        () => {
          log(`key appended: "${provider}" pool now holds ${n} key(s); runs rotate round-robin.`);
        },
        opts.json,
      );
      warnUnknownProvider(provider);
    });

  keyCmd
    .command('list')
    .description('show which providers have stored keys (values are never printed)')
    .option('--json', 'output machine-readable JSON')
    .action((opts: { json?: boolean }) => {
      const pools = loadSecretPools(ports);
      const ids = Object.keys(pools).sort();
      const registry = registryProviderIds();
      const entries = ids.map((id) => {
        const pool = pools[id]!;
        return {
          provider: id,
          keyCount: pool.length,
          first: `****${pool[0]!.slice(-4)}`,
          orphan: Boolean(registry && !registry.includes(id)),
        };
      });
      emit(
        entries,
        () => {
          if (!ids.length) {
            log('no keys stored. add one: echo <KEY> | dlg key set <provider>');
            return;
          }
          for (const entry of entries) {
            const orphan = entry.orphan ? '  [no such provider in registry!]' : '';
            log(`${entry.provider.padEnd(14)} ${entry.keyCount} key(s) (first: ${entry.first})${orphan}`);
          }
        },
        opts.json,
      );
    });
}

function registerRestrict({ defineCommand, ports, cwd, log, emit }: CliContext): void {
  defineCommand('restrict')
    .description('limit which workers/tiers this project may use (writes .delegator.yaml)')
    .option('-w, --workers <ids>', 'comma-separated worker ids to allow')
    .option('-t, --tiers <names>', 'comma-separated tier names to allow')
    .option('--clear', 'remove the restriction')
    .action((opts: { workers?: string; tiers?: string; clear?: boolean; json?: boolean }) => {
      const projPath = path.join(cwd, '.delegator.yaml');
      const block: { workers?: string[]; tiers?: string[] } = {};
      if (opts.workers)
        block.workers = opts.workers
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      if (opts.tiers)
        block.tiers = opts.tiers
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      if (ports.fs.existsSync(projPath)) {
        const yaml = opts.clear ? 'restrict: {}   # (or delete this key)' : stringifyYaml({ restrict: block }).trim();
        emit(
          { written: false, projectConfigPath: projPath, yaml },
          () => {
            log(`.delegator.yaml already exists. Set this key by hand:\n\n${yaml}`);
          },
          opts.json,
        );
        return;
      }
      const header =
        '# delegator project config — overrides ~/.delegator/providers.yaml for THIS repo.\n' +
        '# Never put API keys here (secrets live in ~/.delegator/secrets.yaml).\n\n';
      ports.fs.writeFileSync(projPath, header + (opts.clear ? '' : stringifyYaml({ restrict: block })), 'utf8');
      const cfg = loadConfig(cwd, ports);
      const avail = listWorkers(cfg, ports)
        .filter((w) => w.status === 'available')
        .map((w) => w.id);
      emit(
        { written: true, projectConfigPath: projPath, workers: avail },
        () => {
          log(`wrote ${projPath}`);
          log(`workers now usable here: ${avail.join(', ') || '(none — check ids)'}`);
        },
        opts.json,
      );
    });
}

function registerExecution({
  defineCommand,
  ports,
  cwd,
  log,
  report,
  emit,
  runtimes,
  readBrief,
  resolveCwd,
}: CliContext): void {
  interface RunCliOpts {
    worker?: string;
    tier?: string;
    briefFile?: string;
    message?: string;
    task?: string;
    policy?: string;
    budget?: string;
    effort?: string;
    tools?: string;
    dirty?: boolean;
    includeUntracked?: boolean;
    deps?: string | boolean;
    cwd: string;
    json?: boolean;
  }

  function readRunBrief(opts: Pick<RunCliOpts, 'task' | 'message' | 'briefFile'>): string {
    const brief = opts.briefFile ? readBrief(opts.briefFile) : (opts.task ?? opts.message ?? '');
    if (!brief.trim()) throw new ConfigError('no task: pass -f <file> or --task "<text>"');
    return brief;
  }

  function validateDirtyFlags(opts: Pick<RunCliOpts, 'dirty' | 'includeUntracked' | 'cwd'>): void {
    if (opts.includeUntracked && !opts.dirty) throw new ConfigError('--include-untracked requires --dirty');
    if (!opts.dirty) return;
    try {
      ports.workspace.assertGitRepo(opts.cwd);
    } catch {
      throw new ConfigError('--dirty requires a git repository');
    }
  }

  function resolveCliPolicy(rawPolicy: string | undefined, defaultPolicy: Policy): Policy {
    const policy = (rawPolicy ?? defaultPolicy) as Policy;
    if (!['auto', 'review', 'plan-first'].includes(policy)) throw new ConfigError(`bad policy: ${policy}`);
    return policy;
  }

  function buildExecuteRequestFromCli(
    opts: RunCliOpts,
    brief: string,
    policy: Policy,
    depsMode: DepsMode | undefined,
  ): Parameters<typeof executeRun>[0] {
    const budgetOverride = opts.budget ? { wallClockMs: parseDuration(opts.budget) } : {};
    const req: Parameters<typeof executeRun>[0] = {
      workerId: opts.worker,
      tier: opts.tier,
      brief,
      cwd: opts.cwd,
      policy,
      budgetOverride,
    };
    if (opts.effort) req.effortOverride = opts.effort as ReasoningEffort;
    if (opts.tools !== undefined) req.toolsOverride = parseToolsList(opts.tools) ?? [];
    if (opts.dirty) req.dirty = true;
    if (opts.includeUntracked) req.includeUntracked = true;
    if (depsMode !== undefined) req.deps = depsMode;
    return req;
  }

  async function handleRunCommand(opts: RunCliOpts): Promise<void> {
    const cfg = loadConfig(opts.cwd, ports);
    const brief = readRunBrief(opts);
    validateDirtyFlags(opts);
    const policy = resolveCliPolicy(opts.policy, cfg.defaults.policy);
    const req = buildExecuteRequestFromCli(opts, brief, policy, parseDepsOption(opts.deps));
    const env = await executeRun({ ...req, ports }, cfg, runtimes);
    emit(env, () => printEnvelope(env, log), opts.json);
    if (env.status !== 'completed') exitWith(env.status === 'rejected' ? 3 : 4);
  }

  interface ContinueCliOpts {
    last?: boolean;
    message?: string;
    task?: string;
    briefFile?: string;
    budget?: string;
    effort?: string;
    policy?: string;
    cwd: string;
    json?: boolean;
  }

  function readContinueBrief(runId: string | undefined, opts: ContinueCliOpts): string {
    if (Boolean(runId) === Boolean(opts.last)) throw new ConfigError('specify exactly one runId or --last');
    if ([opts.message, opts.task, opts.briefFile].filter((v) => v !== undefined).length !== 1) {
      throw new ConfigError('pass exactly one of -m, --task or -f');
    }
    let brief = opts.task ?? opts.message ?? '';
    if (opts.briefFile) {
      try {
        brief = readBrief(opts.briefFile);
      } catch {
        throw new ConfigError(`cannot read brief file: ${opts.briefFile}`);
      }
    }
    if (!brief.trim()) throw new ConfigError('no task: pass -f <file> or --task "<text>"');
    return brief;
  }

  function buildContinueStartLogger(
    cacheTtlWarnMs: number,
  ): (info: NonNullable<Envelope['continuation']>, worker: string) => void {
    return (info, worker) => {
      const age = formatSessionAge(info.sessionAgeMs);
      report(`continuing ${info.parentRunId} (session ${info.sessionId}, worker ${worker}) — session age ${age}`);
      if (!info.cacheLikelyWarm) {
        report(
          `warning: session idle ${age} > ${formatSessionAge(cacheTtlWarnMs)} — ` +
            'provider prompt cache likely expired; full context will be re-billed',
        );
      }
    };
  }

  async function handleContinueCommand(runId: string | undefined, opts: ContinueCliOpts): Promise<void> {
    const brief = readContinueBrief(runId, opts);

    const cfg = loadConfig(opts.cwd, ports);
    const policy = resolveCliPolicy(opts.policy, cfg.defaults.policy);
    const parentRunId =
      runId ?? store.listRuns(ports).find((m) => store.readEnvelope(m.id, ports)?.status !== 'rejected')?.id;
    if (!parentRunId) throw new ConfigError('no non-rejected run in this project');
    const req: Parameters<typeof executeContinue>[0] = { parentRunId, brief, cwd: opts.cwd, policy };
    if (opts.budget) req.budgetOverride = { wallClockMs: parseDuration(opts.budget) };
    if (opts.effort) req.effortOverride = opts.effort;
    if (!opts.json) req.onStart = buildContinueStartLogger(cfg.defaults.continue.cacheTtlWarnMs);
    const env = await executeContinue({ ...req, ports }, cfg, runtimes);
    emit(env, () => printEnvelope(env, log), opts.json);
    if (env.status !== 'completed') exitWith(env.status === 'rejected' ? 3 : 4);
  }

  defineCommand('run')
    .description(
      'delegate one task to a worker or tier. Exit codes: 0 completed, ' +
        '4 non-success run (partial/requires-review/failed/killed, envelope still valid), ' +
        '3 rejected, 2 usage/config, 1 CLI error',
    )
    .option('-w, --worker <id>', 'worker id')
    .option('-t, --tier <name>', 'tier name')
    .option('-f, --brief-file <path>', 'brief file (markdown)')
    .option('-m, --message <text>', 'inline task/brief text')
    .option('--task <text>', 'the task to do — clearer alias of -m')
    .option('--policy <policy>', 'auto | review | plan-first')
    .option('--budget <duration>', 'wall-clock budget, e.g. 10m')
    .option('--effort <level>', 'model-specific reasoning effort level (overrides the worker default)')
    .option('--tools <names>', 'comma-separated allowed tools for compatible runtimes')
    .option('--dirty', 'review the current working tree in an isolated filesystem snapshot')
    .option('--include-untracked', 'include untracked, non-ignored files in a dirty snapshot')
    .option('--no-deps', 'skip copying node_modules into the worktree (0 ms, 0 bytes)')
    .option('--deps <mode>', 'dependency provisioning mode: copy | none')
    .option('--cwd <dir>', 'project root', resolveCwd, cwd)
    .action(async (opts: RunCliOpts) => {
      await handleRunCommand(opts);
    });

  defineCommand('continue [runId]')
    .description(
      'continue the chain head in the same worker session. ' +
        'Exit codes: 0 completed, 4 non-success, 3 rejected, 2 usage/config, 1 CLI error',
    )
    .option('--last', 'continue the newest non-rejected run in this project')
    .option('-m, --message <text>', 'follow-up task')
    .option('--task <text>', 'alias of -m')
    .option('-f, --brief-file <path>', 'follow-up brief file')
    .option('--budget <duration>', 'wall-clock budget, e.g. 10m')
    .option('--effort <level>', 'reasoning effort for this turn')
    .option('--policy <policy>', 'auto | review | plan-first')
    .option('--cwd <dir>', 'project root', resolveCwd, cwd)
    .exitOverride((err) => {
      if (err.exitCode === 0) throw err;
      throw new CommanderError(2, err.code, err.message);
    })
    .action(async (runId: string | undefined, opts: ContinueCliOpts) => {
      await handleContinueCommand(runId, opts);
    });

  defineCommand('council')
    .description('run the same task across several workers and print candidate bundle')
    .option('-w, --worker <ids>', 'comma-separated worker ids')
    .option('-f, --brief-file <path>', 'brief file (markdown)')
    .option('-m, --message <text>', 'inline task/brief text')
    .option('--cwd <dir>', 'project root', resolveCwd, cwd)
    .option('--budget <duration>', 'wall-clock budget per worker, e.g. 10m')
    .option('--min-proposers <n>', 'minimum usable answers for quorum', '2')
    .option('--max-retries <n>', 'retries per worker', '0')
    .option('--aggregate <model>', 'run one final model over the bundle')
    .option('--no-deps', 'skip copying node_modules into council worktrees')
    .option('--deps <mode>', 'dependency provisioning mode: copy | none')
    .action(
      async (opts: {
        worker?: string;
        briefFile?: string;
        message?: string;
        cwd: string;
        budget?: string;
        minProposers: string;
        maxRetries: string;
        aggregate?: string;
        deps?: string | boolean;
        json?: boolean;
      }) => {
        const cfg = loadConfig(opts.cwd, ports);
        let brief = opts.message ?? '';
        if (opts.briefFile) brief = readBrief(opts.briefFile);
        if (!brief.trim()) throw new ConfigError('no task: pass -f <file> or -m "<text>"');
        const depsMode = parseDepsOption(opts.deps);
        const env = await runCouncil(
          {
            task: brief,
            cwd: opts.cwd,
            options: {
              models: parseCouncilWorkers(opts.worker),
              ...(opts.budget ? { budget: opts.budget } : {}),
              minProposers: parseNonNegativeInt(opts.minProposers, '--min-proposers'),
              maxRetriesPerWorker: parseNonNegativeInt(opts.maxRetries, '--max-retries'),
            },
            ...(opts.aggregate ? { aggregateWith: opts.aggregate } : {}),
            ...(depsMode !== undefined ? { deps: depsMode } : {}),
          },
          cfg,
          { ports, runtimes },
        );
        emit(env, () => printCouncilEnvelope(env, log), opts.json);
        if (!env.quorumMet || env.stopReason === 'degraded') exitWith(4);
      },
    );
}

function registerPlanning({ defineCommand, ports, cwd, log, emit, readBrief, resolveCwd }: CliContext): void {
  function formatPlanCandidateLine(c: PlanView['candidates'][number]): string {
    const ctx = c.contextWindow !== undefined ? `${Math.round(c.contextWindow / 1000)}k` : '—';
    const pool = c.pool ?? '—';
    const fit = c.fitsContext === undefined ? '' : c.fitsContext ? ' · fits' : ' · BRIEF OVERFLOWS WINDOW';
    const status = c.available ? `available${fit}` : (c.skipReason ?? 'unavailable');
    const price =
      c.price?.inPerMtok !== undefined ? `  $${c.price.inPerMtok}/$${c.price.outPerMtok ?? '?'} per Mtok` : '';
    return (
      `  ${c.n}. ${c.workerId.padEnd(13)} ${(c.model ?? '—').padEnd(20)} ` +
      `${(c.runtime ?? '—').padEnd(16)} ${pool.padEnd(26)} ctx ${ctx.padEnd(5)} ${status}${price}`
    );
  }

  function printPlan(v: PlanView): void {
    log(`plan: ${v.selector} · fallback: ${v.fallback}`);
    if (v.briefChars !== undefined) log(`brief: ${v.briefChars} chars (~${v.briefEstTokens} tokens est.)`);
    log('');
    for (const c of v.candidates) log(formatPlanCandidateLine(c));
    log('');
    if (v.wouldRunWorkerId) {
      const autoNote = v.fallback === 'auto' && v.candidates.length > 1;
      log(
        autoNote
          ? `would run: ${v.wouldRunWorkerId} first; falls over to the rest on a provider failure (auto).`
          : `would run: ${v.wouldRunWorkerId}.`,
      );
    } else {
      log('would run: NOTHING — no candidate is available right now (see the skip reasons above).');
    }
  }

  function printRoute(plan: ReturnType<typeof resolveRunPlan>): void {
    for (let i = 0; i < plan.candidates.length; i++) {
      const c = plan.candidates[i]!;
      const runtime = c.worker?.runtime ?? '—';
      const target = c.worker ? `${c.worker.provider}/${c.worker.model ?? '—'}` : '—';
      const status = c.available ? 'available' : (c.skipReason ?? 'unavailable');
      log(
        `${String(i + 1).padStart(2)}  ${c.workerId.padEnd(24)} ${runtime.padEnd(12)} ${target.padEnd(32)} ${status}`,
      );
    }
  }

  defineCommand('plan')
    .description(
      'dry run: show the resolved worker/chain, availability, provider pool and context-fit — ' +
        'WITHOUT spawning anything or spending tokens',
    )
    .option('-w, --worker <id>', 'worker id')
    .option('-t, --tier <name>', 'tier name')
    .option('-f, --brief-file <path>', 'brief file (markdown) — only for the context-fit estimate')
    .option('-m, --message <text>', 'inline task text — only for the context-fit estimate')
    .option('--task <text>', 'the task text — clearer alias of -m')
    .option('--cwd <dir>', 'project root', resolveCwd, cwd)
    .action(
      (opts: {
        worker?: string;
        tier?: string;
        briefFile?: string;
        message?: string;
        task?: string;
        cwd: string;
        json?: boolean;
      }) => {
        const cfg = loadConfig(opts.cwd, ports);
        let brief: string | undefined = opts.task ?? opts.message;
        if (opts.briefFile) brief = readBrief(opts.briefFile);
        const plan = resolveRunPlan(cfg, { workerId: opts.worker, tier: opts.tier }, { ports });
        const view = buildPlanView(plan, brief);
        emit(view, () => printPlan(view), opts.json);
      },
    );

  defineCommand('route')
    .description('show the resolved fallback chain for a worker handle (defaults to defaults.model)')
    .option('-w, --worker <handle>', 'worker handle (omit to use defaults.model)')
    .option('--cwd <dir>', 'project root', resolveCwd, cwd)
    .action((opts: { worker?: string; cwd: string; json?: boolean }) => {
      const cfg = loadConfig(opts.cwd, ports);
      const plan = resolveRunPlan(cfg, { workerId: opts.worker }, { tolerant: true, ports });
      emit(plan, () => printRoute(plan), opts.json);
    });
}

function registerResults({ defineCommand, ports, cwd, log, report, emit, resolveCwd }: CliContext): void {
  function printComparison(v: ComparisonView): void {
    const m = (s: string): string => (s === 'passed' ? 'ok' : s === 'failed' ? 'FAIL' : '–');
    const tok = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
    log(`comparing ${v.rows.length} run(s):\n`);
    for (const r of v.rows) {
      const wall = r.wallClockMs !== undefined ? `${Math.round(r.wallClockMs / 1000)}s` : '–';
      const tokens =
        r.tokensTotal !== undefined
          ? r.tokensReasoning !== undefined
            ? `${tok(r.tokensTotal)} (incl. ${tok(r.tokensReasoning)} reasoning)`
            : tok(r.tokensTotal)
          : '–';
      const patch = r.patchSha256 ? r.patchSha256.slice(0, 7) : '–';
      log(
        `  ${r.runId.padEnd(13)} ${r.workerId.padEnd(12)} ${r.status.padEnd(16)} ` +
          `v:${m(r.build)}/${m(r.test)}/${m(r.lint)}  files ${String(r.filesTouched).padEnd(3)} ` +
          `tok ${tokens.padEnd(6)} ${wall.padEnd(5)} patch ${patch}${r.applied ? ' APPLIED' : ''}`,
      );
    }
    log('');
    log(`  completed (apply-ready): ${v.completedRunIds.join(', ') || '—'}`);
    if (v.identicalPatchGroups.length) {
      for (const g of v.identicalPatchGroups) log(`  identical patch (byte-for-byte): ${g.join(' = ')}`);
    } else {
      log('  identical patch: none — every run produced a different patch');
    }
    if (v.fastestRunId) log(`  fastest: ${v.fastestRunId}`);
    if (v.fewestTokensRunId) log(`  fewest tokens: ${v.fewestTokensRunId}`);
  }

  defineCommand('compare-runs <ids...>')
    .description(
      'compare finished runs side by side ' +
        '(status, verification, diff, cost, identical-patch convergence) — read-only, no spawn',
    )
    .action((ids: string[], opts: { json?: boolean }) => {
      const envs = ids.map((id) => {
        const env = store.readEnvelope(id, ports);
        if (!env) throw new ConfigError(`run ${id} has no envelope yet (not finished, or unknown id)`);
        return env;
      });
      const view = buildComparison(envs);
      emit(view, () => printComparison(view), opts.json);
    });

  defineCommand('status [id]')
    .description('list runs / show one run meta')
    .option('--cwd <dir>', 'project the run belongs to (for runs started with run --cwd)', resolveCwd, cwd)
    .action((id: string | undefined, opts: { json?: boolean; cwd: string }) => {
      if (id) {
        const meta = store.readMeta(id, ports);
        const chain = store
          .runChain(id, ports)
          .filter((m) => store.readEnvelope(m.id, ports)?.status !== 'rejected')
          .map((m) => ({
            runId: m.id,
            state: m.state,
            status: store.readEnvelope(m.id, ports)?.status ?? m.state,
            applied: store.readEnvelope(m.id, ports)?.changes.applied ?? false,
          }));
        const head = store.chainHead(id, ports);
        const sessionAgeMs = head.session
          ? Math.max(0, ports.clock.now() - new Date(head.endedAt ?? head.createdAt).getTime())
          : undefined;
        emit(
          { ...meta, chain, ...(sessionAgeMs !== undefined ? { sessionAgeMs } : {}) },
          () => {
            const end = meta.endedAt ? new Date(meta.endedAt).getTime() : ports.clock.now();
            const elapsed = Math.round((end - new Date(meta.createdAt).getTime()) / 1000);
            log(`${meta.id}  ${meta.state}  worker=${meta.workerId}  elapsed=${elapsed}s`);
            log('chain:');
            for (const member of chain) log(`  ${member.runId} ${member.status} applied=${member.applied}`);
            if (sessionAgeMs !== undefined) log(`session age: ${formatSessionAge(sessionAgeMs)}`);
            const tail = store.readEventsTail(id, 3, ports);
            let lastTs: number | null = null;
            for (const l of tail) {
              try {
                lastTs = (JSON.parse(l) as { ts: number }).ts;
              } catch {}
            }
            if (lastTs !== null && !meta.endedAt) {
              log(`last activity: ${Math.round((ports.clock.now() - lastTs) / 1000)}s ago`);
            }
            for (const l of tail) {
              try {
                const ev = JSON.parse(l) as { stream: string; raw: string };
                log(`  [${ev.stream}] ${ev.raw.slice(0, 120)}`);
              } catch {}
            }
          },
          opts.json,
        );
        return;
      }
      const metas = store.listRuns(ports);
      emit(
        metas,
        () => {
          for (const m of metas.slice(0, 30)) {
            const cont = m.parentRunId ? ` ↳ continues ${m.parentRunId}` : '';
            log(`${m.id}  ${m.state.padEnd(10)} ${m.workerId.padEnd(14)} ${m.createdAt}${cont}`);
          }
          if (!metas.length) log('no runs yet');
        },
        opts.json,
      );
    });

  defineCommand('result <id>')
    .description('print the result envelope')
    .option('--cwd <dir>', 'project the run belongs to (for runs started with run --cwd)', resolveCwd, cwd)
    .action((id: string, opts: { json?: boolean; cwd: string }) => {
      const env = store.readEnvelope(id, ports);
      if (!env) {
        report(`run ${id}: no envelope yet`);
        exitWith(1);
      }
      emit(env, () => printEnvelope(env, log), opts.json);
    });

  defineCommand('logs <id>')
    .description('tail worker events')
    .option('--tail <n>', 'lines', '40')
    .option('--cwd <dir>', 'project the run belongs to (for runs started with run --cwd)', resolveCwd, cwd)
    .action((id: string, opts: { tail: string; cwd: string; json?: boolean }) => {
      const lines = store.readEventsTail(id, Number(opts.tail), ports);
      emit(
        { runId: id, tail: Number(opts.tail), lines },
        () => {
          for (const line of lines) log(line);
        },
        opts.json,
      );
    });
}

function registerChanges({ defineCommand, ports, cwd, log, report, emit, resolveCwd }: CliContext): void {
  defineCommand('apply <id>')
    .description('apply a reviewed patch to the main tree')
    .option('--cwd <dir>', 'project the run belongs to (needed for runs started with run --cwd)', resolveCwd, cwd)
    .action((id: string, opts: { cwd: string; json?: boolean }) => {
      let cfg;
      try {
        cfg = loadConfig(opts.cwd, ports);
      } catch {
        cfg = undefined;
      }
      const env = applyRun(id, cfg, ports);
      emit(
        { runId: id, applied: true, diffStat: env.changes.diffStat, filesTouched: env.changes.filesTouched },
        () => {
          log(`applied ${id}: ${env.changes.diffStat || env.changes.filesTouched.join(', ')}`);
        },
        opts.json,
      );
    });

  defineCommand('undo <id>')
    .description('roll back an applied run — reverse its patch out of the main tree')
    .option('--cwd <dir>', 'project the run belongs to (needed for runs started with run --cwd)', resolveCwd, cwd)
    .action((id: string, opts: { cwd: string; json?: boolean }) => {
      const env = undoRun(id, ports);
      emit(
        { runId: id, undone: true, diffStat: env.changes.diffStat, filesTouched: env.changes.filesTouched },
        () => {
          log(`undid ${id}: reversed ${env.changes.diffStat || env.changes.filesTouched.join(', ')}`);
        },
        opts.json,
      );
    });

  defineCommand('kill <id>')
    .description('kill a running worker (process tree)')
    .option('--cwd <dir>', 'project the run belongs to (for runs started with run --cwd)', resolveCwd, cwd)
    .action(async (id: string, opts: { cwd: string; json?: boolean }) => {
      const meta = store.readMeta(id, ports);
      if (meta.state === 'done') {
        emit(
          { runId: id, alreadyFinished: true, signalSent: false },
          () => {
            log(`run ${id} already finished - nothing to kill`);
          },
          opts.json,
        );
        return;
      }
      if (!meta.pid) {
        report(`run ${id}: no pid recorded`);
        exitWith(1);
      }
      store.requestKill(id, ports);
      const { terminated } = await ports.spawn.killTree(meta.pid, {
        clock: ports.clock,
        proc: ports.proc,
        graceMs: ports.killTreeGraceMs,
      });
      emit(
        { runId: id, pid: meta.pid, signalSent: true, terminated },
        () => {
          log(
            terminated
              ? `killed ${id} (pid ${meta.pid})`
              : `kill signal sent to ${id} (pid ${meta.pid}) but the process did not terminate`,
          );
        },
        opts.json,
      );
      if (!terminated) exitWith(1);
    });
}

function registerSkills({ program, ports, log, report, stdout, emit, skillPorts }: CliContext): void {
  const skillCmd = program
    .command('skill')
    .description(
      'install a host skill (teach an orchestrator when/how to delegate) — ' +
        'NOT the per-worker equip.skills CLI toggles',
    );

  skillCmd
    .command('show')
    .description('print the delegator SKILL.md (paste into any agent that has no installer)')
    .option('--json', 'output machine-readable JSON')
    .action((opts: { json?: boolean }) => {
      const text = ports.fs.readFileSync(bundledSkillPath(), 'utf8');
      emit(
        { text },
        () => {
          stdout(text);
        },
        opts.json,
      );
    });

  skillCmd
    .command('install <host>')
    .description('install a host skill globally — host: claude-code | codex | agent-skills')
    .option('--json', 'output machine-readable JSON')
    .action((host: string, opts: { json?: boolean }) => {
      const outcome = installSkillForHost(host, skillPorts);
      if (!outcome.ok) {
        const supported = HOST_MAPPINGS.map((h) => h.host).join(', ');
        report(`unknown host "${host}". Supported hosts: ${supported}.`);
        report('For any other agent: dlg skill show   # then paste the skill into its instruction file');
        exitWith(2);
      }
      if (!outcome.result.installed) {
        report(outcome.result.message);
        exitWith(1);
      }
      const { mapping, result } = outcome;
      emit(
        { host: mapping.host, installed: true, path: result.path },
        () => {
          log(`installed skill: ${result.path}`);
          log(mapping.installedMsg);
          log('delegator keeps it up to date automatically when you update dlg.');
        },
        opts.json,
      );
    });
}

function registerMetrics({ defineCommand, ports, cwd, log, emit }: CliContext): void {
  defineCommand('queue')
    .description('show concurrency scopes and how many slots are in use')
    .action((opts: { json?: boolean }) => {
      const cfg = loadConfig(cwd, ports);
      const providers = Object.entries(cfg.providers).filter(([, p]) => p.disabled !== true);
      const rows: Array<{ scope: string; held: number; limit: number; shared: boolean }> = [];
      for (const [pid, p] of providers) {
        const limit = p.maxConcurrent ?? 0;
        if (limit > 0 && !p.concurrencyGroup) {
          const occ = scopeOccupancy(pid, ports);
          rows.push({ scope: pid, held: occ.held, limit, shared: false });
        }
      }
      const groups = new Set(providers.map(([, p]) => p.concurrencyGroup).filter(Boolean) as string[]);
      for (const g of groups) {
        const limits = providers
          .filter(([, p]) => p.concurrencyGroup === g)
          .map(([, p]) => p.maxConcurrent ?? 0)
          .filter((n) => n > 0);
        const limit = Math.min(...limits);
        const occ = scopeOccupancy(g, ports);
        rows.push({ scope: g, held: occ.held, limit, shared: true });
      }
      emit(
        rows,
        () => {
          for (const row of rows) {
            if (row.shared) log(`${row.scope.padEnd(16)} ${row.held}/${row.limit} in use  (shared group)`);
            else log(`${row.scope.padEnd(16)} ${row.held}/${row.limit} in use`);
          }
          if (!providers.some(([, p]) => (p.maxConcurrent ?? 0) > 0)) {
            log('no concurrency limits set (all providers unbounded)');
          }
        },
        opts.json,
      );
    });

  defineCommand('gain')
    .description('local savings summary from runs.jsonl')
    .option('--history', 'show recent runs one per line')
    .action((opts: { history?: boolean; json?: boolean }) => {
      const p = runsJournalPath(ports.configHome);
      if (!ports.fs.existsSync(p)) {
        emit(
          { rows: [], totalRuns: 0 },
          () => {
            log('no runs recorded yet');
          },
          opts.json,
        );
        return;
      }
      const lines = ports.fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
      interface Row {
        ts: string;
        runId: string;
        project?: string;
        workerId: string;
        status: string;
        tokens: number | null;
        tokensReasoning?: number | null;
        wallClockMs: number;
      }
      const rows: Row[] = [];
      for (const l of lines) {
        try {
          rows.push(JSON.parse(l) as Row);
        } catch {}
      }
      if (opts.history) {
        const history = rows.slice(-20);
        emit(
          history,
          () => {
            for (const r of history) {
              const hasTokens = r.tokens !== null && r.tokens !== undefined;
              const t = hasTokens ? formatTokens(r.tokens!, r.tokensReasoning ?? undefined) : '-';
              const secs = String(Math.round((r.wallClockMs ?? 0) / 1000)).padStart(5);
              log(
                `${r.ts}  ${r.runId}  ${(r.workerId ?? '').padEnd(14)} ` +
                  `${(r.status ?? '').padEnd(12)} ${t.padStart(8)} tok  ${secs}s  ${r.project ?? '-'}`,
              );
            }
          },
          opts.json,
        );
        return;
      }
      let tokens = 0;
      let reasoning = 0;
      let sawReasoning = false;
      let ms = 0;
      const byStatus = new Map<string, number>();
      for (const r of rows) {
        byStatus.set(r.status, (byStatus.get(r.status) ?? 0) + 1);
        tokens += r.tokens ?? 0;
        if (r.tokensReasoning !== null && r.tokensReasoning !== undefined) {
          sawReasoning = true;
          reasoning += r.tokensReasoning;
        }
        ms += r.wallClockMs ?? 0;
      }
      const summary = {
        totalRuns: rows.length,
        byStatus: Object.fromEntries(byStatus.entries()),
        tokens,
        ...(sawReasoning ? { tokensReasoning: reasoning } : {}),
        wallClockMs: ms,
      };
      emit(
        summary,
        () => {
          log(`runs: ${rows.length} (${[...byStatus.entries()].map(([k, v]) => `${k}: ${v}`).join(', ')})`);
          const tokText = formatTokens(tokens, sawReasoning ? reasoning : undefined);
          log(`worker tokens consumed (≈ frontier tokens avoided, estimate): ${tokText}`);
          log(`worker wall-clock total: ${Math.round(ms / 1000)}s`);
          log('details: dlg gain --history');
        },
        opts.json,
      );
    });
}

function registerCleanup({ defineCommand, ports, cwd, log, emit }: CliContext): void {
  defineCommand('gc')
    .description(
      'run policy garbage collection across all projects ' +
        '(expired TTL, abandoned unfinished runs, global disk budget)',
    )
    .option('--dry-run', 'report what would be reclaimed without deleting anything')
    .action((opts: { dryRun?: boolean; json?: boolean }) => {
      let cfg;
      try {
        cfg = loadConfig(cwd, ports);
      } catch {
        cfg = undefined;
      }
      const r = store.gcWorktrees({
        ports,
        scope: { kind: 'global' },
        mode: 'policy',
        dryRun: Boolean(opts.dryRun),
        config: cfg,
      });
      const freedMB = Math.round(r.freedBytes / 1048576);
      const usedMB = Math.round(r.budget.usedBytes / 1048576);
      const maxMB = r.budget.maxBytes !== null ? Math.round(r.budget.maxBytes / 1048576) : null;
      emit(
        { ...r, freedMB, usedMB, maxMB },
        () => {
          if (r.busy) {
            log('gc already running in another delegator process; skipped');
            return;
          }
          const verb = r.dryRun ? 'would drop' : 'dropped';
          const freedVerb = r.dryRun ? 'would free' : 'freed';
          log(
            `${verb} ${r.dropped} heavy dir(s) across ${r.scannedProjects} project(s); ` +
              `${freedVerb} ~${freedMB} MB; receipts kept`,
          );
          const skipStr = formatGcSkipped(r.skipped);
          if (skipStr) log(`skipped: ${skipStr}`);
          if (r.pendingTrash > 0) log(`pending cleanup (locked): ${r.pendingTrash}`);
          const maxStr = maxMB !== null ? `${maxMB} MB` : 'unlimited';
          const overNote = r.budget.unmeetable ? ' (over budget: only active or pinned runs remain)' : '';
          log(`remaining worktree disk: ~${usedMB} MB / ${maxStr}${overNote}`);
        },
        opts.json,
      );
    });

  interface CleanCliOpts {
    chain?: boolean;
    all?: boolean;
    worktrees?: boolean;
    allProjects?: boolean;
    dryRun?: boolean;
    json?: boolean;
  }

  function loadConfigOptional(): ReturnType<typeof loadConfig> | undefined {
    try {
      return loadConfig(cwd, ports);
    } catch {
      return undefined;
    }
  }

  function handleCleanWorktrees(id: string | undefined, opts: CleanCliOpts): void {
    const cfg = loadConfigOptional();
    const r = store.gcWorktrees({
      ports,
      scope: opts.allProjects ? { kind: 'global' } : { kind: 'project', projectKey: store.currentProjectKey(ports) },
      mode: 'manual-all-inactive',
      dryRun: Boolean(opts.dryRun),
      config: cfg,
    });
    const freedMB = Math.round(r.freedBytes / 1048576);
    emit(
      {
        runId: id,
        scope: opts.allProjects ? 'all-projects' : store.currentProjectKey(ports),
        scannedProjects: r.scannedProjects,
        dropped: r.dropped,
        freedMB,
        skippedActive: r.skipped.active,
        skipped: r.skipped,
        pendingTrash: r.pendingTrash,
        dryRun: r.dryRun,
        busy: r.busy,
        receiptsKept: true,
      },
      () => {
        if (r.busy) {
          log('cleanup already running in another delegator process; retry shortly');
          return;
        }
        const verb = r.dryRun ? 'would drop' : 'dropped';
        const freedVerb = r.dryRun ? 'would free' : 'freed';
        const projSuffix = opts.allProjects ? ` across ${r.scannedProjects} project(s)` : '';
        log(`${verb} ${r.dropped} heavy dir(s)${projSuffix}; ${freedVerb} ~${freedMB} MB; receipts kept`);
        const skipStr = formatGcSkipped(r.skipped);
        if (skipStr) log(`skipped: ${skipStr}`);
        if (r.pendingTrash > 0) log(`pending cleanup (locked): ${r.pendingTrash}`);
      },
      opts.json,
    );
  }

  function printCleanResult(res: store.CleanResult, freedMB: number): void {
    for (const removedId of res.removed) log(`removed run: ${removedId}`);
    if (res.skippedActive.length > 0) log(`skipped active chain(s): ${res.skippedActive.join(', ')}`);
    if (res.skippedLocked.length > 0) log(`skipped locked chain(s): ${res.skippedLocked.join(', ')}`);
    if (res.pendingTrash > 0) log(`pending cleanup (locked): ${res.pendingTrash}`);
    if (res.freedBytes > 0) log(`freed ~${freedMB} MB`);
  }

  function handleCleanCommand(id: string | undefined, opts: CleanCliOpts): void {
    validateCleanOptions(id, opts);
    if (opts.worktrees) {
      handleCleanWorktrees(id, opts);
      return;
    }
    const cfg = loadConfigOptional();
    const res = opts.all
      ? store.cleanAllRuns(cfg, ports)
      : store.cleanRun(id!, { ports, chain: Boolean(opts.chain), config: cfg });
    ports.workspace.pruneWorktreeAdmin(cwd);
    if (!res.removed.length && !res.skippedActive.length && !res.skippedLocked.length) {
      emit(
        { runId: id, removed: [], skippedActive: [], skippedLocked: [], pendingTrash: 0, freedMB: 0 },
        () => {
          log(opts.all ? 'no done runs to clean' : `run ${id}: not found`);
        },
        opts.json,
      );
      return;
    }
    const freedMB = Math.round(res.freedBytes / 1048576);
    emit(
      {
        runId: id,
        removed: res.removed,
        skippedActive: res.skippedActive,
        skippedLocked: res.skippedLocked,
        pendingTrash: res.pendingTrash,
        freedMB,
      },
      () => printCleanResult(res, freedMB),
      opts.json,
    );
  }

  defineCommand('clean [id]')
    .description('reclaim run disk: drop heavy worktrees and/or whole run dirs, prune stale git worktree entries')
    .option('--chain', 'with a run id, remove the entire inactive continuation chain')
    .option('--all', 'remove every finished (done) run chain entirely, receipts included')
    .option(
      '--worktrees',
      'free disk: drop the heavy checkouts of every run that is not in progress, ' +
        'keeping receipts so gain/result/apply still work',
    )
    .option('--all-projects', 'with --worktrees, clean across every project under ~/.delegator/projects')
    .option('--dry-run', 'with --worktrees, report what would be dropped without deleting anything')
    .action((id: string | undefined, opts: CleanCliOpts) => {
      handleCleanCommand(id, opts);
    });
}

export function createProgram(deps: CliDependencies = {}): Command {
  const context = commandContext(deps);
  registerSetup(context);
  registerDiscovery(context);
  registerProviders(context);
  registerKeys(context);
  registerRestrict(context);
  registerExecution(context);
  registerPlanning(context);
  registerResults(context);
  registerChanges(context);
  registerSkills(context);
  registerMetrics(context);
  registerCleanup(context);
  return context.program;
}

async function refreshSkills(argv: readonly string[], deps: ReturnType<typeof resolveCliDependencies>): Promise<void> {
  const version = argv.includes('--version') || argv.includes('-v');
  if (deps.env.CI || version) return;
  const json = argv.includes('--json');
  const skipNotifier = !deps.isTTY || json || argv[0] === 'update';
  await keepInstalledSkillsFresh({ quiet: json, skipNotifier, ports: deps.skillPorts, notifier: deps.ports.notifier });
}

export async function runCli(argv: readonly string[], deps: CliDependencies = {}): Promise<number> {
  const resolved = resolveCliDependencies(deps);
  try {
    const program = createProgram(deps);
    await refreshSkills(argv, resolved);
    await program.parseAsync(argv, { from: 'user' });
    return 0;
  } catch (error) {
    return reportFailure(error, resolved.stderr);
  }
}

export async function runMain(): Promise<void> {
  process.exitCode = await runCli(process.argv.slice(2));
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isMain()) await runMain();
