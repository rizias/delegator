import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-gc-deps-home-'));

const { copyNodeModules, provisionNodeModules, depsPathspec } = await import('../dist/deps.js');
const { createWorktree, removeWorktree } = await import('../dist/worktree.js');
const { dirSizeBytes, projectKey, worktreeDir, gcStatePath } = await import('../dist/paths.js');
const { tryAcquireSlot } = await import('../dist/semaphore.js');
const { executeRun, applyRun } = await import('../dist/runner.js');
const { _assumeBinariesForTest } = await import('../dist/registry.js');
const store = await import('../dist/runstore.js');

_assumeBinariesForTest(['node']);

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
}

function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-gc-deps-repo-'));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.excludesFile', path.join(repo, '.git', 'info', 'exclude'));
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'seed');
  return repo;
}

function makeCfg(overrides = {}) {
  return {
    version: 1,
    defaults: {
      policy: 'review',
      budget: { wallClockMs: 60_000 },
      checkpointSeconds: 90,
      stallSeconds: 120,
      silenceKillSeconds: 300,
      keepRuns: 0,
      worktreeRetention: 'keep-unfinished',
      deps: { mode: 'copy', copyConcurrency: 16 },
      continue: { keepWorktreeMs: 3_600_000, cacheTtlWarnMs: 300_000 },
      worktrees: {
        maxBytes: 20 * 1024 ** 3,
        gcIntervalMs: 3_600_000,
        abandonedUnfinishedMs: 72 * 3_600_000,
        autoGc: false,
      },
      queueTimeoutSeconds: 5,
      queuePollSeconds: 1,
      autoApply: { maxFiles: 10, maxLines: 400 },
      retries: { rateLimit: 0, server: 0 },
      breaker: { failures: 3, cooldownMs: 600_000 },
      keyCooldownMs: 900_000,
      ...(overrides.defaults ?? {}),
    },
    privacy: { sensitivePaths: [] },
    runtimes: overrides.runtimes ?? {},
    providers: overrides.providers ?? {},
    workers: overrides.workers ?? {},
    tiers: {},
  };
}

function seedModernRun(repo, id, opts = {}) {
  store.setRunsProject(repo);
  const createdAt = opts.createdAt ?? new Date(opts.endedAtMs ?? Date.now()).toISOString();
  const endedAt = opts.endedAtMs !== undefined ? new Date(opts.endedAtMs).toISOString() : createdAt;
  const created = store.createRun({
    id,
    createdAt,
    endedAt: opts.state === 'running' ? undefined : endedAt,
    state: opts.state ?? 'done',
    request: { cwd: repo, policy: 'review', budget: { wallClockMs: 60_000 } },
    workerId: 'codex/sim',
    providerId: 'p',
    runtime: opts.runtime ?? 'codex',
    worktree: '',
    baseCommit: '',
    ownerPid: opts.ownerPid ?? process.pid,
    session: opts.session === null ? undefined : (opts.session ?? { id: `ses_${id}`, source: 'parsed' }),
  }, 'brief');
  assert.equal(created.id, id);
  const { dir, baseCommit } = createWorktree(repo, id);
  if (opts.payloadBytes) {
    fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(opts.payloadBytes, 0x61));
  }
  const meta = store.updateMeta(id, {
    worktree: dir,
    baseCommit,
    checkout: {
      kind: 'present',
      protocolVersion: 2,
      rootRunId: id,
      worktree: dir,
      lastUsedAt: endedAt,
      sizeBytes: null,
      retention: opts.retention ?? 'keep-unfinished',
      continueTtlMs: opts.continueTtlMs ?? 3_600_000,
    },
  });
  const patchText = opts.patch ?? '';
  const patchFile = patchText ? store.writePatch(id, patchText) : undefined;
  if (opts.state !== 'running') {
    store.writeEnvelope(id, {
      envelopeVersion: 1,
      runId: id,
      status: opts.status ?? 'completed',
      workerId: 'codex/sim',
      runtime: opts.runtime ?? 'codex',
      summary: 'ok',
      changes: {
        diffStat: patchText ? '1 file changed, 1 insertion(+)' : '',
        filesTouched: patchText ? ['seed.txt'] : [],
        patchFile,
        applied: Boolean(opts.applied),
      },
      verification: {
        build: { status: 'skipped' },
        test: { status: 'skipped' },
        lint: { status: 'skipped' },
      },
      usage: { wallClockMs: 10 },
      stopReason: 'worker finished',
      errors: [],
      logsPath: store.eventsPath(id),
      worktree: dir,
    });
  }
  return { meta, dir };
}

