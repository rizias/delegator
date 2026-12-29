import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { stringify } from 'yaml';
import type { DelegatorConfig, Envelope, RunMeta, RuntimeDescriptor } from '../src/types.ts';
import type { ExecuteRequest } from '../src/runner.ts';
import {
  assertAll,
  assertAllAsync,
  buildContinueCliArgs,
  createOpencodeVersionCommand,
  editYamlRecord,
  mustExist,
  readNestedRecord,
  waitForRunningSession,
  withHeldSlot,
  withHttpServer,
} from './helpers/batch-a.ts';
import { errorField } from './helpers/errors.ts';
import { makeTempGitRepo } from './helpers/git.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-continue-'));
const { loadConfig, loadPackagedRuntimes } = await import('../src/config.ts');
const { executeRun, executeContinue, applyRun, undoRun } = await import('../src/runner.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');
const { killTree } = await import('../src/proc.ts');
const { removeWorktree } = await import('../src/worktree.ts');
const store = await import('../src/runstore.ts');
_assumeBinariesForTest(['node']);
const workerFile = fileURLToPath(new URL('./fixtures/fake-session-worker.mjs', import.meta.url));
const cliFile = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

interface ContinueSetup {
  repo: string;
  home: string;
  cfg: DelegatorConfig;
  run: (brief?: string, extra?: Partial<ExecuteRequest>) => Promise<Envelope>;
  cont: (
    id: string,
    brief?: string,
    extra?: { policy?: ExecuteRequest['policy']; onStart?: (info: NonNullable<Envelope['continuation']>) => void },
  ) => Promise<Envelope>;
}

