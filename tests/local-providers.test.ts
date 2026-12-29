import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import type { DelegatorConfig } from '../src/types.ts';
import {
  extractHeaders,
  makeBaseConfig,
  makeJsonResponse,
  requireDefined,
  withPatchedFetch,
} from './helpers/batch-b.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-local-'));

const { workerInfo, resolveRunPlan, resolveCandidate, isLocalProvider } = await import('../src/registry.ts');
const { fetchProviderModels } = await import('../src/models.ts');
const { ConfigError } = await import('../src/config.ts');

function providersCfg(): DelegatorConfig {
  return makeBaseConfig({
    providers: {
      lmstudio: { kind: 'openai-compatible', auth: 'api-key', baseUrl: 'http://localhost:1234/v1' },
      ollama: { kind: 'openai-compatible', auth: 'api-key', baseUrl: 'http://localhost:11434/v1' },
      cloud: { kind: 'openai-compatible', auth: 'api-key', baseUrl: 'https://api.example.com/v1' },
    },
    workers: {},
    tiers: {},
  });
}

function baseCfg(): DelegatorConfig {
  return makeBaseConfig({
    providers: {
      lmstudio: { kind: 'openai-compatible', auth: 'api-key', baseUrl: 'http://localhost:1234/v1' },
      cloud: { kind: 'openai-compatible', auth: 'api-key', baseUrl: 'https://api.example.com/v1' },
    },
    workers: {
      'local-worker': { provider: 'lmstudio', model: 'qwen2.5-coder', runtime: 'api' },
      'cloud-worker': { provider: 'cloud', model: 'gpt-x', runtime: 'api' },
    },
    tiers: {},
  });
}

test('dlg models <local>: no key required, fetch is attempted with no Authorization header', async () => {
  const cfg = providersCfg();
  const captured: Array<{ url: string; headers: Record<string, string> }> = [];
  await withPatchedFetch(
    async (url, opts) => {
      captured.push({ url: String(url), headers: extractHeaders(opts) });
      return makeJsonResponse({ data: [{ id: 'qwen2.5-coder' }, { id: 'llama-3.1' }] });
    },
    async () => {
      const r = await fetchProviderModels('lmstudio', cfg);
      assert.deepEqual(r.models, ['llama-3.1', 'qwen2.5-coder']);
      const call = requireDefined(captured[0], 'captured fetch call');
      assert.match(call.url, /localhost:1234\/v1\/models$/);
      assert.equal(call.headers['authorization'], undefined, 'no Authorization for a local provider');
      assert.equal(call.headers['x-api-key'], undefined, 'no x-api-key for a local provider');
    },
  );
});

test('dlg models <local>: an unreachable server is a connection note, NOT a key error', async () => {
  const cfg = providersCfg();
  await withPatchedFetch(
    async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:1234');
    },
    async () => {
      const r = await fetchProviderModels('lmstudio', cfg);
      assert.equal(r.models.length, 0);
      const note = requireDefined(r.note, 'r.note');
      assert.match(note, /could not reach/);
      assert.doesNotMatch(note, /no API key/);
    },
  );
});

test('dlg models <non-local>: missing key still reports the key error (regression guard)', async () => {
  const cfg = providersCfg();
  let called = false;
  await withPatchedFetch(
    async () => {
      called = true;
      return makeJsonResponse({ data: [] });
    },
    async () => {
      const r = await fetchProviderModels('cloud', cfg);
      assert.equal(r.models.length, 0);
      assert.match(requireDefined(r.note, 'r.note'), /no API key for "cloud"/);
      assert.equal(called, false, 'a non-local provider with no key must NOT call /models');
    },
  );
});

