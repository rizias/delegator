import { expect, test } from 'vitest';
import type { CheckoutDecision, CheckoutRetentionInput } from '../src/worktree-gc.ts';
import { decideCheckoutRetention, pruneRuns } from '../src/worktree-gc.ts';
import { makeBatchConfig, makeEnvelope, makeRunMeta } from './helpers/batch-c.ts';
import { makeTempDir } from './helpers/temp.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-gc-unit-home-');
const store = await import('../src/runstore.ts');

const NOW = 1_700_000_000_000;

function baseInput(overrides: Partial<CheckoutRetentionInput> = {}): CheckoutRetentionInput {
  return {
    meta: makeRunMeta({
      id: 'dlg_1',
      createdAt: new Date(NOW).toISOString(),
      state: 'done',
      request: { cwd: '.', policy: 'review', budget: { wallClockMs: 1 } },
      runtime: 'codex',
      worktree: 'x',
      baseCommit: 'abc',
    }),
    retention: 'keep-unfinished',
    continueTtlMs: 3_600_000,
    continuable: true,
    applied: false,
    cleanlyDone: true,
    chainActive: false,
    chainHeadEndedAtMs: NOW - 30 * 60_000,
    nowMs: NOW,
    abandonedUnfinishedMs: 72 * 3_600_000,
    ...overrides,
  };
}

const dirtyMeta = makeRunMeta({
  id: 'dlg_dirty',
  createdAt: new Date(NOW).toISOString(),
  state: 'done',
  request: { cwd: '.', policy: 'review', budget: { wallClockMs: 1 }, dirty: true },
  runtime: 'codex',
  worktree: 'x',
  baseCommit: 'dirty',
});

const cases: ReadonlyArray<readonly [string, Partial<CheckoutRetentionInput>, CheckoutDecision]> = [
  ['active chain is hard-pinned', { chainActive: true }, { kind: 'pin-hard', reason: 'active' }],
  [
    'no-git run is reclaimed immediately',
    { meta: makeRunMeta({ baseCommit: 'no-git' }) },
    { kind: 'reclaim', reason: 'no-git' },
  ],
  ['on-finish reclaims immediately', { retention: 'on-finish' }, { kind: 'reclaim', reason: 'on-finish' }],
  ['keep policy hard-pins unapplied git run', { retention: 'keep' }, { kind: 'pin-hard', reason: 'keep' }],
  [
    'unfinished git run within abandoned threshold is hard-pinned',
    { cleanlyDone: false, chainHeadEndedAtMs: NOW - 10 * 3_600_000 },
    { kind: 'pin-hard', reason: 'unfinished' },
  ],
  [
    'unfinished git run past abandoned threshold is reclaimed',
    { cleanlyDone: false, chainHeadEndedAtMs: NOW - 73 * 3_600_000 },
    { kind: 'reclaim', reason: 'abandoned' },
  ],
  [
    'continuable completed git run is soft-pinned within TTL',
    {},
    { kind: 'pin-soft', reason: 'continuation', expiresAtMs: NOW + 30 * 60_000 },
  ],
  [
    'continuable completed git run past TTL is reclaimed',
    { chainHeadEndedAtMs: NOW - 61 * 60_000 },
    { kind: 'reclaim', reason: 'ttl' },
  ],
  ['zero continuation TTL reclaims clean finish', { continueTtlMs: 0 }, { kind: 'reclaim', reason: 'clean-finish' }],
  [
    'zero continuation TTL reclaims applied run',
    { continueTtlMs: 0, applied: true },
    { kind: 'reclaim', reason: 'applied' },
  ],
  [
    'dirty snapshot with keep retention is still soft-pinned',
    { meta: dirtyMeta, retention: 'keep' },
    { kind: 'pin-soft', reason: 'continuation', expiresAtMs: NOW + 30 * 60_000 },
  ],
  [
    'unfinished dirty snapshot is soft-pinned, not hard-pinned',
    { meta: dirtyMeta, cleanlyDone: false },
    { kind: 'pin-soft', reason: 'continuation', expiresAtMs: NOW + 30 * 60_000 },
  ],
  [
    'dirty snapshot past TTL is reclaimed even under keep',
    { meta: dirtyMeta, retention: 'keep', chainHeadEndedAtMs: NOW - 61 * 60_000 },
    { kind: 'reclaim', reason: 'ttl' },
  ],
  [
    'dirty snapshot with zero TTL is reclaimed',
    { meta: dirtyMeta, continueTtlMs: 0 },
    { kind: 'reclaim', reason: 'dirty' },
  ],
  [
    'dirty snapshot under on-finish is reclaimed',
    { meta: dirtyMeta, retention: 'on-finish' },
    { kind: 'reclaim', reason: 'on-finish' },
  ],
  [
    'non-continuable dirty snapshot is reclaimed',
    { meta: dirtyMeta, continuable: false },
    { kind: 'reclaim', reason: 'dirty' },
  ],
];

