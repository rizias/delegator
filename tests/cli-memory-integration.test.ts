import path from 'node:path';
import { expect, test } from 'vitest';
import { parse } from 'yaml';
import type { CliDependencies } from '../src/cli.ts';
import { tryAcquireSlot } from '../src/semaphore.ts';
import { captureCli } from './helpers/in-memory-ports.ts';
import { integration, memoryRunFs, plainRuntime, scriptedWorkers } from './helpers/integration.ts';

function cli() {
  const fs = memoryRunFs();
  const home = path.resolve('memory-cli');
  const {
    cwd,
    workspace,
    spawn,
    ports: base,
  } = integration({
    fs,
    home,
    worker: scriptedWorkers({
      edit: { stdout: 'saved', files: { 'change.txt': 'reviewed' } },
      answer: { stdout: 'second opinion' },
      broken: { stderr: 'worker failure', exitCode: 1 },
    }),
  });
  const ports = {
    ...base,
    workspace: {
      ...workspace,
      applyPatch: (dir: string, file: string) => workspace.applyPatch(dir, fs.readFileSync(file, 'utf8')),
      reverseApplyPatch: (dir: string, file: string) => workspace.reverseApplyPatch(dir, fs.readFileSync(file, 'utf8')),
    },
  };
  const config = path.join(home, 'providers.yaml');
  const project = path.join(cwd, '.delegator.yaml');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      defaults: { worktrees: { autoGc: false }, worktreeRetention: 'keep', retries: { rateLimit: 0, server: 0 } },
      providers: {
        local: { protocol: 'none', auth: 'none', models: { small: { contextWindow: 16000 }, big: {}, bad: {} } },
      },
      workers: {
        author: { provider: 'local', runtime: 'edit', model: 'small', fallback: 'reviewer' },
        reviewer: { provider: 'local', runtime: 'answer', model: 'big' },
        failing: { provider: 'local', runtime: 'broken', model: 'bad' },
      },
      runtimes: {
        edit: { command: 'edit', parser: 'builtin:generic-lines' },
        answer: { command: 'answer', parser: 'builtin:generic-lines' },
        broken: { command: 'broken', parser: 'builtin:generic-lines' },
      },
    }),
  );
  const deps: CliDependencies = {
    cwd,
    ports,
    env: { CI: '1' },
    runtimes: { edit: plainRuntime('edit'), answer: plainRuntime('answer'), broken: plainRuntime('broken') },
  };
  const run = (...args: string[]) => captureCli(args, deps);
  const review = async () => {
    const result = await run('run', '-w', 'author', '-m', 'edit the file', '--json');
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout).runId as string;
  };
  return { run, review, fs, cwd, home, config, project, workspace, ports, spawn };
}

test.each([
  [['clean'], 'pass a run id'],
  [['clean', '--all', '--chain'], '--chain requires a run id'],
  [['clean', '--all', '--dry-run'], 'require --worktrees'],
  [['clean', '--all', '--worktrees'], 'cannot be combined'],
  [['council', '-m', 'question'], 'at least 2 different models'],
  [['council', '-w', 'author,reviewer'], 'no task'],
  [['council', '-w', 'author,reviewer', '-m', 'question', '--max-retries', '-1'], 'non-negative integer'],
  [['council', '-w', 'author,reviewer', '-m', 'question', '--deps', 'invalid'], 'bad --deps'],
] as const)('rejects invalid arguments for %j before starting any worker', async (args, reason) => {
  const { run, spawn } = cli();
  const result = await run(...args);
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain(reason);
  expect(result.stdout).toBe('');
  expect(spawn.spawnStreaming).not.toHaveBeenCalled();
});

test('project restrictions trim empty entries, show available workers and protect the existing file', async () => {
  const { run, fs, project } = cli();
  const created = await run('restrict', '-w', ' author, ,', '-t', ' quick, slow ');
  expect(created.exitCode).toBe(0);
  expect(created.stdout).toContain('workers now usable here: author');
  const original = fs.readFileSync(project, 'utf8');
  expect(parse(original)).toEqual({ restrict: { workers: ['author'], tiers: ['quick', 'slow'] } });
  const change = await run('restrict', '-w', 'reviewer');
  expect(change.stdout).toContain('already exists');
  expect(change.stdout).toContain('- reviewer');
  const clear = await run('restrict', '--clear', '--json');
  expect(JSON.parse(clear.stdout)).toMatchObject({
    written: false,
    projectConfigPath: project,
    yaml: expect.stringContaining('restrict: {}'),
  });
  expect(fs.readFileSync(project, 'utf8')).toBe(original);
  const providers = await run('providers');
  expect(providers.stdout).toMatch(/author\s+available\s+edit\s+small\s+16k/);
  expect(providers.stdout).toMatch(/reviewer\s+restricted.*restrict.workers/);
});

test('providers distinguishes an empty catalog from a malformed configuration', async () => {
  const { run, config, fs } = cli();
  fs.writeFileSync(config, 'version: 1\nproviders: {}\n');
  expect((await run('providers')).stdout).toContain('no workers');
  fs.writeFileSync(config, 'providers: [');
  const result = await run('providers', '--json');
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain('config error');
  expect(result.stdout).toBe('');
});

