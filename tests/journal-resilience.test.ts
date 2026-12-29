import { expect, test } from 'vitest';
import type { FsPort } from '../src/ports.ts';
import { codexTurn, integration } from './helpers/integration.ts';
import { makeBatchConfig } from './helpers/batch-c.ts';
import { createAppendFault, createRenameAfterCallsFault } from './helpers/wave4.ts';
import * as store from '../src/runstore.ts';
import { executeRun } from '../src/runner.ts';

function setup(fs: FsPort, answer: string, options: { lingerMs?: number; files?: Record<string, string> } = {}) {
  const { request, ports, spawn, clock } = integration({
    customRuntimesOnly: true,
    fs,
    turnDoneGraceMs: 150,
    worker: ({ cwd }, workspace) => {
      Object.entries(options.files ?? {}).forEach(([name, text]) => workspace.writeFile(cwd, name, text));
      return [...codexTurn('session', answer), { type: 'close', afterMs: options.lingerMs }];
    },
  });
  const cfg = makeBatchConfig({
    providers: { fake: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { fake: { provider: 'fake', runtime: 'fake', model: 'm' } },
    runtimes: { fake: { command: 'fake', prompt: { mode: 'stdin' }, parser: 'builtin:codex-exec-json-events' } },
  });
  const run = (policy: 'review' | 'auto' = 'review') =>
    executeRun({ ...request, workerId: 'fake', brief: 'hello', policy }, cfg);
  return { run, clock, ports, spawn };
}

test('EBUSY on events.jsonl during a run finishes completed with a visible warning', async () => {
  const fault = createAppendFault('events.jsonl', 'EBUSY', 'EBUSY locked events');
  const { run } = setup(fault.fs, 'ALL-GOOD');
  const env = await run();
  expect(fault.calls()).toBeGreaterThan(0);
  expect(env.status).toBe('completed');
  expect(env.summary).toBe('ALL-GOOD');
  expect(env.errors.some((e) => /event log entries could not be written/.test(e.message))).toBe(true);
});

test('EBUSY on runs.jsonl after writeEnvelope preserves completed envelope and retries cleanly', async () => {
  const fault = createAppendFault('runs.jsonl', 'EBUSY', 'EBUSY locked runs journal');
  const { run, ports } = setup(fault.fs, 'SAVED-ANSWER');
  const env = await run();
  expect(fault.calls()).toBe(6);
  expect(env.status).toBe('completed');
  expect(env.summary).toBe('SAVED-ANSWER');
  const saved = store.readEnvelope(env.runId, ports);
  expect(saved?.status).toBe('completed');
  expect(saved?.summary).toBe('SAVED-ANSWER');
});

test('lingerTimer still kills lingering worker when events.jsonl throws EBUSY', async () => {
  const fault = createAppendFault('events.jsonl', 'EBUSY', 'EBUSY locked during linger');
  const { run, clock, spawn } = setup(fault.fs, 'LINGER-OK', { lingerMs: 5000 });
  const pending = run();
  await clock.advanceByAsync(500);
  const env = await pending;
  expect(spawn.killTree).toHaveBeenCalledOnce();
  expect(env.status).toBe('completed');
  expect(env.summary).toBe('LINGER-OK');
  expect(env.stopReason).toMatch(/after its final turn/);
});

test('persistent EACCES on 2nd envelope rename keeps pendingOp, closes meta, and returns failed', async () => {
  const fault = createRenameAfterCallsFault('envelope.json', 2, 'EACCES', 'EACCES locked envelope');
  const { run, ports } = setup(fault.fs, 'WROTE', { files: { 'auto_eacces.txt': 'hello\n' } });
  const env = await run('auto');
  expect(fault.calls()).toBeGreaterThanOrEqual(2);
  expect(env.status).toBe('failed');
  expect(env.errors.some((e) => /applying/.test(e.message) && /git status/.test(e.message))).toBe(true);
  const meta = store.readMeta(env.runId, ports);
  expect(meta.state).toBe('done');
  expect(meta.endedAt).toBeDefined();
  const saved = store.readEnvelope(env.runId, ports);
  expect(saved?.changes.pendingOp).toBe('applying');
});
