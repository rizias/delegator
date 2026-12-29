import { test } from 'vitest';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { runVerification, skippedBecause } from '../src/verify.ts';

function tmpWt(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-verify-'));
}

test('skippedBecause carries the reason in outputTail (never a bare skip)', () => {
  const r = skippedBecause('no patch produced');
  assert.equal(r.status, 'skipped');
  assert.equal(r.outputTail, 'no patch produced');
});

test.each(['build', 'test', 'lint'] as const)(
  'no verify config -> %s slot skipped WITH a reason, never passed',
  (slot) => {
    const v = runVerification(undefined, tmpWt(), tmpWt());
    assert.equal(v[slot].status, 'skipped', `${slot} must be skipped, not passed`);
    assert.ok(v[slot].outputTail && v[slot].outputTail.length > 0, `${slot} skip must state why`);
    assert.match(v[slot].outputTail, /configured/i, `${slot} reason names the missing config`);
  },
);

test("a command that actually runs and exits 0 is 'passed' (and only then)", () => {
  const v = runVerification({ build: 'exit 0' }, tmpWt(), tmpWt());
  assert.equal(v.build.status, 'passed');
  assert.equal(v.build.exitCode, 0);
  assert.equal(v.test.status, 'skipped');
  assert.equal(v.lint.status, 'skipped');
});

test("a command that runs and exits non-zero is 'failed', not skipped or passed", () => {
  const v = runVerification({ test: 'exit 3' }, tmpWt(), tmpWt());
  assert.equal(v.test.status, 'failed');
  assert.notEqual(v.test.exitCode, 0);
});

test('the complete command output is saved to a log file and outputTail is only its preview', () => {
  const logDir = tmpWt();
  const cmd = `node -e "process.stdout.write('HEAD-MARK' + 'x'.repeat(60000) + 'TAIL-MARK')"`;
  const v = runVerification({ test: cmd }, tmpWt(), logDir);
  assert.equal(v.test.status, 'passed');
  assert.equal(v.test.outputFile, path.join(logDir, 'verify-test.log'));
  assert.ok(v.test.outputFile);
  const full = fs.readFileSync(v.test.outputFile, 'utf8');
  assert.equal(full.length, 60018);
  assert.ok(full.startsWith('HEAD-MARK') && full.endsWith('TAIL-MARK'));
  assert.ok(v.test.outputTail);
  assert.equal(v.test.outputTail.length, 2000);
  assert.ok(v.test.outputTail.endsWith('TAIL-MARK'));
});
