import { test } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { DelegatorConfig } from '../src/types.ts';
import { makeBatchConfig, runSequential } from './helpers/batch-c.ts';
import { integration, memoryRunFs, scriptedWorkers } from './helpers/integration.ts';
import { executeRun } from '../src/runner.ts';

function setup(keepRuns = 50, skipPrune = false) {
  const { request, clock, ports } = integration({
    home: path.resolve('mem-zero-code'),
    fs: memoryRunFs(),
    customRuntimesOnly: true,
    worker: scriptedWorkers({
      'echo-lines': { files: { 'zero-code.txt': 'ok\n' }, stdout: 'zero-code runtime completed' },
    }),
  });
  const cfg = baseConfig(keepRuns);
  const run = () => executeRun({ ...request, workerId: 'echoer', brief: 'write one file', skipPrune }, cfg);
  return { run, clock, ports };
}

function baseConfig(keepRuns = 50): DelegatorConfig {
  return makeBatchConfig({
    defaults: {
      budget: { wallClockMs: 30_000 },
      keepRuns,
    },
    runtimes: {
      'echo-lines': {
        mode: 'command',
        command: 'echo-lines',
        prompt: { mode: 'stdin' },
        parser: 'builtin:generic-lines',
      },
    },
    providers: {
      echo: { kind: 'openai-compatible', protocol: 'none', auth: 'none' },
    },
    workers: {
      echoer: { provider: 'echo', model: 'unused', runtime: 'echo-lines' },
    },
  });
}

test('executeRun: config-declared shell runtime runs with zero adapter code', async () => {
  const env = await setup().run();
  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(env.runtime, 'echo-lines');
  assert.ok(env.changes.filesTouched.includes('zero-code.txt'));
  assert.equal(env.summary, 'zero-code runtime completed');
});

test('executeRun: skipPrune lets fan-out callers gather sibling results before retention', async () => {
  {
    const { run, clock, ports } = setup(1);
    const first = await run();
    await clock.advanceByAsync(5);
    await run();
    assert.equal(ports.fs.existsSync(path.dirname(first.logsPath)), false, 'older done run is pruned normally');
  }

  {
    const { run, clock, ports } = setup(1, true);
    const first = await run();
    await clock.advanceByAsync(5);
    const second = await run();
    assert.equal(ports.fs.existsSync(path.dirname(first.logsPath)), true, 'first sibling survives deferred prune');
    assert.equal(ports.fs.existsSync(path.dirname(second.logsPath)), true, 'second sibling survives deferred prune');
  }
});

test('executeRun: keepRuns 0 deletes nothing, however many runs finish', async () => {
  const { run, clock, ports } = setup(0);
  const envs = await runSequential(3, run, clock);
  assert.ok(
    envs.every((env) => ports.fs.existsSync(path.dirname(env.logsPath))),
    'all runs are kept when keepRuns is 0',
  );
});
