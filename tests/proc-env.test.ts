import { expect, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  WINDOWS_SAFE_PATH_LIMIT,
  normalizeEnvPath,
  normalizePathValue,
  preflightWorkerEnvironment,
  workerEnv,
} from '../src/proc.ts';
import { executeRun } from '../src/runner.ts';
import { makeBaseConfig } from './helpers/batch-b.ts';
import { integration, plainRuntime } from './helpers/integration.ts';
import { makeTempDir } from './helpers/temp.ts';

test('workerEnv strips credential-looking host vars but keeps system vars + the worker spec env', () => {
  process.env.ZAI_API_KEY = 'host-other-provider-secret';
  process.env.SOME_TOKEN = 'host-token';
  process.env.MY_PASSWORD = 'host-pw';
  process.env.AWS_SECRET_ACCESS_KEY = 'host-aws';
  process.env.KEEP_ME = 'not-a-credential';

  const env = workerEnv({ OPENAI_API_KEY: 'the-worker-own-key' });

  assert.equal(env.ZAI_API_KEY, undefined, 'another provider key must not leak');
  assert.equal(env.SOME_TOKEN, undefined, 'host token must not leak');
  assert.equal(env.MY_PASSWORD, undefined, 'host password must not leak');
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined, 'host AWS secret must not leak');

  assert.equal(env.KEEP_ME, 'not-a-credential');
  assert.ok(env.PATH !== undefined, 'PATH is preserved under a single canonical key');

  assert.equal(env.OPENAI_API_KEY, 'the-worker-own-key');
});

test('preserveEnv keeps the runtime-owned auth namespace, still strips unrelated secrets', () => {
  process.env.ANTHROPIC_AUTH_TOKEN = 'the-claude-login-token';
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'the-claude-oauth';
  process.env.ZAI_API_KEY = 'unrelated-other-provider-key';
  process.env.RANDOM_TOKEN = 'unrelated-host-token';

  const env = workerEnv({}, ['ANTHROPIC', 'CLAUDE']);

  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'the-claude-login-token', 'claude subscription auth must survive');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'the-claude-oauth', 'claude OAuth token must survive');

  assert.equal(env.ZAI_API_KEY, undefined, "another provider's key still must not leak");
  assert.equal(env.RANDOM_TOKEN, undefined, 'unrelated host token still stripped');
});

test('without preserveEnv the claude namespace is stripped like any credential', () => {
  process.env.ANTHROPIC_AUTH_TOKEN = 'host-claude-token';
  const env = workerEnv({ ANTHROPIC_AUTH_TOKEN: 'the-zai-key' });
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'the-zai-key', 'spec.env key wins; host claude token did not leak through');
});

test('normalizePathValue deduplicates Windows entries case-insensitively while preserving order and roots', () => {
  const raw = [
    '',
    '  C:\\Tools\\Bin\\  ',
    'C:\\Windows\\System32',
    'c:/tools/bin/',
    'C:\\',
    'c:/',
    '  ',
    'C:\\WINDOWS\\system32\\',
    '\\\\server\\share\\',
    '\\\\SERVER\\share',
    'C:\\Last',
  ].join(';');
  expect(normalizePathValue(raw, 'win32')).toBe('C:\\Tools\\Bin;C:\\Windows\\System32;C:\\;\\\\server\\share;C:\\Last');
});

test('normalizePathValue deduplicates POSIX entries case-sensitively and preserves backslashes and roots', () => {
  const raw = ':/opt/Bin/:/usr/bin::/opt/bin:/opt/Bin:/:///:/tmp/a\\b/:/tmp/a\\b:   ';
  expect(normalizePathValue(raw, 'linux')).toBe('/opt/Bin:/usr/bin:/opt/bin:/:/tmp/a\\b');
});

