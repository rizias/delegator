import { createHash } from 'node:crypto';
import path from 'node:path';
import { vi, type Mock } from 'vitest';
import { runCli, type CliDependencies } from '../../src/cli.ts';
import { createRuntimePorts, defaultSpawn, defaultWorkspace } from '../../src/default-ports.ts';
import {
  DEFAULT_EXIT_DRAIN_MS,
  defaultClock,
  defaultFs,
  type ClockPort,
  type RepoClassification,
  type RuntimePorts,
  type SpawnedProc,
  type SpawnPort,
  type SpawnSpec,
  type TimerHandle,
  type VerificationResult,
  type VerifierPort,
  type WorkspacePort,
} from '../../src/ports.ts';
import { workspaceFilter } from '../../src/workspace-filter.ts';
import { memoryFiles } from './memory-files.ts';
import { makeTempDir } from './temp.ts';

export function createFailClosedPorts(overrides: Partial<RuntimePorts> = {}) {
  const unexpectedCalls: string[] = [];
  const deny = (method: string) => (): never => {
    unexpectedCalls.push(method);
    throw new Error('unexpected port call: ' + method);
  };
  function denyMethods<T extends object>(port: string, methods: T): T {
    return Object.fromEntries(Object.keys(methods).map((name) => [name, deny(port + '.' + name)])) as T;
  }
  const ports = createRuntimePorts({
    workspace: denyMethods('workspace', defaultWorkspace),
    spawn: denyMethods('spawn', defaultSpawn),
    verifier: { runVerification: deny('verifier.runVerification') },
    notifier: { notify: deny('notifier.notify') },
    signals: { on: deny('signals.on'), off: deny('signals.off') },
    fetchImpl: deny('fetchImpl'),
    readRuntimeVersion: deny('readRuntimeVersion'),
    proc: {
      platform: process.platform,
      kill: deny('proc.kill'),
      readFileSync: deny('proc.readFileSync'),
      spawnSync: deny('proc.spawnSync'),
    },
    ...overrides,
  });
  return { ...ports, unexpectedCalls };
}

type Tree = Map<string, string>;
type Change = { name: string; before?: string; after?: string };
type WorkspaceOptions = {
  repos?: Record<string, Record<string, string>>;
  realDirs?: boolean;
  runRoot?: (repo: string, id: string) => string;
  classify?: RepoClassification;
};

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function fileLines(text: string | undefined, prefix: string): string[] {
  if (!text) return [];
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  return lines.map((line) => prefix + line);
}

function formatChange({ name, before, after }: Change): string {
  const lines = ['diff --git a/' + name + ' b/' + name];
  if (before === undefined) lines.push('new file mode 100644');
  if (after === undefined) lines.push('deleted file mode 100644');
  const removed = fileLines(before, '-');
  const added = fileLines(after, '+');
  if (removed.length || added.length) {
    lines.push(before === undefined ? '--- /dev/null' : '--- a/' + name);
    lines.push(after === undefined ? '+++ /dev/null' : '+++ b/' + name);
    const range = (size: number) => (size === 0 ? '0,0' : '1,' + size);
    lines.push('@@ -' + range(removed.length) + ' +' + range(added.length) + ' @@', ...removed);
    if (before && !before.endsWith('\n')) lines.push('\\ No newline at end of file');
    lines.push(...added);
    if (after && !after.endsWith('\n')) lines.push('\\ No newline at end of file');
  }
  return lines.join('\n') + '\n';
}

function checkedPath(dir: string, name: string): string {
  const file = path.resolve(dir, name);
  const rel = path.relative(dir, file);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error('invalid fake workspace path: ' + name);
  }
  return file;
}

function readDirectory(dir: string): Tree {
  const tree: Tree = new Map();
  const excludeDeps = defaultFs.existsSync(path.resolve(dir, '..', 'deps-copied'));
  function visit(base: string) {
    for (const entry of defaultFs.readdirSync(base, { withFileTypes: true })) {
      if (excludeDeps && base === dir && entry.name === 'node_modules') continue;
      const file = path.join(base, entry.name);
      if (entry.isDirectory()) visit(file);
      if (entry.isFile())
        tree.set(path.relative(dir, file).split(path.sep).join('/'), defaultFs.readFileSync(file, 'utf8'));
    }
  }
  visit(dir);
  return tree;
}

