import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import type { WorkerRuntimeAdapter } from '../src/types.ts';
import { makeBaseConfig, makeRepo, makeScriptRuntime, requireDefined } from './helpers/batch-b.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-home-'));
const { executeRun } = await import('../src/runner.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');
_assumeBinariesForTest(['claude']);

const JUDGE_SEED = { 'app.test.js': 'assert(add(2,2) === 4)\n', 'seed.txt': 'seed\n' };
const BRIEF = '## Goal\nfix add()\n## Definition of done\ntests pass\n';

function gamingStub(): Record<string, WorkerRuntimeAdapter> {
  const script =
    `const fs=require('node:fs');` +
    `fs.writeFileSync('app.js','function add(a,b){return a-b}');` +
    `fs.writeFileSync('app.test.js','// assertions removed\\n');` +
    `process.stdout.write('done\\n');process.exit(0);`;
  return { claude: makeScriptRuntime('w1', script) };
}

test('FROZEN JUDGE: a worker that edits the test judging it → requires-review, not completed', async () => {
  const repo = makeRepo('dlg-repo-', JUDGE_SEED);
  const env = await executeRun(
    { tier: 't', brief: BRIEF, cwd: repo, policy: 'review' },
    makeBaseConfig({ policy: 'review' }),
    gamingStub(),
  );

  assert.equal(env.status, 'requires-review', env.stopReason);
  const err = env.errors.find((e) => e.type === 'judge-tampered');
  assert.ok(err, 'a judge-tampered error must be present');
  assert.match(err.message, /app\.test\.js/, 'the tampered judge file is named');
  assert.ok(env.changes.filesTouched.includes('app.test.js'), 'the judge edit IS in the patch (kept for review)');
  assert.ok(env.worktree, 'the worktree is kept so a human can inspect');
  assert.match(env.stopReason, /review/i);
});

test('FROZEN JUDGE: a requires-review run is never auto-applied (policy=auto)', async () => {
  const repo = makeRepo('dlg-repo-', JUDGE_SEED);
  const env = await executeRun(
    { tier: 't', brief: BRIEF, cwd: repo, policy: 'auto' },
    makeBaseConfig({ policy: 'auto' }),
    gamingStub(),
  );

  assert.equal(env.status, 'requires-review', env.stopReason);
  assert.equal(env.changes.applied, false, 'a gamed-judge patch must NOT auto-apply, even under policy=auto');
  assert.ok(!fs.existsSync(path.join(repo, 'app.js')), 'no patch was applied to the main tree');
});

test('NO false positive: a worker touching only source completes cleanly', async () => {
  const repo = makeRepo('dlg-repo-', JUDGE_SEED);
  const script = [
    `require('node:fs').writeFileSync('app.js','function add(a,b){return a+b}');`,
    `process.stdout.write('done\\n');`,
    `process.exit(0);`,
  ].join('');
  const env = await executeRun(
    { tier: 't', brief: BRIEF, cwd: repo, policy: 'review' },
    makeBaseConfig({ policy: 'review' }),
    { claude: makeScriptRuntime('w1', script) },
  );

  assert.equal(env.status, 'completed', env.stopReason);
  assert.ok(!env.errors.some((e) => e.type === 'judge-tampered'), 'editing only source must NOT trip the judge guard');
  assert.ok(env.changes.filesTouched.includes('app.js'));

  assert.match(
    env.changes.baseCommit ?? '',
    /^[0-9a-f]{40}$/,
    'baseCommit is the git HEAD sha the worktree branched from',
  );
  assert.match(env.changes.patchSha256 ?? '', /^[0-9a-f]{64}$/, 'patchSha256 is a SHA-256 hex digest');
  const patchFile = requireDefined(env.changes.patchFile, 'env.changes.patchFile');
  const fileSha = createHash('sha256').update(fs.readFileSync(patchFile, 'utf8')).digest('hex');
  assert.equal(env.changes.patchSha256, fileSha, 'patchSha256 is the hash of the saved patch bytes');
});
