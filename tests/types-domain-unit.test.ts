import { expect, test } from 'vitest';
import { isProjectKey, isRunId, parseProjectKey, parseRunId } from '../src/paths.ts';
import { createRuntimePorts, defaultRuntimePorts, getRuntimePorts } from '../src/default-ports.ts';
import { isFsErrorCode } from '../src/ports.ts';
import { readPatchApplyState, resolvePatchFileForKind } from '../src/chain-apply.ts';
import { formatSkippedPath, type SkippedPath } from '../src/skills/updaterState.ts';
import { createFakeClock, createFsError } from './helpers/ports.ts';

test.each(['dlg_1234abcd', 'dlg_a1', 'dlg_custom-run_2'])('parseRunId accepts valid id %j', (id) => {
  expect(isRunId(id)).toBe(true);
  expect(parseRunId(id)).toBe(id);
});

test.each(['', '.', '..', 'dlg/../x', 'a/b', 'a\\b', 'dlg_bad..id'])('parseRunId rejects invalid id %j', (id) => {
  expect(isRunId(id)).toBe(false);
  expect(() => parseRunId(id)).toThrow(/invalid run id/);
});

test.each(['my-repo-1234abcd', 'default', 'proj.name_1-abcdef01'])('parseProjectKey accepts valid key %j', (key) => {
  expect(isProjectKey(key)).toBe(true);
  expect(parseProjectKey(key)).toBe(key);
});

test.each(['', '.', '..', 'proj/../x', 'a/b', 'a\\b', 'x..y'])('parseProjectKey rejects invalid key %j', (key) => {
  expect(isProjectKey(key)).toBe(false);
  expect(() => parseProjectKey(key)).toThrow(/invalid project key/);
});

test('createRuntimePorts isolates custom clock and fs without mutating defaults', () => {
  const clock = createFakeClock(1234);
  const custom = createRuntimePorts({ clock, turnDoneGraceMs: 250, eventCooldownMs: 300 });
  expect(custom.clock.now()).toBe(1234);
  expect(custom.turnDoneGraceMs).toBe(250);
  expect(custom.eventCooldownMs).toBe(300);
  expect(getRuntimePorts()).toBe(defaultRuntimePorts);
  expect(getRuntimePorts().clock.now()).not.toBe(1234);
  expect(getRuntimePorts().turnDoneGraceMs).toBe(15_000);
  expect(getRuntimePorts().eventCooldownMs).toBe(1_500);
});

test('isFsErrorCode matches expected errno codes and rejects others', () => {
  expect(isFsErrorCode(createFsError('ENOENT', 'missing'), 'ENOENT')).toBe(true);
  expect(isFsErrorCode(createFsError('EACCES', 'denied'), 'EBUSY', 'EACCES')).toBe(true);
  expect(isFsErrorCode(createFsError('EPERM', 'perm'), 'ENOENT')).toBe(false);
  expect(isFsErrorCode(new Error('plain'), 'ENOENT')).toBe(false);
});

test('readPatchApplyState and resolvePatchFileForKind map envelope state exhaustively', () => {
  const base = {
    diffStat: '',
    filesTouched: [],
    applied: false,
    patchFile: '/cum.diff',
    incrementalPatchFile: '/inc.diff',
  };
  expect(readPatchApplyState({ ...base, applied: false })).toEqual({ kind: 'idle-unapplied' });
  expect(readPatchApplyState({ ...base, applied: true, appliedPatchKind: 'cumulative' })).toEqual({
    kind: 'idle-applied',
    patchKind: 'cumulative',
  });
  expect(
    readPatchApplyState({ ...base, applied: false, appliedPatchKind: 'incremental', pendingOp: 'applying' }),
  ).toEqual({
    kind: 'pending-applying',
    patchKind: 'incremental',
  });
  expect(
    readPatchApplyState({ ...base, applied: true, appliedPatchKind: 'incremental', pendingOp: 'undoing' }),
  ).toEqual({
    kind: 'pending-undoing',
    patchKind: 'incremental',
  });
  expect(resolvePatchFileForKind(base, 'cumulative')).toBe('/cum.diff');
  expect(resolvePatchFileForKind(base, 'incremental')).toBe('/inc.diff');
});

test('SkippedPath discriminated union formats all variants exhaustively', () => {
  const samples: SkippedPath[] = [
    { path: '/a', reason: 'foreign-files', files: ['SKILL.md'], message: 'conflict' },
    { path: '/b', reason: 'unavailable' },
    { path: '/c', reason: 'failed', message: 'boom' },
  ];
  expect(samples.map(formatSkippedPath)).toEqual([
    '/a: foreign-files (SKILL.md)',
    '/b: unavailable',
    '/c: failed (boom)',
  ]);
});
