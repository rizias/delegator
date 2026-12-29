import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { defaultWorkspace, getRuntimePorts } from '../src/default-ports.ts';
import { executeRun, executeContinue, applyRun, undoRun } from '../src/runner.ts';
import { readEnvelope, setRunsProject } from '../src/runstore.ts';
import { cloneTemplateGitRepo, gitExec, makeTempDir } from './helpers/git.ts';
import { createFakeSpawn } from './helpers/in-memory-ports.ts';
import { requireDefined } from './helpers/batch-b.ts';
import { codexTurn } from './helpers/integration.ts';
import { makeBatchConfig } from './helpers/batch-c.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-git-chain-');

function chain(policy: 'auto' | 'review', edits: Array<(dir: string) => void>) {
  const cwd = cloneTemplateGitRepo();
  const spawn = createFakeSpawn({
    spawnStreaming({ cwd: dir }) {
      requireDefined(edits.shift(), 'expected worker edit')(dir);
      return codexTurn('git-session', 'done');
    },
  });
  const ports = setRunsProject(cwd, { ...getRuntimePorts(), workspace: defaultWorkspace, spawn });
  const cfg = makeBatchConfig({
    defaults: { worktreeRetention: 'keep' },
    providers: { p: { protocol: 'none', auth: 'none', kind: 'openai-compatible' } },
    workers: { worker: { provider: 'p', runtime: 'sim', model: 'test' } },
    runtimes: {
      sim: {
        command: 'sim',
        parser: 'builtin:codex-exec-json-events',
        prompt: { mode: 'stdin' },
        session: { preassign: 'none', resumeArgs: ['resume', '{{session.id}}'] },
      },
    },
  });
  const request = { cwd, policy, ports, brief: 'edit' };
  const start = () => executeRun({ ...request, workerId: 'worker' }, cfg);
  const next = (parentRunId: string) => executeContinue({ ...request, parentRunId }, cfg);
  const apply = (id: string) => applyRun(id, cfg, ports).changes.appliedPatchKind;
  const undo = (id: string) => undoRun(id, ports);
  return { cwd, start, next, apply, undo, ports };
}

const add = (file: string) => (dir: string) => fs.writeFileSync(path.join(dir, file), 'new\n');
const remove = (file: string) => (dir: string) => fs.unlinkSync(path.join(dir, file));

test('three real Git steps preserve staging, roll back a conflict and undo in reverse order', async () => {
  const { cwd, start, next, apply, undo, ports } = chain('review', [add('a'), add('b'), add('c')]);
  add('mine')(cwd);
  gitExec(cwd, 'add', 'mine');
  const index = gitExec(cwd, 'write-tree');
  const a = await start();
  expect(apply(a.runId)).toBe('cumulative');
  const b = await next(a.runId);
  expect(apply(b.runId)).toBe('incremental');
  const c = await next(b.runId);
  expect(apply(c.runId)).toBe('incremental');
  expect(gitExec(cwd, 'write-tree')).toBe(index);
  expect(() => undo(a.runId)).toThrow(new RegExp(c.runId + '.*' + b.runId));
  const file = path.join(cwd, 'c');
  fs.writeFileSync(file, 'local change\n');
  expect(() => undo(c.runId)).toThrow(/could not cleanly reverse/);
  const receipt = readEnvelope(c.runId, ports);
  expect(receipt?.changes.applied).toBe(true);
  expect(receipt?.changes.pendingOp).toBeUndefined();
  expect(fs.readFileSync(file, 'utf8')).toBe('local change\n');
  add('c')(cwd);
  undo(c.runId);
  undo(b.runId);
  undo(a.runId);
  expect(gitExec(cwd, 'status', '--porcelain').trim()).toBe('A  mine');
  expect(gitExec(cwd, 'write-tree')).toBe(index);
});

test('auto cancels a parent addition incrementally and refuses deletion of a base file', async () => {
  const { cwd, start, next } = chain('auto', [add('new.txt'), remove('new.txt'), remove('seed.txt')]);
  const parent = await start();
  expect(parent.changes.applied).toBe(true);
  expect(fs.existsSync(path.join(cwd, 'new.txt'))).toBe(true);
  const cancel = await next(parent.runId);
  expect(cancel.changes).toMatchObject({ applied: true, appliedPatchKind: 'incremental' });
  expect(cancel.changes.patchFile).toBeUndefined();
  expect(fs.existsSync(path.join(cwd, 'new.txt'))).toBe(false);
  const blocked = await next(cancel.runId);
  expect(blocked.changes.applied).toBe(false);
  expect(blocked.errors[0]?.message).toContain('patch deletes a base file');
  expect(fs.existsSync(path.join(cwd, 'seed.txt'))).toBe(true);
  expect(gitExec(cwd, 'status', '--porcelain')).toBe('');
});
