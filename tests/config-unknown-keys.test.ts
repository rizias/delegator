import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { stringify } from 'yaml';
import { ConfigError, loadConfig, mergedRuntimeDescriptors } from '../src/config.ts';
import { captureWarnings } from './helpers/batch-a.ts';
import { makeTempDir } from './helpers/temp.ts';

function writeConfigFixture(
  global: Record<string, unknown> = {},
  runtimes: Record<string, unknown> = {},
  project: Record<string, unknown> = {},
): string {
  const home = makeTempDir('dlg-unknown-keys-');
  fs.writeFileSync(path.join(home, 'providers.yaml'), stringify({ version: 1, ...global }));
  fs.writeFileSync(path.join(home, 'runtimes.yaml'), stringify(runtimes));
  fs.writeFileSync(path.join(home, '.delegator.yaml'), stringify(project));
  process.env.DELEGATOR_HOME = home;
  return home;
}

test('unknown global, project and runtime keys warn on stderr without printing their values', () => {
  const hidden = 'DO-NOT-PRINT-THIS-VALUE';
  const home = writeConfigFixture(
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
  const { value, stderr } = captureWarnings((warn) => {
    const config = loadConfig(home, { warn });
    return { config, runtimes: mergedRuntimeDescriptors(config, { warn }) };
  });
  assert.equal(value.config.defaults.budget.wallClockMs, 1234);
  assert.equal(value.config.providers.p?.kind, 'opencode');
  assert.equal(value.config.providers.p?.models?.model?.limits?.concurrent, 2);
  assert.deepEqual(value.runtimes.example?.session, { preassign: 'none', resumeArgs: ['resume'] });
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
  ].forEach((key) => {
    assert.match(stderr, new RegExp(key));
  });
  assert.match(stderr, /possibly a typo or a config from another version of dlg/);
  assert.ok(!stderr.includes(hidden));
  assert.ok(fs.readFileSync(path.join(home, 'runtimes.yaml'), 'utf8').includes(hidden), 'loading must not edit config');
});

type InvalidFieldCase = [string, Record<string, unknown>, Record<string, unknown>?, Record<string, unknown>?];

const invalidKnownFieldCases: InvalidFieldCase[] = [
  ['negative global budget', { defaults: { budget: { wallClockMs: -1, future: true } } }],
  ['negative worker budget', { workers: { w: { provider: 'p', budget: { wallClockMs: -1, future: true } } } }],
  ['unknown provider kind', { providers: { p: { kind: 'not-a-provider', future: true } } }],
  [
    'empty reasoning effort levels',
    { providers: { p: { models: { model: { reasoningEffort: { levels: [], future: true } } } } } },
  ],
  ['invalid prompt mode', {}, { runtimes: { bad: { command: 'node', prompt: { mode: 'not-a-mode', future: true } } } }],
  [
    'invalid session preassign',
    {},
    { runtimes: { bad: { command: 'node', session: { preassign: 'invalid', resumeArgs: [], future: true } } } },
  ],
  ['negative verify timeout', {}, {}, { verify: { timeoutMs: -1, future: true } }],
];

test.each(invalidKnownFieldCases)('invalid known field fails (%s)', (_label, global, runtimes, project) => {
  const home = writeConfigFixture(global, runtimes, project);
  assert.throws(() => captureWarnings((warn) => loadConfig(home, { warn })), ConfigError);
});

test('legacy provider quota and rateLimit warn and load without changing retry limits', () => {
  const home = writeConfigFixture({
    defaults: { retries: { rateLimit: 7, server: 2 } },
    providers: { p: { kind: 'opencode', maxConcurrent: 2, quota: { arbitrary: 2 }, rateLimit: { rps: 1 } } },
  });
  const { value, stderr } = captureWarnings((warn) => loadConfig(home, { warn }));
  assert.match(stderr, /unknown key "providers\.p\.quota" ignored/);
  assert.match(stderr, /unknown key "providers\.p\.rateLimit" ignored/);
  assert.doesNotMatch(stderr, /defaults\.retries/);
  assert.equal(value.defaults.retries.rateLimit, 7);
  const provider = value.providers.p;
  assert.ok(provider);
  assert.equal(provider.maxConcurrent, 2);
  assert.equal(Object.hasOwn(provider, 'quota'), false);
  assert.equal(Object.hasOwn(provider, 'rateLimit'), false);
});

test('extension maps and request JSON preserve arbitrary keys', () => {
  const home = writeConfigFixture({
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
  });
  const { value, stderr } = captureWarnings((warn) => {
    const config = loadConfig(home, { warn });
    return { config, runtimes: mergedRuntimeDescriptors(config, { warn }) };
  });
  assert.equal(stderr, '');
  assert.deepEqual(value.runtimes.custom?.request?.json, { arbitrary: { nested: true } });
  assert.deepEqual(value.runtimes.custom?.equipment, { extension: { custom: true } });
  assert.equal(value.runtimes.custom?.env?.ANY_ENV, 'value');
});
