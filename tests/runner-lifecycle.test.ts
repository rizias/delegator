import { afterEach, onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import type { DelegatorConfig, InProcessRuntime, WorkerRuntimeAdapter } from '../src/types.ts';
import type { RuntimePorts } from '../src/ports.ts';
import {
  asAdapter,
  asInProcess,
  assertSlotAvailableAndRelease,
  createOverlappingStateRenameSpy,
  createStateRenameFailureSpy,
  installPostSpawnFailure,
  killTreeIfAlive,
} from './helpers/batch-c.ts';
import { makeTempGitRepo, makeTempDir } from './helpers/git.ts';

const { loadConfig, saveSecret } = await import('../src/config.ts');
const { executeRun } = await import('../src/runner.ts');
const { buildRuntimeRegistry } = await import('../src/runtimes/index.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');
const { processAlive } = await import('../src/proc.ts');
const { writeState, readState } = await import('../src/state.ts');
const store = await import('../src/runstore.ts');
_assumeBinariesForTest(['node']);

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

interface SetupHandle {
  home: string;
  repo: string;
  cfg: DelegatorConfig;
  runtime: WorkerRuntimeAdapter & InProcessRuntime;
  run: (ports?: RuntimePorts) => ReturnType<typeof executeRun>;
}

function setup(): SetupHandle {
  const home = makeTempDir('dlg-lifecycle-home-');
  process.env.DELEGATOR_HOME = home;
  const repo = makeTempGitRepo('dlg-lifecycle-repo-');
  const workerScript = 'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"DONE"}}))';
  fs.writeFileSync(
    path.join(home, 'providers.yaml'),
    JSON.stringify({
      version: 1,
      defaults: {
        policy: 'review',
        worktreeRetention: 'keep',
        budget: { wallClock: '30s' },
        queueTimeoutSeconds: 1,
        queuePollSeconds: 1,
        retries: { server: 0, rateLimit: 0 },
      },
      providers: {
        p: { protocol: 'none', auth: 'none', defaultRuntime: 'fake', maxConcurrent: 1, models: { model: {} } },
      },
      workers: { worker: { provider: 'p', runtime: 'fake', model: 'model', limits: { concurrent: 1 } } },
      runtimes: {
        fake: {
          command: 'node',
          protocol: 'none',
          auth: ['none', 'api-key'],
          args: ['-e', workerScript],
          prompt: { mode: 'stdin' },
          parser: 'builtin:codex-exec-json-events',
        },
      },
    }),
  );
  const cfg = loadConfig(repo);
  const rawRuntime = buildRuntimeRegistry(cfg).fake;
  assert.ok(rawRuntime);
  const runtime = rawRuntime as WorkerRuntimeAdapter & InProcessRuntime;
  const run = (ports?: RuntimePorts) =>
    executeRun({ workerId: 'worker', cwd: repo, policy: 'review', brief: 'Reply DONE.', ports }, cfg, {
      fake: runtime,
    });
  return { home, repo, cfg, runtime, run };
}

test('preload creates an isolated home only when none was supplied', () => {
  const preload = new URL('./setup.ts', import.meta.url).href;
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.DELEGATOR_HOME;
  const script =
    'const h=process.env.DELEGATOR_HOME;' +
    'console.log(JSON.stringify({home:h,exists:require("node:fs").existsSync(h)}))';
  const created = spawnSync(process.execPath, ['--import', preload, '-e', script], {
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(created.status, 0, created.stderr);
  const first = JSON.parse(created.stdout) as { home: string; exists: boolean };
  assert.equal(path.dirname(first.home), os.tmpdir());
  assert.equal(first.exists, true);
  const supplied = path.join(os.tmpdir(), 'provided-test-home');
  const retained = spawnSync(process.execPath, ['--import', preload, '-e', script], {
    env: { ...env, DELEGATOR_HOME: supplied },
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(retained.status, 0, retained.stderr);
  assert.equal((JSON.parse(retained.stdout) as { home: string }).home, supplied);
});

test('an exception during an attempt releases provider and model slots and keeps its worktree', async () => {
  const s = setup();
  asAdapter(s.runtime).buildSpawn = () => {
    throw new Error('attempt interrupted');
  };
  const result = await s.run();
  assert.match(result.stopReason, /attempt interrupted/);
  assert.ok(fs.existsSync(store.readMeta(result.runId).worktree));
  await assertSlotAvailableAndRelease('p', { limit: 1, runId: 'probe', queueTimeoutMs: 0, pollMs: 1 });
  await assertSlotAvailableAndRelease('p/model', { limit: 1, runId: 'probe', queueTimeoutMs: 0, pollMs: 1 });
});

test.each(['metadata', 'guardian'] as const)(
  'post-spawn %s failure kills the worker before the attempt ends',
  async (failure) => {
    const s = setup();
    const fakeDesc = s.cfg.runtimes?.fake;
    assert.ok(fakeDesc);
    fakeDesc.args = ['-e', 'setInterval(()=>{},1000)'];
    const rebuilt = buildRuntimeRegistry(s.cfg).fake;
    assert.ok(rebuilt);
    Object.assign(s.runtime, rebuilt);
    const state: { injected: boolean; pid: number | undefined } = { injected: false, pid: undefined };
    const injected = installPostSpawnFailure(failure, state);
    onTestFinished(async () => {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      await killTreeIfAlive(state.pid);
    });
    const result = await s.run(injected.ports);
    assert.equal(state.injected, true);
    assert.match(result.stopReason, new RegExp(`post-spawn ${failure} failure`));
    assert.ok(state.pid);
    assert.equal(processAlive(state.pid), false, 'worker outlived its failed supervision setup');
  },
  30_000,
);

test('overlapping state publications use separate temporary files, even in one process', () => {
  process.env.DELEGATOR_HOME = makeTempDir('dlg-state-publish-');
  const temporaries: string[] = [];
  createOverlappingStateRenameSpy(temporaries, () => {
    writeState({ keyCursor: { inner: 2 } });
  });
  writeState({ keyCursor: { outer: 1 } });
  assert.equal(new Set(temporaries).size, 2);
  assert.ok(temporaries.every((file) => path.basename(file).includes(String(process.pid))));
  assert.deepEqual(readState(), { keyCursor: { outer: 1 } });
});

test('a completed spawn result survives a breaker persistence failure', async () => {
  const s = setup();
  let completed = false;
  const summary = s.runtime.finalSummary;
  s.runtime.finalSummary = (...args) => {
    completed = true;
    return summary(...args);
  };
  createStateRenameFailureSpy(
    (to) => completed && path.basename(String(to)) === 'state.json',
    'accounting storage unavailable',
  );
  const result = await s.run();
  assert.equal(result.status, 'completed', result.stopReason);
  assert.equal(result.summary, 'DONE');
  assert.match(fs.readFileSync(result.logsPath, 'utf8'), /warning: .*accounting/i);
});

test('a completed in-process result survives a breaker persistence failure', async () => {
  const s = setup();
  let completed = false;
  asInProcess(s.runtime).execute = async () => {
    completed = true;
    return { status: 'completed', summary: 'DONE', stopReason: 'done', errType: 'internal', failure: null };
  };
  createStateRenameFailureSpy(
    (to) => completed && path.basename(String(to)) === 'state.json',
    'accounting storage unavailable',
  );
  const result = await s.run();
  assert.equal(result.status, 'completed', result.stopReason);
  assert.equal(result.summary, 'DONE');
  assert.match(fs.readFileSync(result.logsPath, 'utf8'), /warning: .*accounting/i);
});

test('a provider failure survives a cooldown persistence failure', async () => {
  const s = setup();
  const provider = s.cfg.providers.p;
  assert.ok(provider);
  provider.auth = 'api-key';
  saveSecret('p', 'test-key-one');
  saveSecret('p', 'test-key-two', { append: true });
  let completed = false;
  let writes = 0;
  asInProcess(s.runtime).execute = async () => {
    completed = true;
    return {
      status: 'failed',
      summary: 'rate limited',
      stopReason: 'rate limited',
      errType: 'rate-limit',
      failure: { class: 'rate-limit', errType: 'rate-limit', reason: 'rate limited' },
    };
  };
  createStateRenameFailureSpy(
    (to) => completed && path.basename(String(to)) === 'state.json' && ++writes === 2,
    'cooldown storage unavailable',
  );
  const result = await s.run();
  assert.equal(writes, 2);
  assert.equal(result.status, 'failed');
  assert.equal(result.errors[0]?.type, 'rate-limit');
  assert.match(fs.readFileSync(result.logsPath, 'utf8'), /warning: .*accounting/i);
});
