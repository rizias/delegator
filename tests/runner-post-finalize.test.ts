import { expect, test, vi } from 'vitest';
import type { DelegatorConfig, InProcessRuntime } from '../src/types.ts';
import { makeBatchConfig } from './helpers/batch-c.ts';
import { createRuntimePorts, defaultWorkspace } from '../src/default-ports.ts';
import { createFastSleepClock, createFsError } from './helpers/ports.ts';
import { createMetaDoneRenameFault } from './helpers/wave4.ts';
import { makeTempDir } from './helpers/temp.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-post-finalize-');
const store = await import('../src/runstore.ts');
const { executeRun } = await import('../src/runner.ts');

const workspace = { ...defaultWorkspace, classifyRepo: () => 'none' as const };

function makeConfig(): DelegatorConfig {
  return makeBatchConfig({
    defaults: { keepRuns: 0, retries: { rateLimit: 0, server: 0 } },
    providers: { local: { kind: 'openai-compatible', auth: 'none', baseUrl: 'http://127.0.0.1:1/v1' } },
    workers: { w: { provider: 'local', model: 'm', runtime: 'api' } },
  });
}

function makeOkRuntime(): InProcessRuntime {
  return {
    id: 'api',
    execute: async () => ({
      status: 'completed',
      summary: 'SAVED',
      stopReason: 'done',
      errType: 'server',
      failure: null,
    }),
  };
}

test('transient meta.json failure after finalize still closes meta as done', async () => {
  const repo = makeTempDir('dlg-post-meta-once-');
  store.setRunsProject(repo);
  const fault = createMetaDoneRenameFault(1, () => new Error('simulated meta done failure'));
  const ports = createRuntimePorts({ workspace, clock: createFastSleepClock(), fs: fault.fs });

  const env = await executeRun({ workerId: 'w', brief: 'ok', cwd: repo, policy: 'review', ports }, makeConfig(), {
    api: makeOkRuntime(),
  });
  expect(fault.calls()).toBe(2);
  expect(env.status).toBe('completed');
  expect(env.summary).toBe('SAVED');
  const meta = store.readMeta(env.runId);
  expect(meta.state).toBe('done');
  expect(meta.endedAt).toBeDefined();
});

test('persistent meta.json failure after finalize warns and returns saved envelope', async () => {
  const repo = makeTempDir('dlg-post-meta-persist-');
  store.setRunsProject(repo);
  const stderrSpy = vi.fn<(msg: string) => void>();
  const fault = createMetaDoneRenameFault(Infinity, () => createFsError('EACCES', 'EACCES persistent meta'));
  const ports = createRuntimePorts({ workspace, clock: createFastSleepClock(), fs: fault.fs, warn: stderrSpy });

  const env = await executeRun({ workerId: 'w', brief: 'ok', cwd: repo, policy: 'review', ports }, makeConfig(), {
    api: makeOkRuntime(),
  });
  expect(env.status).toBe('completed');
  expect(env.summary).toBe('SAVED');
  expect(stderrSpy.mock.calls.some((args) => args.join(' ').includes('post-finalization error'))).toBe(true);
  expect(stderrSpy.mock.calls.some((args) => args.join(' ').includes('failed to mark meta.json done'))).toBe(true);
});
