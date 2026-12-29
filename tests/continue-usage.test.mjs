import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { stringify } from 'yaml';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-continue-usage-'));
const { loadConfig } = await import('../dist/config.js');
const { executeRun, executeContinue } = await import('../dist/runner.js');
const { _assumeBinariesForTest } = await import('../dist/registry.js');
const store = await import('../dist/runstore.js');
_assumeBinariesForTest(['node']);
const workerFile = fileURLToPath(new URL('./fixtures/fake-session-worker.mjs', import.meta.url));

function setup(sessionTotals) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-continue-usage-'));
  process.env.DELEGATOR_HOME = home;
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-continue-usage-repo-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q'); git('config', 'user.name', 'test'); git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed');
  git('add', '-A'); git('commit', '-qm', 'seed');
  fs.writeFileSync(path.join(home, 'providers.yaml'), stringify({ version: 1,
    defaults: { worktreeRetention: 'keep', budget: { wallClock: '30s' }, retries: { server: 0, rateLimit: 0 } },
    providers: { fake: { protocol: 'none', auth: 'none', defaultRuntime: 'fake', models: { model: {} } } },
    workers: { fake: { provider: 'fake', runtime: 'fake', model: 'model' } }, tiers: {},
    runtimes: { fake: { command: 'node', args: [workerFile],
      prompt: { mode: 'stdin' }, parser: 'builtin:codex-exec-json-events',
      env: { FAKE_SESSIONS: path.join(home, 'sessions'), FAKE_SESSION_TOTALS: sessionTotals ? '1' : '0' },
      session: { preassign: 'none', resumeArgs: [workerFile, 'resume', '{{session.id}}'], notFoundPattern: 'no session' } } } }));
  const cfg = loadConfig(repo);
  store.setRunsProject(repo);
  return {
    run: () => executeRun({ workerId: 'fake', cwd: repo, policy: 'review', brief: 'WRITE a.txt one' }, cfg),
    cont: (id, n) => executeContinue({ parentRunId: id, cwd: repo, policy: 'review', brief: `WRITE b${n}.txt two` }, cfg),
  };
}

const counts = ({ usage: { tokens: { input, output, total } } }) => ({ input, output, total });

test('a continuation counts only its own tokens when the worker reports session totals', async () => {
  const s = setup(true);
  const first = await s.run();
  const second = await s.cont(first.runId, 2);
  const third = await s.cont(second.runId, 3);
  for (const env of [first, second, third]) {
    assert.equal(env.status, 'completed', env.stopReason);
    assert.deepEqual(counts(env), { input: 10, output: 2, total: 12 });
  }
});

test('a continuation keeps the reported tokens when the worker reports each run on its own', async () => {
  const s = setup(false);
  const first = await s.run();
  const second = await s.cont(first.runId, 2);
  assert.equal(second.status, 'completed', second.stopReason);
  assert.deepEqual(counts(second), { input: 10, output: 2, total: 12 });
});