import {
  defaultClock,
  defaultFs,
  DEFAULT_TURN_DONE_GRACE_MS,
  DEFAULT_EVENT_COOLDOWN_MS,
  DEFAULT_EXIT_DRAIN_MS,
  DEFAULT_KILL_TREE_GRACE_MS,
  type RuntimePorts,
  type SignalPort,
  type SpawnPort,
  type VerifierPort,
  type VerifyPorts,
  type WorkspacePort,
  type NotifierPort,
} from './ports.js';
import * as worktree from './worktree.js';
import { provisionNodeModules } from './deps.js';
import { initProject } from './scaffold.js';
import { defaultProcessPort, resolveBinary, spawnStreaming, spawnLoggedCommand, killTree } from './proc.js';
import { startGuardian } from './guardian.js';
import { checkOpenCodeSession } from './runtimes/factory.js';
import { createVerifier, readFileTail } from './verify.js';

export const defaultWorkspace: WorkspacePort = {
  assertGitRepo: worktree.assertGitRepo,
  currentCommit: worktree.currentCommit,
  classifyRepo: worktree.classifyRepo,
  initProject,
  createWorktree: worktree.createWorktree,
  createDirtySnapshot: worktree.createDirtySnapshot,
  createWorkspace: worktree.createWorkspace,
  provisionDeps: provisionNodeModules,
  diffHash: worktree.diffHash,
  workspaceDiffHash: worktree.workspaceDiffHash,
  captureTree: worktree.captureTree,
  extractPatch: worktree.extractPatch,
  extractWorkspacePatch: worktree.extractWorkspacePatch,
  applyPatch: worktree.applyPatch,
  applyWorkspacePatch: worktree.applyWorkspacePatch,
  reverseApplyPatch: worktree.reverseApplyPatch,
  reverseApplyWorkspacePatch: worktree.reverseApplyWorkspacePatch,
  removeWorktree: worktree.removeWorktree,
  removeDirtySnapshot: (_repo, dir) => worktree.removeDirtySnapshot(dir),
  removeWorkspace: worktree.removeWorkspace,
  removeReclaimingTrash: worktree.removeReclaimingTrash,
  pruneWorktreeAdmin: worktree.pruneWorktreeAdmin,
};

export const defaultSpawn: SpawnPort = { resolveBinary, spawnStreaming, killTree, startGuardian, checkOpenCodeSession };
export const defaultVerifyPorts: VerifyPorts = {
  clock: defaultClock,
  platform: process.platform,
  spawnLogged: spawnLoggedCommand,
  killTree,
  readLogTail: readFileTail,
};
export const defaultVerifier: VerifierPort = createVerifier(defaultVerifyPorts);
export const defaultSignals: SignalPort = {
  on: (signal, handler) => process.on(signal, handler),
  off: (signal, handler) => process.off(signal, handler),
};
export const defaultNotifier: NotifierPort = {
  async notify(opts) {
    const { default: updateNotifier } = await import('update-notifier');
    updateNotifier(opts).notify();
  },
};

export const defaultRuntimePorts: Readonly<RuntimePorts> = Object.freeze({
  clock: defaultClock,
  fs: defaultFs,
  proc: defaultProcessPort,
  workspace: defaultWorkspace,
  spawn: defaultSpawn,
  verifier: defaultVerifier,
  signals: defaultSignals,
  notifier: defaultNotifier,
  turnDoneGraceMs: DEFAULT_TURN_DONE_GRACE_MS,
  eventCooldownMs: DEFAULT_EVENT_COOLDOWN_MS,
  exitDrainMs: DEFAULT_EXIT_DRAIN_MS,
  killTreeGraceMs: DEFAULT_KILL_TREE_GRACE_MS,
});

export function createRuntimePorts(overrides: Partial<RuntimePorts> = {}): RuntimePorts {
  return { ...defaultRuntimePorts, ...overrides };
}

export function getRuntimePorts(): RuntimePorts {
  return defaultRuntimePorts;
}
