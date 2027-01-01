import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { runCouncil } from '../src/council.ts';
import { defaultFs, type SignalPort } from '../src/ports.ts';
import type { WorkerRuntimeAdapter } from '../src/types.ts';
import { makeBatchConfig } from './helpers/batch-c.ts';
import {
  captureCli,
  createFailClosedPorts,
  createFakeSpawn,
  createFakeVerifier,
  createFakeWorkspace,
} from './helpers/in-memory-ports.ts';
import { createFakeClock } from './helpers/ports.ts';
import { makeTempDir } from './helpers/temp.ts';

function runtime(id: string): WorkerRuntimeAdapter {
  return {
    id,
    binary: id,
    buildSpawn: ({ brief, worktree }) => ({ command: id, args: [], cwd: worktree, stdinData: brief, env: {} }),
    parseLine: (raw, stream) => ({ kind: 'output', raw, stream, ts: 0 }),
    finalSummary: (stdout) => stdout.trim(),
    finalUsage: () => ({}),
  };
}

test('council preflights, runs in parallel, aggregates, prunes and collects with fail-closed ports', async () => {
  expect(process.env.DELEGATOR_FORBID_SUBPROCESS).toBe('1');
  const home = makeTempDir('dlg-council-');
  process.env.DELEGATOR_HOME = home;
  const cwd = path.join(home, 'repo');
  const start = 1_700_000_000_000;
  const clock = createFakeClock(start);
  const workspace = createFakeWorkspace({ repos: { [cwd]: { 'answer.txt': 'original\n' } } });
  const delays: Record<string, number> = { claude: 2, codex: 6, pi: 1 };
  const started: Array<[string, number]> = [];
  const probes: Array<[number, string]> = [];
  const spawn = createFakeSpawn({
    clock,
    binaries(name) {
      probes.push([workspace.classifyRepo.mock.calls.length, name]);
      return Object.hasOwn(delays, name) || name === 'node' || name === 'git';
    },
    spawnStreaming({ command, cwd: dir }) {
      started.push([command, clock.now()]);
      workspace.writeFile(dir, 'answer.txt', command + '\n');
      return [
        { type: 'stderr', line: 'working' },
        { type: 'exit', exitCode: 0, afterMs: delays[command] },
        { type: 'stdout', line: command + ' answer', afterMs: 1 },
      ];
    },
  });
  const verifier = createFakeVerifier();
  const signals = { on: vi.fn<SignalPort['on']>(), off: vi.fn<SignalPort['off']>() };
  const warn = vi.fn<(message: string) => void>();
  const ports = createFailClosedPorts({
    clock,
    workspace,
    spawn,
    verifier,
    signals,
    warn,
    configHome: home,
    fs: defaultFs,
    pid: 710,
    exitDrainMs: 3,
  });
  const cfg = makeBatchConfig({
    providers: { local: { kind: 'openai-compatible', auth: 'none' } },
    workers: {
      first: { provider: 'local', runtime: 'claude', model: 'a' },
      second: { provider: 'local', runtime: 'codex', model: 'b' },
      judge: { provider: 'local', runtime: 'pi', model: 'c' },
    },
    defaults: {
      keepRuns: 2,
      worktreeRetention: 'on-finish',
      worktrees: { autoGc: true, gcIntervalMs: 0, maxBytes: 1024, abandonedUnfinishedMs: 3600000 },
    },
  });
  const runtimes = { claude: runtime('claude'), codex: runtime('codex'), pi: runtime('pi') };
  const pending = runCouncil(
    {
      task: 'compare',
      cwd,
      aggregateWith: 'judge',
      options: { models: [{ handle: 'first' }, { handle: 'second' }], minProposers: 2, maxRetriesPerWorker: 0 },
    },
    cfg,
    { ports, runtimes },
  );
  await clock.advanceByAsync(0);
  expect(probes).toEqual(
    expect.arrayContaining([
      [0, 'claude'],
      [0, 'codex'],
      [0, 'pi'],
    ]),
  );
  expect(started).toEqual([
    ['claude', start],
    ['codex', start],
  ]);
  expect(spawn.active.size).toBe(2);
  await clock.advanceByAsync(13);
  const result = await pending;
  expect(result).toMatchObject({
    councilId: expect.stringMatching(/^council_1700000000013_/),
    quorumMet: true,
    stopReason: 'completed',
    warnings: [],
    candidates: [
      { answer: 'claude answer', durationMs: 5, diff: expect.stringContaining('+claude') },
      { answer: 'codex answer', durationMs: 9, diff: expect.stringContaining('+codex') },
    ],
    final: { workerId: 'judge', answer: 'pi answer' },
    usage: { calls: 3, wallClockMs: 13 },
  });
  expect(started[2]).toEqual(['pi', start + 9]);
  expect(spawn.stdin).toEqual(['compare', 'compare', result.bundle]);
  expect(spawn.active.size).toBe(0);
  expect(spawn.startGuardian).toHaveBeenCalledTimes(3);
  expect(spawn.killTree).not.toHaveBeenCalled();
  expect(verifier.runVerification).toHaveBeenCalledTimes(3);
  expect(workspace.cleanup).toHaveLength(3);
  expect(signals.on).toHaveBeenCalledTimes(12);
  expect(signals.off).toHaveBeenCalledTimes(12);
  expect(signals.off.mock.calls).toEqual(expect.arrayContaining(signals.on.mock.calls));
  const status = await captureCli(['status', '--json'], { ports, cwd });
  expect(status.exitCode).toBe(0);
  expect(status.stderr).toBe('');
  expect(JSON.parse(status.stdout)).toEqual([
    expect.objectContaining({ workerId: 'judge', state: 'done', createdAt: new Date(start + 9).toISOString() }),
    expect.objectContaining({ workerId: 'second', state: 'done', endedAt: new Date(start + 9).toISOString() }),
  ]);
  const gc = JSON.parse(defaultFs.readFileSync(path.join(home, 'gc-state.json'), 'utf8'));
  expect(gc.lastRunAt).toBe(start + 13);
  expect(warn).not.toHaveBeenCalled();
  expect(ports.unexpectedCalls).toEqual([]);
});
