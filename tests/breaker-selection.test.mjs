// Selection path: an open breaker is a MARK, not a gate (ADR-0028).
// View-only tests (workerBreakerView) can pass while resolveRunPlan still skips degraded —
// this pins the selection contract itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-breaker-sel-'));

const { loadConfig, ConfigError } = await import('../dist/config.js');
const { resolveRunPlan } = await import('../dist/registry.js');
const { writeState } = await import('../dist/state.js');

function configLines(body) {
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
    // Deliberately missing binary — different protocol so it does not compete with `api`.
    '  missing-bin:',
    '    mode: command',
    '    protocol: anthropic',
    '    auth: none',
    '    command: dlg-definitely-not-on-path-zzzz',
    '    args: []',
    '    output: { parser: builtin:generic-lines }',
    ...body,
    '',
  ];
}

function loadYaml(body) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-breaker-sel-case-'));
  process.env.DELEGATOR_HOME = home;
  fs.writeFileSync(path.join(home, 'providers.yaml'), configLines(body).join('\n'), 'utf8');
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
    // Separate provider so the named no-bin profile can pin runtime: missing-bin.
    '  shellish: { protocol: anthropic, auth: none, models: [x] }',
    'workers:',
    // Named profile with a missing binary → unconfigured (not a breaker issue).
    '  no-bin: { provider: shellish, model: x, runtime: missing-bin }',
    'tiers:',
    '  mixed: { chain: [live/ok, parked/off, no-bin], fallback: auto }',
  ]);

  // Persist an OPEN breaker for the healthy worker — this is what a prior run would leave behind.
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

  // Direct-worker path
  const direct = resolveRunPlan(cfg, { workerId: 'live/ok' });
  assert.equal(direct.candidates.length, 1);
  assert.equal(direct.candidates[0].workerId, 'live/ok');
  assert.equal(direct.candidates[0].available, true, 'open breaker must not unrun a named worker');

  // Tier path — same contract as candidateForWorker / resolveRunPlan tier branch
  const tier = resolveRunPlan(cfg, { tier: 'mixed' });
  const byId = Object.fromEntries(tier.candidates.map((c) => [c.workerId, c]));

  assert.ok(byId['live/ok'], 'open-breaker worker must appear in the tier chain');
  assert.equal(byId['live/ok'].available, true, 'tier path: open breaker stays runnable (degraded → available: true)');

  // disabled is config fact: omitted from tier candidates entirely
  assert.equal(byId['parked/off'], undefined, 'disabled worker must not be a tier candidate');

  // unconfigured (missing runtime binary) is still not runnable
  assert.ok(byId['no-bin'], 'unconfigured worker is listed so the chain is inspectable');
  assert.equal(byId['no-bin'].available, false, 'unconfigured worker is still not runnable');
  assert.match(byId['no-bin'].skipReason ?? '', /binary not found|unconfigured/i);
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

  // Even with a clean breaker, these must not become runnable.
  writeState({ breaker: {} });

  assert.throws(
    () => resolveRunPlan(cfg, { workerId: 'parked/off' }),
    (e) => e instanceof ConfigError && /disabled/.test(e.message),
  );
  assert.throws(
    () => resolveRunPlan(cfg, { workerId: 'no-bin' }),
    (e) => e instanceof ConfigError && /unconfigured|binary not found/i.test(e.message),
  );
});