function runCli(s: ContinueSetup, args: string[]): SpawnSyncReturns<string> {
  const fullArgs = buildContinueCliArgs(s.repo, args);
  const result = spawnSync(process.execPath, [cliFile, ...fullArgs], {
    cwd: s.repo,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    env: { ...process.env, CI: '1' },
    maxBuffer: 32 * 1024 * 1024,
  });
  console.log(`COMMAND: node ${[cliFile, ...fullArgs].map((v) => `'${v.replaceAll("'", "''")}'`).join(' ')}`);
  console.log(`EXIT: ${result.status}\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`);
  return result;
}

function editConfig(s: ContinueSetup, edit: (raw: Record<string, unknown>) => void): void {
  editYamlRecord(path.join(s.home, 'providers.yaml'), edit);
}

function setup(preassign: 'none' | 'uuid' = 'none'): ContinueSetup {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-continue-'));
  process.env.DELEGATOR_HOME = home;
  const repo = makeTempGitRepo('dlg-continue-repo-', { 'seed.txt': 'seed' });
  const preassignFlag = String(Number(preassign === 'uuid'));
  fs.writeFileSync(
    path.join(home, 'providers.yaml'),
    stringify({
      version: 1,
      defaults: { worktreeRetention: 'keep', budget: { wallClock: '30s' }, retries: { server: 0, rateLimit: 0 } },
      providers: { fake: { protocol: 'none', auth: 'none', defaultRuntime: 'fake', models: { model: {} } } },
      workers: { fake: { provider: 'fake', runtime: 'fake', model: 'model', reasoningEffort: 'high' } },
      tiers: {},
      runtimes: {
        fake: {
          command: 'node',
          args: [workerFile, ['--sid', '{{session.id}}'], ['--model', '{{model.id}}']],
          prompt: { mode: 'stdin' },
          parser: 'builtin:codex-exec-json-events',
          effortLevels: { levels: ['low', 'high'] },
          env: { FAKE_SESSIONS: path.join(home, 'sessions'), FAKE_PREASSIGN: preassignFlag },
          session: {
            preassign,
            resumeArgs: [workerFile, 'resume', '{{session.id}}', ['--model', '{{model.id}}']],
            notFoundPattern: 'no session',
          },
        },
      },
    }),
  );
  const cfg = loadConfig(repo);
  store.setRunsProject(repo);
  const run = (brief = 'secret word is PELICAN\nWRITE a.txt one', extra: Partial<ExecuteRequest> = {}) =>
    executeRun({ workerId: 'fake', cwd: repo, policy: 'review', brief, ...extra }, cfg);
  const cont = (
    id: string,
    brief = 'what was the secret word? WRITE b.txt two',
    extra: { policy?: ExecuteRequest['policy']; onStart?: (info: NonNullable<Envelope['continuation']>) => void } = {},
  ) => executeContinue({ parentRunId: id, cwd: repo, policy: 'review', brief, ...extra }, cfg);
  return { repo, home, cfg, run, cont };
}

function getFakeRuntime(s: ContinueSetup): RuntimeDescriptor {
  return mustExist(mustExist(s.cfg.runtimes).fake, 'fake runtime');
}

test('1,14: continue remembers PELICAN, keeps root cwd and emits both patches and lineage', async () => {
  await assertAllAsync(['none', 'uuid'] as const, async (mode) => {
    const s = setup(mode);
    const first = await s.run();
    const child = await s.cont(first.runId);
    assert.equal(child.status, 'completed', child.stopReason);
    assert.match(child.summary, /PELICAN/);
    const patchFile = mustExist(child.changes.patchFile, 'patchFile');
    const incrementalFile = mustExist(child.changes.incrementalPatchFile, 'incrementalPatchFile');
    assert.match(fs.readFileSync(patchFile, 'utf8'), /a.txt/);
    assert.match(fs.readFileSync(patchFile, 'utf8'), /b.txt/);
    const incremental = fs.readFileSync(incrementalFile, 'utf8');
    assert.match(incremental, /b.txt/);
    assert.doesNotMatch(incremental, /a.txt/);
    const meta = store.readMeta(child.runId);
    assert.equal(meta.parentRunId, first.runId);
    assert.equal(meta.worktree, store.readMeta(first.runId).worktree);
    assert.ok(meta.parentTree);
    const contInfo = mustExist(child.continuation, 'child.continuation');
    assert.deepEqual(
      Object.keys(contInfo).sort(),
      ['parentRunId', 'rootRunId', 'depth', 'sessionId', 'sessionAgeMs', 'cacheLikelyWarm'].sort(),
    );
    assert.equal(contInfo.rootRunId, first.runId);
    assert.equal(contInfo.depth, 1);
    assert.equal(child.sessionId, first.sessionId);
    const logs = fs.readFileSync(child.logsPath, 'utf8');
    const firstLine = mustExist(logs.split('\n')[0], 'first log line');
    assert.match((JSON.parse(firstLine) as { raw: string }).raw, /^continue: parent /);
    assert.match(logs, /spawn: .*resume/);
  });
});

test('5: missing worktree produces a rejected child', async () => {
  const s = setup();
  const p = await s.run();
  removeWorktree(s.repo, store.readMeta(p.runId).worktree);
  const c = await s.cont(p.runId);
  assert.equal(c.status, 'rejected');
  assert.equal(mustExist(c.errors[0]).type, 'continue-worktree-gone');
  assert.equal(store.readMeta(c.runId).parentRunId, p.runId);
});

test('6: runtimes without sessions, direct-api and dirty/no-git parents are unsupported', async () => {
  const s = setup();
  const p = await s.run();
  const fakeRuntime = getFakeRuntime(s);
  const session = fakeRuntime.session;
  await assertAllAsync([undefined, null] as const, async (value) => {
    fakeRuntime.session = value;
    const error = mustExist((await s.cont(p.runId)).errors[0]);
    assert.equal(error.type, 'continue-unsupported');
    assert.match(error.message, /runtime "fake" has no session.resumeArgs/);
    assert.doesNotMatch(error.message, /isolation/);
  });
  fakeRuntime.session = session;
  const metaChangeCases: Array<{ change: Partial<RunMeta>; runtimeOverride?: string; reason: RegExp }> = [
    { change: { runtime: 'api' }, runtimeOverride: 'api', reason: /in-process.*direct-api/ },
    { change: { request: { ...store.readMeta(p.runId).request, dirty: true } }, reason: /dirty snapshot/ },
    { change: { baseCommit: 'no-git' }, reason: /non-Git workspace/ },
  ];
  await assertAllAsync(metaChangeCases, async ({ change, runtimeOverride, reason }) => {
    const before = store.readMeta(p.runId);
    store.updateMeta(p.runId, change);
    const env = mustExist(store.readEnvelope(p.runId), 'parent envelope');
    store.writeEnvelope(p.runId, { ...env, runtime: runtimeOverride ?? env.runtime });
    const error = mustExist((await s.cont(p.runId)).errors[0]);
    assert.equal(error.type, 'continue-unsupported');
    assert.match(error.message, reason);
    store.updateMeta(p.runId, before);
    store.writeEnvelope(p.runId, env);
  });
  const missing = await executeContinue(
    { parentRunId: p.runId, cwd: s.repo, policy: 'review', brief: 'follow up' },
    s.cfg,
    {},
  );
  const missingErr = mustExist(missing.errors[0]);
  assert.equal(missingErr.type, 'continue-unsupported');
  assert.match(missingErr.message, /runtime "fake" is not configured/);
  store.writeEnvelope(p.runId, { ...p, status: 'rejected' });
  const rejected = await s.cont(p.runId);
  const rejectedErr = mustExist(rejected.errors[0]);
  assert.equal(rejectedErr.type, 'continue-unsupported');
  assert.match(rejectedErr.message, /was rejected/);
});

test('7: missing backend session fails without cold fallback', async () => {
  const s = setup();
  const p = await s.run();
  store.updateMeta(p.runId, { session: { id: 'unknown-id', source: 'parsed' } });
  const c = await s.cont(p.runId);
  assert.equal(c.status, 'failed');
  assert.equal(mustExist(c.errors[0]).type, 'continue-session-not-found');
  assert.equal(mustExist(fs.readFileSync(c.logsPath, 'utf8').match(/spawn:/g)).length, 1);
});

test('OpenCode resume rejects a newly created session and preserves the requested session id', async () => {
  const s = setup();
  const script = fileURLToPath(new URL('./fixtures/fake-opencode-session-worker.mjs', import.meta.url));
  const fakeProvider = mustExist(s.cfg.providers.fake);
  fakeProvider.protocol = 'opencode';
  fakeProvider.auth = 'subscription';
  fakeProvider.defaultRuntime = 'opencode';
  mustExist(s.cfg.workers.fake).runtime = 'opencode';
  mustExist(s.cfg.runtimes).opencode = {
    command: 'node',
    args: [script],
    prompt: { mode: 'argv-last' },
    parser: 'builtin:opencode-run-json-events',
    env: { FAKE_SESSIONS: path.join(s.home, 'oc-sessions') },
    session: { preassign: 'none', resumeArgs: [script, '--session', '{{session.id}}'] },
  };
  const first = await s.run();
  assert.equal(first.status, 'completed', first.stopReason);
  const child = await s.cont(first.runId);
  assert.equal(child.status, 'completed', child.stopReason);
  assert.equal(child.sessionId, first.sessionId);
  assert.match(child.summary, /PELICAN/);
  const requested = 'unknown-opencode-session';
  store.updateMeta(child.runId, { session: { id: requested, source: 'parsed' } });
  const failed = await s.cont(child.runId, 'WRITE unexpected.txt fresh', { policy: 'auto' });
  assert.equal(failed.status, 'failed', failed.stopReason);
  assert.equal(mustExist(failed.errors[0]).type, 'continue-session-not-found');
  assert.match(failed.stopReason, /instead of requested session unknown-opencode-session/);
  assert.equal(failed.sessionId, requested);
  assert.equal(mustExist(store.readMeta(failed.runId).session).id, requested);
  assert.equal(failed.changes.applied, false);
  assert.equal(mustExist(fs.readFileSync(failed.logsPath, 'utf8').match(/spawn:/g)).length, 1);
});

test('OpenCode 2 checks session existence before a CLI can recreate the same id', async () => {
  const s = setup();
  const script = fileURLToPath(new URL('./fixtures/fake-opencode-cli.mjs', import.meta.url));
  const fixture = createOpencodeVersionCommand('opencode v2.0.28', script);
  const commandLog = path.join(s.home, 'oc-commands');
  Object.assign(mustExist(s.cfg.providers.fake), {
    protocol: 'opencode',
    auth: 'subscription',
    defaultRuntime: 'opencode',
  });
  mustExist(s.cfg.workers.fake).runtime = 'opencode';
  const ocEnv: Record<string, string> = {
    FAKE_SESSIONS: path.join(s.home, 'oc-sessions'),
    FAKE_OC_COMMAND_LOG: commandLog,
  };
  mustExist(s.cfg.runtimes).opencode = {
    command: fixture.command,
    args: ['run'],
    prompt: { mode: 'argv-last' },
    parser: 'builtin:opencode-run-json-events',
    env: ocEnv,
    session: { preassign: 'none', resumeArgs: ['run', '--session', '{{session.id}}'] },
  };
  const first = await s.run('secret word is PELICAN WRITE a.txt one');
  assert.equal(first.status, 'completed', first.stopReason);
  const child = await s.cont(first.runId);
  assert.equal(child.status, 'completed', child.stopReason);
  assert.equal(child.sessionId, first.sessionId);
  const requested = 'unknown-session-with-same-id';
  store.updateMeta(child.runId, { session: { id: requested, source: 'parsed' } });
  const failed = await s.cont(child.runId, 'WRITE unexpected.txt fresh');
  assert.equal(failed.status, 'failed', failed.stopReason);
  assert.equal(mustExist(failed.errors[0]).type, 'continue-session-not-found');
  assert.equal(failed.sessionId, requested);
  assert.equal(fs.existsSync(path.join(store.readMeta(first.runId).worktree, 'unexpected.txt')), false);
  assert.doesNotMatch(fs.readFileSync(failed.logsPath, 'utf8'), /spawn:|private-export-content/);
  ocEnv.FAKE_OC_EXPORT_ERROR = '1';
  const unavailable = await s.cont(failed.runId);
  assert.equal(unavailable.status, 'failed');
  assert.equal(mustExist(unavailable.errors[0]).type, 'internal');
  const commands = fs.readFileSync(commandLog, 'utf8').trim().split('\n');
  assert.equal(commands.filter((line) => line.startsWith('run ')).length, 2);
  assert.equal(commands.filter((line) => line === 'session export').length, 3);
  assert.doesNotMatch(fs.readFileSync(child.logsPath, 'utf8'), /private-export-content/);
});

test('packaged Claude missing-session diagnostic produces the continuation error without fallback', async () => {
  const s = setup();
  const fakeRuntime = getFakeRuntime(s);
  mustExist(fakeRuntime.env).FAKE_MISSING_SESSION_ERROR = 'No conversation found with session ID:';
  const claudeSession = mustExist(mustExist(loadPackagedRuntimes().claude).session);
  mustExist(fakeRuntime.session).notFoundPattern = claudeSession.notFoundPattern;
  const parent = await s.run();
  store.updateMeta(parent.runId, { session: { id: 'unknown-id', source: 'parsed' } });
  const child = await s.cont(parent.runId);
  assert.equal(child.status, 'failed');
  assert.equal(mustExist(child.errors[0]).type, 'continue-session-not-found');
  assert.equal(mustExist(fs.readFileSync(child.logsPath, 'utf8').match(/spawn:/g)).length, 1);
});

test('a successful answer quoting a missing-session diagnostic remains completed', async () => {
  const s = setup();
  const p = await s.run('The literal diagnostic is no session.\nWRITE a.txt one');
  const c = await s.cont(p.runId);
  assert.match(c.summary, /no session/);
  assert.equal(c.status, 'completed', c.stopReason);
});

test('6: an actual direct-api run cannot continue', async () => {
  const s = setup();
  await withHttpServer(
    (_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: 'DONE' } }] }));
    },
    async (port) => {
      s.cfg.providers.local = {
        kind: 'openai-compatible',
        protocol: 'openai',
        auth: 'none',
        baseUrl: `http://127.0.0.1:${port}/v1`,
      };
      s.cfg.workers.local = { provider: 'local', runtime: 'api', model: 'test-model' };
      const parent = await s.run('reply DONE', { workerId: 'local' });
      assert.equal(parent.status, 'completed');
      const child = await s.cont(parent.runId);
      assert.equal(child.status, 'rejected');
      assert.equal(mustExist(child.errors[0]).type, 'continue-unsupported');
      const cli = runCli(s, ['continue', parent.runId, '-m', 'follow up', '--json']);
      assert.equal(cli.status, 3, cli.stderr);
      assert.equal((JSON.parse(cli.stdout) as Envelope).errors[0]?.type, 'continue-unsupported');
    },
  );
});

