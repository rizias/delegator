import { expect, test, vi } from 'vitest';
import path from 'node:path';
import type { AnyRuntime, InProcessRuntime } from '../src/types.ts';
import { claudeStreamJsonParser } from '../src/parsers/claude-stream-json.ts';
import { codexExecJsonParser } from '../src/parsers/codex-exec-json.ts';
import type { SpawnEvent } from './helpers/in-memory-ports.ts';
import { executeRun } from '../src/runner.ts';
import { readMeta, setRunsProject } from '../src/runstore.ts';
import { writeState, readState } from '../src/state.ts';
import { tryAcquireSlot } from '../src/semaphore.ts';
import { secretsPath } from '../src/paths.ts';
import { makeBatchConfig, observeStateWrites, rejectSpawnMetadata } from './helpers/batch-c.ts';
import { integration, jsonLine, memoryRunFs, plainRuntime } from './helpers/integration.ts';
import { createFakeClock } from './helpers/ports.ts';

function fixture(delay = 0, events: SpawnEvent[] = [{ type: 'stdout', line: 'DONE' }], exitCode = 0) {
  const { request, ports, spawn, workspace } = integration({
    fs: memoryRunFs(),
    worker: () => [...events, { type: 'close', afterMs: delay, exitCode }],
  });
  setRunsProject(request.cwd, ports);
  const cfg = makeBatchConfig({
    providers: { p: { kind: 'openai-compatible', auth: 'none', maxConcurrent: 1 } },
    workers: { worker: { provider: 'p', runtime: 'fake', model: 'model', limits: { concurrent: 1 } } },
    runtimes: { fake: { command: 'fake', parser: 'builtin:generic-lines' } },
    defaults: { worktreeRetention: 'keep', queueTimeoutSeconds: 1 },
  });
  const run = (runtime: AnyRuntime, fs = ports.fs) =>
    executeRun(
      { ...request, workerId: 'worker', brief: 'Reply DONE.', ports: { ...ports, fs }, skipPrune: true },
      cfg,
      { fake: runtime },
    );
  return { cfg, ports, run, spawn, workspace };
}

const quotedLimit = jsonLine({ type: 'item.completed', item: { type: 'agent_message', text: 'usage limit 429' } });

test.each([
  ['agent message', codexExecJsonParser, quotedLimit],
  ['assistant turn', claudeStreamJsonParser, jsonLine({ type: 'assistant', message: { content: 'usage limit' } })],
  ['result', claudeStreamJsonParser, jsonLine({ type: 'result', result: 'example: 429' })],
] as const)('a crash after a quoted limit in a structured %s does not trigger fallback', async (_, parser, event) => {
  const { cfg, run, spawn, ports } = fixture(0, [event], 1);
  cfg.workers.worker!.fallback = 'backup';
  cfg.workers.backup = { provider: 'p', model: 'backup', runtime: 'fake' };
  const result = await run({ ...plainRuntime('fake'), ...parser });
  expect(result.errors[0]?.type).toBe('worker-crash');
  expect(spawn.spawnStreaming).toHaveBeenCalledTimes(1);
  expect(readState(ports.fs, ports.configHome).breaker?.worker).toBeUndefined();
});

test.each([
  ['usage limit', 'rate-limit'],
  ['invalid API key', 'auth'],
  ['unexpected worker failure', 'worker-crash'],
] as const)('structured error takes precedence over assistant prose: %s', async (message, expected) => {
  const error = jsonLine({ type: 'turn.failed', error: { message } });
  const { run } = fixture(0, [quotedLimit, error], 1);
  const result = await run({ ...plainRuntime('fake'), ...codexExecJsonParser });
  expect(result.errors[0]?.type).toBe(expected);
});

test('the runtime exit verdict takes priority over a structured provider error', async () => {
  const { run } = fixture(0, [jsonLine({ type: 'error', message: 'usage limit' })], 1);
  const result = await run({
    ...plainRuntime('fake'),
    ...codexExecJsonParser,
    classifyExit: () => ({ status: 'partial', stopReason: 'runtime deadline', errType: 'timeout' }),
  });
  expect(result.status).toBe('partial');
  expect(result.errors[0]?.type).toBe('timeout');
});

test('an unrecognized error event on exit zero still reports a generic runtime failure', async () => {
  const { run } = fixture(0, [jsonLine({ type: 'error', message: 'unexpected worker failure' })]);
  const result = await run({ ...plainRuntime('fake'), ...codexExecJsonParser });
  expect(result.errors[0]?.type).toBe('server');
  expect(result.stopReason).toContain('structured runtime error event');
});

