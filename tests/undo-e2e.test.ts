import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import type { DelegatorConfig, RuntimeContext, WorkerRuntimeAdapter } from '../src/types.ts';
import { makeBatchConfig } from './helpers/batch-c.ts';
import { makeTempGitRepo } from './helpers/git.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-home-'));
const { executeRun, undoRun } = await import('../src/runner.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');
_assumeBinariesForTest(['claude']);

const BRIEF = '## Goal\nadd a file\n## Definition of done\nit exists\n';

function autoConfig(): DelegatorConfig {
  return makeBatchConfig({
    defaults: {
      policy: 'auto',
      budget: { wallClockMs: 30_000 },
    },
    providers: { anth: { kind: 'anthropic', auth: 'subscription' } },
    workers: { w1: { provider: 'anth', model: 'm1', runtime: 'claude' } },
    tiers: { t: { chain: ['w1'], fallback: 'report' } },
  });
}

function cleanStub(): Record<string, WorkerRuntimeAdapter> {
  const script =
    "require('node:fs').writeFileSync('feature.js','module.exports=1\\n');" +
    "process.stdout.write('done\\n');process.exit(0);";
  return {
    claude: {
      id: 'w1',
      binary: 'node',
      buildSpawn: (ctx: RuntimeContext) => ({
        command: 'node',
        args: ['-e', script],
        env: {},
        cwd: ctx.worktree,
        stdinData: ctx.brief,
      }),
      parseLine: (line: string, stream: 'stdout' | 'stderr') => ({ ts: Date.now(), stream, kind: 'output', raw: line }),
      finalSummary: (tail: string) => tail || 'summary w1',
      finalUsage: () => ({}),
    },
  };
}

test('UNDO: an auto-applied run can be rolled back, restoring the main tree', async () => {
  const repo = makeTempGitRepo('dlg-repo-');
  const env = await executeRun({ tier: 't', brief: BRIEF, cwd: repo, policy: 'auto' }, autoConfig(), cleanStub());

  assert.equal(env.status, 'completed', env.stopReason);
  assert.equal(env.changes.applied, true, 'clean patch should auto-apply under policy=auto');
  assert.ok(fs.existsSync(path.join(repo, 'feature.js')), 'applied file is in the main tree');
  const gitOut = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  assert.equal(gitOut('diff', '--cached', '--name-only'), '', 'apply stages nothing');

  const undone = undoRun(env.runId);
  assert.equal(undone.changes.applied, false, 'envelope no longer reads as applied');
  assert.ok(!fs.existsSync(path.join(repo, 'feature.js')), 'the file is gone — main tree restored to baseline');
  assert.equal(gitOut('status', '--porcelain'), '', 'undo leaves both the working tree and the index clean');
});

test('APPLY keeps what the user had staged and stages nothing of its own', async () => {
  const repo = makeTempGitRepo('dlg-repo-');
  fs.writeFileSync(path.join(repo, 'mine.txt'), 'staged by the user\n');
  execFileSync('git', ['add', '--', 'mine.txt'], { cwd: repo });
  const env = await executeRun({ tier: 't', brief: BRIEF, cwd: repo, policy: 'auto' }, autoConfig(), cleanStub());
  assert.equal(env.changes.applied, true, env.stopReason);
  const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo, encoding: 'utf8' });
  assert.equal(staged.trim(), 'mine.txt');
});

test('UNDO: refuses a run that was never applied', async () => {
  const repo = makeTempGitRepo('dlg-repo-');
  const cfg = autoConfig();
  cfg.defaults.policy = 'review';
  const env = await executeRun({ tier: 't', brief: BRIEF, cwd: repo, policy: 'review' }, cfg, cleanStub());
  assert.equal(env.changes.applied, false);

  assert.throws(() => undoRun(env.runId), /was not applied/, 'undo must refuse a run that was never applied');
});
