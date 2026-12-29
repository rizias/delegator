import path from 'node:path';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { Envelope } from '../src/types.ts';
import { assertAll, mustExist } from './helpers/batch-a.ts';
import { makeBatchConfig } from './helpers/batch-c.ts';
import { integration, memoryRunFs, usageWorker } from './helpers/integration.ts';
import { executeRun, executeContinue } from '../src/runner.ts';

function setup(sessionTotals: boolean) {
  const {
    cwd,
    workspace,
    ports: base,
  } = integration({
    home: path.resolve('mem-continue-usage'),
    fs: memoryRunFs(),
    customRuntimesOnly: true,
    worker: usageWorker(sessionTotals),
  });
  const ports = {
    ...base,
    workspace: {
      ...workspace,
      createWorktree(repo: string, id: string) {
        const created = workspace.createWorktree(repo, id);
        base.fs.mkdirSync(created.dir, { recursive: true });
        return created;
      },
    },
  };
  const request = { cwd, ports, policy: 'review' as const };
  const cfg = makeBatchConfig({
    defaults: { worktreeRetention: 'keep' },
    providers: { fake: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { fake: { provider: 'fake', model: 'model', runtime: 'fake' } },
    runtimes: {
      fake: {
        command: 'fake',
        prompt: { mode: 'stdin' },
        parser: 'builtin:codex-exec-json-events',
        session: { preassign: 'none', resumeArgs: ['resume', '{{session.id}}'], notFoundPattern: 'no session' },
      },
    },
  });
  return {
    run: () => executeRun({ ...request, workerId: 'fake', brief: 'WRITE a.txt one' }, cfg),
    cont: (id: string, n: number) =>
      executeContinue({ ...request, parentRunId: id, brief: `WRITE b${n}.txt two` }, cfg),
  };
}

function counts(env: Envelope): { input: number | undefined; output: number | undefined; total: number | undefined } {
  const tokens = mustExist(env.usage.tokens, 'env.usage.tokens');
  return { input: tokens.input, output: tokens.output, total: tokens.total };
}

test('a continuation counts only its own tokens when the worker reports session totals', async () => {
  const s = setup(true);
  const first = await s.run();
  const second = await s.cont(first.runId, 2);
  const third = await s.cont(second.runId, 3);
  assertAll([first, second, third], (env) => {
    assert.equal(env.status, 'completed', env.stopReason);
    assert.deepEqual(counts(env), { input: 10, output: 2, total: 12 });
  });
});

test('a continuation keeps the reported tokens when the worker reports each run on its own', async () => {
  const s = setup(false);
  const first = await s.run();
  const second = await s.cont(first.runId, 2);
  assert.equal(second.status, 'completed', second.stopReason);
  assert.deepEqual(counts(second), { input: 10, output: 2, total: 12 });
});