test('8: a held chain slot rejects continuation and releasing it allows continuation', async () => {
  const s = setup();
  const p = await s.run();
  await withHeldSlot(`continue-${store.currentProjectKey()}-${p.runId}`, 'holder', async () => {
    assert.equal(mustExist((await s.cont(p.runId)).errors[0]).type, 'continue-locked');
  });
  assert.equal((await s.cont(p.runId)).status, 'completed');
  assert.equal(fs.existsSync(path.join(path.dirname(p.logsPath), 'continue.lock')), false);
});

test('obsolete empty and malformed continue.lock files do not block continuation', async () => {
  await assertAllAsync(['', 'not a process id'], async (contents) => {
    const s = setup();
    const parent = await s.run();
    const lock = path.join(path.dirname(parent.logsPath), 'continue.lock');
    fs.writeFileSync(lock, contents);
    const child = await s.cont(parent.runId);
    assert.equal(child.status, 'completed', child.stopReason);
    assert.equal(fs.readFileSync(lock, 'utf8'), contents);
  });
});

test('9: non-head rejects with the actual head ID; rejected children are ignored', async () => {
  const s = setup();
  const p = await s.run();
  const c = await s.cont(p.runId);
  const rejected = await s.cont(p.runId);
  assert.equal(mustExist(rejected.errors[0]).type, 'continue-not-chain-head');
  assert.match(rejected.stopReason, new RegExp(c.runId));
  assert.equal(store.chainHead(p.runId).id, c.runId);
  assert.equal(mustExist((await s.cont(c.runId, 'WRITE c.txt three')).continuation).depth, 2);
});

