import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { captureCli } from './helpers/in-memory-ports.ts';
import { integration } from './helpers/integration.ts';
import { assertAllIncluded, requireDefined } from './helpers/batch-b.ts';
import { makeTempDir } from './helpers/temp.ts';

import { loadConfig } from '../src/config.ts';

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

function writeConfig(lines: string[], prefix = 'dlg-disabled-case-'): string {
  const home = makeTempDir(prefix);
  fs.writeFileSync(path.join(home, 'providers.yaml'), lines.join('\n'), 'utf8');
  return home;
}

function runCli(home: string, args: string[], cwd = home) {
  const { ports } = integration({ home });
  return captureCli(args, { ports, cwd });
}

test('providers, models, doctor, and queue expose or omit disabled entries appropriately', async () => {
  const home = writeConfig(
    configLines([
      'providers:',
      '  parked:',
      '    kind: opencode',
      '    disabled: true',
      '    maxConcurrent: 1',
      '    models: { off: {} }',
      '  live:',
      '    kind: codex-cli',
      '    defaultRuntime: codex',
      '    maxConcurrent: 2',
      '    models: { on: {} }',
      'workers: {}',
      'tiers: {}',
    ]),
  );

  const providers = await runCli(home, ['providers']);
  assert.equal(providers.exitCode, 0, providers.stderr);
  assert.match(providers.stdout, /^parked\/off\s+disabled\s/m);

  const models = await runCli(home, ['models']);
  assert.equal(models.exitCode, 0, models.stderr);
  assert.match(models.stdout, /# live /);
  assert.doesNotMatch(models.stdout, /# parked /);

  const directModels = await runCli(home, ['models', 'parked']);
  assert.notEqual(directModels.exitCode, 0);
  assert.match(directModels.stderr, /provider "parked" is disabled/);

  const doctor = await runCli(home, ['doctor', '--json']);
  assert.equal(doctor.exitCode, 0, doctor.stderr);
  const diagnosis = JSON.parse(doctor.stdout) as {
    workers: { disabled: Array<{ id: string }>; unavailable: Array<{ status: string }> };
  };
  assert.deepEqual(
    diagnosis.workers.disabled.map((w) => w.id),
    ['parked/off'],
  );
  assert.equal(
    diagnosis.workers.unavailable.some((w) => w.status === 'disabled'),
    false,
  );

  const queue = await runCli(home, ['queue', '--json']);
  assert.equal(queue.exitCode, 0, queue.stderr);
  const queueRows = JSON.parse(queue.stdout) as Array<{ scope: string }>;
  assert.deepEqual(
    queueRows.map((r) => r.scope),
    ['live'],
  );
});

test('provider disable and enable preserve comments and only mutate existing targets', async () => {
  const comments = ['# registry comment', '# provider comment', '# kind comment', '# model comment'];
  const home = writeConfig([
    '# registry comment',
    'version: 1',
    'providers:',
    '  # provider comment',
    '  zai:',
    '    kind: openai-compatible # kind comment',
    '    auth: none',
    '    models:',
    '      glm-5.2: {} # model comment',
    'workers: {}',
    'tiers: {}',
    '',
  ]);

  let r = await runCli(home, ['provider', 'disable', 'zai']);
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stdout, /provider "zai" disabled/);
  let yaml = fs.readFileSync(path.join(home, 'providers.yaml'), 'utf8');
  assertAllIncluded(yaml, comments);
  assert.match(yaml, /disabled: true/);

  r = await runCli(home, ['provider', 'enable', 'zai']);
  assert.equal(r.exitCode, 0, r.stderr);
  yaml = fs.readFileSync(path.join(home, 'providers.yaml'), 'utf8');
  assert.doesNotMatch(yaml, /disabled:/);
  assertAllIncluded(yaml, comments);

  r = await runCli(home, ['provider', 'disable', 'zai', 'glm-5.2']);
  assert.equal(r.exitCode, 0, r.stderr);
  yaml = fs.readFileSync(path.join(home, 'providers.yaml'), 'utf8');
  assert.match(yaml, /glm-5\.2:[\s\S]*disabled: true/);

  r = await runCli(home, ['provider', 'disable', 'typo']);
  assert.notEqual(r.exitCode, 0);
  assert.match(r.stderr, /provider "typo" does not exist/);

  const shorthandHome = writeConfig([
    'version: 1',
    'providers:',
    '  p: { kind: openai-compatible, auth: none, models: [a, b] } # keep shorthand comment',
    'workers: {}',
    'tiers: {}',
    '',
  ]);
  r = await runCli(shorthandHome, ['provider', 'disable', 'p', 'a']);
  assert.equal(r.exitCode, 0, r.stderr);
  const loadedModel = requireDefined(
    loadConfig(shorthandHome, { configHome: shorthandHome }).providers.p?.models?.a,
    'p.models.a',
  );
  assert.equal(loadedModel.disabled, true);
  assert.match(fs.readFileSync(path.join(shorthandHome, 'providers.yaml'), 'utf8'), /# keep shorthand comment/);
});

test('provider enable of an unknown model in a shorthand list fails loudly, not a false success', async () => {
  const home = writeConfig([
    'version: 1',
    'providers:',
    '  p: { kind: openai-compatible, auth: none, models: [a, b] }',
    'workers: {}',
    'tiers: {}',
    '',
  ]);
  let r = await runCli(home, ['provider', 'enable', 'p', 'typo']);
  assert.notEqual(r.exitCode, 0, 'enabling an unknown shorthand model must fail');
  assert.match(r.stderr, /model "typo" does not exist uniquely/);
  r = await runCli(home, ['provider', 'enable', 'p', 'b']);
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(fs.readFileSync(path.join(home, 'providers.yaml'), 'utf8'), /models: \[a, b\]/);
});

test('provider enable of an existing shorthand model is not blocked by an unrelated alias in the list', async () => {
  const home = writeConfig([
    'version: 1',
    'providers:',
    '  p: { kind: &m openai-compatible, auth: none, models: [*m, b] }',
    'workers: {}',
    'tiers: {}',
    '',
  ]);
  const r = await runCli(home, ['provider', 'enable', 'p', 'b']);
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(fs.readFileSync(path.join(home, 'providers.yaml'), 'utf8'), /models: \[\*m, b\]/);
});

test('provider toggles refuse duplicate and aliased target mappings without writing', async () => {
  const cases = [
    ['version: 1', 'providers:', '  p: { kind: openai-compatible }', '  p: { kind: opencode }'],
    ['version: 1', 'base: &base { kind: openai-compatible }', 'providers:', '  p: *base'],
  ];
  await Promise.all(
    cases.map(async (lines) => {
      const home = writeConfig([...lines, 'workers: {}', 'tiers: {}', '']);
      const file = path.join(home, 'providers.yaml');
      const before = fs.readFileSync(file, 'utf8');
      const r = await runCli(home, ['provider', 'disable', 'p']);
      assert.notEqual(r.exitCode, 0);
      assert.match(r.stderr, /duplicate|alias|ambiguous|valid YAML/i);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
    }),
  );
});

test('CLI rejects explicit and default disabled workers with a re-enable command', async () => {
  const home = writeConfig(
    configLines(
      [
        'providers:',
        '  p: { protocol: openai, auth: none, models: { a: { disabled: true, fallback: p/b }, b: {} } }',
        'workers: {}',
        'tiers: {}',
      ],
      ['  model: p/a'],
    ),
  );
  const cwd = makeTempDir('dlg-disabled-run-');
  const invocations = [
    ['run', '--task', 'x', '--worker', 'p/a', '--cwd', cwd],
    ['run', '--task', 'x', '--cwd', cwd],
  ];
  await Promise.all(
    invocations.map(async (args) => {
      const r = await runCli(home, args, cwd);
      assert.equal(r.exitCode, 2, r.stderr);
      assert.match(r.stderr, /config error: worker "p\/a" is disabled/);
      assert.match(r.stderr, /dlg provider enable p a/);
      assert.doesNotMatch(r.stderr, /p\/b/);
    }),
  );
});
