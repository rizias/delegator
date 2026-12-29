import { test } from 'vitest';
import assert from 'node:assert/strict';
const { workerEnv } = await import('../src/proc.ts');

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
  assert.ok(env.PATH !== undefined || env.Path !== undefined, 'PATH is preserved');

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
