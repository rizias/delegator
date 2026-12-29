import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  filesTouchedFromPatch,
  patchDeletesBaseFile,
  removeWorktree,
  rewriteWorkspacePatchPaths,
} from '../src/worktree.ts';
import { makeTempDir } from './helpers/temp.ts';

test('workspace paths are normalized only in headers and body backslashes are left intact', () => {
  const hunk = [
    '@@ -1 +1 @@',
    String.raw`--- keep C:\Users\x`,
    String.raw`+p = path.replace("\\", "/")`,
    '\\ No newline at end of file',
  ].join('\n');
  const patch = [
    'diff --git a\\pristine\\src\\note.txt b\\workspace\\src\\note.txt',
    '--- a\\pristine\\src\\note.txt',
    '+++ b\\workspace\\src\\note.txt',
    hunk,
  ].join('\n');
  assert.equal(
    rewriteWorkspacePatchPaths(patch, 'pristine', 'workspace'),
    ['diff --git a/src/note.txt b/src/note.txt', '--- a/src/note.txt', '+++ b/src/note.txt', hunk].join('\n'),
  );
});

test('quoted workspace paths retain Git escapes in patches and decode to exact filenames for checks', () => {
  const name = String.raw`\320\260 \"x\"\\y.txt`;
  const patch = [
    'diff --git "a/pristine/' + name + '" "b/workspace/' + name + '"',
    '--- "a/pristine/' + name + '"',
    '+++ "b/workspace/' + name + '"',
    '@@ -1 +1 @@',
    '+++ /dev/null',
  ].join('\n');
  const rewritten = rewriteWorkspacePatchPaths(patch, 'pristine', 'workspace');
  const token = 'а \\"x\\"\\\\y.txt';
  assert.equal(
    rewritten,
    [
      'diff --git "a/' + token + '" "b/' + token + '"',
      '--- "a/' + token + '"',
      '+++ "b/' + token + '"',
      '@@ -1 +1 @@',
      '+++ /dev/null',
    ].join('\n'),
  );
  assert.deepEqual(filesTouchedFromPatch(rewritten), ['а "x"\\y.txt']);
  assert.equal(patchDeletesBaseFile(rewritten), false);
});

test('Git paths decode octal UTF-8 and control escapes even with a plain source path', () => {
  const patch = 'diff --git a/old file "b/\\320\\260\\t\\n\\r\\b\\f\\a\\v"';
  assert.deepEqual(filesTouchedFromPatch(patch), ['а\t\n\r\b\f\x07\v']);
});

test('spaces inside plain filenames do not split the diff header at a directory named with a trailing b', () => {
  const name = 'папка b/secret file';
  const patch = 'diff --git a/pristine/' + name + ' b/workspace/' + name;
  const rewritten = rewriteWorkspacePatchPaths(patch, 'pristine', 'workspace');
  assert.equal(rewritten, 'diff --git a/' + name + ' b/' + name);
  assert.deepEqual(filesTouchedFromPatch(rewritten), [name]);
});

test('quoted rename and binary headers strip only the workspace directory', () => {
  const patch = [
    'diff --git "a/pristine/old\\tname" "b/workspace/workspace/new\\tname"',
    'rename from "pristine/old\\tname"',
    'rename to "workspace/workspace/new\\tname"',
    'Binary files "a/pristine/old\\tname" and "b/workspace/workspace/new\\tname" differ',
  ].join('\n');
  const rewritten = rewriteWorkspacePatchPaths(patch, 'pristine', 'workspace');
  assert.equal(
    rewritten,
    [
      'diff --git "a/old\\tname" "b/workspace/new\\tname"',
      'rename from "old\\tname"',
      'rename to "workspace/new\\tname"',
      'Binary files "a/old\\tname" and "b/workspace/new\\tname" differ',
    ].join('\n'),
  );
  assert.deepEqual(filesTouchedFromPatch(rewritten), ['workspace/new\tname']);
});

test('a quoted null destination marks deletion only in the file header', () => {
  const patch = 'diff --git "a/\\320\\260 x" "b/\\320\\260 x"\n--- "a/\\320\\260 x"\n+++ "/dev/null"';
  assert.equal(patchDeletesBaseFile(patch), true);
  assert.deepEqual(filesTouchedFromPatch(patch), ['а x']);
});

test('removeWorktree refuses a path that is not a delegator worktree', () => {
  const repo = makeTempDir('dlg-wt-scrub-repo-');
  const outside = makeTempDir('dlg-not-a-worktree-');
  const sentinel = path.join(outside, 'keep.txt');
  fs.writeFileSync(sentinel, 'keep\n');

  assert.throws(() => removeWorktree(repo, outside), /not a delegator worktree/);
  assert.ok(fs.existsSync(sentinel), 'a non-worktree path is left completely untouched');
});
