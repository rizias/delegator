import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { makeBaseConfig, requireDefined } from './helpers/batch-b.ts';
import { integration, plainRuntime } from './helpers/integration.ts';
import { executeRun } from '../src/runner.ts';

const JUDGE_SEED = { 'app.test.js': 'assert(add(2,2) === 4)\n', 'seed.txt': 'seed\n' };
const BRIEF = '## Goal\nfix add()\n## Definition of done\ntests pass\n';

function fixture(files: Record<string, string>) {
  const { request, workspace, cwd } = integration({
    seed: JUDGE_SEED,
    worker: ({ cwd: dir }, wt) => {
      Object.entries(files).forEach(([name, content]) => wt.writeFile(dir, name, content));
      return [{ type: 'stdout', line: 'done' }];
    },
  });
  const run = (policy: 'review' | 'auto') =>
    executeRun({ ...request, tier: 't', brief: BRIEF, policy }, makeBaseConfig({ policy }), {
      claude: plainRuntime('claude'),
    });
  return { run, workspace, cwd };
}
const tampered = { 'app.js': 'function add(a,b){return a-b}', 'app.test.js': '' };

test('FROZEN JUDGE: a worker that edits the test judging it → requires-review, not completed', async () => {
  const env = await fixture(tampered).run('review');
  assert.equal(env.status, 'requires-review', env.stopReason);
  const err = env.errors.find((e) => e.type === 'judge-tampered');
  assert.ok(err, 'a judge-tampered error must be present');
  assert.match(err.message, /app\.test\.js/, 'the tampered judge file is named');
  assert.ok(env.changes.filesTouched.includes('app.test.js'), 'the judge edit IS in the patch (kept for review)');
  assert.ok(env.worktree, 'the worktree is kept so a human can inspect');
  assert.match(env.stopReason, /review/i);
});

test('FROZEN JUDGE: a requires-review run is never auto-applied (policy=auto)', async () => {
  const { run, workspace, cwd } = fixture(tampered);
  const env = await run('auto');
  assert.equal(env.status, 'requires-review', env.stopReason);
  assert.equal(env.changes.applied, false, 'a gamed-judge patch must NOT auto-apply, even under policy=auto');
  assert.ok(!workspace.files(cwd).has('app.js'), 'no patch was applied to the main tree');
});

test('NO false positive: a worker touching only source completes cleanly', async () => {
  const env = await fixture({ 'app.js': 'function add(a,b){return a+b}' }).run('review');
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