test('normalizeEnvPath folds Windows Path/PATH/path keys into one PATH key', () => {
  const normalized = normalizeEnvPath(
    {
      Path: 'C:\\First\\;C:\\Second',
      PATH: 'c:\\first;C:\\Third\\',
      path: 'C:\\SECOND\\;C:\\Fourth',
      KEEP: 'ok',
    },
    'win32',
  );
  expect(Object.keys(normalized).filter((key) => key.toLowerCase() === 'path')).toEqual(['PATH']);
  expect(normalized.PATH).toBe('C:\\First;C:\\Second;C:\\Third;C:\\Fourth');
  expect(normalized.KEEP).toBe('ok');
});

test('normalizeEnvPath keeps non-PATH casing distinct on POSIX', () => {
  const normalized = normalizeEnvPath(
    {
      PATH: '/usr/bin:/bin:/usr/bin/',
      Path: 'unrelated-posix-var',
      path: 'another-posix-var',
    },
    'linux',
  );
  expect(normalized).toEqual({
    PATH: '/usr/bin:/bin',
    Path: 'unrelated-posix-var',
    path: 'another-posix-var',
  });
});

test('workerEnv lets spec PATH override folded Windows host Path keys', () => {
  const env = workerEnv({ PATH: 'C:\\Spec\\First\\;c:\\spec\\first;C:\\Spec\\Second' }, [], [], {
    baseEnv: { Path: 'C:\\Host\\Only', path: 'C:\\Host\\Two', KEEP: '1' },
    platform: 'win32',
  });
  expect(Object.keys(env).filter((key) => key.toLowerCase() === 'path')).toEqual(['PATH']);
  expect(env.PATH).toBe('C:\\Spec\\First;C:\\Spec\\Second');
  expect(env.KEEP).toBe('1');
});

test('workerEnv compresses a bloated duplicated Windows PATH below the cmd.exe safe limit', () => {
  const unique = Array.from({ length: 70 }, (_, i) => `C:\\Program Files\\Tool-${i}\\bin`);
  const upperPass = unique.map((entry) => `${entry}\\`).join(';');
  const lowerPass = unique.map((entry) => entry.toLowerCase()).join(';');
  const bloated = [upperPass, lowerPass, upperPass, lowerPass, upperPass].join(';;');
  expect(bloated.length).toBeGreaterThan(8191);
  const env = workerEnv(undefined, [], [], { baseEnv: { Path: bloated }, platform: 'win32' });
  expect(env.PATH).toBe(unique.join(';'));
  expect(env.PATH!.length).toBeLessThan(WINDOWS_SAFE_PATH_LIMIT);
});

test.each([
  { missing: 'codex', expected: /worker CLI binary "codex" not found/ },
  { missing: 'node', expected: /required binary "node" not found/ },
  { missing: 'git', expected: /required binary "git" not found/ },
])('preflightWorkerEnvironment fails fast when $missing is missing', ({ missing, expected }) => {
  const found: Record<string, string | null> = { codex: '/usr/bin/codex', node: '/usr/bin/node', git: '/usr/bin/git' };
  found[missing] = null;
  const result = preflightWorkerEnvironment({
    command: 'codex',
    env: { PATH: '/usr/bin' },
    platform: 'linux',
    resolveBinary: (name) => found[name] ?? null,
    fs,
  });
  expect(result?.errType).toBe('cli-missing');
  expect(result?.reason).toMatch(expected);
});

test('preflightWorkerEnvironment rejects Windows PATH that stays too long after deduplication', () => {
  const uniqueLong = Array.from(
    { length: 180 },
    (_, i) => `C:\\VeryLongToolDirectoryName\\Segment-${String(i).padStart(3, '0')}\\bin`,
  ).join(';');
  expect(uniqueLong.length).toBeGreaterThan(WINDOWS_SAFE_PATH_LIMIT);
  const result = preflightWorkerEnvironment({
    command: 'codex',
    env: { Path: uniqueLong },
    platform: 'win32',
    resolveBinary: () => 'found',
    fs,
  });
  expect(result?.errType).toBe('internal');
  expect(result?.reason).toMatch(/Windows PATH is still \d+ chars \(180 unique entries\)/);
  expect(result?.reason).toMatch(/8191/);
});

