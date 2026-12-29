import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { makeBatchConfig } from './helpers/batch-c.ts';
import { makeTempDir } from './helpers/temp.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-boundary-home-');
const store = await import('../src/runstore.ts');
const { projectKey } = await import('../src/paths.ts');

test('meta.json missing request is treated as unreadable-meta instead of crashing gcWorktrees', () => {
  const repo = makeTempDir('dlg-boundary-repo-');
  store.setRunsProject(repo);
  const key = projectKey(repo);
  const badDir = path.join(process.env.DELEGATOR_HOME!, 'projects', key, 'dlg_badmeta');
  const wtDir = path.join(badDir, 'worktree');
  fs.mkdirSync(wtDir, { recursive: true });
  fs.writeFileSync(path.join(badDir, 'meta.json'), JSON.stringify({ id: 'dlg_badmeta', state: 'done' }), 'utf8');

  const listing = store.listRunsInProject(key, { readonly: true });
  expect(listing.metas).toEqual([]);
  expect(listing.unreadableIds).toEqual(['dlg_badmeta']);
  expect(() => store.readMeta('dlg_badmeta')).toThrow(/invalid run metadata/i);

  const report = store.gcWorktrees({
    scope: { kind: 'project', projectKey: key },
    mode: 'policy',
    config: makeBatchConfig(),
  });
  expect(report.skipped['unreadable-meta']).toBe(1);
  expect(fs.existsSync(wtDir)).toBe(true);
});

test('incomplete envelope.json is treated as unreadable (null) on readEnvelope', () => {
  const repo = makeTempDir('dlg-boundary-env-repo-');
  store.setRunsProject(repo);
  const key = projectKey(repo);
  const badDir = path.join(process.env.DELEGATOR_HOME!, 'projects', key, 'dlg_badenv');
  fs.mkdirSync(badDir, { recursive: true });
  fs.writeFileSync(path.join(badDir, 'envelope.json'), JSON.stringify({ envelopeVersion: 1 }), 'utf8');

  expect(store.readEnvelope('dlg_badenv')).toBeNull();
});
