import { parseDocument } from 'yaml';
import { memoryRunFs } from './helpers/integration.ts';
import { createFakeClock } from './helpers/ports.ts';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { DelegatorConfig } from '../src/types.ts';
import type { DelegatorState } from '../src/state.ts';
import { disabledTargetLines, makeJsonResponse, requireDefined } from './helpers/batch-b.ts';
import { canonicalTmpDir, makeTempDir } from './helpers/temp.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-disabled-unit-import-');

const { ConfigError, loadConfig, parseHandle, updateProviderDisabled } = await import('../src/config.ts');
const {
  isWorkerDisabled,
  listWorkers,
  resolveCandidate,
  resolveForRun,
  resolveRunPlan,
  resolveWorkerHandle,
  workerInfo,
} = await import('../src/registry.ts');
const { fetchProviderModels } = await import('../src/models.ts');
const { runCouncil } = await import('../src/council.ts');

function configLines(body: string[], defaultModelLines: string[] = []): string[] {
  return [
    'version: 1',
    'defaults:',
    ...defaultModelLines,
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
    ...body,
    '',
  ];
}

function loadYaml(body: string[], defaultModelLines: string[] = []): DelegatorConfig {
  const home = makeTempDir('dlg-disabled-unit-case-');
  fs.writeFileSync(path.join(home, 'providers.yaml'), configLines(body, defaultModelLines).join('\n'), 'utf8');
  process.env.DELEGATOR_HOME = home;
  return loadConfig(home);
}

test.each([
  ['null', ''],
  ['~', ''],
  ['null', ' # keep me'],
  ['~', ' # keep me'],
  ['Null', ' # keep me'],
  ['NULL', ''],
])('disabling a null model preserves the rest of the line: %s%s', (token, comment) => {
  const ports = { fs: memoryRunFs(), clock: createFakeClock(), configHome: 'config' };
  const file = path.join(ports.configHome, 'providers.yaml');
  const prefix = 'providers:\n  p:\n    models:\n      a:';
  ports.fs.writeFileSync(file, prefix + ' ' + token + comment + '\n      b: {}\n');
  updateProviderDisabled('p', 'a', true, ports);
  const updated = ports.fs.readFileSync(file, 'utf8');
  assert.equal(updated, prefix + comment + '\n        disabled: true\n      b: {}\n');
  const doc = parseDocument(updated, { uniqueKeys: true });
  assert.deepEqual(doc.errors, []);
  assert.equal(doc.getIn(['providers', 'p', 'models', 'a', 'disabled']), true);
});

test('disabling a null model inside a flow mapping keeps its sibling and comment', () => {
  const ports = { fs: memoryRunFs(), clock: createFakeClock(), configHome: 'config' };
  const file = path.join(ports.configHome, 'providers.yaml');
  const prefix = 'providers:\n  p:\n    models: { a: ';
  const suffix = ', b: {} } # keep me';
  ports.fs.writeFileSync(file, prefix + '~' + suffix);
  updateProviderDisabled('p', 'a', true, ports);
  assert.equal(ports.fs.readFileSync(file, 'utf8'), prefix + '{ disabled: true }' + suffix);
});

test('schema accepts only literal true and preserves absent disabled fields', () => {
  const enabled = loadYaml([
    'providers:',
    '  live: { protocol: openai, auth: none, models: [a] }',
    'workers: {}',
    'tiers: {}',
  ]);
  const live = requireDefined(enabled.providers.live, 'enabled.providers.live');
  assert.equal(live.disabled, undefined);
  assert.equal(requireDefined(live.models?.a, 'live.models.a').disabled, undefined);

  const disabled = loadYaml([
    'providers:',
    '  parked:',
    '    protocol: openai',
    '    auth: none',
    '    disabled: true',
    '    models:',
    '      a: { disabled: true }',
    'workers: {}',
    'tiers: {}',
  ]);
  const parked = requireDefined(disabled.providers.parked, 'disabled.providers.parked');
  assert.equal(parked.disabled, true);
  assert.equal(requireDefined(parked.models?.a, 'parked.models.a').disabled, true);

  ['    disabled: false', '      a: { disabled: false }'].forEach((target) => {
    const lines = [...disabledTargetLines(target), 'tiers: {}'];
    assert.throws(() => loadYaml(lines), ConfigError, `${target.trim()} must be rejected`);
  });
});

test('provider and model parking are distinct and disabled wins over breaker health', () => {
  const cfg = loadYaml([
    'providers:',
    '  parked: { protocol: openai, auth: none, disabled: true, models: [a] }',
    '  mixed:',
    '    protocol: openai',
    '    auth: none',
    '    models:',
    '      off: { disabled: true }',
    '      on: {}',
    '  sick: { protocol: openai, auth: none, models: [a] }',
    'workers: {}',
    'tiers: {}',
  ]);
  const snapshot: DelegatorState = {
    breaker: {
      'parked/a': { state: 'open', failures: 3, openedAt: Date.now(), cooldownMs: 60_000 },
      'sick/a': { state: 'open', failures: 3, openedAt: Date.now(), cooldownMs: 60_000 },
    },
  };

  const parkedProvider = requireDefined(cfg.providers.parked, 'cfg.providers.parked');
  assert.equal(isWorkerDisabled(resolveWorkerHandle('parked/a', cfg), parkedProvider), true);
  assert.equal(workerInfo('parked/a', cfg, snapshot).status, 'disabled');
  assert.equal(workerInfo('mixed/off', cfg, snapshot).status, 'disabled');
  assert.equal(workerInfo('mixed/on', cfg, snapshot).status, 'available');
  assert.equal(workerInfo('sick/a', cfg, snapshot).status, 'degraded');
  const mixedOff = requireDefined(
    listWorkers(cfg).find((w) => w.id === 'mixed/off'),
    'mixed/off worker',
  );
  assert.equal(mixedOff.status, 'disabled');
});