test('provisionNodeModules mode=none skips copying and writes no marker', async (t) => {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
  const { dir } = createWorktree(repo, 'dlg_nodeps');
  t.after(() => removeWorktree(repo, dir));

  const res = await provisionNodeModules({ repo, worktree: dir, mode: 'none', copyConcurrency: 16 });
  assert.deepEqual(res, { kind: 'skipped' });
  assert.equal(fs.existsSync(path.join(dir, 'node_modules')), false);
  assert.deepEqual(depsPathspec(dir), []);
});

test('copyNodeModules copies in bounded parallel pool with COPYFILE_FICLONE flag', async (t) => {
  const repo = makeRepo();
  for (let i = 0; i < 12; i++) {
    const file = path.join(repo, 'node_modules', `pkg-${i}`, 'index.js');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `module.exports = ${i};\n`);
  }
  const { dir } = createWorktree(repo, 'dlg_parcopy');
  t.after(() => removeWorktree(repo, dir));

  const original = fs.promises.copyFile;
  let inFlight = 0;
  let maxInFlight = 0;
  let sawFiclone = 0;
  t.mock.method(fs.promises, 'copyFile', async (from, to, mode) => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    if (mode === fs.constants.COPYFILE_FICLONE) sawFiclone += 1;
    await new Promise((r) => setTimeout(r, 5));
    try {
      return await original(from, to, mode);
    } finally {
      inFlight -= 1;
    }
  });

  const res = await copyNodeModules(repo, dir, { concurrency: 3 });
  assert.deepEqual(res, { copied: true, externalLinks: [] });
  assert.equal(sawFiclone, 12);
  assert.ok(maxInFlight <= 3, `expected maxInFlight <= 3, got ${maxInFlight}`);
  assert.ok(maxInFlight >= 2, `expected parallel execution, got maxInFlight=${maxInFlight}`);
});

