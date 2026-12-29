import { test } from 'vitest';
import assert from 'node:assert/strict';
import { buildComparison } from '../src/compare.ts';
import type { Envelope } from '../src/types.ts';
import { mustExist } from './helpers/batch-a.ts';

function env(id: string, over: Partial<Envelope> = {}): Envelope {
  return {
    envelopeVersion: 1,
    runId: id,
    status: 'completed',
    workerId: 'w',
    runtime: 'codex',
    summary: '',
    stopReason: '',
    errors: [],
    logsPath: '',
    verification: { build: { status: 'passed' }, test: { status: 'passed' }, lint: { status: 'skipped' } },
    changes: { diffStat: '1 file', filesTouched: ['a.ts'], applied: false },
    usage: { wallClockMs: 1000 },
    ...over,
  };
}

test('completed runs and identical-patch convergence are surfaced', () => {
  const a = env('dlg_a', {
    changes: { diffStat: 'x', filesTouched: ['a'], applied: false, patchSha256: 'HASH1' },
    usage: { wallClockMs: 5000, tokens: { total: 1200 } },
  });
  const b = env('dlg_b', {
    changes: { diffStat: 'x', filesTouched: ['a'], applied: false, patchSha256: 'HASH1' },
    usage: { wallClockMs: 3000, tokens: { total: 900 } },
  });
  const c = env('dlg_c', {
    status: 'partial',
    verification: { build: { status: 'passed' }, test: { status: 'failed' }, lint: { status: 'skipped' } },
    changes: { diffStat: 'y', filesTouched: ['a', 'b'], applied: false, patchSha256: 'HASH2' },
    usage: { wallClockMs: 9000, tokens: { total: 2100 } },
  });

  const v = buildComparison([a, b, c]);
  assert.deepEqual(v.completedRunIds, ['dlg_a', 'dlg_b']);
  assert.deepEqual(v.identicalPatchGroups, [['dlg_a', 'dlg_b']]);
  assert.equal(v.fastestRunId, 'dlg_b');
  assert.equal(v.fewestTokensRunId, 'dlg_b');
  const rowC = mustExist(
    v.rows.find((r) => r.runId === 'dlg_c'),
    'rowC',
  );
  assert.equal(rowC.test, 'failed');
  assert.equal(rowC.filesTouched, 2);
});

test('runs with no patch hash never group as identical', () => {
  const v = buildComparison([env('dlg_a'), env('dlg_b')]);
  assert.deepEqual(v.identicalPatchGroups, []);
});
