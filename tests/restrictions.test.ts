import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, narrowRestrictions } from '../src/config.ts';
import {
  listWorkers,
  resolveRunPlan,
  resolveForRun,
  resolveCandidate,
  workerInfo,
  resolveConcurrencyScopeLimit,
} from '../src/registry.ts';
import type { DelegatorConfig, ProviderConfig } from '../src/types.ts';
import { makeTempDir } from './helpers/temp.ts';

test.each([
  { global: undefined, project: undefined, result: undefined },
  { global: ['a', 'b'], project: undefined, result: ['a', 'b'] },
  { global: undefined, project: ['b'], result: ['b'] },
  { global: ['a', 'b'], project: ['b', 'c'], result: ['b'] },
  { global: ['a'], project: ['b'], result: [] },
  { global: [], project: ['a'], result: [] },
  { global: ['a'], project: [], result: [] },
  { global: [], project: undefined, result: [] },
])('allow lists $global intersect $project', ({ global, project, result }) => {
  expect(narrowRestrictions(global, project)).toEqual(result);
});

function config(global: DelegatorConfig['restrict'], project: DelegatorConfig['restrict']) {
  const home = makeTempDir('dlg-restrict-');
  process.env.DELEGATOR_HOME = home;
  const data = {
    version: 1,
    providers: { p: { protocol: 'openai', auth: 'none', models: ['a', 'b', 'c'] } },
    workers: {
      a: { provider: 'p', model: 'a', runtime: 'api', fallback: 'p/b' },
      c: { provider: 'p', model: 'c', runtime: 'api' },
    },
    tiers: { team: { chain: ['a', 'p/b'], fallback: 'auto' } },
    restrict: global,
  };
  fs.writeFileSync(path.join(home, 'providers.yaml'), JSON.stringify(data));
  fs.writeFileSync(path.join(home, '.delegator.yaml'), JSON.stringify({ restrict: project }));
  return loadConfig(home);
}

test('disjoint restrictions deny direct workers, handles, tiers, fallback and discovery', async () => {
  const cfg = config({ workers: ['a'], tiers: ['team'] }, { workers: ['p/b'], tiers: [] });
  expect(cfg.restrict).toEqual({ workers: [], tiers: [] });
  expect(() => resolveRunPlan(cfg, { workerId: 'a' })).toThrow(/Allowed: \(none\)/);
  await expect(resolveForRun(cfg, { workerId: 'p/b' })).rejects.toThrow(/not allowed/);
  expect(() => resolveRunPlan(cfg, { tier: 'team' })).toThrow(/Allowed: \(none\)/);
  expect(workerInfo('p/c', cfg).status).toBe('restricted');
  const plan = resolveRunPlan(cfg, { workerId: 'a' }, { tolerant: true });
  expect(plan.candidates.map((c) => c.available)).toEqual([false, false]);
  await expect(resolveCandidate(plan.candidates[1]!, cfg)).rejects.toThrow(/not allowed/);
  expect(listWorkers(cfg).map((w) => w.status)).toEqual(['restricted', 'restricted', 'restricted']);
});

test('a project tier rule cannot erase the global worker restriction', () => {
  const cfg = config({ workers: [] }, { tiers: ['team'] });
  expect(resolveRunPlan(cfg, { tier: 'team' }).candidates.map((c) => c.available)).toEqual([false, false]);
});

test('only enabled members with a positive cap contribute to a shared concurrency limit', () => {
  const base: ProviderConfig = { kind: 'openai-compatible', concurrencyGroup: 'shared', maxConcurrent: 8 };
  const providers = {
    base,
    small: { ...base, maxConcurrent: 3 },
    disabled: { ...base, disabled: true as const, maxConcurrent: 1 },
    unlimited: { ...base, maxConcurrent: 0 },
    other: { ...base, concurrencyGroup: 'other', maxConcurrent: 2 },
  };
  const shared = { ...base, concurrencyGroup: undefined };
  expect(resolveConcurrencyScopeLimit({ providers: { ...providers, shared } }, shared)).toBe(3);
  expect(resolveConcurrencyScopeLimit({ providers }, base)).toBe(3);
  expect(resolveConcurrencyScopeLimit({ providers }, providers.unlimited)).toBe(3);
  expect(resolveConcurrencyScopeLimit({ providers }, providers.other)).toBe(2);
  expect(resolveConcurrencyScopeLimit({ providers }, { ...base, concurrencyGroup: undefined })).toBe(8);
});