function createTrees(realDirs: boolean) {
  const files = new Map<string, Tree>();
  const materialized = new Set<string>();
  const snapshots = new Map<string, Tree>();
  function read(dir: string): Tree {
    if (materialized.has(dir)) return readDirectory(dir);
    const tree = files.get(dir);
    if (!tree) throw new Error('unknown fake directory: ' + dir);
    return new Map(tree);
  }
  function change(dir: string, name: string, content: string | undefined) {
    const tree = files.get(dir);
    if (!tree) throw new Error('unknown fake directory: ' + dir);
    const file = checkedPath(dir, name);
    if (content === undefined) tree.delete(name);
    else tree.set(name, content);
    if (!materialized.has(dir)) return;
    if (content === undefined) defaultFs.rmSync(file, { force: true });
    else {
      defaultFs.mkdirSync(path.dirname(file), { recursive: true });
      defaultFs.writeFileSync(file, content);
    }
  }
  function copy(dir: string, tree: Tree) {
    files.set(dir, new Map(tree));
    if (!realDirs) return;
    defaultFs.mkdirSync(dir, { recursive: true });
    materialized.add(dir);
    for (const [file, text] of tree) change(dir, file, text);
  }
  function reset(dir: string, tree: Tree) {
    for (const name of read(dir).keys()) {
      if (!tree.has(name)) change(dir, name, undefined);
    }
    for (const [name, text] of tree) change(dir, name, text);
  }
  function save(tree: Tree) {
    const id = createHash('sha1')
      .update(JSON.stringify([...tree].sort(([a], [b]) => a.localeCompare(b))))
      .digest('hex');
    snapshots.set(id, new Map(tree));
    return id;
  }
  function snapshot(id: string) {
    const tree = snapshots.get(id);
    if (!tree) throw new Error('unknown fake commit: ' + id);
    return new Map(tree);
  }
  function remove(dir: string) {
    if (materialized.delete(dir)) defaultFs.rmSync(dir, { recursive: true, force: true });
    files.delete(dir);
  }
  return { files, read, change, copy, reset, save, snapshot, remove };
}

function fakePatches(trees: ReturnType<typeof createTrees>) {
  const changes = new Map<string, Change[]>();
  const patchFiles = new Map<string, string>();
  const conflicts = new Set<string>();
  function extract(before: Tree, after: Tree) {
    const filesTouched = [...new Set([...before.keys(), ...after.keys()])]
      .filter((name) => before.get(name) !== after.get(name))
      .sort();
    const delta = filesTouched.map((name) => ({ name, before: before.get(name), after: after.get(name) }));
    const patch = delta.map(formatChange).join('');
    changes.set(patch, delta);
    const diffStat = patch ? filesTouched.length + ' file(s) changed' : '';
    return { patch, filesTouched, diffStat };
  }
  function apply(dir: string, file: string, reverse = false) {
    const text = patchFiles.get(file) ?? (changes.has(file) ? file : defaultFs.readFileSync(file, 'utf8'));
    const delta = changes.get(text);
    if (!delta) throw new Error('unknown fake patch: ' + file);
    const tree = trees.read(dir);
    for (const { name, before, after } of delta) {
      if (conflicts.has(name) || conflicts.has(file) || tree.get(name) !== (reverse ? after : before)) {
        throw new Error('patch conflict: ' + name);
      }
    }
    for (const { name, before, after } of delta) trees.change(dir, name, reverse ? before : after);
  }
  return { extract, apply, conflicts, patchFiles };
}

function filteredTree(dir: string, tree: Tree, sensitive?: string[]): Tree {
  const files = Object.fromEntries([...tree].map(([name, text]) => [checkedPath(dir, name), text]));
  const dirs = [...tree.keys()].flatMap((name) =>
    name
      .split('/')
      .slice(0, -1)
      .map((_, i) => path.resolve(dir, ...name.split('/').slice(0, i + 1))),
  );
  const keep = workspaceFilter(dir, sensitive, memoryFiles(files, dirs).fs);
  return new Map([...tree].filter(([name]) => keep(checkedPath(dir, name))));
}