test.each(cases)('decideCheckoutRetention: %s', (_label, overrides, expected) => {
  expect(decideCheckoutRetention(baseInput(overrides))).toEqual(expected);
});

function seedDoneRun(
  repo: string,
  id: string,
  overrides: Partial<Parameters<typeof store.createRun>[0]> = {},
  status: 'completed' | 'failed' = 'completed',
): void {
  const meta = store.createRun(
    makeRunMeta({
      id,
      state: 'done',
      ownerPid: process.pid,
      endedAt: new Date().toISOString(),
      request: { cwd: repo, workerId: 'w', policy: 'review', budget: { wallClockMs: 1000 } },
      ...overrides,
    }),
    'brief',
  );
  store.writeEnvelope(meta.id, makeEnvelope(meta.id, { status, logsPath: store.eventsPath(meta.id) }));
}

test('pruneRuns keeps newest N chains, skips active chains, respects TTL, and removes child before root', () => {
  const repo = makeTempDir('dlg-prune-unit-repo-');
  const wt = makeTempDir('dlg-prune-unit-wt-');
  store.setRunsProject(repo);
  const cfg = makeBatchConfig({
    defaults: {
      keepRuns: 1,
      worktreeRetention: 'keep-unfinished',
      continue: { keepWorktreeMs: 3_600_000, cacheTtlWarnMs: 300_000 },
    },
  });
  const now = Date.now();
  const warmIso = new Date(now - 5 * 60_000).toISOString();
  const expiredIso = new Date(now - 2 * 3_600_000).toISOString();

  seedDoneRun(repo, 'dlg_pu_root', {
    worktree: wt,
    baseCommit: 'abc',
    createdAt: expiredIso,
    endedAt: expiredIso,
    session: { id: 'ses-1', source: 'parsed' },
    checkout: {
      kind: 'present',
      protocolVersion: 2,
      rootRunId: 'dlg_pu_root',
      worktree: wt,
      lastUsedAt: expiredIso,
      sizeBytes: 0,
      retention: 'keep-unfinished',
      continueTtlMs: 3_600_000,
    },
  });
  seedDoneRun(repo, 'dlg_pu_child', {
    rootRunId: 'dlg_pu_root',
    parentRunId: 'dlg_pu_root',
    worktree: wt,
    baseCommit: 'abc',
    createdAt: warmIso,
    endedAt: warmIso,
    session: { id: 'ses-1', source: 'parsed' },
  });
  seedDoneRun(repo, 'dlg_pu_newer', { createdAt: new Date(now).toISOString(), endedAt: new Date(now).toISOString() });

  store.updateMeta('dlg_pu_child', { state: 'running', ownerPid: process.pid });
  expect(pruneRuns(1, cfg)).toEqual([]);
  expect(store.readMeta('dlg_pu_root').id).toBe('dlg_pu_root');

  store.updateMeta('dlg_pu_child', { state: 'done', endedAt: warmIso });
  expect(pruneRuns(1, cfg)).toEqual([]);
  expect(store.readMeta('dlg_pu_root').id).toBe('dlg_pu_root');
  expect(store.readMeta('dlg_pu_child').id).toBe('dlg_pu_child');

  store.updateMeta('dlg_pu_child', { endedAt: expiredIso });
  const removed = pruneRuns(1, cfg);
  expect(removed).toEqual(['dlg_pu_child', 'dlg_pu_root']);
  expect(store.readMeta('dlg_pu_newer').id).toBe('dlg_pu_newer');
  expect(() => store.readMeta('dlg_pu_root')).toThrow(/run not found/);
});
