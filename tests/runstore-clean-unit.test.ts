import { expect, test } from 'vitest';
import { makeEnvelope, makeRunMeta } from './helpers/batch-c.ts';
import { makeTempDir } from './helpers/temp.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-clean-unit-');
const store = await import('../src/runstore.ts');

function setupProject(tag: string): string {
  const repo = makeTempDir(`dlg-clean-u-${tag}-`);
  store.setRunsProject(repo);
  return repo;
}

function seedFinishedRun(id: string, repo: string, overrides: Parameters<typeof makeRunMeta>[0] = {}): void {
  const meta = store.createRun(
    makeRunMeta({
      id,
      state: 'done',
      endedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      ownerPid: process.pid,
      request: { cwd: repo, workerId: 'w', policy: 'review', budget: { wallClockMs: 1000 } },
      ...overrides,
    }),
    'brief',
  );
  store.writeEnvelope(meta.id, makeEnvelope(meta.id, { status: 'completed', logsPath: store.eventsPath(meta.id) }));
}

function seedRejectedChild(id: string, rootId: string, repo: string): void {
  const meta = store.createRun(
    makeRunMeta({
      id,
      rootRunId: rootId,
      parentRunId: rootId,
      worktree: '',
      state: 'done',
      endedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      ownerPid: process.pid,
      request: { cwd: repo, workerId: 'w', policy: 'review', budget: { wallClockMs: 1000 } },
    }),
    'rejected follow-up',
  );
  store.writeEnvelope(meta.id, makeEnvelope(meta.id, { status: 'rejected', logsPath: store.eventsPath(meta.id) }));
}

test('cleanRun removes a standalone root together with its rejected continuation child', () => {
  const repo = setupProject('rej-only');
  seedFinishedRun('dlg_root1', repo);
  seedRejectedChild('dlg_rej1', 'dlg_root1', repo);

  const res = store.cleanRun('dlg_root1');
  expect(res.removed).toContain('dlg_root1');
  expect(res.removed).toContain('dlg_rej1');
  expect(() => store.readMeta('dlg_root1')).toThrow(/run not found/);
  expect(() => store.readMeta('dlg_rej1')).toThrow(/run not found/);
});

test('cleanRun still refuses a real multi-step chain without --chain and removes rejected child alone', () => {
  const repo = setupProject('multi');
  seedFinishedRun('dlg_root2', repo);
  seedFinishedRun('dlg_child2', repo, { rootRunId: 'dlg_root2', parentRunId: 'dlg_root2' });
  seedRejectedChild('dlg_rej2', 'dlg_root2', repo);

  expect(() => store.cleanRun('dlg_root2')).toThrow(/--chain/);
  const rejRes = store.cleanRun('dlg_rej2');
  expect(rejRes.removed).toEqual(['dlg_rej2']);
  expect(store.readMeta('dlg_root2').id).toBe('dlg_root2');
  expect(store.readMeta('dlg_child2').id).toBe('dlg_child2');
});
