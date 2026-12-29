import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { DelegatorConfig } from '../src/types.ts';
import { makeBatchConfig, runSequential } from './helpers/batch-c.ts';
import { makeTempGitRepo } from './helpers/git.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-zero-code-'));

const { executeRun } = await import('../src/runner.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');

_assumeBinariesForTest(['node']);

function baseConfig(keepRuns = 50): DelegatorConfig {
  const script =
    "require('node:fs').writeFileSync('zero-code.txt','ok\\n');process.stdout.write('zero-code runtime completed\\n');";
  return makeBatchConfig({
    defaults: {
      budget: { wallClockMs: 30_000 },
      keepRuns,
    },
    runtimes: {
      'echo-lines': {
        mode: 'command',
        command: 'node',
        args: ['-e', script],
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
  const repo = makeTempGitRepo('dlg-zero-code-repo-');
  const env = await executeRun(
    { workerId: 'echoer', brief: 'write one file', cwd: repo, policy: 'review' },
    baseConfig(),
  );

  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(env.runtime, 'echo-lines');
  assert.ok(env.changes.filesTouched.includes('zero-code.txt'));
  assert.equal(env.summary, 'zero-code runtime completed');
});

test('executeRun: skipPrune lets fan-out callers gather sibling results before retention', async () => {
  {
    const repo = makeTempGitRepo('dlg-zero-code-repo-');
    const first = await executeRun(
      { workerId: 'echoer', brief: 'write one file', cwd: repo, policy: 'review' },
      baseConfig(1),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    await executeRun({ workerId: 'echoer', brief: 'write one file', cwd: repo, policy: 'review' }, baseConfig(1));
    assert.equal(fs.existsSync(path.dirname(first.logsPath)), false, 'older done run is pruned normally');
  }

  {
    const repo = makeTempGitRepo('dlg-zero-code-repo-');
    const first = await executeRun(
      { workerId: 'echoer', brief: 'write one file', cwd: repo, policy: 'review', skipPrune: true },
      baseConfig(1),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await executeRun(
      { workerId: 'echoer', brief: 'write one file', cwd: repo, policy: 'review', skipPrune: true },
      baseConfig(1),
    );
    assert.equal(fs.existsSync(path.dirname(first.logsPath)), true, 'first sibling survives deferred prune');
    assert.equal(fs.existsSync(path.dirname(second.logsPath)), true, 'second sibling survives deferred prune');
  }
});

test('executeRun: keepRuns 0 deletes nothing, however many runs finish', async () => {
  const repo = makeTempGitRepo('dlg-zero-code-repo-');
  const envs = await runSequential(3, () =>
    executeRun({ workerId: 'echoer', brief: 'write one file', cwd: repo, policy: 'review' }, baseConfig(0)),
  );
  assert.ok(
    envs.every((env) => fs.existsSync(path.dirname(env.logsPath))),
    'all runs are kept when keepRuns is 0',
  );
});
