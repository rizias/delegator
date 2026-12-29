import { expect, test } from 'vitest';
import { ConfigError } from '../src/config.ts';
import { validateCleanOptions, type CleanFlagOptions } from '../src/worktree-gc.ts';

test.each<readonly [string, string | undefined, CleanFlagOptions]>([
  ['no target or flag', undefined, {}],
  ['--chain without id', undefined, { chain: true }],
  ['--chain with --all', 'dlg_1', { chain: true, all: true }],
  ['--chain with --worktrees', 'dlg_1', { chain: true, worktrees: true }],
  ['--dry-run without --worktrees', undefined, { dryRun: true }],
  ['--all-projects without --worktrees', undefined, { allProjects: true }],
  ['--all with --dry-run', undefined, { all: true, dryRun: true }],
  ['id with --worktrees', 'dlg_1', { worktrees: true }],
  ['--all with --worktrees', undefined, { all: true, worktrees: true }],
])('validateCleanOptions rejects %s', (_label, id, opts) => {
  expect(() => validateCleanOptions(id, opts)).toThrow(ConfigError);
});

test.each<readonly [string, string | undefined, CleanFlagOptions]>([
  ['single run id', 'dlg_1', {}],
  ['single chain', 'dlg_1', { chain: true }],
  ['all done runs', undefined, { all: true }],
  ['worktrees current project', undefined, { worktrees: true }],
  ['worktrees all projects dry-run', undefined, { worktrees: true, allProjects: true, dryRun: true }],
])('validateCleanOptions accepts %s', (_label, id, opts) => {
  expect(() => validateCleanOptions(id, opts)).not.toThrow();
});
