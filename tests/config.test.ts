import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { assertAll, mustExist, withStderrCapture } from './helpers/batch-a.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-test-'));
const { parseDuration, saveSecret, loadSecretPools, nextPoolKey, loadConfig, ConfigError } =
  await import('../src/config.ts');

test('parseDuration understands ms/s/m/h and plain integers', () => {
  assert.equal(parseDuration('500ms'), 500);
  assert.equal(parseDuration('90s'), 90_000);
  assert.equal(parseDuration('10m'), 600_000);
  assert.equal(parseDuration('2h'), 7_200_000);
  assert.equal(parseDuration('1234'), 1234);
  assert.throws(() => parseDuration('soon'));
});

test('key pools: set replaces, add appends and dedupes', () => {
  saveSecret('prov', 'k1');
  saveSecret('prov', 'k2', { append: true });
  saveSecret('prov', 'k2', { append: true });
  assert.deepEqual(loadSecretPools()['prov'], ['k1', 'k2']);
  saveSecret('prov', 'k3');
  assert.deepEqual(loadSecretPools()['prov'], ['k3']);
});

test('refusing an empty key never wipes the existing pool (set or add)', () => {
  saveSecret('keep', 'good-key');
  assert.throws(() => saveSecret('keep', ''), /empty key/, 'set with empty must throw');
  assert.throws(() => saveSecret('keep', '   '), /empty key/, 'whitespace-only must throw');
  assert.throws(() => saveSecret('keep', '', { append: true }), /empty key/, 'append empty must throw');
  assert.deepEqual(loadSecretPools()['keep'], ['good-key'], 'the working key survived the rejected writes');
});

test('rotation cursor is round-robin and persists', () => {
  const pool = ['a', 'b', 'c'];
  const seq = [nextPoolKey('rot', pool), nextPoolKey('rot', pool), nextPoolKey('rot', pool), nextPoolKey('rot', pool)];
  assert.deepEqual(seq, ['a', 'b', 'c', 'a']);
});

test('saveSecret refuses to overwrite a CORRUPT secrets.yaml (never silently wipes keys)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-corrupt-sec-'));
  process.env.DELEGATOR_HOME = home;
  const secrets = path.join(home, 'secrets.yaml');
  saveSecret('glm', 'glm-key');
  const corrupt = 'glm: "glm-key"\nmimo: ["a", "b"\n';
  fs.writeFileSync(secrets, corrupt, 'utf8');
  assert.throws(
    () => saveSecret('nvidia', 'nv-key'),
    /not valid YAML|refusing to overwrite/i,
    'saving onto a corrupt secrets.yaml must throw, not silently destroy it',
  );
  assert.equal(fs.readFileSync(secrets, 'utf8'), corrupt, 'the corrupt file is left intact — nothing destroyed');
});

function writeConfig(yaml: string): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-removed-fields-'));
  process.env.DELEGATOR_HOME = home;
  fs.writeFileSync(path.join(home, 'providers.yaml'), yaml, 'utf8');
  return home;
}

test('loading legacy inline keys leaves provider and secret files unchanged and warns without values', () => {
  const { stderr } = withStderrCapture(() => {
    assertAll(['apiKey', 'apiKeyEnv'], (field) => {
      const key = 'legacy-test-key-value';
      const yaml = [
        'version: 1',
        'providers:',
        '  p:',
        '    kind: openai-compatible',
        `    ${field}: ${key}`,
        'workers: {}',
        'tiers: {}',
        '',
      ].join('\n');
      const home = writeConfig(yaml);
      const secrets = path.join(home, 'secrets.yaml');
      const originalSecrets = 'p: existing-test-key\n';
      fs.writeFileSync(secrets, originalSecrets);
      loadConfig(home);
      assert.equal(fs.readFileSync(path.join(home, 'providers.yaml'), 'utf8'), yaml);
      assert.equal(fs.readFileSync(secrets, 'utf8'), originalSecrets);
      assert.ok(!key.includes('existing-test-key'));
    });
  });
  assert.match(stderr, /dlg key set p/);
  assert.ok(!stderr.includes('legacy-test-key-value'));
  assert.ok(!stderr.includes('existing-test-key'));
});

test('obsolete provider trust is ignored as an unknown key', () => {
  const home = writeConfig(
    [
      'version: 1',
      'providers:',
      '  p:',
      '    kind: openai-compatible',
      '    baseUrl: http://localhost:1234/v1',
      '    trust: local',
      'workers: {}',
      'tiers: {}',
    ].join('\n'),
  );
  const provider = mustExist(loadConfig(home).providers.p) as unknown as Record<string, unknown>;
  assert.equal(provider['trust'], undefined);
});

test('obsolete privacy.externalWorkers is ignored as an unknown key', () => {
  const home = writeConfig(
    ['version: 1', 'privacy:', '  externalWorkers: deny', 'providers: {}', 'workers: {}', 'tiers: {}'].join('\n'),
  );
  const privacy = loadConfig(home).privacy as unknown as Record<string, unknown>;
  assert.equal(privacy['externalWorkers'], undefined);
});

test('numeric wallClock must be a positive integer (0 / -1 / 1.5 rejected, same as wallClockMs)', () => {
  assertAll([0, -1, 1.5], (bad) => {
    const home = writeConfig(
      ['version: 1', 'defaults:', `  budget: { wallClock: ${bad} }`, 'providers: {}', 'workers: {}', 'tiers: {}'].join(
        '\n',
      ),
    );
    assert.throws(() => loadConfig(home), ConfigError, `wallClock: ${bad} must be rejected`);
  });
});
