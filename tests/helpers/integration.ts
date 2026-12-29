import path from 'node:path';
import { vi } from 'vitest';
import { projectKey } from '../../src/paths.ts';
import { defaultFs, type FsPort, type RepoClassification, type SpawnSpec } from '../../src/ports.ts';
import type { WorkerRuntimeAdapter } from '../../src/types.ts';
import {
  createFailClosedPorts,
  createFakeSpawn,
  createFakeVerifier,
  createFakeWorkspace,
  type SpawnEvent,
} from './in-memory-ports.ts';
import { createFakeClock, createFsError } from './ports.ts';
import { memoryFiles } from './memory-files.ts';
import { makeTempDir } from './temp.ts';

type Workspace = ReturnType<typeof createFakeWorkspace>;
export type Worker = (spec: SpawnSpec, workspace: Workspace, attempt: number) => readonly SpawnEvent[];

export type ResponsePlan = { stdout?: string; stderr?: string; exitCode?: number; files?: Record<string, string> };

export function scriptedWorkers(plans: Record<string, ResponsePlan>): Worker {
  return ({ command, cwd }, workspace) => {
    const plan = plans[command];
    if (!plan) throw new Error('unexpected command ' + command);
    for (const [name, text] of Object.entries(plan.files ?? {})) workspace.writeFile(cwd, name, text);
    const events: SpawnEvent[] = [];
    if (plan.stderr) events.push({ type: 'stderr', line: plan.stderr.trimEnd() });
    if (plan.stdout) events.push({ type: 'stdout', line: plan.stdout.trimEnd() });
    events.push({ type: 'close', exitCode: plan.exitCode ?? 0 });
    return events;
  };
}

export function retryWorker(recover: boolean): Worker {
  return ({ cwd }, workspace, attempt) => {
    if (recover && attempt > 1) {
      workspace.writeFile(cwd, 'out.txt', 'recovered');
      return [{ type: 'stdout', line: 'ok' }];
    }
    return [
      { type: 'stderr', line: 'API Error: 503 Service Unavailable' },
      { type: 'close', exitCode: 1 },
    ];
  };
}

interface IntegrationOptions {
  home?: string;
  seed?: Record<string, string>;
  realDirs?: boolean;
  classify?: RepoClassification;
  fs?: FsPort;
  customRuntimesOnly?: boolean;
  fetchImpl?: typeof fetch;
  worker?: Worker;
  turnDoneGraceMs?: number;
}

function customRuntimeFs(fs: FsPort): FsPort {
  const readFileSync = (file: string | URL | number, encoding: BufferEncoding) => {
    if (file instanceof URL && file.pathname.endsWith('/runtimes.default.yaml')) return 'runtimes: {}';
    return fs.readFileSync(file, encoding);
  };
  return { ...fs, readFileSync: readFileSync as FsPort['readFileSync'] };
}

function packagedRuntimeFs(fs: FsPort): FsPort {
  const readFileSync = (file: string | URL | number, encoding: BufferEncoding) => {
    if (file instanceof URL && file.pathname.endsWith('/runtimes.default.yaml')) {
      return defaultFs.readFileSync(file, encoding);
    }
    return fs.readFileSync(file, encoding);
  };
  return { ...fs, readFileSync: readFileSync as FsPort['readFileSync'] };
}

export function integration(options: IntegrationOptions = {}) {
  const home = options.home ?? makeTempDir('dlg-integration-');
  const cwd = path.join(home, 'repo');
  const clock = createFakeClock();
  const workspace = createFakeWorkspace({
    repos: { [cwd]: options.seed ?? { 'seed.txt': 'seed\n' } },
    classify: options.classify ?? 'git',
    realDirs: options.realDirs,
    runRoot: (repo, id) => path.join(home, 'projects', projectKey(repo), id),
  });
  let attempt = 0;
  const spawn = createFakeSpawn({
    clock,
    spawnStreaming: (spec) => {
      if (!options.worker) throw new Error('unexpected worker: ' + spec.command);
      return options.worker(spec, workspace, ++attempt);
    },
  });
  const fs = options.fs ?? defaultFs;
  const ports = createFailClosedPorts({
    clock,
    workspace,
    spawn,
    configHome: home,
    fs: options.customRuntimesOnly ? customRuntimeFs(fs) : fs,
    env: { DELEGATOR_HOME: home },
    verifier: createFakeVerifier(),
    signals: { on() {}, off() {} },
    warn: vi.fn<(message: string) => void>(),
    readRuntimeVersion: () => 1,
    turnDoneGraceMs: options.turnDoneGraceMs ?? 150,
    ...(options.fetchImpl && { fetchImpl: options.fetchImpl }),
  });
  const request = { cwd, ports, policy: 'review' as const };
  return { home, cwd, clock, workspace, spawn, ports, request };
}