test('preflightWorkerEnvironment rejects missing node_modules/.bin when source repo has one', () => {
  const repo = makeTempDir('dlg-pf-repo-');
  const worktree = makeTempDir('dlg-pf-wt-');
  fs.mkdirSync(path.join(repo, 'node_modules', '.bin'), { recursive: true });
  fs.mkdirSync(path.join(worktree, 'node_modules'), { recursive: true });
  const result = preflightWorkerEnvironment({
    command: 'codex',
    repo,
    worktree,
    env: { PATH: '/usr/bin' },
    platform: 'linux',
    resolveBinary: (name) => `/usr/bin/${name}`,
    fs,
    depsCopied: true,
  });
  expect(result?.errType).toBe('internal');
  expect(result?.reason).toMatch(/node_modules\/\.bin is missing/);
});

test('preflightWorkerEnvironment accepts intact node_modules/.bin and missing node_modules without copy', () => {
  const repo = makeTempDir('dlg-pf-ok-repo-');
  const worktree = makeTempDir('dlg-pf-ok-wt-');
  expect(
    preflightWorkerEnvironment({
      command: 'codex',
      repo,
      worktree,
      env: { PATH: '/usr/bin' },
      platform: 'linux',
      resolveBinary: (name) => `/usr/bin/${name}`,
      fs,
    }),
  ).toBeNull();
  fs.mkdirSync(path.join(repo, 'node_modules', '.bin'), { recursive: true });
  fs.mkdirSync(path.join(worktree, 'node_modules', '.bin'), { recursive: true });
  expect(
    preflightWorkerEnvironment({
      command: 'codex',
      repo,
      worktree,
      env: { PATH: '/usr/bin' },
      platform: 'linux',
      resolveBinary: (name) => `/usr/bin/${name}`,
      fs,
      depsCopied: true,
    }),
  ).toBeNull();
});

test('preflightWorkerEnvironment rejects non-directory node_modules/.bin', () => {
  const repo = makeTempDir('dlg-pf-file-repo-');
  const worktree = makeTempDir('dlg-pf-file-wt-');
  fs.mkdirSync(path.join(worktree, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'node_modules', '.bin'), 'not-a-dir');
  const result = preflightWorkerEnvironment({
    command: 'codex',
    repo,
    worktree,
    env: { PATH: '/usr/bin' },
    platform: 'linux',
    resolveBinary: (name) => `/usr/bin/${name}`,
    fs,
    depsCopied: true,
  });
  expect(result?.errType).toBe('internal');
  expect(result?.reason).toMatch(/node_modules\/\.bin is broken or not a directory/);
});

test('executeRun fails fast before creating a worktree or spawning when node is missing', async () => {
  const { request, ports, spawn, workspace } = integration();
  const binaries: Record<string, string | null> = { claude: 'claude', git: 'git', node: null };
  const resolveBinary = (name: string) => binaries[name] ?? null;
  const runPorts = { ...ports, spawn: { ...spawn, resolveBinary } };
  const createWorktree = vi.spyOn(workspace, 'createWorktree');
  const result = await executeRun(
    { ...request, ports: runPorts, workerId: 'w1', brief: 'check preflight' },
    makeBaseConfig(),
    { claude: plainRuntime('claude') },
  );
  expect(result.status).toBe('rejected');
  expect(result.errors[0]).toMatchObject({
    type: 'cli-missing',
    message: expect.stringMatching(/required binary "node" not found/),
  });
  expect(spawn.spawnStreaming).not.toHaveBeenCalled();
  expect(createWorktree).not.toHaveBeenCalled();
  expect(workspace.cleanup).toHaveLength(0);
});
