import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reclaimAttemptWorkspace } from '../src/runner.ts';

type AttemptOutcome = Parameters<typeof reclaimAttemptWorkspace>[0];

function makeNoGitOutcome(worktree: string, pristine: string): AttemptOutcome {
  return {
    ran: false,
    status: 'failed',
    stopReason: '',
    errors: [],
    externalLinks: [],
    verification: {
      build: { status: 'skipped' },
      test: { status: 'skipped' },
      lint: { status: 'skipped' },
    },
    summary: '',
    messages: [],
    wallClockMs: 0,
    diffStat: '',
    filesTouched: [],
    patch: '',
    worktree,
    pristine,
    noGit: true,
    dirty: false,
    shouldFallback: false,
  };
}

const NUL = String.fromCharCode(0);

test('reclaimAttemptWorkspace: a cleanup failure is non-fatal and reported (no throw)', () => {
  const outcome = makeNoGitOutcome('bad' + NUL + '/workspace', 'bad' + NUL + '/pristine');
  let warning: string | null = null;
  assert.doesNotThrow(() => {
    warning = reclaimAttemptWorkspace(outcome, 'x');
  });
  assert.ok(warning && /cleanup failed/i.test(warning), 'returns a cleanup warning string');
});

test('reclaimAttemptWorkspace: success removes the workspace and returns null', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-cleanup-ok-'));
  const workspace = path.join(base, 'workspace');
  const pristine = path.join(base, 'pristine');
  fs.mkdirSync(workspace);
  fs.mkdirSync(pristine);
  const outcome = makeNoGitOutcome(workspace, pristine);
  const warning = reclaimAttemptWorkspace(outcome, base);
  assert.equal(warning, null, 'no warning on success');
  assert.ok(!fs.existsSync(workspace) && !fs.existsSync(pristine), 'temp dirs removed');
  fs.rmSync(base, { recursive: true, force: true });
});
