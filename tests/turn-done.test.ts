import { expect, test } from 'vitest';
import { executeRun } from '../src/runner.ts';
import { DEFAULT_TURN_DONE_GRACE_MS } from '../src/ports.ts';
import { integration, codexTurn, memoryRunFs } from './helpers/integration.ts';
import { makeBatchConfig } from './helpers/batch-c.ts';

function finishTurn(afterMs: number) {
  const { request, clock, spawn } = integration({
    fs: memoryRunFs(),
    turnDoneGraceMs: DEFAULT_TURN_DONE_GRACE_MS,
    worker: ({ cwd }, workspace) => {
      workspace.writeFile(cwd, 'out.txt', 'ok\n');
      return [...codexTurn('thread-1', 'done'), { type: 'close', afterMs }];
    },
  });
  const cfg = makeBatchConfig({
    defaults: { budget: { wallClockMs: 300_000 }, retries: { rateLimit: 2, server: 2 } },
    runtimes: { sim: { command: 'sim', parser: 'builtin:codex-exec-json-events' } },
    providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'sim' } },
  });
  const pending = executeRun({ ...request, workerId: 'simmer', brief: 'finish', skipPrune: true }, cfg);
  return { pending, clock, spawn };
}

test('the final turn grants the worker its full grace period before termination', async () => {
  const { pending, clock, spawn } = finishTurn(60_000);
  await clock.advanceByAsync(14_999);
  expect(spawn.active.size).toBe(1);
  expect(spawn.killTree).not.toHaveBeenCalled();
  await clock.advanceByAsync(1);
  const env = await pending;
  expect(spawn.killTree).toHaveBeenCalledOnce();
  expect(env.status).toBe('completed');
  expect(env.stopReason).toMatch(/after its final turn/);
  expect(env.summary).toMatch(/done/);
  expect(env.changes.filesTouched).toEqual(['out.txt']);
  expect(env.usage.tokens?.total).toBe(12);
  expect(env.usage.wallClockMs).toBe(15_000);
});

test('a normal exit cancels the final-turn timer', async () => {
  const { pending, clock, spawn } = finishTurn(0);
  const env = await pending;
  expect(env.status).toBe('completed');
  expect(env.stopReason).toBe('worker finished');
  expect(env.usage.wallClockMs).toBe(0);
  await clock.advanceByAsync(DEFAULT_TURN_DONE_GRACE_MS);
  expect(spawn.killTree).not.toHaveBeenCalled();
});
