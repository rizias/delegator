import { makeTempDir } from './helpers/temp.ts';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { DelegatorConfig, RuntimeDescriptor } from '../src/types.ts';
import { assertAll, mustExist, writeOptionalFile } from './helpers/batch-a.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-continue-config-');
const { loadConfig, mergedRuntimeDescriptors, ConfigError } = await import('../src/config.ts');

function writeConfig(globalYaml = '', projectYaml?: string): { home: string; project: string } {
  const home = makeTempDir('dlg-continue-config-');
  process.env.DELEGATOR_HOME = home;
  fs.writeFileSync(
    path.join(home, 'providers.yaml'),
    ['version: 1', 'providers: {}', 'workers: {}', 'tiers: {}', globalYaml].join('\n'),
    'utf8',
  );
  const project = path.join(home, 'project');
  fs.mkdirSync(project);
  writeOptionalFile(path.join(project, '.delegator.yaml'), projectYaml);
  return { home, project };
}

function loadYaml(globalYaml = '', projectYaml?: string): DelegatorConfig {
  const { project } = writeConfig(globalYaml, projectYaml);
  return loadConfig(project);
}

test('continue defaults keep worktrees for 1h and warn after 5m', () => {
  const cfg = loadYaml();
  assert.deepEqual(cfg.defaults.continue, {
    keepWorktreeMs: 3_600_000,
    cacheTtlWarnMs: 300_000,
  });
  assert.deepEqual(cfg.defaults.deps, {
    mode: 'copy',
    copyConcurrency: 16,
  });
  assert.deepEqual(cfg.defaults.worktrees, {
    maxBytes: 20 * 1024 ** 3,
    gcIntervalMs: 3_600_000,
    abandonedUnfinishedMs: 72 * 3_600_000,
    autoGc: true,
  });
});

test('deps and worktrees config accept byte sizes, durations, null maxBytes and project field overrides', () => {
  const global = [
    'defaults:',
    '  deps: { mode: none, copyConcurrency: 8 }',
    '  worktrees: { maxBytes: 50GB, gcInterval: 2h, abandonedUnfinished: 48h, autoGc: false }',
  ].join('\n');
  const gCfg = loadYaml(global);
  assert.deepEqual(gCfg.defaults.deps, { mode: 'none', copyConcurrency: 8 });
  assert.deepEqual(gCfg.defaults.worktrees, {
    maxBytes: 50 * 1024 ** 3,
    gcIntervalMs: 7_200_000,
    abandonedUnfinishedMs: 48 * 3_600_000,
    autoGc: false,
  });
  const pCfg = loadYaml(global, 'defaults:\n  worktrees: { maxBytes: null, gcInterval: 0 }\n  deps: { mode: copy }');
  assert.deepEqual(pCfg.defaults.deps, { mode: 'copy', copyConcurrency: 8 });
  assert.deepEqual(pCfg.defaults.worktrees, {
    maxBytes: null,
    gcIntervalMs: 0,
    abandonedUnfinishedMs: 48 * 3_600_000,
    autoGc: false,
  });
  const gNullCfg = loadYaml('defaults:\n  worktrees: { maxBytes: null }');
  assert.equal(gNullCfg.defaults.worktrees.maxBytes, null);
  const gNullOverridden = loadYaml(
    'defaults:\n  worktrees: { maxBytes: null }',
    'defaults:\n  worktrees: { maxBytes: 10GB }',
  );
  assert.equal(gNullOverridden.defaults.worktrees.maxBytes, 10 * 1024 ** 3);
  assertAll(
    [
      'defaults:\n  deps: { mode: invalid }',
      'defaults:\n  deps: { copyConcurrency: 0 }',
      'defaults:\n  worktrees: { maxBytes: -5 }',
      'defaults:\n  worktrees: { maxBytes: "huge" }',
    ],
    (bad) => {
      assert.throws(
        () => loadYaml(bad),
        (err: unknown) => err instanceof ConfigError,
      );
    },
  );
});

test('continue config accepts 24h/5m duration strings and numeric milliseconds', () => {
  assertAll(
    ['{ keepWorktree: 24h, cacheTtlWarn: 5m }', '{ keepWorktree: 86400000, cacheTtlWarn: 300000 }'],
    (values) => {
      assert.deepEqual(loadYaml(`defaults:\n  continue: ${values}`).defaults.continue, {
        keepWorktreeMs: 86_400_000,
        cacheTtlWarnMs: 300_000,
      });
    },
  );
});

test('continue project overrides merge by field and keepWorktree 0 is preserved', () => {
  const global = 'defaults:\n  continue: { keepWorktree: 12h, cacheTtlWarn: 10m }';
  assert.deepEqual(loadYaml(global, 'defaults:\n  continue: { keepWorktree: 0 }').defaults.continue, {
    keepWorktreeMs: 0,
    cacheTtlWarnMs: 600_000,
  });
  assert.deepEqual(loadYaml(global, 'defaults:\n  continue: { cacheTtlWarn: 1m }').defaults.continue, {
    keepWorktreeMs: 43_200_000,
    cacheTtlWarnMs: 60_000,
  });
  assert.equal(loadYaml('defaults:\n  continue: { keepWorktree: 0 }').defaults.continue.keepWorktreeMs, 0);
});

