import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { updateProviderDisabled } from '../src/config.ts';
import { makeTempDir } from './helpers/temp.ts';

function writeHome(yaml: string): string {
  const home = makeTempDir('dlg-fmt-');
  fs.writeFileSync(path.join(home, 'providers.yaml'), yaml, 'utf8');
  return home;
}

const FIXTURE = [
  '# registry comment',
  'version: 1',
  'providers:',
  '  # provider-level comment',
  '  zai:                     # inline comment on the provider key',
  '    kind: openai-compatible # kind comment',
  '    auth: none',
  '    models:',
  '      glm-5.2: {}          # a flow-empty model',
  '  openai-codex:',
  '    kind: codex-cli',
  '    defaultRuntime: codex',
  '    models:',
  '      spark:               # inline comment on a model key',
  '        card:',
  '          goodFor: ["mechanical edits", "scaffolding / boilerplate", "rename or format across files"]',
  '          notes: "Near-instant. Benchmark 2026-07: fastest (~89s avg) and cheapest (~$0.11/task)."',
  'workers: {}',
  'tiers: {}',
  '',
].join('\n');

test('provider disable then enable restores the file byte-for-byte', () => {
  const home = writeHome(FIXTURE);
  process.env.DELEGATOR_HOME = home;
  const file = path.join(home, 'providers.yaml');
  updateProviderDisabled('zai', undefined, true);
  updateProviderDisabled('zai', undefined, false);
  assert.equal(fs.readFileSync(file, 'utf8'), FIXTURE);
});

test('disable inserts exactly one line and changes nothing else', () => {
  const home = writeHome(FIXTURE);
  process.env.DELEGATOR_HOME = home;
  const file = path.join(home, 'providers.yaml');
  updateProviderDisabled('zai', undefined, true);
  const before = FIXTURE.split('\n');
  const now = fs.readFileSync(file, 'utf8').split('\n');
  assert.equal(now.length, before.length + 1);
  const idx = now.findIndex((l) => l.trim() === 'disabled: true');
  assert.notEqual(idx, -1);
  assert.equal(now[idx], '    disabled: true');
  assert.deepEqual(now.slice(0, idx).concat(now.slice(idx + 1)), before);
});

test('a flow-empty {} model round-trips to exactly {} and leaves siblings byte-identical', () => {
  const home = writeHome(FIXTURE);
  process.env.DELEGATOR_HOME = home;
  const file = path.join(home, 'providers.yaml');
  updateProviderDisabled('zai', 'glm-5.2', true);
  const parked = fs.readFileSync(file, 'utf8');
  assert.match(parked, /glm-5\.2: \{ disabled: true \} {10}# a flow-empty model/);
  assert.ok(
    parked.includes(
      '          goodFor: ["mechanical edits", "scaffolding / boilerplate", "rename or format across files"]',
    ),
  );
  updateProviderDisabled('zai', 'glm-5.2', false);
  assert.equal(fs.readFileSync(file, 'utf8'), FIXTURE);
});

test.each([true, false])('toggling zai (disabled=%s) never reformats openai-codex block', (disabled) => {
  const home = writeHome(FIXTURE);
  process.env.DELEGATOR_HOME = home;
  const file = path.join(home, 'providers.yaml');
  const codexBlock = FIXTURE.slice(FIXTURE.indexOf('  openai-codex:'));
  updateProviderDisabled('zai', undefined, disabled);
  assert.ok(fs.readFileSync(file, 'utf8').includes(codexBlock));
});
