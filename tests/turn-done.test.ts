import { afterEach, expect, test } from 'vitest';
import assert from 'node:assert/strict';
import type { DelegatorConfig } from '../src/types.ts';
import { makeBatchConfig, workerTurnDoneScript } from './helpers/batch-c.ts';
import { makeTempGitRepo } from './helpers/git.ts';
import { createRecordingScaledClock, resetRuntimePorts, setRuntimePorts } from './helpers/ports.ts';

const { executeRun } = await import('../src/runner.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');

_assumeBinariesForTest(['node']);

afterEach(resetRuntimePorts);

function config(script: string, wallClockMs: number): DelegatorConfig {
  return makeBatchConfig({
    defaults: {
      budget: { wallClockMs },
      retries: { rateLimit: 2, server: 2 },
    },
    runtimes: {
      sim: {
        mode: 'command',
        command: 'node',
        args: ['-e', script],
        prompt: { mode: 'stdin' },
        parser: 'builtin:codex-exec-json-events',
      },
    },
    providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'sim' } },
  });
}

test('a worker that keeps running after its final turn completes shortly after the grace period', async () => {
  const clock = createRecordingScaledClock(100);
  setRuntimePorts({ clock });
  const repo = makeTempGitRepo('dlg-turn-done-repo-');
  const env = await executeRun(
    { workerId: 'simmer', brief: 'finish', cwd: repo, policy: 'review' },
    config(workerTurnDoneScript(true), 300_000),
  );
  assert.equal(env.status, 'completed', env.stopReason);
  assert.match(env.stopReason, /after its final turn/);
  assert.match(env.summary, /done/);
  assert.deepEqual(env.changes.filesTouched, ['out.txt']);
  assert.equal(env.usage.tokens?.total, 12);
  expect(clock.scheduledDelays).toContain(15_000);
});

test('a worker that exits after its final turn completes without waiting for the grace period', async () => {
  const clock = createRecordingScaledClock(15_000);
  setRuntimePorts({ clock });
  const repo = makeTempGitRepo('dlg-turn-done-repo-');
  const env = await executeRun(
    { workerId: 'simmer', brief: 'finish', cwd: repo, policy: 'review' },
    config(workerTurnDoneScript(false), 300_000),
  );
  assert.equal(env.status, 'completed', env.stopReason);
  expect(env.stopReason).toBe('worker finished');
  expect(clock.firedCount).toBe(0);
});