test('11: session age changes cache warmth at the configured threshold', async () => {
  const cases: ReadonlyArray<readonly [number, boolean]> = [
    [10, false],
    [1, true],
  ];
  await assertAllAsync(cases, async ([minutes, warm]) => {
    const s = setup();
    const p = await s.run();
    store.updateMeta(p.runId, { endedAt: new Date(Date.now() - minutes * 60_000).toISOString() });
    let notice: NonNullable<Envelope['continuation']> | undefined;
    const c = await s.cont(p.runId, 'WRITE b.txt two', {
      onStart: (info) => {
        notice = info;
      },
    });
    const contInfo = mustExist(c.continuation);
    assert.equal(contInfo.cacheLikelyWarm, warm);
    assert.equal(mustExist(notice).cacheLikelyWarm, warm);
    assert.ok(contInfo.sessionAgeMs >= minutes * 60_000);
  });
});

test('12: a manually killed parent retains its session and can continue', async () => {
  const s = setup();
  mustExist(getFakeRuntime(s).args).push('--wait');
  const running = s.run();
  const meta = mustExist(
    await waitForRunningSession(store.listRuns),
    'worker reached running with a persisted session',
  );
  const pid = mustExist(meta.pid, 'meta.pid');
  store.requestKill(meta.id);
  await killTree(pid);
  const p = await running;
  assert.equal(p.status, 'killed-manual');
  assert.equal((await s.cont(p.runId)).status, 'completed');
});

