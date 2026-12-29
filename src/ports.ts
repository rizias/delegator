import fs from 'node:fs';

export interface ProcessPort {
  readonly platform: NodeJS.Platform;
  kill(pid: number, signal?: NodeJS.Signals | number): unknown;
  spawnSync(
    command: string,
    args?: readonly string[],
    options?: {
      encoding?: BufferEncoding | 'buffer' | null;
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      windowsHide?: boolean;
      windowsVerbatimArguments?: boolean;
      shell?: string | boolean;
      timeout?: number;
      maxBuffer?: number;
      stdio?: 'ignore' | 'inherit' | 'pipe' | Array<'ignore' | 'inherit' | 'pipe' | number>;
    },
  ): { status: number | null; stdout: string | Buffer | null; stderr?: string | Buffer | null; error?: Error };
  readFileSync(file: string, encoding: BufferEncoding): string;
}

export interface TimerHandle {
  unref?(): void;
}

export interface ClockPort {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
  setInterval(fn: () => void, ms: number): TimerHandle;
  clearInterval(handle: TimerHandle): void;
  sleepSync(ms: number): void;
}

export interface FsPort {
  mkdtempSync: typeof fs.mkdtempSync;
  cpSync: typeof fs.cpSync;
  readlinkSync: typeof fs.readlinkSync;
  symlinkSync: typeof fs.symlinkSync;
  copyFile: typeof fs.promises.copyFile;
  mkdir: typeof fs.promises.mkdir;
  readdir: typeof fs.promises.readdir;
  lstat: typeof fs.promises.lstat;
  symlink: typeof fs.promises.symlink;
  writeFile: typeof fs.promises.writeFile;
  openSync: typeof fs.openSync;
  closeSync: typeof fs.closeSync;
  chmodSync: typeof fs.chmodSync;
  linkSync: typeof fs.linkSync;
  appendFileSync: typeof fs.appendFileSync;
  copyFileSync: typeof fs.copyFileSync;
  lstatSync: typeof fs.lstatSync;
  renameSync: typeof fs.renameSync;
  rmdirSync: typeof fs.rmdirSync;
  statSync: typeof fs.statSync;
  writeFileSync: typeof fs.writeFileSync;
  readFileSync: typeof fs.readFileSync;
  rmSync: typeof fs.rmSync;
  mkdirSync: typeof fs.mkdirSync;
  existsSync: typeof fs.existsSync;
  readdirSync: typeof fs.readdirSync;
  unlinkSync: typeof fs.unlinkSync;
}

export interface SpawnSpec {
  session?: { id: string; source: 'preassigned' | 'parsed'; configDir?: string };
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  stdinData?: string;
  preserveEnv?: string[];
  clearEnv?: string[];
}

export interface SpawnedProc {
  pid: number;
  wait(): Promise<{ exitCode: number | null; signal: string | null }>;
  killed: boolean;
}

export type DepsProvisionResult =
  | { readonly kind: 'skipped' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'copied'; readonly fileCount: number; readonly externalLinks: string[] };

export type CmdStatus = 'passed' | 'failed' | 'skipped';

export interface CmdResult {
  status: CmdStatus;
  exitCode?: number;
  outputTail?: string;
  outputFile?: string;
  durationMs?: number;
}

export interface VerificationResult {
  build: CmdResult;
  test: CmdResult;
  lint: CmdResult;
}

export type RepoClassification = 'git' | 'unborn' | 'bare' | 'linked' | 'none' | 'error';
interface Checkout {
  dir: string;
  baseCommit: string;
}
interface ExtractedPatch {
  patch: string;
  diffStat: string;
  filesTouched: string[];
}
export interface WorkspacePort {
  assertGitRepo(cwd: string): void;
  currentCommit(cwd: string): string;
  classifyRepo(cwd: string): RepoClassification;
  initProject(cwd: string): { excluded: boolean };
  createWorktree(repo: string, runId: string): Checkout;
  createDirtySnapshot(repo: string, runId: string, opts?: { includeUntracked?: boolean }): Checkout;
  createWorkspace(srcDir: string, runId: string, sensitivePaths?: string[]): Checkout;
  provisionDeps(opts: {
    repo: string;
    worktree: string;
    mode: 'copy' | 'none';
    copyConcurrency: number;
    baseDir?: string;
  }): Promise<DepsProvisionResult>;
  diffHash(wt: string, baseCommit?: string): string;
  workspaceDiffHash(pristine: string, wt: string): string;
  captureTree(wt: string): string;
  extractPatch(wt: string, baseCommit?: string): ExtractedPatch;
  extractWorkspacePatch(pristine: string, wt: string): ExtractedPatch;
  applyPatch(repo: string, patchFile: string): void;
  applyWorkspacePatch(dir: string, patchFile: string): void;
  reverseApplyPatch(repo: string, patchFile: string): void;
  reverseApplyWorkspacePatch(dir: string, patchFile: string): void;
  removeWorktree(repo: string, dir: string): void;
  removeDirtySnapshot(repo: string, dir: string): void;
  removeWorkspace(dir: string, workspace?: string): void;
  removeReclaimingTrash(trashDir: string, repo?: string): boolean;
  pruneWorktreeAdmin(repo: string): void;
}

type BinaryResolver = (name: string, opts?: { env?: NodeJS.ProcessEnv; bypassCache?: boolean }) => string | null;