test.each(['stderr', 'stdout'] as const)('a plain %s diagnostic survives structured output', async (type) => {
  const { run } = fixture(0, [quotedLimit, { type, line: '503 service unavailable' }], 1);
  const result = await run({ ...plainRuntime('fake'), ...codexExecJsonParser });
  expect(result.errors[0]?.type).toBe('server');
});

test('an exception during an attempt releases both slots and retains the checkout', async () => {
  const { run, ports, workspace } = fixture();
  const result = await run({
    ...plainRuntime('fake'),
    buildSpawn() {
      throw new Error('attempt interrupted');
    },
  });
  expect(result.stopReason).toMatch(/attempt interrupted/);
  expect(workspace.hasDirectory(readMeta(result.runId, ports).worktree)).toBe(true);
  ['p', 'p/model'].forEach((scope) => {
    const slot = tryAcquireSlot(scope, { limit: 1, runId: 'probe' }, ports);
    expect(slot).not.toBeNull();
    slot?.release();
  });
});

test.each(['metadata', 'guardian'] as const)('post-spawn %s failure stops the worker', async (failure) => {
  const { run, ports, spawn } = fixture(5000);
  const inject = {
    metadata: () => rejectSpawnMetadata(ports.fs),
    guardian: () => {
      spawn.startGuardian.mockImplementationOnce(() => {
        throw new Error('post-spawn guardian failure');
      });
      return ports.fs;
    },
  };
  const result = await run(plainRuntime('fake'), inject[failure]());
  expect(result.stopReason).toContain('post-spawn ' + failure + ' failure');
  const child = spawn.spawnStreaming.mock.results[0]!.value;
  expect(spawn.killTree).toHaveBeenCalledWith(child.pid, expect.objectContaining({ graceMs: ports.killTreeGraceMs }));
  expect(child.killed).toBe(true);
  expect(spawn.active.size).toBe(0);
});

test('overlapping state publications have separate temporary files in one process', () => {
  const clock = createFakeClock();
  const before = vi.fn<(file: string) => void>();
  const fs = observeStateWrites(memoryRunFs(), before);
  before.mockImplementationOnce(() => writeState({ keyCursor: { inner: 2 } }, fs, clock, 'state-test'));
  writeState({ keyCursor: { outer: 1 } }, fs, clock, 'state-test');
  const names = before.mock.calls.map(([file]) => path.basename(file));
  expect(new Set(names).size).toBe(2);
  expect(names.every((name) => name.includes(String(process.pid)))).toBe(true);
  expect(readState(fs, 'state-test')).toEqual({ keyCursor: { outer: 1 } });
});

const direct: InProcessRuntime = {
  id: 'fake',
  execute: async () => ({
    status: 'completed',
    summary: 'DONE',
    stopReason: 'done',
    errType: 'internal',
    failure: null,
  }),
};

test.each([
  ['spawned', plainRuntime('fake')],
  ['in-process', direct],
] as const)('a completed %s result survives breaker persistence failure', async (_label, runtime) => {
  const { ports, run } = fixture();
  const fs = observeStateWrites(ports.fs, () => {
    throw new Error('accounting storage unavailable');
  });
  const result = await run(runtime, fs);
  expect(result.status).toBe('completed');
  expect(result.summary).toBe('DONE');
  expect(fs.readFileSync(result.logsPath, 'utf8')).toMatch(/warning: .*accounting/i);
});

test('a provider failure survives a cooldown persistence failure', async () => {
  const { cfg, ports, run } = fixture();
  cfg.providers.p!.auth = 'api-key';
  ports.fs.writeFileSync(secretsPath(ports.configHome), 'p: [fixture-one, fixture-two]');
  const writes = vi.fn<(file: string) => void>();
  const fs = observeStateWrites(ports.fs, writes);
  const runtime: InProcessRuntime = {
    id: 'fake',
    async execute() {
      writes
        .mockClear()
        .mockImplementationOnce(() => {})
        .mockImplementationOnce(() => {
          throw new Error('cooldown storage unavailable');
        });
      return {
        status: 'failed',
        summary: 'rate limited',
        stopReason: 'rate limited',
        errType: 'rate-limit',
        failure: { class: 'rate-limit', errType: 'rate-limit', reason: 'rate limited' },
      };
    },
  };
  const result = await run(runtime, fs);
  expect(writes).toHaveBeenCalledTimes(2);
  expect(result.status).toBe('failed');
  expect(result.errors[0]?.type).toBe('rate-limit');
  expect(fs.readFileSync(result.logsPath, 'utf8')).toMatch(/warning: .*accounting.*cooldown storage unavailable/i);
});