test('13: continue uses the actual fallback worker/model and has one candidate', async () => {
  const s = setup();
  const fakeWorker = mustExist(s.cfg.workers.fake);
  s.cfg.workers.first = { ...fakeWorker, runtime: 'failing', model: 'first-model', fallback: 'fake' };
  const fakeRuntime = getFakeRuntime(s);
  mustExist(s.cfg.runtimes).failing = { ...fakeRuntime, env: { ...fakeRuntime.env, FAKE_FAIL: '1' } };
  const p = await s.run(undefined, { workerId: 'first', effortOverride: 'low' });
  assert.equal(p.workerId, 'fake');
  const c = await s.cont(p.runId);
  assert.equal(c.workerId, 'fake');
  assert.equal(store.readMeta(c.runId).reasoningEffort, 'low');
  const logs = fs.readFileSync(c.logsPath, 'utf8');
  assert.match(logs, /spawn: .*--model model/);
  assert.doesNotMatch(logs, /first-model/);
});

test('missing ID, disabled worker and active chain are rejected with their specific errors', async () => {
  const s = setup();
  const p = await s.run();
  const original = store.readMeta(p.runId);
  store.updateMeta(p.runId, { session: undefined });
  assert.equal(mustExist((await s.cont(p.runId)).errors[0]).type, 'continue-no-session');
  store.updateMeta(p.runId, original);
  const modelCfg = mustExist(mustExist(mustExist(s.cfg.providers.fake).models).model);
  modelCfg.disabled = true;
  assert.equal(mustExist((await s.cont(p.runId)).errors[0]).type, 'continue-worker-unavailable');
  delete modelCfg.disabled;
  store.updateMeta(p.runId, { state: 'running' });
  assert.equal(mustExist((await s.cont(p.runId)).errors[0]).type, 'continue-locked');
});

test('transient retry uses the incremental patch rather than the already nonempty cumulative patch', async () => {
  const s = setup();
  const p = await s.run();
  s.cfg.defaults.retries.server = 1;
  mustExist(getFakeRuntime(s).env).FAKE_RETRY_FILE = path.join(s.home, 'retry-once');
  const c = await s.cont(p.runId);
  assert.equal(c.status, 'completed', c.stopReason);
  assert.equal(mustExist(fs.readFileSync(c.logsPath, 'utf8').match(/spawn:/g)).length, 2);
  assert.match(fs.readFileSync(mustExist(c.changes.incrementalPatchFile), 'utf8'), /b.txt/);
});

test('2: apply child cumulatively and undo both files; applying its parent conflicts', async () => {
  const s = setup();
  const p = await s.run();
  const c = await s.cont(p.runId);
  assert.equal(applyRun(c.runId, s.cfg).changes.appliedPatchKind, 'cumulative');
  assert.equal(fs.readFileSync(path.join(s.repo, 'a.txt'), 'utf8'), 'one');
  assert.equal(fs.readFileSync(path.join(s.repo, 'b.txt'), 'utf8'), 'two');
  assert.throws(
    () => applyRun(p.runId, s.cfg),
    (err: unknown) => errorField(err, 'type') === 'apply-chain-conflict',
  );
  undoRun(c.runId);
  assert.equal(fs.existsSync(path.join(s.repo, 'a.txt')), false);
  assert.equal(fs.existsSync(path.join(s.repo, 'b.txt')), false);
});

test('3,4: apply keeps the session worktree; child applies incrementally and undo uses that patch', async () => {
  const s = setup();
  const p = await s.run();
  applyRun(p.runId, s.cfg);
  assert.ok(fs.existsSync(store.readMeta(p.runId).worktree));
  const c = await s.cont(p.runId);
  assert.equal(c.status, 'completed');
  assert.equal(applyRun(c.runId, s.cfg).changes.appliedPatchKind, 'incremental');
  assert.throws(
    () => applyRun(p.runId, s.cfg),
    (err: unknown) => errorField(err, 'type') === 'apply-chain-conflict',
  );
  const next = await s.cont(c.runId, 'WRITE c.txt three');
  assert.throws(
    () => applyRun(next.runId, s.cfg),
    (err: unknown) => errorField(err, 'type') === 'apply-chain-conflict',
  );
  undoRun(c.runId);
  assert.equal(fs.readFileSync(path.join(s.repo, 'a.txt'), 'utf8'), 'one');
  assert.equal(fs.existsSync(path.join(s.repo, 'b.txt')), false);
  assert.throws(
    () => applyRun(next.runId, s.cfg),
    (err: unknown) => errorField(err, 'type') === 'apply-chain-conflict',
  );
  undoRun(p.runId);
  applyRun(next.runId, s.cfg);
  undoRun(next.runId);
  assertAll(['a.txt', 'b.txt', 'c.txt'], (name) => {
    assert.equal(fs.existsSync(path.join(s.repo, name)), false);
  });
});