test('continue config rejects invalid durations and ignores unknown fields globally and per project', () => {
  assertAll(['keepWorktree', 'cacheTtlWarn'], (field) => {
    assertAll(['soon', '-1', '1.5', 'null', '{}'], (bad) => {
      const yaml = `defaults:\n  continue: { ${field}: ${bad} }`;
      assertAll<[string, string?]>([[yaml], ['', yaml]], (args) => {
        assert.throws(
          () => loadYaml(...args),
          (err: unknown) => err instanceof ConfigError && err.message.includes(`defaults.continue.${field}`),
        );
      });
    });
  });
  assert.equal(loadYaml('defaults:\n  continue: { typo: 5m }').defaults.continue.cacheTtlWarnMs, 300_000);
  assert.equal(loadYaml('', 'defaults:\n  continue: { typo: 5m }').defaults.continue.cacheTtlWarnMs, 300_000);
});

test('runtime session schema accepts uuid/none, grouped resumeArgs and optional notFoundPattern', () => {
  assertAll(['uuid', 'none'] as const, (preassign) => {
    const cfg = loadYaml(
      [
        'runtimes:',
        '  fake:',
        '    command: node',
        '    session:',
        `      preassign: ${preassign}`,
        '      resumeArgs: [resume, "{{session.id}}", ["-m", "{{model}}"]]',
        '      notFoundPattern: "no session"',
      ].join('\n'),
    );
    assert.deepEqual(mustExist(mergedRuntimeDescriptors(cfg).fake).session, {
      preassign,
      resumeArgs: ['resume', '{{session.id}}', ['-m', '{{model}}']],
      notFoundPattern: 'no session',
    });
  });
  const cfg = loadYaml('runtimes: { fake: { command: node } }');
  assert.equal(mustExist(mergedRuntimeDescriptors(cfg).fake).session, undefined);
});

test('runtime session schema rejects invalid preassign, args and pattern', () => {
  assertAll(
    [
      '{ preassign: invalid, resumeArgs: [] }',
      '{ resumeArgs: [] }',
      '{ preassign: none }',
      '{ preassign: none, resumeArgs: resume }',
      '{ preassign: none, resumeArgs: [12] }',
      '{ preassign: none, resumeArgs: [[12]] }',
      '{ preassign: none, resumeArgs: [], notFoundPattern: 12 }',
    ],
    (session) => {
      assert.throws(
        () => loadYaml(`runtimes:\n  fake:\n    command: node\n    session: ${session}`),
        (err: unknown) => err instanceof ConfigError && err.message.includes('runtimes.fake.session'),
      );
    },
  );
});

test('invalid missing-session regular expressions fail at their full configuration path', () => {
  assertAll(['[', '(', '\\'], (pattern) => {
    const yaml = [
      'runtimes:',
      '  fake:',
      '    command: node',
      '    session:',
      '      preassign: none',
      '      resumeArgs: []',
      `      notFoundPattern: ${JSON.stringify(pattern)}`,
    ].join('\n');
    const locations: Array<{ globalYaml: string; runtimeYaml?: string }> = [
      { globalYaml: yaml },
      { globalYaml: '', runtimeYaml: yaml },
    ];
    assertAll(locations, ({ globalYaml, runtimeYaml }) => {
      const { home, project } = writeConfig(globalYaml);
      writeOptionalFile(path.join(home, 'runtimes.yaml'), runtimeYaml);
      assert.throws(
        () => loadConfig(project),
        (error: unknown) =>
          error instanceof ConfigError &&
          error.message.includes('runtimes.fake.session.notFoundPattern') &&
          /regular expression/i.test(error.message),
      );
    });
  });
});

test('runtime session overrides replace the block and omitted session inherits it', () => {
  const { home, project } = writeConfig();
  fs.writeFileSync(
    path.join(home, 'runtimes.yaml'),
    [
      'runtimes:',
      '  fake:',
      '    command: node',
      '    args: [original]',
      '    session: { preassign: uuid, resumeArgs: [old], notFoundPattern: "no session" }',
    ].join('\n'),
    'utf8',
  );
  const cfg = loadConfig(project);
  assert.equal(mustExist(mustExist(mergedRuntimeDescriptors(cfg).fake).session).preassign, 'uuid');
  const override: RuntimeDescriptor = {
    command: 'node',
    args: ['replacement'],
    session: { preassign: 'none', resumeArgs: ['new'] },
  };
  assert.deepEqual(
    mustExist(mergedRuntimeDescriptors({ runtimes: { fake: override } }).fake).session,
    override.session,
  );
  assert.equal(
    mustExist(mustExist(mergedRuntimeDescriptors({ runtimes: { fake: { command: 'node' } } }).fake).session).preassign,
    'uuid',
  );
});
