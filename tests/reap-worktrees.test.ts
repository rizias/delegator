import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Policy, RunMeta } from '../src/types.ts';
import { dirSymlinkType, makeRunMeta } from './helpers/batch-c.ts';
import { makeTempGitRepo } from './helpers/git.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-reapws-home-'));

const { createRun, reapWorktrees, eventsPath } = await import('../src/runstore.ts');
const { workspaceDir, pristineDir } = await import('../src/paths.ts');

let seq = 0;
function mkMeta(repo: string, overrides: Partial<RunMeta> = {}): RunMeta {
  seq += 1;
  const id = `dlg_reapws${String(seq).padStart(2, '0')}`;
  return makeRunMeta({
    id,
    state: 'done',
    request: { workerId: 'w', cwd: repo, policy: 'workspace' as Policy, budget: { wallClockMs: 1 } },
    runtime: 'api',
    baseCommit: 'no-git',
    ownerPid: process.pid,
    ...overrides,
  });
}

test('reapWorktrees cleans workspace + pristine and never follows a reparse point into real source', () => {
  const repo = makeTempGitRepo('dlg-reapws-repo-');
  const realSrc = path.join(repo, 'packages', 'ui');
  fs.mkdirSync(realSrc, { recursive: true });
  const sentinel = path.join(realSrc, 'tokens.css');
  fs.writeFileSync(sentinel, 'body{}\n');

  const meta = mkMeta(repo);
  createRun(meta, 'brief');

  const ws = workspaceDir(repo, meta.id);
  const pr = pristineDir(repo, meta.id);
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(pr, { recursive: true });
  fs.writeFileSync(path.join(ws, 'file.txt'), 'work\n');
  fs.writeFileSync(path.join(pr, 'file.txt'), 'orig\n');
  fs.symlinkSync(realSrc, path.join(ws, 'link-to-src'), dirSymlinkType());

  const res = reapWorktrees();

  assert.ok(!fs.existsSync(ws), 'workspace dir is removed');
  assert.ok(!fs.existsSync(pr), 'pristine dir is removed');
  assert.ok(fs.existsSync(sentinel), 'real repo source a workspace link pointed at MUST survive');
  assert.ok(res.dropped >= 2, 'both workspace and pristine counted as dropped');
});

test.each(['', '{broken'])(
  'unreadable live continuation metadata (%j) preserves the shared workspace',
  (contents: string) => {
    process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-reap-corrupt-'));
    const repo = makeTempGitRepo('dlg-reapws-repo-');
    const root = createRun(mkMeta(repo), 'root');
    const child = createRun(mkMeta(repo, { state: 'running', rootRunId: root.id, parentRunId: root.id }), 'child');
    const ws = workspaceDir(repo, root.id);
    fs.mkdirSync(ws, { recursive: true });
    const sentinel = path.join(ws, 'work.txt');
    fs.writeFileSync(sentinel, 'unfinished work');
    fs.writeFileSync(path.join(path.dirname(eventsPath(child.id)), 'meta.json'), contents);
    assert.equal(reapWorktrees().dropped, 0);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'unfinished work');
  },
);