test('plans and routes show the ordered fallback and context fit without running a worker', async () => {
  const { run, spawn } = cli();
  const plan = await run('plan', '-w', 'author', '-m', 'short task');
  expect(plan.stdout).toContain('fallback: auto');
  expect(plan.stdout).toContain('brief: 10 chars');
  expect(plan.stdout).toMatch(/16k\s+available · fits/);
  expect(plan.stdout).toContain('would run: author first');
  const route = await run('route', '-w', 'author');
  expect(route.stdout).toMatch(/1\s+author\s+edit\s+local\/small\s+available/);
  expect(route.stdout).toMatch(/2\s+reviewer\s+answer\s+local\/big\s+available/);
  expect(spawn.spawnStreaming).not.toHaveBeenCalled();
});

test('policy and manual cleanup distinguish a dry run from an occupied global lock', async () => {
  const { run, ports } = cli();
  const lock = tryAcquireSlot('gc-global', { limit: 1, runId: 'owner' }, ports);
  expect(lock).toBeTruthy();
  expect((await run('gc')).stdout).toContain('gc already running');
  expect((await run('clean', '--worktrees')).stdout).toContain('cleanup already running');
  const preview = await run('gc', '--dry-run');
  expect(preview.stdout).toContain('would drop 0 heavy dir(s)');
  expect(preview.stdout).toContain('remaining worktree disk');
  lock!.release();
  expect((await run('gc')).stdout).toContain('dropped 0 heavy dir(s)');
  const all = await run('clean', '--worktrees', '--all-projects', '--dry-run');
  expect(all.stdout).toContain('across 0 project(s)');
  expect(all.stdout).toContain('would free ~0 MB; receipts kept');
  expect((await run('clean', '--all')).stdout).toContain('no done runs to clean');
});

test('cleanup can preview a broken project and returns the manual scope in JSON', async () => {
  const { run, fs, config } = cli();
  fs.writeFileSync(config, 'version: [');
  const manual = await run('clean', '--worktrees', '--all-projects', '--dry-run', '--json');
  expect(JSON.parse(manual.stdout)).toMatchObject({
    scope: 'all-projects',
    dryRun: true,
    receiptsKept: true,
    dropped: 0,
  });
  const policy = await run('gc', '--json');
  expect(JSON.parse(policy.stdout)).toMatchObject({ busy: false, dryRun: false, freedMB: 0 });
});

test('apply and undo report exactly one change and reject duplicate operations without changing the tree', async () => {
  const { run, review, workspace, cwd } = cli();
  const id = await review();
  const applied = await run('apply', id);
  expect(applied.exitCode).toBe(0);
  expect(applied.stdout).toContain('applied ' + id + ': 1 file(s) changed');
  expect(workspace.files(cwd).get('change.txt')).toBe('reviewed');
  const again = await run('apply', id);
  expect(again.exitCode).toBe(1);
  expect(again.stderr).toContain('already applied');
  expect(workspace.applyPatch).toHaveBeenCalledTimes(1);
  const undone = await run('undo', id);
  expect(undone.stdout).toContain('undid ' + id + ': reversed 1 file(s) changed');
  expect(workspace.files(cwd).has('change.txt')).toBe(false);
  const repeated = await run('undo', id);
  expect(repeated.exitCode).toBe(1);
  expect(repeated.stderr).toContain('nothing to undo');
  expect(workspace.reverseApplyPatch).toHaveBeenCalledTimes(1);
});

test('a saved review exposes its patch, status and next action until explicitly cleaned', async () => {
  const { run, review } = cli();
  const id = await review();
  const result = await run('result', id);
  expect(result.stdout).toContain('files: change.txt');
  expect(result.stdout).toContain('verification: build passed');
  expect(result.stdout).toContain('next: dlg apply ' + id);
  expect((await run('status', id)).stdout).toContain(id + ' completed applied=false');
  const cleaned = await run('clean', id);
  expect(cleaned.stdout).toContain('removed run: ' + id);
  expect((await run('result', id)).exitCode).toBe(1);
});

test('a failed proposer prints quorum and usage details while retaining the other answer', async () => {
  const { run } = cli();
  const result = await run('council', '-w', 'reviewer,failing', '-m', 'review', '--no-deps');
  expect(result.exitCode).toBe(4);
  expect(result.stdout).toContain('2 workers, quorum not met');
  expect(result.stdout).toMatch(/reviewer\s+completed/);
  expect(result.stdout).toMatch(/failing\s+failed/);
  expect(result.stdout).toContain('totals: calls 2');
  expect(result.stdout).toContain('warning:');
  expect(result.stdout).toContain('second opinion');
});

test('gain skips a truncated journal record and separates reasoning tokens in totals and history', async () => {
  const { run, home, fs } = cli();
  const row = { ts: '2026-01-01', runId: 'dlg_example', workerId: 'reviewer', status: 'completed', wallClockMs: 1800 };
  fs.writeFileSync(path.join(home, 'runs.jsonl'), JSON.stringify({ ...row, tokens: 25, tokensReasoning: 3 }) + '\n{');
  const summary = await run('gain');
  expect(summary.stdout).toContain('runs: 1 (completed: 1)');
  expect(summary.stdout).toContain('25 (incl. 3 reasoning)');
  expect(summary.stdout).toContain('wall-clock total: 2s');
  expect((await run('gain', '--history')).stdout).toContain('2026-01-01  dlg_example');
});
