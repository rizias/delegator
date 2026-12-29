import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createAtomicRecordFaultFs, makeEnvelope, makeRunMeta } from './helpers/batch-c.ts';
import { createRuntimePorts } from '../src/default-ports.ts';
import { makeTempDir } from './helpers/temp.ts';

const store = await import('../src/runstore.ts');

test('meta readers see complete records during overlapping publications', () => {
  process.env.DELEGATOR_HOME = makeTempDir('dlg-record-publish-');
  const meta = store.createRun(
    makeRunMeta({
      id: 'dlg_atomic',
      createdAt: new Date().toISOString(),
      state: 'running',
      runtime: 'api',
      baseCommit: 'no-git',
    }),
    'brief',
  );
  const previous = store.readMeta(meta.id);
  const state = { interrupted: false, interleaved: false };
  const ports = createRuntimePorts({
    fs: createAtomicRecordFaultFs({
      record: 'meta',
      readCurrent: () => store.readMeta(meta.id),
      expectedPrevious: previous,
      publishInner: () => {
        store.updateMeta(meta.id, { model: 'inner' });
      },
      state,
    }),
  });
  store.updateMeta(meta.id, { model: 'outer' }, ports);
  assert.equal(state.interrupted, true);
  assert.equal(state.interleaved, true);
  assert.equal(store.readMeta(meta.id).model, 'outer');
});

test('envelope readers see complete records during overlapping publications', () => {
  process.env.DELEGATOR_HOME = makeTempDir('dlg-record-publish-');
  const meta = store.createRun(
    makeRunMeta({
      id: 'dlg_atomic',
      createdAt: new Date().toISOString(),
      state: 'running',
      runtime: 'api',
      baseCommit: 'no-git',
    }),
    'brief',
  );
  const envelope = makeEnvelope(meta.id, {
    runtime: 'api',
    summary: 'original',
    usage: { wallClockMs: 1 },
    logsPath: store.eventsPath(meta.id),
  });
  store.writeEnvelope(meta.id, envelope);
  const previous = store.readEnvelope(meta.id);
  const state = { interrupted: false, interleaved: false };
  const ports = createRuntimePorts({
    fs: createAtomicRecordFaultFs({
      record: 'envelope',
      readCurrent: () => store.readEnvelope(meta.id),
      expectedPrevious: previous,
      publishInner: () => {
        store.writeEnvelope(meta.id, { ...envelope, summary: 'inner' });
      },
      state,
    }),
  });
  store.writeEnvelope(meta.id, { ...envelope, summary: 'outer' }, ports);
  assert.equal(state.interrupted, true);
  assert.equal(state.interleaved, true);
  const finalEnv = store.readEnvelope(meta.id);
  assert.ok(finalEnv);
  assert.equal(finalEnv.summary, 'outer');
});
