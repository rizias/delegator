import { onTestFinished, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { DelegatorConfig } from '../src/types.ts';
import { buildOrphanWorkerScript, killOrphanFromPidFile, makeBaseConfig, makeRepo } from './helpers/batch-b.ts';

const { executeRun } = await import('../src/runner.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');
const { processAlive } = await import('../src/proc.ts');

_assumeBinariesForTest(['node']);

function config(script: string, wallClockMs: number): DelegatorConfig {
  return makeBaseConfig({
    wallClockMs,
    retries: { rateLimit: 2, server: 2 },
    runtimes: {
      sim: {
        mode: 'command',
        command: 'node',
        args: ['-e', script],
        prompt: { mode: 'stdin' },
        parser: 'builtin:grok-streaming-json-events',
      },
    },
    providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'sim' } },
    tiers: {},
  });
}

test('a worker that exits while an orphan holds its output still completes promptly', { timeout: 20_000 }, async () => {
  const repo = makeRepo('dlg-orphan-repo-');
  const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-orphan-pid-')), 'pid');
  onTestFinished(() => killOrphanFromPidFile(pidFile));
  const env = await executeRun(
    { workerId: 'simmer', brief: 'finish', cwd: repo, policy: 'review' },
    config(buildOrphanWorkerScript(pidFile, true), 120_000),
  );
  assert.equal(env.status, 'completed', env.stopReason);
  assert.match(env.summary, /done/);
  assert.ok(processAlive(Number(fs.readFileSync(pidFile, 'utf8'))), 'the orphan was still holding the output');
});

test(
  'the wall-clock budget stops a worker on time between checkpoints, even with an orphan on its output',
  { timeout: 20_000 },
  async () => {
    const repo = makeRepo('dlg-orphan-repo-');
    const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-orphan-pid-')), 'pid');
    onTestFinished(() => killOrphanFromPidFile(pidFile));
    const env = await executeRun(
      { workerId: 'simmer', brief: 'work forever', cwd: repo, policy: 'review' },
      config(buildOrphanWorkerScript(pidFile, false), 2_000),
    );
    assert.equal(env.status, 'killed-timeout', env.stopReason);
  },
);