test('executeRun respects deps=none (--no-deps) while policy=review still copies by default', async () => {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 42;\n');
  const script = [
    "const fs = require('node:fs')",
    "const hasDeps = fs.existsSync('./node_modules/pkg/index.js')",
    "fs.appendFileSync('./seed.txt', 'deps=' + hasDeps + '\\n')",
    "process.stdout.write(JSON.stringify({ type: 'text', data: 'hasDeps=' + hasDeps }) + '\\n')",
  ].join(';');
  const cfg = makeCfg({
    runtimes: {
      sim: {
        mode: 'command', command: 'node', args: ['-e', script],
        prompt: { mode: 'stdin' }, parser: 'builtin:grok-streaming-json-events',
      },
    },
    providers: { p: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { w: { provider: 'p', model: 'm', runtime: 'sim' } },
  });

  const envDefault = await executeRun({ workerId: 'w', brief: 'check default review', cwd: repo, policy: 'review' }, cfg);
  assert.equal(envDefault.status, 'completed', envDefault.stopReason);
  assert.equal(envDefault.summary, 'hasDeps=true');

  const envNoDeps = await executeRun({ workerId: 'w', brief: 'check no-deps', cwd: repo, policy: 'review', deps: 'none' }, cfg);
  assert.equal(envNoDeps.status, 'completed', envNoDeps.stopReason);
  assert.equal(envNoDeps.summary, 'hasDeps=false');
  assert.equal(fs.existsSync(worktreeDir(repo, envNoDeps.runId)), false);
});

test('dirSizeBytes skips symlinks and directory junctions without following targets', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-dirsize-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-dirsize-out-'));
  fs.writeFileSync(path.join(base, 'local.bin'), Buffer.alloc(128, 1));
  fs.writeFileSync(path.join(outside, 'big.bin'), Buffer.alloc(10_000, 2));
  fs.symlinkSync(outside, path.join(base, 'ext-dir'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(dirSizeBytes(base), 128);
  fs.rmSync(base, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

test('decideCheckoutRetention covers active, on-finish, keep, unfinished TTL, and 1h soft continuation pin', () => {
  const now = 1_700_000_000_000;
  const base = {
    meta: { id: 'dlg_1', createdAt: new Date(now).toISOString(), state: 'done', request: { cwd: '.', policy: 'review', budget: { wallClockMs: 1 } }, workerId: 'w', providerId: 'p', runtime: 'codex', worktree: 'x', baseCommit: 'abc' },
    retention: 'keep-unfinished',
    continueTtlMs: 3_600_000,
    continuable: true,
    applied: false,
    cleanlyDone: true,
    chainActive: false,
    chainHeadEndedAtMs: now - 30 * 60_000,
    nowMs: now,
    abandonedUnfinishedMs: 72 * 3_600_000,
  };
  assert.deepEqual(store.decideCheckoutRetention({ ...base, chainActive: true }), { kind: 'pin-hard', reason: 'active' });
  assert.deepEqual(store.decideCheckoutRetention({ ...base, retention: 'on-finish' }), { kind: 'reclaim', reason: 'on-finish' });
  assert.deepEqual(store.decideCheckoutRetention({ ...base, retention: 'keep' }), { kind: 'pin-hard', reason: 'keep' });
  assert.deepEqual(store.decideCheckoutRetention({ ...base, cleanlyDone: false, chainHeadEndedAtMs: now - 10 * 3_600_000 }), { kind: 'pin-hard', reason: 'unfinished' });
  assert.deepEqual(store.decideCheckoutRetention({ ...base, cleanlyDone: false, chainHeadEndedAtMs: now - 73 * 3_600_000 }), { kind: 'reclaim', reason: 'abandoned' });
  assert.equal(store.decideCheckoutRetention(base).kind, 'pin-soft');
  assert.deepEqual(store.decideCheckoutRetention({ ...base, chainHeadEndedAtMs: now - 61 * 60_000 }), { kind: 'reclaim', reason: 'ttl' });
  assert.deepEqual(store.decideCheckoutRetention({ ...base, continueTtlMs: 0 }), { kind: 'reclaim', reason: 'clean-finish' });
});

test('global GC reclaims expired runs across projects, enforces LRU maxBytes, and preserves receipts and apply', () => {
  process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-gc-global-'));
  const repoA = makeRepo();
  const repoB = makeRepo();
  const now = Date.now();
  const patch = 'diff --git a/seed.txt b/seed.txt\n--- a/seed.txt\n+++ b/seed.txt\n@@ -1 +1,2 @@\n seed\n+added\n';

  // Project B has an expired (2h old) completed run with a patch
  const runBExpired = seedModernRun(repoB, 'dlg_b_exp', { endedAtMs: now - 2 * 3_600_000, payloadBytes: 4096, patch });
  // Project A has 2 warm (< 1h) runs: older (40m ago) and newer (5m ago)
  const runAWarmOld = seedModernRun(repoA, 'dlg_a_old', { endedAtMs: now - 40 * 60_000, payloadBytes: 8192 });
  const runAWarmNew = seedModernRun(repoA, 'dlg_a_new', { endedAtMs: now - 5 * 60_000, payloadBytes: 8192 });

  const cfg = makeCfg({
    defaults: {
      worktrees: {
        maxBytes: 10_000, // fits 1 of the two 8KB warm checkouts, forces LRU eviction of older warm one
        gcIntervalMs: 3_600_000,
        abandonedUnfinishedMs: 72 * 3_600_000,
        autoGc: true,
      },
    },
  });

  const report = store.gcWorktrees({ scope: { kind: 'global' }, mode: 'policy', dryRun: false, config: cfg, nowMs: now });
  assert.equal(report.scannedProjects, 2);
  assert.equal(fs.existsSync(runBExpired.dir), false, 'expired checkout in project B must be reclaimed');
  assert.equal(fs.existsSync(runAWarmOld.dir), false, 'older warm checkout must be LRU-evicted under maxBytes');
  assert.equal(fs.existsSync(runAWarmNew.dir), true, 'newest warm checkout stays within budget');
  assert.equal(report.skipped['continuation-ttl'], 1);
  assert.equal(report.budget.unmeetable, false);

  // Receipts stay intact and dlg apply works after worktree reclamation
  store.setRunsProject(repoB);
  assert.ok(store.readEnvelope('dlg_b_exp'));
  const appliedEnv = applyRun('dlg_b_exp', cfg);
  assert.equal(appliedEnv.changes.applied, true);
  assert.match(fs.readFileSync(path.join(repoB, 'seed.txt'), 'utf8'), /added/);
});

test('chain slot protects active run against both policy GC and manual clean even with corrupt sibling', () => {
  process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-gc-active-'));
  const repo = makeRepo();
  const now = Date.now();

  const activeRun = seedModernRun(repo, 'dlg_active1', { endedAtMs: now - 5 * 3_600_000, payloadBytes: 2048 });
  const staleRun = seedModernRun(repo, 'dlg_stale1', { endedAtMs: now - 5 * 3_600_000, payloadBytes: 2048 });
  // Plant an unreadable dlg_* sibling in the same project
  const corruptDir = path.join(path.dirname(path.dirname(store.eventsPath('dlg_stale1'))), 'dlg_corrupt');
  fs.mkdirSync(corruptDir, { recursive: true });
  fs.writeFileSync(path.join(corruptDir, 'meta.json'), '{broken');

  // Hold the chain slot for dlg_active1 (simulating active run or live continuation)
  const slot = tryAcquireSlot(store.chainLockScope(projectKey(repo), 'dlg_active1'), { limit: 1, runId: 'live-child' });
  assert.ok(slot);
  try {
    const manual = store.gcWorktrees({
      scope: { kind: 'project', projectKey: projectKey(repo) },
      mode: 'manual-all-inactive',
      dryRun: false,
      config: makeCfg(),
      nowMs: now,
    });
    assert.equal(fs.existsSync(activeRun.dir), true, 'slot-locked active run MUST survive manual clean');
    assert.equal(fs.existsSync(staleRun.dir), false, 'modern stale run MUST be cleaned despite corrupt sibling');
    assert.equal(manual.skipped.active, 1);
    assert.equal(manual.skipped['unreadable-meta'], 1);
  } finally {
    slot.release();
  }
});

test('autoGcIfDue throttles by gcIntervalMs (1h) and respects autoGc=false', () => {
  process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-gc-throttle-'));
  const repo = makeRepo();
  const t0 = 1_700_000_000_000;
  seedModernRun(repo, 'dlg_th1', { endedAtMs: t0 - 2 * 3_600_000, payloadBytes: 1024 });

  const cfgDisabled = makeCfg({ defaults: { worktrees: { maxBytes: 20 * 1024 ** 3, gcIntervalMs: 3_600_000, abandonedUnfinishedMs: 72 * 3_600_000, autoGc: false } } });
  assert.equal(store.autoGcIfDue(cfgDisabled, t0), null);

  const cfg = makeCfg({ defaults: { worktrees: { maxBytes: 20 * 1024 ** 3, gcIntervalMs: 3_600_000, abandonedUnfinishedMs: 72 * 3_600_000, autoGc: true } } });
  const first = store.autoGcIfDue(cfg, t0);
  assert.ok(first && first.dropped === 1);
  assert.ok(fs.existsSync(gcStatePath()));

  seedModernRun(repo, 'dlg_th2', { endedAtMs: t0 - 2 * 3_600_000, payloadBytes: 1024 });
  assert.equal(store.autoGcIfDue(cfg, t0 + 30 * 60_000), null, 'must skip within 1h gcInterval');
  const afterHour = store.autoGcIfDue(cfg, t0 + 61 * 60_000);
  assert.ok(afterHour && afterHour.dropped === 1, 'must run again after 1h');
});

test('CLI clean --worktrees --all-projects --dry-run and live clean work across projects', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-gc-cli-'));
  process.env.DELEGATOR_HOME = home;
  const repoA = makeRepo();
  const repoB = makeRepo();
  const now = Date.now();
  const runA = seedModernRun(repoA, 'dlg_clia', { endedAtMs: now - 5 * 60_000, payloadBytes: 2048 });
  const runB = seedModernRun(repoB, 'dlg_clib', { endedAtMs: now - 5 * 60_000, payloadBytes: 2048 });

  const cliPath = path.resolve('dist/cli.js');
  const dry = spawnSync(process.execPath, [cliPath, 'clean', '--worktrees', '--all-projects', '--dry-run', '--json'], {
    cwd: repoA,
    encoding: 'utf8',
    env: { ...process.env, CI: '1', DELEGATOR_HOME: home },
  });
  assert.equal(dry.status, 0, dry.stderr);
  const dryJson = JSON.parse(dry.stdout);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.dropped, 2);
  assert.equal(fs.existsSync(runA.dir), true, 'dry-run must not delete');
  assert.equal(fs.existsSync(runB.dir), true, 'dry-run must not delete');

  const live = spawnSync(process.execPath, [cliPath, 'clean', '--worktrees', '--all-projects', '--json'], {
    cwd: repoA,
    encoding: 'utf8',
    env: { ...process.env, CI: '1', DELEGATOR_HOME: home },
  });
  assert.equal(live.status, 0, live.stderr);
  const liveJson = JSON.parse(live.stdout);
  assert.equal(liveJson.dropped, 2);
  assert.equal(fs.existsSync(runA.dir), false);
  assert.equal(fs.existsSync(runB.dir), false);
});

test('adversarial regressions: containment, cross-project config isolation, CLI flag guards, corrupt envelope, non-mutating dry-run', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-gc-adv-'));
  process.env.DELEGATOR_HOME = home;
  fs.writeFileSync(path.join(home, 'providers.yaml'), 'version: 1\nproviders: {}\nworkers: {}\ntiers: {}\n', 'utf8');

  const repoA = makeRepo();
  const repoB = makeRepo();
  // Project B explicitly sets worktreeRetention: keep
  fs.writeFileSync(path.join(repoB, '.delegator.yaml'), 'defaults:\n  worktreeRetention: keep\n', 'utf8');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-outside-victim-'));
  fs.writeFileSync(path.join(outsideDir, 'precious.txt'), 'do not touch\n');

  const now = Date.now();
  // Seed a legacy-style run in repoB (no persisted checkout snapshot) so GC must read repoB's .delegator.yaml
  const runBKeep = seedModernRun(repoB, 'dlg_b_keep', { endedAtMs: now - 5 * 3_600_000, retention: 'keep' });
  store.setRunsProject(repoB);
  store.updateMeta('dlg_b_keep', { checkout: undefined });

  // Seed a run in repoA with forged worktree path pointing outside ~/.delegator/projects
  const runForged = seedModernRun(repoA, 'dlg_forged', { endedAtMs: now - 5 * 3_600_000 });
  store.setRunsProject(repoA);
  store.updateMeta('dlg_forged', { worktree: outsideDir });

  // Seed a run with missing envelope.json (must NOT be treated as completed!)
  const runMissingEnv = seedModernRun(repoA, 'dlg_noenv', { endedAtMs: now - 5 * 3_600_000 });
  fs.rmSync(path.join(path.dirname(store.eventsPath('dlg_noenv')), 'envelope.json'), { force: true });

  // Seed an orphaned run (dead ownerPid, state='running') to verify dryRun does NOT mutate receipts
  const runOrphan = seedModernRun(repoA, 'dlg_orphan', { state: 'running', ownerPid: 999999 });

  // Caller is in repoA with worktreeRetention: on-finish
  store.setRunsProject(repoA);
  const callerCfgOnFinish = makeCfg({ defaults: { worktreeRetention: 'on-finish' } });

  // 1. Dry-run must NOT mutate orphaned run's meta.json or create envelope.json
  const dryReport = store.gcWorktrees({ scope: { kind: 'global' }, mode: 'policy', dryRun: true, config: callerCfgOnFinish, nowMs: now });
  assert.equal(dryReport.dryRun, true);
  assert.equal(store.readMeta('dlg_orphan').state, 'running', 'dry-run must not reap orphan state');
  assert.equal(store.readEnvelope('dlg_orphan'), null, 'dry-run must not write orphan envelope');

  // 2. Live global GC from repoA (on-finish) must respect repoB's keep, retain missing-envelope run, and never touch outsideDir
  store.gcWorktrees({ scope: { kind: 'global' }, mode: 'policy', dryRun: false, config: callerCfgOnFinish, nowMs: now });
  assert.equal(fs.existsSync(path.join(outsideDir, 'precious.txt')), true, 'forged worktree path outside run store MUST NEVER be touched');
  assert.equal(fs.existsSync(runBKeep.dir), true, 'repoB worktreeRetention=keep must not be overridden by repoA on-finish');
  assert.equal(fs.existsSync(runMissingEnv.dir), true, 'missing envelope must be retained conservatively as unfinished');
  assert.equal(fs.existsSync(runForged.dir), false, 'real run worktree dir under projectsRoot is still cleaned');

  // 3. CLI rejects destructive dry-run/id combinations with exit 2
  const cliPath = path.resolve('dist/cli.js');
  for (const badArgs of [['clean', '--all', '--dry-run'], ['clean', 'dlg_b_keep', '--dry-run'], ['clean', 'dlg_b_keep', '--worktrees']]) {
    const r = spawnSync(process.execPath, [cliPath, ...badArgs], {
      cwd: repoB,
      encoding: 'utf8',
      env: { ...process.env, CI: '1', DELEGATOR_HOME: home },
    });
    assert.equal(r.status, 2, `expected exit 2 for ${badArgs.join(' ')}, got ${r.status}`);
  }
  assert.equal(fs.existsSync(runBKeep.dir), true, 'rejected CLI commands must not delete anything');

  fs.rmSync(outsideDir, { recursive: true, force: true });
});
