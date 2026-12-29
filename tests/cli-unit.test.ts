import fs from 'node:fs';
import path from 'node:path';
import { CommanderError } from 'commander';
import { expect, test, vi } from 'vitest';
import { createProgram, runCli } from '../src/cli.ts';
import { createRuntimePorts, defaultSpawn, defaultWorkspace } from '../src/default-ports.ts';
import type { NotifierPort, SignalPort, SpawnPort, VerifierPort, WorkspacePort } from '../src/ports.ts';
import type { Envelope, InProcessRuntime, WorkerRuntimeAdapter } from '../src/types.ts';
import * as store from '../src/runstore.ts';
import { makeRunMeta } from './helpers/batch-c.ts';
import { createFakeClock } from './helpers/ports.ts';
import { makeTempDir } from './helpers/temp.ts';

function cliFixture() {
  const configHome = makeTempDir('dlg-cli-home-');
  const cwd = makeTempDir('dlg-cli-project-');
  const env = { CI: '1', HOME: configHome };
  const stdout = vi.fn<(chunk: string) => void>();
  const stderr = vi.fn<(chunk: string) => void>();
  const output = () => stdout.mock.calls.flat().join('');
  const errors = () => stderr.mock.calls.flat().join('');
  const notify = vi.fn<NotifierPort['notify']>();
  const classifyRepo = vi.fn<WorkspacePort['classifyRepo']>(() => 'none');
  const resolveBinary = vi.fn<SpawnPort['resolveBinary']>(() => null);
  const killTree = vi.fn<SpawnPort['killTree']>().mockResolvedValue({ terminated: true });
  const fetchImpl = vi.fn<typeof fetch>();
  const ports = createRuntimePorts({
    clock: createFakeClock(),
    configHome,
    pid: 821,
    workspace: { ...defaultWorkspace, classifyRepo },
    spawn: { ...defaultSpawn, resolveBinary, killTree },
    notifier: { notify },
    killTreeGraceMs: 17,
    fetchImpl,
  });
  const execute = vi.fn<InProcessRuntime['execute']>().mockResolvedValue({
    status: 'completed',
    summary: 'ready',
    stopReason: 'done',
    errType: 'server',
    failure: null,
  });
  const runtimes = { api: { id: 'api', execute } };
  const deps = { cwd, env, stdout, stderr, isTTY: false, ports, runtimes };
  fs.writeFileSync(
    path.join(configHome, 'providers.yaml'),
    JSON.stringify({
      version: 1,
      providers: { local: { kind: 'openai-compatible', protocol: 'openai', auth: 'none', models: ['a', 'b', 'c'] } },
      workers: {
        agent: { runtime: 'opencode', provider: 'local', model: 'a' },
        one: { runtime: 'api', provider: 'local', model: 'a' },
        two: { runtime: 'api', provider: 'local', model: 'b' },
        final: { runtime: 'api', provider: 'local', model: 'c' },
      },
    }),
  );
  return { deps, output, errors, notify, execute, classifyRepo, resolveBinary, killTree };
}

test('programs have independent commands, outputs and throwing exit handlers', async () => {
  const first = cliFixture();
  const second = cliFixture();
  const program = createProgram(first.deps);
  const other = createProgram(second.deps);
  expect(program).not.toBe(other);
  expect(program.commands[0]).not.toBe(other.commands[0]);
  await expect(program.parseAsync(['--help'], { from: 'user' })).rejects.toBeInstanceOf(CommanderError);
  expect(first.output()).toContain('Usage: dlg');
  expect(second.output()).toBe('');
  await expect(other.parseAsync(['run', '--bad-flag'], { from: 'user' })).rejects.toBeInstanceOf(CommanderError);
  expect(second.errors()).toContain('unknown option');
  expect(first.errors()).toBe('');
});

test('CLI reports usage errors and continues processing later calls', async () => {
  const { deps, output, errors } = cliFixture();
  expect(await runCli(['invalid-command'], deps)).toBe(1);
  expect(errors()).toContain('unknown command');
  expect(await runCli(['continue'], deps)).toBe(2);
  expect(errors()).toContain('config error: specify exactly one runId or --last');
  expect(await runCli(['--version'], deps)).toBe(0);
  expect(output().trim()).toMatch(/^\d+\.\d+\.\d+/);
});