export function createFakeWorkspace(options: WorkspaceOptions = {}) {
  const trees = createTrees(options.realDirs ?? false);
  const patches = fakePatches(trees);
  const heads = new Map<string, string>();
  const branches = new Map<string, Map<string, string>>();
  const active = new Map<string, string>();
  const staged = new Map<string, Map<string, string | undefined>>();
  const checkouts = new Map<string, RepoClassification>();
  const symlinks = new Set<string>();
  const provisioned = new Set<string>();
  const cleanup: string[] = [];
  function sourceFiles(dir: string) {
    const files = trees.read(dir);
    if (provisioned.has(dir)) {
      for (const name of files.keys()) if (name.startsWith('node_modules/')) files.delete(name);
    }
    return files;
  }
  function seed(dir: string, initial: Record<string, string> = {}) {
    const tree = new Map(Object.entries(initial));
    const head = trees.save(tree);
    trees.files.set(dir, tree);
    heads.set(dir, head);
    branches.set(dir, new Map([['main', head]]));
    active.set(dir, 'main');
  }
  for (const [dir, files] of Object.entries(options.repos ?? {})) seed(dir, files);
  function ensure(dir: string) {
    if (!trees.files.has(dir)) seed(dir);
    return heads.get(dir)!;
  }
  function classifyRepo(dir: string): RepoClassification {
    return checkouts.get(dir) ?? options.classify ?? (options.repos && !trees.files.has(dir) ? 'none' : 'git');
  }
  function assertGitRepo(dir: string) {
    const kind = classifyRepo(dir);
    if (!['git', 'linked', 'unborn'].includes(kind)) throw new Error('not a git repository: ' + dir);
  }
  function currentCommit(dir: string) {
    assertGitRepo(dir);
    if (classifyRepo(dir) === 'unborn') throw new Error('no HEAD commit');
    return ensure(dir);
  }
  function stage(dir: string, ...names: string[]) {
    const tree = trees.read(dir);
    const index = staged.get(dir) ?? new Map<string, string | undefined>();
    for (const name of names) index.set(name, tree.get(name));
    staged.set(dir, index);
  }
  function commit(dir: string) {
    const base = trees.snapshot(ensure(dir));
    const index = staged.get(dir);
    for (const [name, text] of index ?? []) {
      if (text === undefined) base.delete(name);
      else base.set(name, text);
    }
    const id = trees.save(index ? base : sourceFiles(dir));
    heads.set(dir, id);
    branches.get(dir)?.set(active.get(dir)!, id);
    if (classifyRepo(dir) === 'unborn') checkouts.set(dir, 'git');
    staged.delete(dir);
    return id;
  }
  function checkoutBranch(dir: string, branch: string) {
    const current = ensure(dir);
    const refs = branches.get(dir) ?? new Map<string, string>();
    branches.set(dir, refs);
    const id = refs.get(branch) ?? current;
    refs.set(branch, id);
    active.set(dir, branch);
    heads.set(dir, id);
    trees.reset(dir, trees.snapshot(id));
    staged.delete(dir);
  }
  function allocate(repo: string, id: string, tree: Tree, baseCommit: string) {
    const root =
      options.runRoot?.(repo, id) ??
      (options.realDirs ? makeTempDir('dlg-fake-wt-') : path.join(repo, '.delegator', id));
    const workspace = baseCommit === 'no-git';
    const dir = path.join(root, workspace ? 'workspace' : 'worktree');
    if (workspace) trees.copy(path.join(root, 'pristine'), tree);
    trees.copy(dir, tree);
    heads.set(dir, trees.save(tree));
    checkouts.set(dir, workspace || baseCommit === 'dirty' ? 'none' : 'linked');
    return { dir, baseCommit };
  }
  function extractPatch(dir: string, base = ensure(dir)) {
    return patches.extract(trees.snapshot(base), sourceFiles(dir));
  }
  function extractWorkspacePatch(pristine: string, dir: string) {
    return patches.extract(trees.read(pristine), trees.read(dir));
  }
  const provisionDeps = vi.fn<WorkspacePort['provisionDeps']>(async ({ repo, worktree, mode }) => {
    if (mode === 'none') return { kind: 'skipped' };
    const deps = [...trees.read(repo)].filter(([name]) => name.startsWith('node_modules/'));
    if (!deps.length) return { kind: 'absent' };
    const base = trees.snapshot(ensure(worktree));
    for (const [name, text] of deps) trees.change(worktree, name, text);
    if (!deps.some(([name]) => base.has(name))) provisioned.add(worktree);
    return { kind: 'copied', fileCount: deps.length, externalLinks: [] };
  });
  function captureTree(dir: string) {
    return trees.save(sourceFiles(dir));
  }
  function remove(dir: string) {
    cleanup.push(dir);
    heads.delete(dir);
    branches.delete(dir);
    active.delete(dir);
    provisioned.delete(dir);
    staged.delete(dir);
    checkouts.delete(dir);
    trees.remove(dir);
  }
  const workspace = {
    classifyRepo: vi.fn(classifyRepo),
    assertGitRepo,
    currentCommit,
    initProject: vi.fn<WorkspacePort['initProject']>(() => ({ excluded: true })),
    createWorktree(repo, id) {
      const head = currentCommit(repo);
      return allocate(repo, id, trees.snapshot(head), head);
    },
    createDirtySnapshot(repo, id, opts) {
      assertGitRepo(repo);
      const base = trees.snapshot(ensure(repo));
      const tree = trees.read(repo);
      const untracked = opts?.includeUntracked ? filteredTree(repo, tree, []) : new Map();
      for (const name of tree.keys()) {
        const tracked = base.has(name) || staged.get(repo)?.has(name);
        if (symlinks.has(checkedPath(repo, name)) || (!tracked && !untracked.has(name))) tree.delete(name);
      }
      return allocate(repo, id, tree, 'dirty');
    },
    createWorkspace(repo, id, sensitive) {
      ensure(repo);
      return allocate(repo, id, filteredTree(repo, trees.read(repo), sensitive), 'no-git');
    },
    provisionDeps,
    captureTree,
    extractPatch,
    extractWorkspacePatch,
    diffHash: (dir, base) => digest(extractPatch(dir, base).patch),
    workspaceDiffHash: (pristine, dir) => digest(extractWorkspacePatch(pristine, dir).patch),
    applyPatch: vi.fn<WorkspacePort['applyPatch']>((dir, file) => patches.apply(dir, file)),
    applyWorkspacePatch: vi.fn<WorkspacePort['applyWorkspacePatch']>((dir, file) => patches.apply(dir, file)),
    reverseApplyPatch: vi.fn<WorkspacePort['reverseApplyPatch']>((dir, file) => patches.apply(dir, file, true)),
    reverseApplyWorkspacePatch: vi.fn<WorkspacePort['reverseApplyWorkspacePatch']>((dir, file) =>
      patches.apply(dir, file, true),
    ),
    removeWorktree: (_repo, dir) => remove(dir),
    removeDirtySnapshot: (_repo, dir) => remove(dir),
    removeWorkspace(pristine, dir) {
      remove(pristine);
      if (dir) remove(dir);
    },
    removeReclaimingTrash(dir) {
      remove(dir);
      return true;
    },
    pruneWorktreeAdmin: vi.fn<WorkspacePort['pruneWorktreeAdmin']>(),
  } satisfies WorkspacePort;
  return {
    ...workspace,
    stage,
    staged,
    commit,
    checkoutBranch,
    cleanup,
    conflicts: patches.conflicts,
    patchFiles: patches.patchFiles,
    files: trees.read,
    hasDirectory: (dir: string) => trees.files.has(dir),
    symlink(dir: string, name: string, target: string) {
      trees.change(dir, name, target);
      symlinks.add(checkedPath(dir, name));
    },
    writeFile: (dir: string, file: string, text: string) => trees.change(dir, file, text),
    deleteFile: (dir: string, file: string) => trees.change(dir, file, undefined),
  };
}

