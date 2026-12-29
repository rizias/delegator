import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { DelegatorConfig } from '../src/types.ts';
import type { RunPlan } from '../src/registry.ts';
import { assertExpectedWorkers, type ExpectedScaffoldWorker } from './helpers/batch-c.ts';
import { makeTempDir } from './helpers/temp.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-scaffold-examples-');

const { loadConfig, loadPackagedRuntimes, loadUserRuntimes, mergedRuntimeDescriptors } =
  await import('../src/config.ts');
const { resolveRunPlan, resolveWorkerHandle } = await import('../src/registry.ts');
const { initConfigHome, minimalProvidersYaml } = await import('../src/scaffold.ts');

interface ExpectedExampleConfig {
  defaultModel: string;
  fallbackHead: string;
  fallbackChain: string[];
  handles: Record<string, ExpectedScaffoldWorker>;
}

function loadAsGlobal(yaml: string): DelegatorConfig {
  const home = makeTempDir('dlg-scaffold-examples-case-');
  process.env.DELEGATOR_HOME = home;
  fs.writeFileSync(path.join(home, 'providers.yaml'), yaml, 'utf8');
  return loadConfig(home);
}

function candidateIds(plan: RunPlan): string[] {
  return plan.candidates.map((c) => c.workerId);
}

function assertCanonicalSourceShape(yaml: string): void {
  assert.doesNotMatch(yaml, /^workers\s*:/m);
  assert.doesNotMatch(yaml, /^tiers\s*:/m);
  assert.doesNotMatch(yaml, /^trust\s*:/m);
  assert.doesNotMatch(yaml, /^\s*autoApply\s*:/m);
  assert.doesNotMatch(yaml, /^\s*card\s*:/m);
}

function assertCleanFinalConfigLoads(yaml: string, expected: ExpectedExampleConfig): void {
  assertCanonicalSourceShape(yaml);
  const cfg = loadAsGlobal(yaml);
  const runtimes = mergedRuntimeDescriptors(cfg);
  assert.equal(cfg.warnings, undefined);
  assert.ok(runtimes.api);
  assert.ok(runtimes.claude);
  assert.equal(cfg.defaults.model, expected.defaultModel);
  assert.ok(cfg.defaults.model);
  assert.ok(resolveWorkerHandle(cfg.defaults.model, cfg), `defaults.model resolves: ${cfg.defaults.model}`);

  assertExpectedWorkers(expected.handles, (handle) => resolveWorkerHandle(handle, cfg) ?? undefined);

  const plan = resolveRunPlan(
    cfg,
    { workerId: expected.fallbackHead },
    {
      tolerant: true,
      spawn: {
        resolveBinary(name) {
          assert.equal(name, 'opencode');
          return name;
        },
      },
    },
  );
  assert.deepEqual(candidateIds(plan), expected.fallbackChain);
  assert.ok(plan.candidates.length > 1);
  assert.equal(plan.fallback, 'auto');
}

test('scaffold providers.yaml is an EMPTY registry that loads cleanly with no default model', () => {
  const yaml = minimalProvidersYaml();
  assertCanonicalSourceShape(yaml);
  const cfg = loadAsGlobal(yaml);
  const runtimes = mergedRuntimeDescriptors(cfg);
  assert.equal(cfg.warnings, undefined);
  assert.ok(runtimes.api);
  assert.ok(runtimes.claude);
  assert.deepEqual(cfg.providers, {});
  assert.equal(cfg.defaults.model, undefined);
  assert.equal('model' in cfg.defaults, false);
  assert.equal(cfg.defaults.policy, 'review');
  assert.equal(cfg.defaults.budget.wallClockMs, 900_000);
  assert.equal(cfg.defaults.checkpointSeconds, 90);
  assert.equal(cfg.defaults.stallSeconds, 300);
  assert.equal(cfg.defaults.silenceKillSeconds, 600);
  assert.equal(cfg.defaults.keepRuns, 0);
  assert.equal(cfg.defaults.worktreeRetention, 'keep-unfinished');
  assert.equal(cfg.defaults.retries.rateLimit, 3);
  assert.equal(cfg.defaults.retries.server, 2);
  assert.equal(cfg.defaults.breaker.failures, 3);
  assert.equal(cfg.defaults.breaker.cooldownMs, 600_000);
  assert.equal(cfg.defaults.keyCooldownMs, 900_000);
  assert.ok(cfg.privacy.sensitivePaths.length > 0);
});

