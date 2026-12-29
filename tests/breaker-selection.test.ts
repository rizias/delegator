import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { DelegatorConfig } from '../src/types.ts';
import { mustExist } from './helpers/batch-a.ts';
import { makeTempDir } from './helpers/temp.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-breaker-sel-');

const { loadConfig, ConfigError } = await import('../src/config.ts');
const { resolveRunPlan } = await import('../src/registry.ts');
const { writeState } = await import('../src/state.ts');

function configLines(home: string, body: string[]): string[] {
  return [
    'version: 1',
    'defaults:',
    '  budget: { wallClock: 10m }',
    'privacy:',
    '  sensitivePaths: []',
    'runtimes:',
    '  api:',
    '    mode: direct-api',
    '    protocol: openai',
    '    auth: none',
    '    request: { method: POST, path: /chat/completions }',
    '    output: { parser: builtin:openai-chat }',
    '  missing-bin:',
    '    mode: command',
    '    protocol: anthropic',
    '    auth: none',
    `    command: ${JSON.stringify(path.join(home, 'missing-executable'))}`,
    '    args: []',
    '    output: { parser: builtin:generic-lines }',
    ...body,
    '',
  ];
}

function loadYaml(body: string[]): DelegatorConfig {
  const home = makeTempDir('dlg-breaker-sel-case-');
  process.env.DELEGATOR_HOME = home;
  fs.writeFileSync(path.join(home, 'providers.yaml'), configLines(home, body).join('\n'), 'utf8');
  return loadConfig(home);
}

test('open breaker: resolveRunPlan still yields the worker as a runnable candidate', () => {
  const cfg = loadYaml([
    'providers:',
    '  live: { protocol: openai, auth: none, models: [ok] }',
    '  parked:',
    '    protocol: openai',
    '    auth: none',
    '    models:',
    '      off: { disabled: true }',
    '  shellish: { protocol: anthropic, auth: none, models: [x] }',
    'workers:',
    '  no-bin: { provider: shellish, model: x, runtime: missing-bin }',
    'tiers:',
    '  mixed: { chain: [live/ok, parked/off, no-bin], fallback: auto }',
  ]);

  writeState({
    breaker: {
      'live/ok': {
        state: 'open',
        failures: 3,
        openedAt: Date.now(),
        cooldownMs: 60_000,
        lastErrType: 'server',
      },
    },
  });

  const direct = resolveRunPlan(cfg, { workerId: 'live/ok' });
  assert.equal(direct.candidates.length, 1);
  const directFirst = mustExist(direct.candidates[0], 'direct candidate');
  assert.equal(directFirst.workerId, 'live/ok');
  assert.equal(directFirst.available, true, 'open breaker must not unrun a named worker');

  const tier = resolveRunPlan(cfg, { tier: 'mixed' });
  const byId = Object.fromEntries(tier.candidates.map((c) => [c.workerId, c]));

  const live = mustExist(byId['live/ok'], 'open-breaker worker must appear in the tier chain');
  assert.equal(live.available, true, 'tier path: open breaker stays runnable (degraded → available: true)');

  assert.equal(byId['parked/off'], undefined, 'disabled worker must not be a tier candidate');

  const noBin = mustExist(byId['no-bin'], 'unconfigured worker is listed so the chain is inspectable');
  assert.equal(noBin.available, false, 'unconfigured worker is still not runnable');
  assert.match(noBin.skipReason ?? '', /binary not found|unconfigured/i);
});

test('disabled and unconfigured heads still fail selection (breaker mark is not the issue)', () => {
  const cfg = loadYaml([
    'providers:',
    '  parked:',
    '    protocol: openai',
    '    auth: none',
    '    models:',
    '      off: { disabled: true }',
    '  shellish: { protocol: anthropic, auth: none, models: [x] }',
    'workers:',
    '  no-bin: { provider: shellish, model: x, runtime: missing-bin }',
    'tiers: {}',
  ]);

  writeState({ breaker: {} });

  assert.throws(
    () => resolveRunPlan(cfg, { workerId: 'parked/off' }),
    (e: unknown) => e instanceof ConfigError && /disabled/.test(e.message),
  );
  assert.throws(
    () => resolveRunPlan(cfg, { workerId: 'no-bin' }),
    (e: unknown) => e instanceof ConfigError && /unconfigured|binary not found/i.test(e.message),
  );
});