test('direct disabled handles and disabled defaults fail without falling through', async () => {
  const cfg = loadYaml(
    [
      'providers:',
      '  p:',
      '    protocol: openai',
      '    auth: none',
      '    models:',
      '      a: { disabled: true, fallback: p/b }',
      '      b: {}',
      'workers: {}',
      'tiers: {}',
    ],
    ['  model: p/a'],
  );
  [{ workerId: 'p/a' }, {}].forEach((selection) => {
    assert.throws(
      () => resolveRunPlan(cfg, selection),
      (e: unknown) =>
        e instanceof ConfigError &&
        /worker "p\/a" is disabled/.test(e.message) &&
        /dlg provider enable p a/.test(e.message),
    );
  });
  await assert.rejects(() => resolveForRun(cfg, { workerId: 'p/a' }), /worker "p\/a" is disabled/);
  assert.deepEqual(parseHandle('p/a', cfg), { provider: 'p', model: 'a' });
});

test('disabled fallback nodes are omitted and their links are not traversed', () => {
  const cfg = loadYaml([
    'providers:',
    '  p:',
    '    protocol: openai',
    '    auth: none',
    '    models:',
    '      a: { fallback: p/b }',
    '      b: { disabled: true, fallback: p/c }',
    '      c: {}',
    'workers: {}',
    'tiers:',
    '  mixed: { chain: [p/b, p/c], fallback: auto }',
  ]);

  assert.deepEqual(
    resolveRunPlan(cfg, { workerId: 'p/a' }).candidates.map((c) => c.workerId),
    ['p/a'],
  );
  assert.deepEqual(
    resolveRunPlan(cfg, { tier: 'mixed' }).candidates.map((c) => c.workerId),
    ['p/c'],
  );
  assert.deepEqual(
    resolveRunPlan(cfg, { workerId: 'p/c' }).candidates.map((c) => c.workerId),
    ['p/c'],
  );
});

test('resolveCandidate defensively rejects a stale disabled candidate before key rotation', async () => {
  const cfg = loadYaml([
    'providers:',
    '  p: { protocol: openai, auth: none, disabled: true, models: [a] }',
    'workers: {}',
    'tiers: {}',
  ]);
  const worker = resolveWorkerHandle('p/a', cfg);
  await assert.rejects(
    () =>
      resolveCandidate({ workerId: 'p/a', available: true, worker, provider: cfg.providers.p, providerId: 'p' }, cfg),
    /provider "p" is disabled/,
  );
});

test('council rejects disabled proposers and aggregators during preflight', async () => {
  const cfg = loadYaml([
    'providers:',
    '  live: { protocol: openai, auth: none, models: [a, b] }',
    '  parked: { protocol: openai, auth: none, disabled: true, models: [judge] }',
    'workers: {}',
    'tiers: {}',
  ]);
  const options = {
    models: [{ handle: 'parked/judge' }, { handle: 'live/a' }],
    minProposers: 2,
    maxRetriesPerWorker: 0,
  };
  await assert.rejects(
    () => runCouncil({ task: 'x', cwd: canonicalTmpDir(), options }, cfg),
    /provider "parked" is disabled/,
  );
  await assert.rejects(
    () =>
      runCouncil(
        {
          task: 'x',
          cwd: canonicalTmpDir(),
          options: { ...options, models: [{ handle: 'live/a' }, { handle: 'live/b' }] },
          aggregateWith: 'parked/judge',
        },
        cfg,
      ),
    /provider "parked" is disabled/,
  );
});

test('model discovery refuses disabled providers and filters disabled declared model ids', async () => {
  const disabled = loadYaml([
    'providers:',
    '  p: { protocol: openai, auth: none, baseUrl: http://localhost:1234/v1, disabled: true, models: [a] }',
    'workers: {}',
    'tiers: {}',
  ]);
  let called = false;
  const forbiddenFetch: typeof fetch = async () => {
    called = true;
    throw new Error('must not call');
  };
  await assert.rejects(
    () => fetchProviderModels('p', disabled, { fetchImpl: forbiddenFetch }),
    /provider "p" is disabled/,
  );
  assert.equal(called, false);

  const mixed = loadYaml([
    'providers:',
    '  p:',
    '    protocol: openai',
    '    auth: none',
    '    baseUrl: http://localhost:1234/v1',
    '    models:',
    '      hidden: { disabled: true }',
    '      visible: {}',
    'workers: {}',
    'tiers: {}',
  ]);
  const fetchImpl: typeof fetch = async () =>
    makeJsonResponse({ data: [{ id: 'hidden' }, { id: 'visible' }, { id: 'undeclared' }] });
  assert.deepEqual((await fetchProviderModels('p', mixed, { fetchImpl })).models, ['undeclared', 'visible']);
});