test('initConfigHome creates providers.yaml and runtimes.yaml in the configured home', () => {
  const home = makeTempDir('dlg-scaffold-init-');
  process.env.DELEGATOR_HOME = home;

  const result = initConfigHome();

  assert.equal(result.created, true);
  assert.equal(result.runtimesCreated, true);
  assert.equal(path.basename(result.path), 'providers.yaml');
  assert.equal(path.basename(result.runtimesPath), 'runtimes.yaml');
  assert.equal(fs.existsSync(path.join(home, 'providers.yaml')), true);
  assert.equal(fs.existsSync(path.join(home, 'runtimes.yaml')), true);
  assertCanonicalSourceShape(fs.readFileSync(path.join(home, 'providers.yaml'), 'utf8'));
  const template = fs.readFileSync(result.runtimesPath, 'utf8');
  assert.ok(template.split(/\r?\n/).every((line) => !line.trim() || line.startsWith('#')));
  assert.match(template, /command: custom-codex/);
  assert.deepEqual(loadUserRuntimes(), {});
  assert.deepEqual(mergedRuntimeDescriptors(loadConfig(home)), loadPackagedRuntimes());
  const override = 'runtimes:\n  codex:\n    command: custom-codex\n';
  fs.writeFileSync(result.runtimesPath, override);
  assert.equal(initConfigHome().runtimesCreated, false);
  assert.equal(fs.readFileSync(result.runtimesPath, 'utf8'), override);
});

test('examples/providers.example.yaml loads cleanly with default model handles and fallback chain', () => {
  const example = fs.readFileSync(path.resolve('examples/providers.example.yaml'), 'utf8');
  assert.doesNotThrow(() =>
    assertCleanFinalConfigLoads(example, {
      defaultModel: 'anthropic/claude-opus-5-5',
      fallbackHead: 'openai/gpt-6.2-sol',
      fallbackChain: ['openai/gpt-6.2-sol', 'opencode/opencode/big-pickle', 'local/gpt-6.2-sol'],
      handles: {
        'anthropic/claude-opus-5-5': { provider: 'anthropic', model: 'claude-opus-5-5', runtime: 'claude' },
        'anthropic/claude-sonnet-5-5': { provider: 'anthropic', model: 'claude-sonnet-5-5', runtime: 'claude' },
        'anthropic/claude-haiku-4-5': { provider: 'anthropic', model: 'claude-haiku-4-5', runtime: 'claude' },
        'zai/glm-5.3': { provider: 'zai', model: 'glm-5.3', runtime: 'claude' },
        'zai/glm-5.3[1m]': { provider: 'zai', model: 'glm-5.3[1m]', runtime: 'claude' },
        'openai-codex/gpt-6.2-sol': { provider: 'openai-codex', model: 'gpt-6.2-sol', runtime: 'codex' },
        'openai/gpt-6.2-sol': {
          provider: 'openai',
          model: 'gpt-6.2-sol',
          runtime: 'api',
          reasoningEffort: 'medium',
          reasoningEffortLevels: ['minimal', 'low', 'medium', 'high'],
        },
        'opencode/opencode/big-pickle': {
          provider: 'opencode',
          model: 'opencode/big-pickle',
          runtime: 'opencode',
        },
        'local/gpt-6.2-sol': { provider: 'local', model: 'gpt-6.2-sol', runtime: 'api' },
      },
    }),
  );
});