test('doctor reads the supplied environment and delegates binary discovery', async () => {
  const { deps, output, errors, resolveBinary, notify } = cliFixture();
  const env = { ...deps.env, OPENAI_API_KEY: 'test-value' };
  expect(await runCli(['doctor', '--json'], { ...deps, env, isTTY: true })).toBe(0);
  expect(errors()).toBe('');
  expect(JSON.parse(output())).toMatchObject({
    env: expect.arrayContaining([{ name: 'OPENAI_API_KEY', set: true }]),
    config: path.join(deps.ports.configHome!, 'providers.yaml'),
  });
  expect(output()).not.toContain('test-value');
  expect(resolveBinary.mock.calls.map(([name]) => name)).toContain('git');
  expect(notify).not.toHaveBeenCalled();
});

test('notification requires an interactive invocation outside CI', async () => {
  const { deps, notify } = cliFixture();
  const env = { HOME: deps.env.HOME };
  expect(await runCli(['--help'], { ...deps, isTTY: true })).toBe(0);
  expect(await runCli(['--help'], { ...deps, env })).toBe(0);
  expect(notify).not.toHaveBeenCalled();
  expect(await runCli(['--help'], { ...deps, isTTY: true, env })).toBe(0);
  expect(notify).toHaveBeenCalledOnce();
});

const council = ['council', '-w', 'one,two', '-m', 'review', '--json'];

test('council emits the degraded envelope and returns 4 without terminating the host', async () => {
  const { deps, output, errors, execute } = cliFixture();
  const code = await runCli([...council, '--min-proposers', '3'], deps);
  expect(errors()).toBe('');
  expect(code).toBe(4);
  expect(execute).toHaveBeenCalledTimes(2);
  expect(JSON.parse(output())).toMatchObject({ quorumMet: false, stopReason: 'degraded', usage: { calls: 2 } });
});

test('every council worker including the aggregator receives the same clock, fetch and project', async () => {
  const { deps, output, errors, execute, classifyRepo } = cliFixture();
  const code = await runCli([...council, '--aggregate', 'final', '--cwd', 'subdir'], deps);
  expect(errors()).toBe('');
  expect(code).toBe(0);
  const { clock, fetchImpl } = deps.ports;
  expect(classifyRepo.mock.calls).toEqual(Array(3).fill([path.join(deps.cwd, 'subdir')]));
  expect(execute.mock.calls.map(([ctx]) => ctx.resolved.workerId)).toEqual(['one', 'two', 'final']);
  expect(execute.mock.calls.map(([ctx]) => ctx.clock)).toEqual([clock, clock, clock]);
  expect(execute.mock.calls.map(([ctx]) => ctx.fetchImpl)).toEqual([fetchImpl, fetchImpl, fetchImpl]);
  expect(JSON.parse(output())).toMatchObject({
    councilId: expect.stringMatching(/^council_1700000000000_/),
    quorumMet: true,
    final: { answer: 'ready' },
    usage: { calls: 3, wallClockMs: 0 },
  });
});

test('kill reads the selected project and forwards the configured grace period', async () => {
  const { deps, errors, killTree } = cliFixture();
  const ports = store.setRunsProject(path.join(deps.cwd, 'project'), deps.ports);
  const meta = store.createRun(makeRunMeta({ state: 'running', pid: 815 }), 'brief', store.newRunId, ports);
  const code = await runCli(['kill', meta.id, '--cwd', 'project', '--json'], deps);
  expect(errors()).toBe('');
  expect(code).toBe(0);
  expect(killTree).toHaveBeenCalledWith(815, { graceMs: 17, clock: ports.clock, proc: ports.proc });
  expect(store.killRequested(meta.id, ports)).toBe(true);
});

