import { test, expect } from 'vitest';
import { captureCli } from './helpers/in-memory-ports.ts';
import { integration, plainRuntime } from './helpers/integration.ts';
import { makeBaseConfig, requireDefined } from './helpers/batch-b.ts';
import { executeRun, undoRun } from '../src/runner.ts';
import { killRequested, listRuns, reapWorktrees } from '../src/runstore.ts';

function fixture(delay = 0) {
  const cfg = makeBaseConfig();
  const { request, ports, cwd, clock, spawn, workspace } = integration({
    realDirs: true,
    worker: ({ cwd: dir }, wt) => {
      wt.writeFile(dir, 'feature.js', 'module.exports=1\n');
      return [
        { type: 'stdout', line: 'done' },
        { type: 'close', afterMs: delay },
      ];
    },
  });
  const run = () =>
    executeRun({ ...request, workerId: 'w1', brief: 'add feature' }, cfg, { claude: plainRuntime('claude') });
  const cli = (...args: string[]) => captureCli([...args, '--json'], { cwd, ports });
  return { cfg, ports, spawn, clock, workspace, run, cli };
}

test('reaping and clean --worktrees both preserve an active checkout', async () => {
  const { cfg, ports, clock, spawn, run, cli } = fixture(1000);
  const pending = run();
  await clock.advanceByAsync(0);
  const active = requireDefined(listRuns(ports)[0]);
  expect(active.state).toBe('running');
  expect(spawn.active.has(active.pid!)).toBe(true);
  expect(reapWorktrees(cfg, ports).skippedActive).toBe(1);
  const result = await cli('clean', '--worktrees');
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ dropped: 0, skipped: { active: 1 } });
  expect(ports.fs.readFileSync(active.worktree + '/seed.txt', 'utf8')).toBe('seed\n');
  await clock.advanceByAsync(1000);
  expect((await pending).status).toBe('completed');
});

test('kill reports a finished run without recording a kill request or sending a signal', async () => {
  const { run, cli, spawn, ports } = fixture();
  const env = await run();
  expect(env.status).toBe('completed');
  const result = await cli('kill', env.runId);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ runId: env.runId, alreadyFinished: true, signalSent: false });
  expect(spawn.killTree).not.toHaveBeenCalled();
  expect(killRequested(env.runId, ports)).toBe(false);
});

test('undo refuses a review patch that was never applied', async () => {
  const { run, workspace, ports } = fixture();
  const env = await run();
  expect(env.changes.patchFile).toBeDefined();
  expect(env.changes.applied).toBe(false);
  expect(() => undoRun(env.runId, ports)).toThrow(/was not applied/);
  expect(workspace.reverseApplyPatch).not.toHaveBeenCalled();
});