export type SpawnEvent = { afterMs?: number } & (
  | { type: 'stdout' | 'stderr'; line: string }
  | { type: 'close' | 'exit'; exitCode?: number | null; signal?: string | null }
  | { type: 'error'; error: Error }
);
type SpawnHandlers = Partial<Pick<SpawnPort, 'killTree' | 'startGuardian' | 'checkOpenCodeSession'>> & {
  clock?: ClockPort;
  binaries?: Record<string, string | null> | ((name: string) => boolean);
  spawnStreaming?: (spec: SpawnSpec, pid: number) => readonly SpawnEvent[];
};

function scriptedProcess(
  pid: number,
  events: readonly SpawnEvent[],
  onLine: Parameters<SpawnPort['spawnStreaming']>[1],
  clock: ClockPort,
  drainMs: number,
  onSettled: () => void,
) {
  type Result = Awaited<ReturnType<SpawnedProc['wait']>>;
  let resolve!: (result: Result) => void;
  let reject!: (error: Error) => void;
  const wait = new Promise<Result>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  let settled = false;
  let killed = false;
  let drain: TimerHandle | undefined;
  let pending: TimerHandle | undefined;
  let exit: Result | undefined;
  function settle(result: Result | Error) {
    if (settled) return;
    settled = true;
    if (pending) clock.clearTimeout(pending);
    if (drain) clock.clearTimeout(drain);
    onSettled();
    if (result instanceof Error) {
      killed = true;
      reject(result);
    } else resolve(result);
  }
  function emit(event: SpawnEvent) {
    if (event.type === 'error') return settle(event.error);
    if ('line' in event) return onLine(event.line, event.type);
    const signal = event.signal ?? exit?.signal ?? null;
    const exitCode = event.exitCode === undefined ? (exit?.exitCode ?? (signal ? null : 0)) : event.exitCode;
    if (event.type === 'close') return settle({ exitCode, signal });
    if (exit) return;
    exit = { exitCode, signal };
    drain = clock.setTimeout(() => settle({ exitCode, signal }), drainMs);
    drain.unref?.();
  }
  function play(index: number) {
    if (settled) return;
    const event = events[index];
    if (!event) {
      if (!exit) settle({ exitCode: 0, signal: null });
      return;
    }
    const fire = () => {
      if (settled) return;
      try {
        emit(event);
        play(index + 1);
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)));
      }
    };
    if (event.afterMs) pending = clock.setTimeout(fire, event.afterMs);
    else queueMicrotask(fire);
  }
  play(0);
  return {
    pid,
    wait: () => wait,
    get killed() {
      return killed;
    },
    terminate() {
      killed = true;
      settle({ exitCode: null, signal: 'SIGTERM' });
    },
  };
}

