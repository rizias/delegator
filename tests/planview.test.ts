import { test } from 'vitest';
import assert from 'node:assert/strict';
import { buildPlanView, type RunPlan } from '../src/registry.ts';
import { requireDefined } from './helpers/batch-b.ts';

const plan: RunPlan = {
  tierName: 't',
  fallback: 'auto',
  candidates: [
    { workerId: 'w1', available: false, skipReason: 'breaker-open (retry in 8m)' },
    {
      workerId: 'w2',
      available: true,
      providerId: 'zai',
      worker: {
        provider: 'zai',
        model: 'glm-5.2',
        runtime: 'claude',
        contextWindow: 200000,
        price: { inPerMtok: 0.5, outPerMtok: 1.5 },
      },
      provider: { kind: 'anthropic-compatible' },
    },
  ],
};

test('would run the first AVAILABLE candidate, not the first listed', () => {
  const v = buildPlanView(plan, 'x'.repeat(400));
  assert.equal(v.selector, 'tier "t"');
  assert.equal(v.wouldRunWorkerId, 'w2');
  const first = requireDefined(v.candidates[0], 'candidates[0]');
  const second = requireDefined(v.candidates[1], 'candidates[1]');
  assert.equal(first.available, false);
  assert.equal(first.skipReason, 'breaker-open (retry in 8m)');
  assert.equal(second.model, 'glm-5.2');
  assert.equal(second.pool, 'zai');
});

test('context-fit estimate: brief tokens vs the worker window', () => {
  const small = buildPlanView(plan, 'x'.repeat(400));
  assert.equal(small.briefEstTokens, 100);
  assert.equal(requireDefined(small.candidates[1], 'small.candidates[1]').fitsContext, true);

  const huge = buildPlanView(plan, 'x'.repeat(1_000_000));
  assert.equal(requireDefined(huge.candidates[1], 'huge.candidates[1]').fitsContext, false);
});

test('no brief → no fit estimate (chain still shown)', () => {
  const v = buildPlanView(plan);
  assert.equal(v.briefChars, undefined);
  assert.equal(requireDefined(v.candidates[1], 'candidates[1]').fitsContext, undefined);
  assert.equal(v.wouldRunWorkerId, 'w2');
});

test('nothing available → wouldRun is undefined', () => {
  const dead: RunPlan = {
    tierName: 't',
    fallback: 'auto',
    candidates: [{ workerId: 'w1', available: false, skipReason: 'no key' }],
  };
  const v = buildPlanView(dead);
  assert.equal(v.wouldRunWorkerId, undefined);
});