function agentFixture() {
  const { deps, output, errors } = cliFixture();
  const dir = makeTempDir('dlg-cli-wt-');
  const opencode: WorkerRuntimeAdapter = {
    id: 'opencode',
    binary: 'opencode',
    session: { preassign: 'none', resumeArgs: ['--resume'] },
    buildSpawn: (ctx) => ({
      command: 'opencode',
      args: [],
      cwd: ctx.worktree,
      env: {},
      session: { id: 'session-one', source: 'parsed' },
    }),
    parseLine: (raw, stream) => ({ raw, stream, ts: 0, kind: 'output' }),
    finalSummary: () => 'finished',
    finalUsage: () => ({}),
  };
  const provisionDeps = vi.fn<WorkspacePort['provisionDeps']>().mockResolvedValue({ kind: 'skipped' });
  const captureTree = vi.fn<WorkspacePort['captureTree']>(() => 'parent-tree');
  const applyPatch = vi.fn<WorkspacePort['applyPatch']>();
  const reverseApplyPatch = vi.fn<WorkspacePort['reverseApplyPatch']>();
  const workspace: WorkspacePort = {
    ...deps.ports.workspace,
    classifyRepo: () => 'linked',
    initProject: () => ({ excluded: false }),
    createWorktree: () => ({ dir, baseCommit: 'base' }),
    extractPatch: () => ({ patch: 'patch', filesTouched: ['file'], diffStat: '1 file' }),
    provisionDeps,
    captureTree,
    applyPatch,
    reverseApplyPatch,
    removeWorktree: vi.fn<WorkspacePort['removeWorktree']>(),
  };
  const startGuardian = vi.fn<SpawnPort['startGuardian']>();
  const checkOpenCodeSession = vi.fn<SpawnPort['checkOpenCodeSession']>(() => null);
  const spawnStreaming = vi.fn<SpawnPort['spawnStreaming']>(() => ({
    pid: 44,
    killed: false,
    wait: async () => ({ exitCode: 0, signal: null }),
  }));
  const spawn = {
    ...deps.ports.spawn,
    resolveBinary: () => 'opencode',
    spawnStreaming,
    startGuardian,
    checkOpenCodeSession,
  };
  const signals = { on: vi.fn<SignalPort['on']>(), off: vi.fn<SignalPort['off']>() };
  const runVerification = vi.fn<VerifierPort['runVerification']>(() =>
    Promise.resolve({
      build: { status: 'passed' },
      test: { status: 'passed' },
      lint: { status: 'passed' },
    }),
  );
  const ports = { ...deps.ports, exitDrainMs: 23, spawn, signals, workspace, verifier: { runVerification } };
  const run = async (...argv: string[]) => {
    deps.stdout.mockClear();
    const code = await runCli([...argv, '--json'], { ...deps, ports, runtimes: { opencode } });
    expect(errors()).toBe('');
    expect(code).toBe(0);
  };
  const readResult = () => JSON.parse(output()) as Envelope;
  return { dir, cwd: deps.cwd, run, readResult, workspace, spawn, signals, runVerification };
}

test('run and continue reuse the checkout and forward timings, signals and session probes', async () => {
  const { dir, cwd, run, readResult, workspace, spawn, signals, runVerification } = agentFixture();
  await run('run', '-w', 'agent', '-m', 'first');
  const root = readResult();
  expect(root.status).toBe('completed');
  expect(workspace.provisionDeps).toHaveBeenCalledWith(expect.objectContaining({ baseDir: cwd, worktree: dir }));
  expect(spawn.spawnStreaming).toHaveBeenCalledWith(expect.anything(), expect.any(Function), { exitDrainMs: 23 });
  expect(spawn.startGuardian).toHaveBeenCalledWith(821, 44, path.dirname(root.logsPath));
  expect(signals.on).toHaveBeenCalledTimes(4);
  expect(signals.off.mock.calls).toEqual(signals.on.mock.calls);
  await run('continue', '--last', '-m', 'follow-up');
  expect(readResult().continuation).toMatchObject({ parentRunId: root.runId, sessionId: 'session-one' });
  expect(workspace.captureTree).toHaveBeenCalledWith(dir);
  expect(workspace.provisionDeps).toHaveBeenCalledOnce();
  expect(spawn.checkOpenCodeSession).toHaveBeenCalledWith(expect.anything(), 'session-one', expect.anything());
  expect(runVerification).toHaveBeenCalledTimes(2);
  expect(signals.off.mock.calls).toEqual(signals.on.mock.calls);
});

test('apply and undo route the saved patch through the supplied workspace', async () => {
  const { cwd, run, readResult, workspace } = agentFixture();
  await run('run', '-w', 'agent', '-m', 'task');
  const { runId, changes } = readResult();
  await run('apply', runId);
  expect(workspace.applyPatch).toHaveBeenCalledWith(cwd, changes.patchFile);
  await run('undo', runId);
  expect(workspace.reverseApplyPatch).toHaveBeenCalledWith(cwd, changes.patchFile);
});