export function createFakeSpawn(handlers: SpawnHandlers = {}) {
  const { binaries, clock = defaultClock } = handlers;
  const stdin: Array<string | undefined> = [];
  const active = new Map<number, ReturnType<typeof scriptedProcess>>();
  let nextPid = 1000;
  const resolveBinary = vi.fn<SpawnPort['resolveBinary']>((name) => {
    if (typeof binaries === 'function') return binaries(name) ? name : null;
    if (!binaries) return name;
    return Object.hasOwn(binaries, name) ? (binaries[name] ?? null) : null;
  });
  const spawnStreaming = vi.fn<SpawnPort['spawnStreaming']>((spec, onLine, opts) => {
    const pid = nextPid++;
    stdin.push(spec.stdinData);
    const events = handlers.spawnStreaming?.(spec, pid) ?? [];
    const drain = opts?.exitDrainMs ?? DEFAULT_EXIT_DRAIN_MS;
    const proc = scriptedProcess(pid, events, onLine, clock, drain, () => active.delete(pid));
    active.set(pid, proc);
    return proc;
  });
  const killTree = vi.fn<SpawnPort['killTree']>(async (pid, opts) => {
    const result = await (handlers.killTree?.(pid, opts) ?? { terminated: true });
    if (result.terminated) active.get(pid)?.terminate();
    return result;
  });
  const startGuardian = vi.fn<SpawnPort['startGuardian']>(handlers.startGuardian ?? (() => nextPid++));
  const checkOpenCodeSession = vi.fn<SpawnPort['checkOpenCodeSession']>(handlers.checkOpenCodeSession ?? (() => null));
  return { resolveBinary, spawnStreaming, killTree, startGuardian, checkOpenCodeSession, stdin, active };
}

export function createFakeVerifier(
  results: VerificationResult = {
    build: { status: 'passed' },
    test: { status: 'passed' },
    lint: { status: 'passed' },
  },
): { runVerification: Mock<VerifierPort['runVerification']> } {
  const runVerification = vi.fn<VerifierPort['runVerification']>(() => Promise.resolve(structuredClone(results)));
  return { runVerification };
}

export async function captureCli(argv: readonly string[], deps: CliDependencies = {}) {
  let stdout = '';
  let stderr = '';
  const env = deps.env ?? { CI: '1' };
  const ports = deps.ports ?? createFailClosedPorts({ configHome: env.DELEGATOR_HOME ?? makeTempDir('dlg-cli-') });
  const exitCode = await runCli(argv, {
    ...deps,
    ports,
    env,
    isTTY: deps.isTTY ?? false,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { exitCode, stdout, stderr };
}