test('undo refuses applied descendants and names them while unapplied descendants do not block it', async () => {
  const s = setup();
  const parent = await s.run();
  applyRun(parent.runId, s.cfg);
  const child = await s.cont(parent.runId);
  applyRun(child.runId, s.cfg);
  const unapplied = await s.cont(child.runId, 'WRITE c.txt three');
  assert.equal(unapplied.status, 'completed', unapplied.stopReason);
  assert.throws(
    () => undoRun(parent.runId),
    (error: unknown) => {
      assert.equal(errorField(error, 'type'), 'apply-chain-conflict');
      const message = String(errorField(error, 'message'));
      assert.match(message, new RegExp(`dlg undo ${child.runId}`));
      assert.ok(!message.includes(unapplied.runId));
      return true;
    },
  );
  const blocked = runCli(s, ['undo', parent.runId, '--json']);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, new RegExp(`dlg undo ${child.runId}`));
  assert.ok(!blocked.stderr.includes(unapplied.runId));
  assert.equal(mustExist(store.readEnvelope(parent.runId)).changes.applied, true);
  assert.equal(mustExist(store.readEnvelope(child.runId)).changes.applied, true);
  assert.equal(fs.readFileSync(path.join(s.repo, 'a.txt'), 'utf8'), 'one');
  assert.equal(fs.readFileSync(path.join(s.repo, 'b.txt'), 'utf8'), 'two');
  undoRun(child.runId);
  undoRun(parent.runId);
  assertAll(['a.txt', 'b.txt', 'c.txt'], (name) => {
    assert.equal(fs.existsSync(path.join(s.repo, name)), false);
  });
});

test('retention: keep-unfinished preserves sessions; clean uses head endedAt and keeps receipts', async () => {
  const s = setup();
  s.cfg.defaults.worktreeRetention = 'keep-unfinished';
  const p = await s.run();
  const root = store.readMeta(p.runId);
  assert.ok(fs.existsSync(root.worktree));
  const old = new Date(Date.now() - 25 * 3_600_000).toISOString();
  store.updateMeta(p.runId, { endedAt: old });
  const c = await s.cont(p.runId);
  assert.deepEqual(store.readMeta(c.runId).session, root.session);
  assert.equal(store.readMeta(c.runId).rootRunId, p.runId);
  assert.equal(store.reapWorktrees(s.cfg).dropped, 0);
  const configDir = path.join(path.dirname(p.logsPath), 'claude-config-test');
  fs.mkdirSync(configDir);
  const rootSession = mustExist(root.session, 'root.session');
  store.updateMeta(p.runId, { session: { ...rootSession, configDir } });
  store.updateMeta(c.runId, { endedAt: old });
  assert.equal(store.reapWorktrees(s.cfg).dropped, 1);
  assert.equal(fs.existsSync(root.worktree), false);
  assert.equal(fs.existsSync(configDir), false);
  assert.ok(store.readEnvelope(p.runId));
  assert.ok(store.readEnvelope(c.runId));
  assert.equal(store.reapWorktrees(s.cfg).dropped, 0);
});

test('retention: zero extra retention and on-finish remove completed worktrees immediately', async () => {
  const cases: ReadonlyArray<{ retention: 'keep-unfinished' | 'on-finish'; keepWorktreeMs: number }> = [
    { retention: 'keep-unfinished', keepWorktreeMs: 0 },
    { retention: 'on-finish', keepWorktreeMs: 3_600_000 },
  ];
  await assertAllAsync(cases, async ({ retention, keepWorktreeMs }) => {
    const s = setup();
    s.cfg.defaults.worktreeRetention = retention;
    s.cfg.defaults.continue.keepWorktreeMs = keepWorktreeMs;
    const p = await s.run();
    assert.equal(fs.existsSync(store.readMeta(p.runId).worktree), false);
    assert.equal(mustExist((await s.cont(p.runId)).errors[0]).type, 'continue-worktree-gone');
  });
});

test('prune treats chains as units, protects active members and removes descendants before root', async () => {
  const s = setup();
  s.cfg.defaults.keepRuns = 1;
  const p = await s.run();
  const c = await s.cont(p.runId);
  assert.ok(store.readMeta(p.runId));
  assert.ok(store.readMeta(c.runId));
  store.updateMeta(c.runId, { state: 'running' });
  const newer = await s.run();
  assert.ok(store.readMeta(p.runId));
  assert.equal(store.reapWorktrees(s.cfg).skippedActive, 1);
  store.updateMeta(c.runId, { state: 'done' });
  const removed = store.pruneRuns(1);
  assert.ok(removed.includes(p.runId));
  assert.ok(removed.includes(c.runId));
  assert.ok(removed.indexOf(c.runId) < removed.indexOf(p.runId));
  assert.ok(store.readMeta(newer.runId));
});

test('auto policy applies a continuation incrementally and preserves the live session worktree', async () => {
  const s = setup();
  s.cfg.defaults.worktreeRetention = 'keep-unfinished';
  const p = await s.run(undefined, { policy: 'auto' });
  assert.equal(p.changes.applied, true);
  const c = await s.cont(p.runId, undefined, { policy: 'auto' });
  assert.equal(c.changes.applied, true);
  assert.equal(c.changes.appliedPatchKind, 'incremental');
  assert.ok(fs.existsSync(store.readMeta(p.runId).worktree));
  undoRun(c.runId);
  undoRun(p.runId);
});

