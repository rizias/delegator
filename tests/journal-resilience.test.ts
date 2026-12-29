import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { stringify } from 'yaml';
import type { DelegatorConfig } from '../src/types.ts';
import { makeTempGitRepo, makeTempDir } from './helpers/git.ts';
import { createFastSleepClock, createRuntimePorts } from './helpers/ports.ts';
import { createAppendFault, createRenameAfterCallsFault } from './helpers/wave4.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-jres-');
const store = await import('../src/runstore.ts');
const { executeRun } = await import('../src/runner.ts');
const { loadConfig } = await import('../src/config.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');
_assumeBinariesForTest(['node']);

function setup(script: string): { home: string; repo: string; cfg: DelegatorConfig } {
  const home = makeTempDir('dlg-jres-home-');
  process.env.DELEGATOR_HOME = home;
  const repo = makeTempGitRepo('dlg-jres-repo-');
  fs.writeFileSync(
    path.join(home, 'providers.yaml'),
    stringify({
      version: 1,
      defaults: {
        worktreeRetention: 'keep-unfinished',
        budget: { wallClock: '30s' },
        retries: { server: 0, rateLimit: 0 },
      },
      providers: { fake: { protocol: 'none', auth: 'none', defaultRuntime: 'fake', models: { m: {} } } },
      workers: { fake: { provider: 'fake', runtime: 'fake', model: 'm' } },
      tiers: {},
      runtimes: {
        fake: {
          command: 'node',
          args: ['-e', script],
          prompt: { mode: 'stdin' },
          parser: 'builtin:codex-exec-json-events',
        },
      },
    }),
  );
  const cfg = loadConfig(repo);
  store.setRunsProject(repo);
  return { home, repo, cfg };
}

test('EBUSY on events.jsonl during a run finishes completed with a visible warning', async () => {
  const script = [
    "console.log(JSON.stringify({ type: 'thread.started', thread_id: 's1' }));",
    "console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ALL-GOOD' } }));",
    "console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));",
  ].join('\n');
  const s = setup(script);
  const fault = createAppendFault('events.jsonl', 'EBUSY', 'EBUSY locked events');
  const ports = createRuntimePorts({ clock: createFastSleepClock(), fs: fault.fs });

  const env = await executeRun({ workerId: 'fake', cwd: s.repo, policy: 'review', brief: 'hello', ports }, s.cfg);
  expect(fault.calls()).toBeGreaterThan(0);
  expect(env.status).toBe('completed');
  expect(env.summary).toBe('ALL-GOOD');
  expect(env.errors.some((e) => /event log entries could not be written/.test(e.message))).toBe(true);
});

test('EBUSY on runs.jsonl after writeEnvelope preserves completed envelope and retries cleanly', async () => {
  const script = [
    "console.log(JSON.stringify({ type: 'thread.started', thread_id: 's2' }));",
    "console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'SAVED-ANSWER' } }));",
    "console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));",
  ].join('\n');
  const s = setup(script);
  const fault = createAppendFault('runs.jsonl', 'EBUSY', 'EBUSY locked runs journal');
  const ports = createRuntimePorts({ clock: createFastSleepClock(), fs: fault.fs });

  const env = await executeRun({ workerId: 'fake', cwd: s.repo, policy: 'review', brief: 'hello', ports }, s.cfg);
  expect(fault.calls()).toBe(6);
  expect(env.status).toBe('completed');
  expect(env.summary).toBe('SAVED-ANSWER');
  const saved = store.readEnvelope(env.runId);
  expect(saved?.status).toBe('completed');
  expect(saved?.summary).toBe('SAVED-ANSWER');
});

test('lingerTimer still kills lingering worker when events.jsonl throws EBUSY', async () => {
  const script = [
    "console.log(JSON.stringify({ type: 'thread.started', thread_id: 's3' }));",
    "console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'LINGER-OK' } }));",
    "console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));",
    'setTimeout(() => process.exit(0), 5000);',
  ].join('\n');
  const s = setup(script);
  const fault = createAppendFault('events.jsonl', 'EBUSY', 'EBUSY locked during linger');
  const ports = createRuntimePorts({ clock: createFastSleepClock(), turnDoneGraceMs: 150, fs: fault.fs });

  const env = await executeRun({ workerId: 'fake', cwd: s.repo, policy: 'review', brief: 'hello', ports }, s.cfg);
  expect(env.status).toBe('completed');
  expect(env.summary).toBe('LINGER-OK');
  expect(env.stopReason).toMatch(/after its final turn/);
});

test('persistent EACCES on 2nd envelope rename keeps pendingOp, closes meta, and returns failed', async () => {
  const script = [
    "require('node:fs').writeFileSync('auto_eacces.txt', 'hello\\n');",
    "console.log(JSON.stringify({ type: 'thread.started', thread_id: 's4' }));",
    "console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'WROTE' } }));",
    "console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));",
  ].join('\n');
  const s = setup(script);
  const fault = createRenameAfterCallsFault('envelope.json', 2, 'EACCES', 'EACCES locked envelope');
  const ports = createRuntimePorts({ clock: createFastSleepClock(), fs: fault.fs });

  const env = await executeRun({ workerId: 'fake', cwd: s.repo, policy: 'auto', brief: 'write file', ports }, s.cfg);
  expect(fault.calls()).toBeGreaterThanOrEqual(2);
  expect(env.status).toBe('failed');
  expect(env.errors.some((e) => /applying/.test(e.message) && /git status/.test(e.message))).toBe(true);
  const meta = store.readMeta(env.runId);
  expect(meta.state).toBe('done');
  expect(meta.endedAt).toBeDefined();
  const saved = store.readEnvelope(env.runId);
  expect(saved?.changes.pendingOp).toBe('applying');
});
