import path from 'node:path';
import { stringify } from 'yaml';
import type { Envelope, RuntimeDescriptor } from '../../src/types.ts';
import { executeRun, executeContinue, type ExecuteRequest } from '../../src/runner.ts';
import { loadConfig, loadPackagedRuntimes } from '../../src/config.ts';
import { checkOpenCodeSession } from '../../src/runtimes/factory.ts';
import * as store from '../../src/runstore.ts';
import { buildContinueCliArgs, editYamlRecord, mustExist, sessionWorker } from './batch-a.ts';
import { captureCli } from './in-memory-ports.ts';
import { integration, memoryRunFs } from './integration.ts';

export type ContinueSetup = ReturnType<typeof setup>;

export async function runCli(s: ContinueSetup, args: string[]) {
  s.clock.advanceBy(1);
  return captureCli(buildContinueCliArgs(s.repo, args), {
    ports: s.ports,
    cwd: s.repo,
    env: { CI: '1', DELEGATOR_HOME: s.home },
  });
}

export function editConfig(s: ContinueSetup, edit: (raw: Record<string, unknown>) => void): void {
  editYamlRecord(s.fs, path.join(s.home, 'providers.yaml'), edit);
}

const api = loadPackagedRuntimes().api!;

export function setup(preassign: 'none' | 'uuid' = 'none') {
  const { worker, probe, backend } = sessionWorker();
  const {
    home,
    cwd: repo,
    clock,
    workspace,
    spawn,
    ports: base,
  } = integration({
    customRuntimesOnly: true,
    fs: memoryRunFs(),
    worker,
    seed: { 'seed.txt': 'seed' },
    fetchImpl: async () => Response.json({ choices: [{ message: { content: 'DONE' } }] }),
  });
  base.fs.mkdirSync(repo);
  process.env.DELEGATOR_HOME = home;
  store.setRunsProject(repo);
  spawn.checkOpenCodeSession.mockImplementation(checkOpenCodeSession);
  const ports = {
    ...base,
    warn: undefined,
    workspace: {
      ...workspace,
      createWorktree(repo: string, id: string) {
        const created = workspace.createWorktree(repo, id);
        base.fs.mkdirSync(created.dir, { recursive: true });
        return created;
      },
      createDirtySnapshot(repo: string, id: string, opts?: { includeUntracked?: boolean }) {
        const created = workspace.createDirtySnapshot(repo, id, opts);
        base.fs.mkdirSync(created.dir, { recursive: true });
        return created;
      },
      removeDirtySnapshot(repo: string, dir: string) {
        workspace.removeDirtySnapshot(repo, dir);
        base.fs.rmSync(dir, { recursive: true });
      },
      removeWorktree(repo: string, dir: string) {
        workspace.removeWorktree(repo, dir);
        base.fs.rmSync(dir, { recursive: true });
      },
      applyPatch: (dir: string, file: string) => workspace.applyPatch(dir, base.fs.readFileSync(file, 'utf8')),
      reverseApplyPatch: (dir: string, file: string) =>
        workspace.reverseApplyPatch(dir, base.fs.readFileSync(file, 'utf8')),
      removeReclaimingTrash(dir: string) {
        base.fs.rmSync(dir, { recursive: true });
        return true;
      },
    },
    readRuntimeVersion: () => backend.version,
    proc: { ...base.proc, spawnSync: probe },
  };
  base.fs.writeFileSync(
    path.join(home, 'providers.yaml'),
    stringify({
      version: 1,
      defaults: {
        worktrees: { autoGc: false },
        worktreeRetention: 'keep',
        budget: { wallClock: '30s' },
        retries: { server: 0, rateLimit: 0 },
      },
      providers: { fake: { protocol: 'none', auth: 'none', defaultRuntime: 'fake', models: { model: {} } } },
      workers: { fake: { provider: 'fake', runtime: 'fake', model: 'model', reasoningEffort: 'high' } },
      tiers: {},
      runtimes: {
        api,
        fake: {
          command: 'fake',
          args: [
            ['--sid', '{{session.id}}'],
            ['--model', '{{model.id}}'],
          ],
          prompt: { mode: 'stdin' },
          parser: 'builtin:codex-exec-json-events',
          effortLevels: { levels: ['low', 'high'] },
          env: {},
          session: {
            preassign,
            resumeArgs: ['resume', '{{session.id}}', ['--model', '{{model.id}}']],
            notFoundPattern: 'no session',
          },
        },
      },
    }),
  );
  const cfg = loadConfig(repo, ports);
  const run = (brief = 'secret word is PELICAN\nWRITE a.txt one', extra: Partial<ExecuteRequest> = {}) => {
    clock.advanceBy(1);
    return executeRun({ workerId: 'fake', cwd: repo, policy: 'review', brief, ...extra, ports }, cfg);
  };
  const cont = (
    id: string,
    brief = 'what was the secret word? WRITE b.txt two',
    extra: { policy?: ExecuteRequest['policy']; onStart?: (info: NonNullable<Envelope['continuation']>) => void } = {},
  ) => {
    clock.advanceBy(1);
    return executeContinue({ parentRunId: id, cwd: repo, policy: 'review', brief, ...extra, ports }, cfg);
  };
  return { repo, home, cfg, run, cont, clock, ports, spawn, workspace, backend, probe, fs: ports.fs };
}

export function getFakeRuntime(s: ContinueSetup): RuntimeDescriptor {
  return mustExist(mustExist(s.cfg.runtimes).fake, 'fake runtime');
}
