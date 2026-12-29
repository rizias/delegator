import { test } from 'vitest';
import assert from 'node:assert/strict';
import { defaultFs as fs } from '../src/ports.ts';
import path from 'node:path';
import { integration } from './helpers/integration.ts';
import { removeReclaimingTrash } from '../src/worktree.ts';
import type { RunMeta } from '../src/types.ts';
import { dirSymlinkType, makeRunMeta } from './helpers/batch-c.ts';
import { makeTempDir } from './helpers/temp.ts';
import { createRun, reapWorktrees, eventsPath, setRunsProject, newRunId } from '../src/runstore.ts';
import { workspaceDir, pristineDir } from '../src/paths.ts';

function fixture() {
  const home = makeTempDir('dlg-reapws-home-');
  process.env.DELEGATOR_HOME = home;
  const { cwd: repo, ports, workspace } = integration({ home });
  const scoped = setRunsProject(repo, {
    ...ports,
    workspace: { ...workspace, removeReclaimingTrash: (dir) => removeReclaimingTrash(dir) },
  });
  return { repo, ports: scoped };
}

let seq = 0;
function mkMeta(repo: string, overrides: Partial<RunMeta> = {}): RunMeta {
  seq += 1;
  const id = `dlg_reapws${String(seq).padStart(2, '0')}`;
  return makeRunMeta({
    id,
    state: 'done',
    request: { workerId: 'w', cwd: repo, policy: 'review', budget: { wallClockMs: 1 } },
    runtime: 'api',
    baseCommit: 'no-git',
    ownerPid: process.pid,
    ...overrides,
  });
}

test('reapWorktrees cleans workspace + pristine and never follows a reparse point into real source', () => {
  const { repo, ports } = fixture();
  const realSrc = path.join(repo, 'packages', 'ui');
  fs.mkdirSync(realSrc, { recursive: true });
  const sentinel = path.join(realSrc, 'tokens.css');
  fs.writeFileSync(sentinel, 'body{}\n');

  const meta = mkMeta(repo);
  createRun(meta, 'brief', newRunId, ports);

  const ws = workspaceDir(repo, meta.id);
  const pr = pristineDir(repo, meta.id);
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(pr, { recursive: true });
  fs.writeFileSync(path.join(ws, 'file.txt'), 'work\n');
  fs.writeFileSync(path.join(pr, 'file.txt'), 'orig\n');
  fs.symlinkSync(realSrc, path.join(ws, 'link-to-src'), dirSymlinkType());

  const res = reapWorktrees(undefined, ports);

  assert.ok(!fs.existsSync(ws), 'workspace dir is removed');
  assert.ok(!fs.existsSync(pr), 'pristine dir is removed');
  assert.ok(fs.existsSync(sentinel), 'real repo source a workspace link pointed at MUST survive');
  assert.ok(res.dropped >= 2, 'both workspace and pristine counted as dropped');
});

test.each(['', '{broken'])(
  'unreadable live continuation metadata (%j) preserves the shared workspace',
  (contents: string) => {
    const { repo, ports } = fixture();
    const root = createRun(mkMeta(repo), 'root', newRunId, ports);
    const child = createRun(
      mkMeta(repo, { state: 'running', rootRunId: root.id, parentRunId: root.id }),
      'child',
      newRunId,
      ports,
    );
    const ws = workspaceDir(repo, root.id);
    fs.mkdirSync(ws, { recursive: true });
    const sentinel = path.join(ws, 'work.txt');
    fs.writeFileSync(sentinel, 'unfinished work');
    fs.writeFileSync(path.join(path.dirname(eventsPath(child.id, ports)), 'meta.json'), contents);
    assert.equal(reapWorktrees(undefined, ports).dropped, 0);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'unfinished work');
  },
);