test('CLI 10,14: --last ignores rejected runs, selects newest createdAt; status/result/logs show continuation', () => {
  const s = setup();
  const first = runCli(s, ['run', '-w', 'fake', '--task', 'secret word is PELICAN\nWRITE a.txt one', '--json']);
  assert.equal(first.status, 0, first.stderr);
  const p = JSON.parse(first.stdout) as Envelope;
  const second = runCli(s, ['continue', '--last', '--task', 'what was the secret word? WRITE b.txt two', '--json']);
  assert.equal(second.status, 0, second.stderr);
  const c = JSON.parse(second.stdout) as Envelope;
  assert.match(c.summary, /PELICAN/);
  assert.equal(mustExist(c.continuation).parentRunId, p.runId);
  assert.equal(runCli(s, ['continue', p.runId, '-m', 'old head', '--json']).status, 3);
  const again = runCli(s, ['continue', '--last', '-m', 'remember the word', '--json']);
  assert.equal(again.status, 0, again.stderr);
  const next = JSON.parse(again.stdout) as Envelope;
  const nextCont = mustExist(next.continuation);
  assert.equal(nextCont.parentRunId, c.runId);
  assert.equal(nextCont.depth, 2);
  assert.equal(nextCont.rootRunId, p.runId);
  assert.equal(typeof nextCont.sessionAgeMs, 'number');
  assert.equal(nextCont.sessionId, p.sessionId);
  assert.match(runCli(s, ['status']).stdout, new RegExp(`↳ continues ${c.runId}`));
  const status = runCli(s, ['status', next.runId]);
  assert.match(status.stdout, /chain:/);
  assert.match(status.stdout, /applied=false/);
  assert.match(status.stdout, /session age:/);
  const result = runCli(s, ['result', next.runId]);
  assert.match(result.stdout, /continuation:/);
  assert.match(result.stdout, /incremental diff:/);
  const logs = runCli(s, ['logs', next.runId, '--tail', '1000']);
  assert.match(logs.stdout, /continue: parent/);
  assert.match(logs.stdout, /spawn: .*resume/);
  const latest = runCli(s, ['run', '-w', 'fake', '-m', 'secret word is NEWEST\nWRITE d.txt four', '--json']);
  assert.equal(latest.status, 0, latest.stderr);
  const newest = runCli(s, ['continue', '--last', '-m', 'what was the secret word?', '--json']);
  assert.equal(newest.status, 0, newest.stderr);
  const newestEnv = JSON.parse(newest.stdout) as Envelope;
  assert.equal(mustExist(newestEnv.continuation).parentRunId, (JSON.parse(latest.stdout) as Envelope).runId);
  assert.match(newestEnv.summary, /NEWEST/);
  const badArgSets: string[][] = [
    [p.runId, '--last', '-m', 'text'],
    ['-m', 'text'],
    [next.runId],
    [next.runId, '-w', 'fake', '-m', 'text'],
    [next.runId, '--tier', 'x', '-m', 'text'],
    [next.runId, '--dirty', '-m', 'text'],
    [next.runId, '-m', 'one', '--task', 'two'],
    [next.runId, '-m', 'text', '--budget', 'garbage'],
    [next.runId, '-m', 'text', '--policy', 'garbage'],
  ];
  assertAll(badArgSets, (args) => {
    assert.equal(runCli(s, ['continue', ...args]).status, 2, args.join(' '));
  });
});

test('CLI 11: file/budget/effort/policy options, human cache warning and JSON-only cache state', () => {
  const s = setup();
  const first = runCli(s, ['run', '-w', 'fake', '-m', 'secret word is PELICAN\nWRITE a.txt one', '--json']);
  assert.equal(first.status, 0, first.stderr);
  const p = JSON.parse(first.stdout) as Envelope;
  store.updateMeta(p.runId, { endedAt: new Date(Date.now() - 60_000).toISOString() });
  const warm = runCli(s, ['continue', p.runId, '-m', 'WRITE b.txt two']);
  assert.equal(warm.status, 0, warm.stderr);
  assert.match(warm.stderr, /session age 1m/);
  assert.doesNotMatch(warm.stderr, /warning:/);
  const head = store.chainHead(p.runId);
  store.updateMeta(head.id, { endedAt: new Date(Date.now() - 600_000).toISOString() });
  const brief = path.join(s.home, 'followup.md');
  fs.writeFileSync(brief, 'WRITE c.txt three');
  editConfig(s, (raw) => {
    readNestedRecord(raw, 'defaults').policy = 'auto';
  });
  const stale = runCli(s, [
    'continue',
    head.id,
    '-f',
    brief,
    '--budget',
    '1m',
    '--effort',
    'low',
    '--policy',
    'review',
  ]);
  assert.equal(stale.status, 0, stale.stderr);
  assert.match(stale.stderr, /warning: session idle .* > 5m/);
  const child = store.chainHead(p.runId);
  assert.equal(child.reasoningEffort, 'low');
  assert.equal(child.request.budget.wallClockMs, 60_000);
  assert.equal(mustExist(store.readEnvelope(child.id)).changes.applied, false);
  store.updateMeta(child.id, { endedAt: new Date(Date.now() - 600_000).toISOString() });
  const json = runCli(s, ['continue', child.id, '--task', 'what was the secret word?', '--policy', 'review', '--json']);
  assert.equal(json.status, 0, json.stderr);
  const jsonEnv = JSON.parse(json.stdout) as Envelope;
  assert.equal(mustExist(jsonEnv.continuation).cacheLikelyWarm, false);
  assert.doesNotMatch(json.stderr, /warning:|session age/);
  assert.equal('warnings' in jsonEnv, false);
  const last = jsonEnv.runId;
  assert.equal(runCli(s, ['gc', '--json']).status, 0);
  assert.ok(fs.existsSync(store.readMeta(p.runId).worktree));
  assert.equal(runCli(s, ['apply', last, '--json']).status, 0);
  assert.ok(fs.existsSync(path.join(s.repo, 'a.txt')));
  assert.ok(fs.existsSync(path.join(s.repo, 'c.txt')));
  assert.equal(runCli(s, ['undo', last, '--json']).status, 0);
  assert.equal(fs.existsSync(path.join(s.repo, 'a.txt')), false);
  const cleaned = runCli(s, ['clean', '--worktrees', '--json']);
  assert.equal(cleaned.status, 0);
  assert.equal((JSON.parse(cleaned.stdout) as { dropped: number }).dropped, 1);
  assert.ok(store.readEnvelope(last));
});

