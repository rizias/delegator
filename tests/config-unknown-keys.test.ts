import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { stringify } from 'yaml';
import { assertAll } from './helpers/batch-a.ts';

interface ConfigFixture {
  home: string;
  env: NodeJS.ProcessEnv;
}

function configCase(
  global: Record<string, unknown> = {},
  runtimes: Record<string, unknown> = {},
  project: Record<string, unknown> = {},
): ConfigFixture {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-unknown-keys-'));
  fs.writeFileSync(path.join(home, 'providers.yaml'), stringify({ version: 1, ...global }));
  fs.writeFileSync(path.join(home, 'runtimes.yaml'), stringify(runtimes));
  fs.writeFileSync(path.join(home, '.delegator.yaml'), stringify(project));
  return { home, env: { ...process.env, CI: '1', DELEGATOR_HOME: home } };
}

const loadScript = [
  'import {loadConfig,mergedRuntimeDescriptors} from "./dist/config.js";',
  'const c=loadConfig(process.env.DELEGATOR_HOME);',
  'console.log(JSON.stringify({config:c,runtimes:mergedRuntimeDescriptors(c)}));',
].join(' ');

function load(fixture: ConfigFixture): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ['--input-type=module', '-e', loadScript], {
    cwd: path.resolve('.'),
    env: fixture.env,
    encoding: 'utf8',
  });
}

test('unknown global, project and runtime keys warn on stderr without printing their values', () => {
  const hidden = 'DO-NOT-PRINT-THIS-VALUE';
  const fixture = configCase(
    {
      futureGlobal: hidden,
      defaults: { budget: { wallClockMs: 1234, futureBudget: hidden } },
      providers: {
        p: {
          kind: 'opencode',
          futureProvider: hidden,
          models: { model: { limits: { concurrent: 2, futureLimit: hidden } } },
        },
      },
    },
    {
      runtimes: {
        example: {
          command: process.execPath,
          parser: 'builtin:codex-exec-json-events',
          futureRuntime: hidden,
          prompt: { mode: 'stdin', futurePrompt: hidden },
          session: { preassign: 'none', resumeArgs: ['resume'], futureSession: hidden },
        },
      },
    },
    { futureProject: hidden, verify: { timeoutMs: 1000, futureVerify: hidden } },
  );
  const result = load(fixture);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.config.defaults.budget.wallClockMs, 1234);
  assert.equal(parsed.config.providers.p.kind, 'opencode');
  assert.equal(parsed.config.providers.p.models.model.limits.concurrent, 2);
  assert.deepEqual(parsed.runtimes.example.session, { preassign: 'none', resumeArgs: ['resume'] });
  assertAll(
    [
      'futureGlobal',
      'futureBudget',
      'futureProvider',
      'futureLimit',
      'futureRuntime',
      'futurePrompt',
      'futureSession',
      'futureProject',
      'futureVerify',
    ],
    (key) => {
      assert.match(result.stderr, new RegExp(key));
    },
  );
  assert.match(result.stderr, /possibly a typo or a config from another version of dlg/);
  assert.ok(!result.stdout.includes(hidden) && !result.stderr.includes(hidden));
  assert.ok(
    fs.readFileSync(path.join(fixture.home, 'runtimes.yaml'), 'utf8').includes(hidden),
    'loading must not edit config',
  );
});

test('CLI continues with valid JSON stdout and unknown-key warnings on stderr', () => {
  const fixture = configCase({ defaults: { misspelled: true } });
  const result = spawnSync(process.execPath, ['dist/cli.js', 'providers', '--json', '--cwd', fixture.home], {
    cwd: path.resolve('.'),
    env: fixture.env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(Array.isArray(JSON.parse(result.stdout)));
  assert.match(result.stderr, /unknown key "defaults.misspelled" ignored/);
});

const invalidKnownFieldCases: Array<[Record<string, unknown>, Record<string, unknown>?, Record<string, unknown>?]> = [
  [{ defaults: { budget: { wallClockMs: -1, future: true } } }],
  [{ workers: { w: { provider: 'p', budget: { wallClockMs: -1, future: true } } } }],
  [{ providers: { p: { kind: 'not-a-provider', future: true } } }],
  [{ providers: { p: { models: { model: { reasoningEffort: { levels: [], future: true } } } } } }],
  [{}, { runtimes: { bad: { command: 'node', prompt: { mode: 'not-a-mode', future: true } } } }],
  [{}, { runtimes: { bad: { command: 'node', session: { preassign: 'invalid', resumeArgs: [], future: true } } } }],
  [{}, {}, { verify: { timeoutMs: -1, future: true } }],
];

test('invalid known fields still fail, including alternative object shapes', () => {
  assertAll(invalidKnownFieldCases, (args) => {
    const result = load(configCase(...args));
    assert.notEqual(result.status, 0, JSON.stringify(args));
    assert.match(result.stderr, /ConfigError/);
  });
});

test('extension maps and request JSON preserve arbitrary keys', () => {
  const fixture = configCase({
    runtimes: {
      custom: {
        mode: 'direct-api',
        protocol: 'none',
        auth: 'none',
        parser: 'none',
        env: { ANY_ENV: 'value' },
        equipment: { extension: { custom: true } },
        request: {
          method: 'POST',
          path: '/test',
          headers: { 'X-Custom': 'yes' },
          json: { arbitrary: { nested: true } },
        },
      },
    },
    providers: { p: { quota: { arbitrary: 2 } } },
  });
  const result = load(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const parsed = JSON.parse(result.stdout);
  assert.deepEqual(parsed.runtimes.custom.request.json, { arbitrary: { nested: true } });
  assert.deepEqual(parsed.runtimes.custom.equipment, { extension: { custom: true } });
  assert.equal(parsed.runtimes.custom.env.ANY_ENV, 'value');
  assert.equal(parsed.config.providers.p.quota.arbitrary, 2);
});
