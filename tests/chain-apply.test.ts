import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Envelope, RunMeta } from '../src/types.ts';
import {
  assertChainIdleAndConsistent,
  ContinueError,
  findAppliedDescendants,
  findPendingOpInChain,
  formatPendingOpMessage,
  formatReverseUndoOrder,
  isContiguousAppliedPrefix,
  resolveUndoPatchFile,
  selectChainPatch,
} from '../src/chain-apply.ts';
import { makeEnvelope, makeRunMeta } from './helpers/batch-c.ts';
import { makeTempDir } from './helpers/temp.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-chain-apply-home-');
const store = await import('../src/runstore.ts');

function setupProject(): string {
  const repo = makeTempDir('dlg-chain-apply-repo-');
  store.setRunsProject(repo);
  return repo;
}

function seedRun(
  repo: string,
  id: string,
  metaOverrides: Partial<RunMeta> = {},
  envOverrides: Partial<Envelope> = {},
): RunMeta {
  const meta = store.createRun(
    makeRunMeta({
      id,
      state: 'done',
      ownerPid: process.pid,
      createdAt: new Date().toISOString(),
      request: { cwd: repo, workerId: 'w', policy: 'review', budget: { wallClockMs: 1000 } },
      ...metaOverrides,
    }),
    'brief',
  );
  store.writeEnvelope(meta.id, makeEnvelope(meta.id, { logsPath: store.eventsPath(meta.id), ...envOverrides }));
  return meta;
}

test.each([
  [['a'], 'dlg undo a'],
  [['a', 'b', 'c'], 'dlg undo c, dlg undo b, dlg undo a'],
])('formatReverseUndoOrder(%j) returns %j', (ids, expected) => {
  expect(formatReverseUndoOrder(ids)).toBe(expected);
});

test('selectChainPatch chooses cumulative when unapplied and incremental for contiguous prefix', () => {
  const repo = setupProject();
  const root = seedRun(
    repo,
    'dlg_ca_root',
    {},
    { changes: { diffStat: '1 file', filesTouched: ['a.txt'], applied: false, appliedPatchKind: undefined } },
  );
  expect(selectChainPatch(root, '/cum.diff', '/inc.diff')).toEqual({ file: '/cum.diff', kind: 'cumulative' });
  expect(() => selectChainPatch(root, undefined, '/inc.diff')).toThrow(/no patch to apply/);

  const rootEnv = store.readEnvelope(root.id)!;
  store.writeEnvelope(root.id, {
    ...rootEnv,
    changes: { ...rootEnv.changes, applied: true, appliedPatchKind: 'cumulative' },
  });
  const child = seedRun(repo, 'dlg_ca_child', { rootRunId: root.id, parentRunId: root.id });
  expect(selectChainPatch(child, '/cum.diff', '/inc.diff')).toEqual({ file: '/inc.diff', kind: 'incremental' });
  expect(() => selectChainPatch(child, '/cum.diff', undefined)).toThrow(/no incremental patch/);

  const childEnv = store.readEnvelope(child.id)!;
  store.writeEnvelope(child.id, {
    ...childEnv,
    changes: { ...childEnv.changes, applied: true, appliedPatchKind: 'incremental' },
  });
  const grand = seedRun(repo, 'dlg_ca_grand', { rootRunId: root.id, parentRunId: child.id });
  expect(selectChainPatch(grand, '/cum.diff', '/inc2.diff')).toEqual({ file: '/inc2.diff', kind: 'incremental' });
  expect(() => selectChainPatch(root, '/cum.diff', undefined)).toThrow(ContinueError);
  expect(() => selectChainPatch(root, '/cum.diff', undefined)).toThrow(
    /dlg undo dlg_ca_child before dlg apply dlg_ca_root/,
  );
});

