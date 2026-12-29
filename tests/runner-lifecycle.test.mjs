import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const { loadConfig, saveSecret } = await import('../dist/config.js');
const { executeRun } = await import('../dist/runner.js');
const { buildRuntimeRegistry } = await import('../dist/runtimes/index.js');
const { _assumeBinariesForTest } = await import('../dist/registry.js');
const { acquireSlot } = await import('../dist/semaphore.js');
const { killTree, processAlive } = await import('../dist/proc.js');
const { writeState, readState } = await import('../dist/state.js');
const store = await import('../dist/runstore.js');
_assumeBinariesForTest(['node']);

function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-lifecycle-home-'));
  process.env.DELEGATOR_HOME = home;
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-lifecycle-repo-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
  git('add', '--', 'seed.txt');
  git('commit', '-qm', 'seed');
  fs.writeFileSync(path.join(home, 'providers.yaml'), JSON.stringify({ version: 1,
    defaults: { policy: 'review', worktreeRetention: 'keep', budget: { wallClock: '30s' },
      queueTimeoutSeconds: 1, queuePollSeconds: 1, retries: { server: 0, rateLimit: 0 } },
    providers: { p: { protocol: 'none', auth: 'none', defaultRuntime: 'fake', maxConcurrent: 1, models: { model: {} } } },
    workers: { worker: { provider: 'p', runtime: 'fake', model: 'model', limits: { concurrent: 1 } } },
    runtimes: { fake: { command: 'node', protocol: 'none', auth: ['none', 'api-key'],
      args: ['-e', 'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"DONE"}}))'],
      prompt: { mode: 'stdin' }, parser: 'builtin:codex-exec-json-events' } },
  }));
  const cfg = loadConfig(repo);
  const runtime = buildRuntimeRegistry(cfg).fake;
  const run = () => executeRun({ workerId: 'worker', cwd: repo, policy: 'review', brief: 'Reply DONE.' }, cfg, { fake: runtime });
  return { home, repo, cfg, runtime, run };
}