test('CLI: rejection types exit 3; backend session not found exits 4', async () => {
  const s = setup();
  const first = runCli(s, ['run', '-w', 'fake', '-m', 'WRITE a.txt one', '--json']);
  assert.equal(first.status, 0, first.stderr);
  const p = JSON.parse(first.stdout) as Envelope;
  const original = store.readMeta(p.runId);
  const reject = (type: string) => {
    const result = runCli(s, ['continue', p.runId, '-m', 'follow up', '--json']);
    assert.equal(result.status, 3, result.stderr);
    assert.equal((JSON.parse(result.stdout) as Envelope).errors[0]?.type, type);
  };
  store.updateMeta(p.runId, { session: undefined });
  reject('continue-no-session');
  store.updateMeta(p.runId, original);
  await withHeldSlot(`continue-${store.currentProjectKey()}-${p.runId}`, 'cli-holder', async () => {
    reject('continue-locked');
  });
  store.updateMeta(p.runId, { state: 'running', ownerPid: process.pid });
  reject('continue-locked');
  store.updateMeta(p.runId, original);
  editConfig(s, (raw) => {
    const models = readNestedRecord(readNestedRecord(readNestedRecord(raw, 'providers'), 'fake'), 'models');
    readNestedRecord(models, 'model').disabled = true;
  });
  reject('continue-worker-unavailable');
  editConfig(s, (raw) => {
    const models = readNestedRecord(readNestedRecord(readNestedRecord(raw, 'providers'), 'fake'), 'models');
    delete readNestedRecord(models, 'model').disabled;
  });
  let session: unknown;
  editConfig(s, (raw) => {
    const fake = readNestedRecord(readNestedRecord(raw, 'runtimes'), 'fake');
    session = fake.session;
    delete fake.session;
  });
  reject('continue-unsupported');
  editConfig(s, (raw) => {
    readNestedRecord(readNestedRecord(raw, 'runtimes'), 'fake').session = session;
  });
  store.updateMeta(p.runId, { session: { id: 'unknown-id', source: 'parsed' } });
  const missing = runCli(s, ['continue', p.runId, '-m', 'follow up', '--json']);
  assert.equal(missing.status, 4, missing.stderr);
  const failed = JSON.parse(missing.stdout) as Envelope;
  assert.equal(failed.errors[0]?.type, 'continue-session-not-found');
  removeWorktree(s.repo, original.worktree);
  const gone = runCli(s, ['continue', failed.runId, '-m', 'follow up', '--json']);
  assert.equal(gone.status, 3);
  assert.equal((JSON.parse(gone.stdout) as Envelope).errors[0]?.type, 'continue-worktree-gone');
  const dirty = runCli(s, ['run', '-w', 'fake', '--dirty', '-m', 'WRITE dirty.txt dirty', '--json']);
  assert.equal(dirty.status, 0, dirty.stderr);
  const dirtyChild = runCli(s, ['continue', (JSON.parse(dirty.stdout) as Envelope).runId, '-m', 'follow up', '--json']);
  assert.equal(dirtyChild.status, 3);
  assert.equal((JSON.parse(dirtyChild.stdout) as Envelope).errors[0]?.type, 'continue-unsupported');
  const nongit: ContinueSetup = { ...s, repo: fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-continue-nongit-')) };
  const answer = runCli(nongit, ['run', '-w', 'fake', '-m', 'WRITE plain.txt plain', '--json']);
  assert.equal(answer.status, 0, answer.stderr);
  const noGitChild = runCli(nongit, [
    'continue',
    (JSON.parse(answer.stdout) as Envelope).runId,
    '-m',
    'follow up',
    '--json',
  ]);
  assert.equal(noGitChild.status, 3);
  assert.equal((JSON.parse(noGitChild.stdout) as Envelope).errors[0]?.type, 'continue-unsupported');
});
