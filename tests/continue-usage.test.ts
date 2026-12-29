import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import type { Envelope } from '../src/types.ts';
import { assertAll, mustExist } from './helpers/batch-a.ts';
import { makeTempGitRepo } from './helpers/git.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-continue-usage-'));
const { loadConfig } = await import('../src/config.ts');
const { executeRun, executeContinue } = await import('../src/runner.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');
const store = await import('../src/runstore.ts');
_assumeBinariesForTest(['node']);
const workerFile = fileURLToPath(new URL('./fixtures/fake-session-worker.mjs', import.meta.url));

function setup(sessionTotals: boolean) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-continue-usage-'));
  process.env.DELEGATOR_HOME = home;
  const repo = makeTempGitRepo('dlg-continue-usage-repo-', { 'seed.txt': 'seed' });
  const totalsEnv = String(Number(sessionTotals));
  fs.writeFileSync(
    path.join(home, 'providers.yaml'),
    stringify({
      version: 1,
      defaults: { worktreeRetention: 'keep', budget: { wallClock: '30s' }, retries: { server: 0, rateLimit: 0 } },
      providers: { fake: { protocol: 'none', auth: 'none', defaultRuntime: 'fake', models: { model: {} } } },
      workers: { fake: { provider: 'fake', runtime: 'fake', model: 'model' } },
      tiers: {},
      runtimes: {
        fake: {
          command: 'node',
          args: [workerFile],
          prompt: { mode: 'stdin' },
          parser: 'builtin:codex-exec-json-events',
          env: { FAKE_SESSIONS: path.join(home, 'sessions'), FAKE_SESSION_TOTALS: totalsEnv },
          session: {
            preassign: 'none',
            resumeArgs: [workerFile, 'resume', '{{session.id}}'],
            notFoundPattern: 'no session',
          },
        },
      },
    }),
  );
  const cfg = loadConfig(repo);
  store.setRunsProject(repo);
  return {
    run: () => executeRun({ workerId: 'fake', cwd: repo, policy: 'review', brief: 'WRITE a.txt one' }, cfg),
    cont: (id: string, n: number) =>
      executeContinue({ parentRunId: id, cwd: repo, policy: 'review', brief: `WRITE b${n}.txt two` }, cfg),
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