test('isContiguousAppliedPrefix rejects incremental roots, empty applied, and gaps', () => {
  const repo = setupProject();
  const r = seedRun(
    repo,
    'dlg_p_r',
    {},
    { changes: { diffStat: '', filesTouched: [], applied: true, appliedPatchKind: 'incremental' } },
  );
  const c = seedRun(repo, 'dlg_p_c', { rootRunId: r.id, parentRunId: r.id });
  expect(isContiguousAppliedPrefix([r, c], [], r.id)).toBe(false);
  expect(isContiguousAppliedPrefix([r, c], [r], undefined)).toBe(false);
  expect(isContiguousAppliedPrefix([r, c], [r], r.id)).toBe(false);

  const rEnv = store.readEnvelope(r.id)!;
  store.writeEnvelope(r.id, { ...rEnv, changes: { ...rEnv.changes, appliedPatchKind: 'cumulative' } });
  expect(isContiguousAppliedPrefix([r, c], [r], r.id)).toBe(true);
  const g = seedRun(repo, 'dlg_p_g', { rootRunId: r.id, parentRunId: c.id });
  expect(isContiguousAppliedPrefix([r, c, g], [r], c.id)).toBe(false);
  expect(isContiguousAppliedPrefix([r, c, g], [r, g], g.id)).toBe(false);
});

test('pendingOp detection and assertChainIdleAndConsistent surface active and interrupted runs', () => {
  const repo = setupProject();
  const root = seedRun(
    repo,
    'dlg_po_r',
    {},
    {
      changes: {
        diffStat: '',
        filesTouched: [],
        applied: false,
        appliedPatchKind: 'incremental',
        incrementalPatchFile: '/inc.diff',
        pendingOp: 'applying',
      },
    },
  );
  const pending = findPendingOpInChain([root]);
  expect(pending).toEqual({ runId: root.id, op: 'applying', patchFile: '/inc.diff' });
  expect(formatPendingOpMessage(pending!)).toMatch(/interrupted applying.*dlg_po_r.*\/inc\.diff.*git status/);
  expect(() => assertChainIdleAndConsistent([root], root.id)).toThrow(/interrupted applying/);

  const active = makeRunMeta({ id: 'dlg_po_active', state: 'running', ownerPid: process.pid });
  expect(() => assertChainIdleAndConsistent([active], active.id)).toThrow(ContinueError);
});

test('findAppliedDescendants ignores unapplied descendants and resolveUndoPatchFile respects appliedPatchKind', () => {
  const repo = setupProject();
  const root = seedRun(repo, 'dlg_d_r', {}, { changes: { diffStat: '', filesTouched: [], applied: true } });
  const c1 = seedRun(
    repo,
    'dlg_d_c1',
    { rootRunId: root.id, parentRunId: root.id },
    { changes: { diffStat: '', filesTouched: [], applied: true } },
  );
  const c2 = seedRun(
    repo,
    'dlg_d_c2',
    { rootRunId: root.id, parentRunId: c1.id },
    { changes: { diffStat: '', filesTouched: [], applied: false } },
  );
  expect(findAppliedDescendants([root, c1, c2], root.id)).toEqual([c1.id]);

  const dir = makeTempDir('dlg-undo-file-');
  const incFile = path.join(dir, 'patch.incremental.diff');
  fs.writeFileSync(incFile, 'diff', 'utf8');
  const env = makeEnvelope(c1.id, {
    changes: {
      diffStat: '',
      filesTouched: [],
      applied: true,
      appliedPatchKind: 'incremental',
      incrementalPatchFile: incFile,
    },
  });
  expect(resolveUndoPatchFile(c1.id, env)).toBe(incFile);
  expect(() =>
    resolveUndoPatchFile(
      c1.id,
      makeEnvelope(c1.id, {
        changes: { diffStat: '', filesTouched: [], applied: true, appliedPatchKind: 'cumulative' },
      }),
    ),
  ).toThrow(/no patch on record/);
  expect(() =>
    resolveUndoPatchFile(
      c1.id,
      makeEnvelope(c1.id, {
        changes: {
          diffStat: '',
          filesTouched: [],
          applied: true,
          appliedPatchKind: 'incremental',
          incrementalPatchFile: path.join(dir, 'missing.diff'),
        },
      }),
    ),
  ).toThrow(/missing on disk/);
});