export interface OpencodeOptions {
  probe?: BinaryResolver;
  readVersion?: (command: string) => number;
  spawnSync?: ProcessPort['spawnSync'];
  platform?: NodeJS.Platform;
}
export interface SpawnPort {
  resolveBinary: BinaryResolver;
  spawnStreaming(
    spec: SpawnSpec,
    onLine: (line: string, stream: 'stdout' | 'stderr') => void,
    opts?: { exitDrainMs?: number; clock?: Pick<ClockPort, 'setTimeout'> },
  ): SpawnedProc;
  killTree(
    pid: number,
    opts?: { graceMs?: number; pollMs?: number; clock?: ClockPort; proc?: ProcessPort },
  ): Promise<{ terminated: boolean }>;
  startGuardian(ownerPid: number, workerPid: number, runDir: string, opts?: { pollMs?: number }): number | undefined;
  checkOpenCodeSession(
    spec: SpawnSpec,
    sessionId: string,
    opts?: OpencodeOptions,
  ): { errType: 'continue-session-not-found' | 'internal'; reason: string } | null;
}

type VerificationCommand = string | { command: string; win?: string; posix?: string };
interface VerificationOptions {
  build?: VerificationCommand;
  test?: VerificationCommand;
  lint?: VerificationCommand;
  timeoutMs?: number;
  shell?: string;
}

export interface LoggedCommandExit {
  status: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: Error;
}

export interface LoggedCommandHandle {
  readonly pid?: number;
  readonly exited: Promise<LoggedCommandExit>;
  forceKill(): void;
}

export interface VerifyPorts {
  readonly clock: Pick<ClockPort, 'now' | 'setTimeout' | 'clearTimeout'>;
  readonly platform: NodeJS.Platform;
  spawnLogged(file: string, args: readonly string[], cwd: string, logFile: string): LoggedCommandHandle;
  killTree(pid: number): Promise<{ terminated: boolean }>;
  readLogTail(filePath: string, maxChars: number): string;
}

export interface VerifierPort {
  runVerification(spec: VerificationOptions | undefined, wt: string, logDir: string): Promise<VerificationResult>;
}
export interface NotifierPort {
  notify(opts: { pkg: { name: string; version: string }; updateCheckInterval: number }): void;
}
export interface SignalPort {
  on(signal: NodeJS.Signals, handler: (signal: NodeJS.Signals) => void): void;
  off(signal: NodeJS.Signals, handler: (signal: NodeJS.Signals) => void): void;
}

export interface RuntimePorts {
  readonly clock: ClockPort;
  readonly fs: FsPort;
  readonly proc: ProcessPort;
  readonly workspace: WorkspacePort;
  readonly spawn: SpawnPort;
  readonly verifier: VerifierPort;
  readonly signals: SignalPort;
  readonly notifier: NotifierPort;
  readonly env?: NodeJS.ProcessEnv;
  readonly configHome?: string;
  readonly projectKey?: string;
  readonly pid?: number;
  readonly fetchImpl?: typeof fetch;
  readonly warn?: (message: string) => void;
  readonly readRuntimeVersion?: (command: string) => number;
  readonly turnDoneGraceMs: number;
  readonly eventCooldownMs: number;
  readonly exitDrainMs: number;
  readonly killTreeGraceMs: number;
}

export type DiscoveryPorts = Partial<
  Pick<RuntimePorts, 'fs' | 'clock' | 'fetchImpl' | 'warn' | 'configHome' | 'proc' | 'env'>
> & {
  spawn?: Pick<SpawnPort, 'resolveBinary'>;
  resolveBinary?: SpawnPort['resolveBinary'];
};

export const DEFAULT_EXIT_DRAIN_MS = 3000;
export function killTreeGraceMs(platform: NodeJS.Platform): number {
  return platform === 'win32' ? 3000 : 5000;
}
export const DEFAULT_KILL_TREE_GRACE_MS = killTreeGraceMs(process.platform);
export const DEFAULT_TURN_DONE_GRACE_MS = 15_000;
export const DEFAULT_EVENT_COOLDOWN_MS = 1_500;

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export const defaultClock: ClockPort = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as NodeJS.Timeout),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as NodeJS.Timeout),
  sleepSync: (ms) => {
    if (ms > 0) Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
  },
};

export const defaultFs: FsPort = {
  mkdtempSync: fs.mkdtempSync.bind(fs),
  cpSync: fs.cpSync.bind(fs),
  readlinkSync: fs.readlinkSync.bind(fs),
  symlinkSync: fs.symlinkSync.bind(fs),
  copyFile: fs.promises.copyFile.bind(fs.promises),
  mkdir: fs.promises.mkdir.bind(fs.promises),
  readdir: fs.promises.readdir.bind(fs.promises),
  lstat: fs.promises.lstat.bind(fs.promises),
  symlink: fs.promises.symlink.bind(fs.promises),
  writeFile: fs.promises.writeFile.bind(fs.promises),
  openSync: fs.openSync.bind(fs),
  closeSync: fs.closeSync.bind(fs),
  chmodSync: fs.chmodSync.bind(fs),
  linkSync: fs.linkSync.bind(fs),
  appendFileSync: fs.appendFileSync.bind(fs),
  copyFileSync: fs.copyFileSync.bind(fs),
  lstatSync: fs.lstatSync.bind(fs),
  renameSync: fs.renameSync.bind(fs),
  rmdirSync: fs.rmdirSync.bind(fs),
  statSync: fs.statSync.bind(fs),
  writeFileSync: fs.writeFileSync.bind(fs),
  readFileSync: fs.readFileSync.bind(fs),
  rmSync: fs.rmSync.bind(fs),
  mkdirSync: fs.mkdirSync.bind(fs),
  existsSync: fs.existsSync.bind(fs),
  readdirSync: fs.readdirSync.bind(fs),
  unlinkSync: fs.unlinkSync.bind(fs),
};

export function isFsErrorCode(err: unknown, ...codes: string[]): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && codes.includes(code);
}