test('isLocalProvider only accepts localhost loopback hosts', () => {
  assert.equal(isLocalProvider({ kind: 'openai-compatible', baseUrl: 'http://localhost:1234/v1' }), true);
  assert.equal(isLocalProvider({ kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1234/v1' }), true);
  assert.equal(isLocalProvider({ kind: 'openai-compatible', baseUrl: 'http://[::1]:1234/v1' }), true);
  assert.equal(isLocalProvider({ kind: 'openai-compatible', baseUrl: 'http://0.0.0.0:1234/v1' }), false);
  assert.equal(isLocalProvider({ kind: 'openai-compatible', baseUrl: 'http://192.168.1.10:1234/v1' }), false);
  assert.equal(isLocalProvider({ kind: 'openai-compatible', baseUrl: 'https://api.example.com/v1' }), false);
});

test('local worker skips the key gate and is AVAILABLE (api-oneshot is in-process: no key, no binary)', () => {
  const info = workerInfo('local-worker', baseCfg());
  assert.equal(info.status, 'available');
  assert.equal(info.runtime, 'api');
  assert.doesNotMatch(info.reason ?? '', /API key/, 'a local worker must NOT be blocked on a missing key');
});

test('non-local openai-compatible worker without a key still requires one (regression guard)', () => {
  const info = workerInfo('cloud-worker', baseCfg());
  assert.equal(info.status, 'unconfigured');
  assert.match(requireDefined(info.reason, 'info.reason'), /missing API key/);
});

test('dlg providers output has no trust column', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-providers-no-trust-'));
  fs.writeFileSync(
    path.join(home, 'providers.yaml'),
    [
      'version: 1',
      'privacy: { sensitivePaths: [] }',
      'providers:',
      '  p:',
      '    kind: openai-compatible',
      '    baseUrl: http://localhost:1234/v1',
      'workers:',
      '  w:',
      '    provider: p',
      '    model: qwen',
      '    runtime: api-oneshot',
      'tiers: {}',
      '',
    ].join('\n'),
    'utf8',
  );
  const out = execFileSync(process.execPath, ['dist/cli.js', 'providers', '--cwd', home], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
    env: { ...process.env, CI: '1', DELEGATOR_HOME: home },
  });
  assert.match(out, /^w\s+available\s+api\s+qwen/m);
  assert.doesNotMatch(out, /\b(native|external-cloud|local)\b/);
});

test('dlg run -w <provider>: workerInfo says "is a provider, not a worker"', () => {
  const info = workerInfo('lmstudio', baseCfg());
  assert.equal(info.status, 'unconfigured');
  const reason = requireDefined(info.reason, 'info.reason');
  assert.match(reason, /"lmstudio" is a provider, not a worker/);
  assert.match(reason, /provider: lmstudio/);
});

test('dlg run -w <provider>: resolveRunPlan surfaces it as a thrown ConfigError', () => {
  assert.throws(
    () => resolveRunPlan(baseCfg(), { workerId: 'lmstudio' }),
    (e: unknown) => {
      assert.ok(e instanceof ConfigError, 'should be a ConfigError (exit 2)');
      assert.match(e.message, /is a provider, not a worker/);
      return true;
    },
  );
});

test('a name that is neither worker nor provider stays "not found"', () => {
  const info = workerInfo('nope', baseCfg());
  assert.equal(info.status, 'unconfigured');
  assert.match(requireDefined(info.reason, 'info.reason'), /worker "nope" not found/);
});

test('resolveCandidate: api-oneshot worker without model auto-resolves the only loaded model', async () => {
  const cfg = baseCfg();
  cfg.workers['local-worker'] = { provider: 'lmstudio', runtime: 'api' };
  const candidate = requireDefined(resolveRunPlan(cfg, { workerId: 'local-worker' }).candidates[0], 'candidate');
  await withPatchedFetch(
    async () => makeJsonResponse({ data: [{ id: 'qwen2.5-coder' }] }),
    async () => {
      const resolved = await resolveCandidate(candidate, cfg);
      assert.equal(resolved.worker.model, 'qwen2.5-coder');
    },
  );
});

test('resolveCandidate: running model endpoint wins over pulled model list', async () => {
  const cfg = baseCfg();
  cfg.providers.ollama = { kind: 'openai-compatible', auth: 'api-key', baseUrl: 'http://localhost:11434/v1' };
  cfg.workers['ollama-worker'] = { provider: 'ollama', runtime: 'api' };
  const candidate = requireDefined(resolveRunPlan(cfg, { workerId: 'ollama-worker' }).candidates[0], 'candidate');
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const routes: Record<string, () => Response> = {
    'http://localhost:11434/api/ps': () => makeJsonResponse({ models: [{ name: 'gemma3:4b' }] }),
    'http://localhost:11434/v1/models': () =>
      makeJsonResponse({ data: [{ id: 'deepseek-coder-v2' }, { id: 'gemma3:4b' }] }),
  };
  await withPatchedFetch(
    async (url, opts) => {
      const key = String(url);
      calls.push({ url: key, headers: extractHeaders(opts) });
      return requireDefined(routes[key], `route for ${key}`)();
    },
    async () => {
      const resolved = await resolveCandidate(candidate, cfg);
      assert.equal(resolved.worker.model, 'gemma3:4b');
      assert.deepEqual(
        calls.map((c) => c.url),
        ['http://localhost:11434/api/ps'],
      );
      assert.equal(
        requireDefined(calls[0], 'calls[0]').headers.authorization,
        undefined,
        'running-model discovery for local providers sends no auth',
      );
    },
  );
});

test('resolveCandidate: empty running endpoint falls back to first pulled model', async () => {
  const cfg = baseCfg();
  cfg.providers.ollama = { kind: 'openai-compatible', auth: 'api-key', baseUrl: 'http://localhost:11434/v1' };
  cfg.workers['ollama-worker'] = { provider: 'ollama', runtime: 'api' };
  const candidate = requireDefined(resolveRunPlan(cfg, { workerId: 'ollama-worker' }).candidates[0], 'candidate');
  const calls: string[] = [];
  const routes: Record<string, () => Response> = {
    'http://localhost:11434/api/ps': () => makeJsonResponse({ models: [] }),
    'http://localhost:11434/v1/models': () =>
      makeJsonResponse({ data: [{ id: 'deepseek-coder-v2' }, { id: 'gemma3:4b' }] }),
  };
  await withPatchedFetch(
    async (url) => {
      const key = String(url);
      calls.push(key);
      return requireDefined(routes[key], `route for ${key}`)();
    },
    async () => {
      const resolved = await resolveCandidate(candidate, cfg);
      assert.equal(resolved.worker.model, 'deepseek-coder-v2');
      assert.deepEqual(calls, ['http://localhost:11434/api/ps', 'http://localhost:11434/v1/models']);
    },
  );
});

test('resolveCandidate: absent running endpoint falls back to first pulled model', async () => {
  const cfg = baseCfg();
  cfg.workers['local-worker'] = { provider: 'lmstudio', runtime: 'api' };
  const candidate = requireDefined(resolveRunPlan(cfg, { workerId: 'local-worker' }).candidates[0], 'candidate');
  const calls: string[] = [];
  const routes: Record<string, () => Response> = {
    'http://localhost:1234/api/ps': () => makeJsonResponse({}, 404),
    'http://localhost:1234/v1/models': () => makeJsonResponse({ data: [{ id: 'llama-3.1' }, { id: 'qwen2.5-coder' }] }),
  };
  await withPatchedFetch(
    async (url) => {
      const key = String(url);
      calls.push(key);
      return requireDefined(routes[key], `route for ${key}`)();
    },
    async () => {
      const resolved = await resolveCandidate(candidate, cfg);
      assert.equal(resolved.worker.model, 'llama-3.1');
      assert.deepEqual(calls, ['http://localhost:1234/api/ps', 'http://localhost:1234/v1/models']);
    },
  );
});

test('resolveCandidate: multiple loaded models auto-selects the FIRST and runs (no error)', async () => {
  const cfg = baseCfg();
  cfg.workers['local-worker'] = { provider: 'lmstudio', runtime: 'api' };
  const candidate = requireDefined(resolveRunPlan(cfg, { workerId: 'local-worker' }).candidates[0], 'candidate');
  await withPatchedFetch(
    async () => makeJsonResponse({ data: [{ id: 'llama-3.1' }, { id: 'qwen2.5-coder' }] }),
    async () => {
      const resolved = await resolveCandidate(candidate, cfg);
      assert.equal(resolved.worker.model, 'llama-3.1', 'picks the first loaded model so a local worker just runs');
    },
  );
});

test('resolveCandidate: zero loaded models fail clearly with baseUrl', async () => {
  const cfg = baseCfg();
  cfg.workers['local-worker'] = { provider: 'lmstudio', runtime: 'api' };
  const candidate = requireDefined(resolveRunPlan(cfg, { workerId: 'local-worker' }).candidates[0], 'candidate');
  await withPatchedFetch(
    async () => makeJsonResponse({ data: [] }),
    async () => {
      await assert.rejects(
        () => resolveCandidate(candidate, cfg),
        (e: unknown) => {
          assert.ok(e instanceof ConfigError);
          assert.match(
            e.message,
            /no running or pulled model at http:\/\/localhost:1234\/v1 — pin model: or load one/i,
          );
          return true;
        },
      );
    },
  );
});

test('resolveCandidate: explicit model stays authoritative and skips discovery', async () => {
  const cfg = baseCfg();
  let called = false;
  const candidate = requireDefined(resolveRunPlan(cfg, { workerId: 'local-worker' }).candidates[0], 'candidate');
  await withPatchedFetch(
    async () => {
      called = true;
      return makeJsonResponse({ data: [{ id: 'ignored' }] });
    },
    async () => {
      const resolved = await resolveCandidate(candidate, cfg);
      assert.equal(resolved.worker.model, 'qwen2.5-coder');
      assert.equal(called, false);
    },
  );
});