export function plainRuntime(id: string): WorkerRuntimeAdapter {
  return {
    id,
    binary: id,
    buildSpawn: ({ worktree, brief }) => ({ command: id, args: [], env: {}, cwd: worktree, stdinData: brief }),
    parseLine: (raw, stream) => ({ raw, stream, ts: 0, kind: 'output' }),
    finalSummary: (tail) => tail.trim() || id,
    finalUsage: () => ({}),
  };
}

export function jsonLine(value: unknown): SpawnEvent {
  return { type: 'stdout', line: JSON.stringify(value) };
}

export function codexTurn(id: string, text: string, scale = 1): SpawnEvent[] {
  return [
    jsonLine({ type: 'thread.started', thread_id: id }),
    jsonLine({ type: 'item.completed', item: { type: 'agent_message', text } }),
    jsonLine({ type: 'turn.completed', usage: { input_tokens: 10 * scale, output_tokens: 2 * scale } }),
  ];
}

export function usageWorker(sessionTotals: boolean): Worker {
  const id = 'session-1';
  return ({ args, cwd, stdinData }, workspace, turn) => {
    if (turn > 1 && (args[0] !== 'resume' || args[1] !== id)) throw new Error('no session');
    const match = /^WRITE (\S+) (.+)$/.exec(stdinData ?? '');
    if (!match) throw new Error('expected WRITE prompt');
    workspace.writeFile(cwd, match[1]!, match[2]!);
    return codexTurn(id, 'DONE', sessionTotals ? turn : 1);
  };
}

export function memoryRunFs(customRuntimesOnly = true): FsPort {
  const { files, fs } = memoryFiles({});
  const dirs = new Set<string>();
  const exists = (file: string) => files.has(file) || dirs.has(file);
  const read = (file: string | URL) => {
    const value = files.get(String(file));
    if (value === undefined) throw createFsError('ENOENT', String(file));
    return value;
  };
  const stat = (name: string) => {
    if (!exists(name)) throw createFsError('ENOENT', name);
    return {
      isSymbolicLink: () => false,
      isDirectory: () => dirs.has(name),
      isFile: () => files.has(name),
      size: files.get(name)?.length ?? 0,
      mtimeMs: 0,
    };
  };
  const list = (dir: string, opts?: { withFileTypes?: boolean }) => {
    const prefix = dir + path.sep;
    const entries = [...files.keys(), ...dirs].filter(
      (name) => name.startsWith(prefix) && !name.includes(path.sep, prefix.length),
    );
    return entries.map((file) => {
      const name = file.slice(prefix.length);
      return opts?.withFileTypes ? { name, ...stat(file) } : name;
    });
  };
  const moveTree = (from: string, to?: string) => {
    const within = (name: string) => name === from || name.startsWith(from + path.sep);
    for (const dir of [...dirs].filter(within)) {
      dirs.delete(dir);
      if (to) dirs.add(to + dir.slice(from.length));
    }
    for (const file of [...files.keys()].filter(within)) {
      if (to) files.set(to + file.slice(from.length), read(file));
      files.delete(file);
    }
  };
  const memFs: FsPort = {
    ...fs,
    existsSync: (file) => exists(String(file)),
    mkdirSync: ((file: string, opts?: { recursive?: boolean }) => {
      if (!opts?.recursive && exists(file)) throw createFsError('EEXIST', file);
      dirs.add(file);
    }) as FsPort['mkdirSync'],
    rmSync: (file) => moveTree(String(file)),
    lstatSync: stat as FsPort['lstatSync'],
    readdirSync: list as FsPort['readdirSync'],
    readFileSync: read as FsPort['readFileSync'],
    openSync(file) {
      if (exists(String(file))) throw createFsError('EEXIST', String(file));
      files.set(String(file), '');
      return 1;
    },
    closeSync() {},
    appendFileSync(file, contents) {
      files.set(String(file), (files.get(String(file)) ?? '') + String(contents));
    },
    renameSync(from, to) {
      if (dirs.has(String(from))) return moveTree(String(from), String(to));
      files.set(String(to), read(String(from)));
      files.delete(String(from));
    },
  };
  return customRuntimesOnly ? customRuntimeFs(memFs) : packagedRuntimeFs(memFs);
}