test('test preload creates an isolated home only when none was supplied', () => {
  const preload = new URL('./setup.mjs', import.meta.url).href;
  const env = { ...process.env };
  delete env.DELEGATOR_HOME;
  const script = 'console.log(JSON.stringify({home:process.env.DELEGATOR_HOME,exists:require("node:fs").existsSync(process.env.DELEGATOR_HOME)}))';
  const created = spawnSync(process.execPath, ['--import', preload, '-e', script], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(created.status, 0, created.stderr);
  const first = JSON.parse(created.stdout);
  assert.equal(path.dirname(first.home), os.tmpdir());
  assert.equal(first.exists, true);
  const supplied = path.join(os.tmpdir(), 'provided-test-home');
  const retained = spawnSync(process.execPath, ['--import', preload, '-e', script], {
    env: { ...env, DELEGATOR_HOME: supplied }, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(retained.status, 0, retained.stderr);
  assert.equal(JSON.parse(retained.stdout).home, supplied);
});

test('an exception during an attempt releases provider and model slots and keeps its worktree', async () => {
  const s = setup();
  s.runtime.buildSpawn = () => { throw new Error('attempt interrupted'); };
  const result = await s.run();
  assert.match(result.stopReason, /attempt interrupted/);
  assert.ok(fs.existsSync(store.readMeta(result.runId).worktree));
  for (const scope of ['p', 'p/model']) {
    const slot = await acquireSlot(scope, { limit: 1, runId: 'probe', queueTimeoutMs: 0, pollMs: 1 });
    try { assert.ok(slot, `${scope} slot remained held`); }
    finally { slot?.release(); }
  }
});

for (const failure of ['metadata', 'guardian']) {
  test(`post-spawn ${failure} failure kills the worker before the attempt ends`, { timeout: 30000 }, async (t) => {
    const s = setup();
    s.cfg.runtimes.fake.args = ['-e', 'setInterval(()=>{},1000)'];
    Object.assign(s.runtime, buildRuntimeRegistry(s.cfg).fake);
    let pid;
    let injected = false;
    if (failure === 'metadata') {
      const write = fs.writeFileSync;
      t.mock.method(fs, 'writeFileSync', function(file, data, ...args) {
        if (!injected && path.basename(String(file)).startsWith('meta.json')) {
          const meta = JSON.parse(String(data));
          if (meta.state === 'running' && meta.pid) {
            pid = meta.pid;
            injected = true;
            throw new Error('post-spawn metadata failure');
          }
        }
        return write.call(this, file, data, ...args);
      });
    } else {
      const spawn = childProcess.spawn;
      t.mock.method(childProcess, 'spawn', function(command, args, options) {
        if (args?.[0] && path.basename(args[0]) === 'guardian.js') {
          injected = true;
          pid = Number(args[2]);
          throw new Error('post-spawn guardian failure');
        }
        return spawn.call(this, command, args, options);
      });
      syncBuiltinESMExports();
    }
    try {
      const result = await s.run();
      assert.equal(injected, true);
      assert.match(result.stopReason, new RegExp(`post-spawn ${failure} failure`));
      assert.ok(pid);
      assert.equal(processAlive(pid), false, 'worker outlived its failed supervision setup');
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      if (pid && processAlive(pid)) await killTree(pid);
    }
  });
}

test('overlapping state publications use separate temporary files, even in one process', (t) => {
  process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-state-publish-'));
  const rename = fs.renameSync;
  const temporaries = [];
  t.mock.method(fs, 'renameSync', function(from, to) {
    if (path.basename(String(to)) === 'state.json') {
      temporaries.push(String(from));
      if (temporaries.length === 1) writeState({ keyCursor: { inner: 2 } });
    }
    return rename.call(this, from, to);
  });
  writeState({ keyCursor: { outer: 1 } });
  assert.equal(new Set(temporaries).size, 2);
  for (const file of temporaries) assert.ok(path.basename(file).includes(String(process.pid)));
  assert.deepEqual(readState(), { keyCursor: { outer: 1 } });
});

for (const mode of ['spawn', 'in-process']) {
  test(`a completed ${mode} result survives a breaker persistence failure`, async (t) => {
    const s = setup();
    let completed = false;
    if (mode === 'in-process') {
      s.runtime.execute = async () => {
        completed = true;
        return { status: 'completed', summary: 'DONE', stopReason: 'done', errType: 'internal', failure: null };
      };
    } else {
      const summary = s.runtime.finalSummary;
      s.runtime.finalSummary = (...args) => { completed = true; return summary(...args); };
    }
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', function(from, to) {
      if (completed && path.basename(String(to)) === 'state.json') throw new Error('accounting storage unavailable');
      return rename.call(this, from, to);
    });
    const result = await s.run();
    assert.equal(result.status, 'completed', result.stopReason);
    assert.equal(result.summary, 'DONE');
    assert.match(fs.readFileSync(result.logsPath, 'utf8'), /warning: .*accounting/i);
  });
}

test('a provider failure survives a cooldown persistence failure', async (t) => {
  const s = setup();
  s.cfg.providers.p.auth = 'api-key';
  saveSecret('p', 'test-key-one');
  saveSecret('p', 'test-key-two', { append: true });
  let completed = false;
  let writes = 0;
  s.runtime.execute = async () => {
    completed = true;
    return { status: 'failed', summary: 'rate limited', stopReason: 'rate limited', errType: 'rate-limit',
      failure: { class: 'rate-limit', reason: 'rate limited' } };
  };
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', function(from, to) {
    if (completed && path.basename(String(to)) === 'state.json' && ++writes === 2) throw new Error('cooldown storage unavailable');
    return rename.call(this, from, to);
  });
  const result = await s.run();
  assert.equal(writes, 2);
  assert.equal(result.status, 'failed');
  assert.equal(result.errors[0].type, 'rate-limit');
  assert.match(fs.readFileSync(result.logsPath, 'utf8'), /warning: .*accounting/i);
});
