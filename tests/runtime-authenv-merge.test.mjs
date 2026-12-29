// A stale user/project runtimes override that redefines `claude`
// without `authEnv` wholesale-replaced the packaged descriptor, dropping the login namespace, so the
// worker's own subscription auth got stripped -> 401. The packaged authEnv must survive such an
// override (it is a security default), while an explicit `authEnv: []` still opts out.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolate from the real ~/.delegator/runtimes.yaml so the test exercises only the override path.
process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-authenv-'));

const { mergedRuntimeDescriptors, loadPackagedRuntimes } = await import('../dist/config.js');

const claudeOverride = (extra) => ({
  runtimes: { claude: { command: 'claude', prompt: { mode: 'stdin' }, parser: 'builtin:claude-stream-json-events', ...extra } },
});

test('a claude override that omits authEnv inherits the packaged login namespace', () => {
  const claude = mergedRuntimeDescriptors(claudeOverride({})).claude;
  assert.deepEqual(claude.authEnv, ['ANTHROPIC', 'CLAUDE'],
    'packaged authEnv must survive a wholesale override (else subscription auth is stripped -> 401)');
});

test('an explicit empty authEnv in the override opts out (not restored)', () => {
  const claude = mergedRuntimeDescriptors(claudeOverride({ authEnv: [] })).claude;
  assert.deepEqual(claude.authEnv, [], 'an explicit authEnv: [] must be respected');
});

test('a stale override inherits packaged env additions it does not set, override env wins on conflict', () => {
  // The same class as authEnv: a full-copy runtimes.yaml that predates a new packaged env var (e.g.
  // API_TIMEOUT_MS) must still get it, while the override's own env keys take precedence.
  const claude = mergedRuntimeDescriptors(claudeOverride({ env: { ANTHROPIC_BASE_URL: 'https://override.example' } })).claude;
  assert.equal(claude.env.API_TIMEOUT_MS, '{{budget.wallClockMs}}', 'packaged env default must be inherited');
  assert.equal(claude.env.ANTHROPIC_BASE_URL, 'https://override.example', 'override env value wins on conflict');
});

test('an override inherits identity defaults and can explicitly change authentication', () => {
  const claude = mergedRuntimeDescriptors(claudeOverride({ protocol: 'openai', auth: 'api-key' })).claude;
  assert.equal(claude.protocol, 'openai', 'override identity field wins');
  assert.equal(claude.auth, 'api-key');
});

test('a command-only override retains packaged arguments, session, parser and identity', () => {
  const base = loadPackagedRuntimes().codex;
  const runtime = mergedRuntimeDescriptors({ runtimes: { codex: { command: 'custom-codex' } } }).codex;
  assert.deepEqual(runtime, { ...base, command: 'custom-codex' });
  const api = mergedRuntimeDescriptors({ runtimes: { api: { env: { CUSTOM: 'yes' } } } }).api;
  assert.equal(api.mode, 'direct-api');
  assert.equal(api.parser, loadPackagedRuntimes().api.parser);
});

test('changing arguments without session warns and keeps the inherited session', (t) => {
  const warnings = [];
  t.mock.method(console, 'error', (message) => warnings.push(message));
  const args = ['custom-run'];
  const runtime = mergedRuntimeDescriptors({ runtimes: { codex: { args } } }).codex;
  assert.deepEqual(runtime.args, args);
  assert.deepEqual(runtime.session, loadPackagedRuntimes().codex.session);
  assert.ok(warnings.some((message) => /codex.*args.*session/.test(message)));
  const count = warnings.length;
  mergedRuntimeDescriptors({ runtimes: { codex: { args, session: null } } });
  mergedRuntimeDescriptors({ runtimes: { codex: { args: loadPackagedRuntimes().codex.args } } });
  assert.equal(warnings.length, count);
});

test('an explicit session null disables continuation in a user runtime file', () => {
  const file = path.join(process.env.DELEGATOR_HOME, 'runtimes.yaml');
  fs.writeFileSync(file, 'runtimes:\n  codex:\n    session: null\n');
  try {
    const runtime = mergedRuntimeDescriptors({}).codex;
    assert.equal(runtime.session, null);
    assert.deepEqual(runtime.args, loadPackagedRuntimes().codex.args);
  } finally {
    fs.unlinkSync(file);
  }
});
