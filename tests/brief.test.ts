import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-test-'));
const { briefIsValid } = await import('../src/runner.ts');

test('a freeform brief (no ## Goal / ## Definition of done) is ACCEPTED', () => {
  assert.equal(briefIsValid('Review the architecture and write REVIEW.md'), true);
  assert.equal(briefIsValid('# Task\nfix the flaky test in foo.spec.ts'), true);
  assert.equal(briefIsValid('## Definition of done (your output)\nthe thing works'), true);
});

test('a structured brief is still accepted', () => {
  assert.equal(briefIsValid('## Goal\ndo X\n## Definition of done\nX works'), true);
});

test('only an empty / whitespace brief is rejected', () => {
  assert.equal(briefIsValid(''), false);
  assert.equal(briefIsValid('   \n\t '), false);
});
