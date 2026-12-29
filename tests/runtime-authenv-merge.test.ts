import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RuntimeDescriptor } from '../src/types.ts';
import { withTempFile } from './helpers/batch-c.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-authenv-'));
process.env.DELEGATOR_HOME = home;

const { mergedRuntimeDescriptors, loadPackagedRuntimes } = await import('../src/config.ts');

afterEach(() => {
  vi.restoreAllMocks();
});

const claudeOverride = (extra: Partial<RuntimeDescriptor>) => ({
  runtimes: {
    claude: {
      command: 'claude',
      prompt: { mode: 'stdin' as const },
      parser: 'builtin:claude-stream-json-events',
      ...extra,
    },
  },
});

test('a claude override that omits authEnv inherits the packaged login namespace', () => {
  const claude = mergedRuntimeDescriptors(claudeOverride({})).claude;
  assert.ok(claude);
  assert.deepEqual(
    claude.authEnv,
    ['ANTHROPIC', 'CLAUDE'],
    'packaged authEnv must survive a wholesale override (else subscription auth is stripped -> 401)',
  );
});

test('an explicit empty authEnv in the override opts out (not restored)', () => {
  const claude = mergedRuntimeDescriptors(claudeOverride({ authEnv: [] })).claude;
  assert.ok(claude);
  assert.deepEqual(claude.authEnv, [], 'an explicit authEnv: [] must be respected');
});

test('a stale override inherits packaged env additions it does not set, override env wins on conflict', () => {
  const claude = mergedRuntimeDescriptors(
    claudeOverride({ env: { ANTHROPIC_BASE_URL: 'https://override.example' } }),
  ).claude;
  assert.ok(claude?.env);
  assert.equal(claude.env.API_TIMEOUT_MS, '{{budget.wallClockMs}}', 'packaged env default must be inherited');
  assert.equal(claude.env.ANTHROPIC_BASE_URL, 'https://override.example', 'override env value wins on conflict');
});

test('an override inherits identity defaults and can explicitly change authentication', () => {
  const claude = mergedRuntimeDescriptors(claudeOverride({ protocol: 'openai', auth: 'api-key' })).claude;
  assert.ok(claude);
  assert.equal(claude.protocol, 'openai', 'override identity field wins');
  assert.equal(claude.auth, 'api-key');
});

test('a command-only override retains packaged arguments, session, parser and identity', () => {
  const packaged = loadPackagedRuntimes();
  const base = packaged.codex;
  const packagedApi = packaged.api;
  assert.ok(base);
  assert.ok(packagedApi);
  const runtime = mergedRuntimeDescriptors({ runtimes: { codex: { command: 'custom-codex' } } }).codex;
  assert.deepEqual(runtime, { ...base, command: 'custom-codex' });
  const api = mergedRuntimeDescriptors({ runtimes: { api: { env: { CUSTOM: 'yes' } } } }).api;
  assert.ok(api);
  assert.equal(api.mode, 'direct-api');
  assert.equal(api.parser, packagedApi.parser);
});

test('changing arguments without session warns and keeps the inherited session', () => {
  const warnings: unknown[] = [];
  vi.spyOn(console, 'error').mockImplementation((message: unknown) => {
    warnings.push(message);
  });
  const packagedCodex = loadPackagedRuntimes().codex;
  assert.ok(packagedCodex);
  const args = ['custom-run'];
  const runtime = mergedRuntimeDescriptors({ runtimes: { codex: { args } } }).codex;
  assert.ok(runtime);
  assert.deepEqual(runtime.args, args);
  assert.deepEqual(runtime.session, packagedCodex.session);
  assert.ok(warnings.some((message) => /codex.*args.*session/.test(String(message))));
  const count = warnings.length;
  mergedRuntimeDescriptors({ runtimes: { codex: { args, session: null } } });
  mergedRuntimeDescriptors({ runtimes: { codex: { args: packagedCodex.args } } });
  assert.equal(warnings.length, count);
});

test('an explicit session null disables continuation in a user runtime file', () => {
  const packagedCodex = loadPackagedRuntimes().codex;
  assert.ok(packagedCodex);
  const file = path.join(home, 'runtimes.yaml');
  withTempFile(file, 'runtimes:\n  codex:\n    session: null\n', () => {
    const runtime = mergedRuntimeDescriptors({}).codex;
    assert.ok(runtime);
    assert.equal(runtime.session, null);
    assert.deepEqual(runtime.args, packagedCodex.args);
  });
});
