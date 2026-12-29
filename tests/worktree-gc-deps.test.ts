import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { GcReport } from '../src/runstore.ts';
import { dirSymlinkType, makeBatchConfig, seedModernRun, withHeldChainSlot } from './helpers/batch-c.ts';
import { makeTempDir } from './helpers/temp.ts';
import { captureCli } from './helpers/in-memory-ports.ts';
import { integration } from './helpers/integration.ts';
import { createFsError } from './helpers/ports.ts';
import { dirSizeBytes, projectKey, gcStatePath } from '../src/paths.ts';
import { removeReclaimingTrash } from '../src/worktree.ts';
import { applyRun } from '../src/chain-apply.ts';

const store = await import('../src/runstore.ts');

function fixture() {
  const { home, clock, workspace, ports: base } = integration({ realDirs: true });
  process.env.DELEGATOR_HOME = home;
  const ports = {
    ...base,
    proc: {
      ...base.proc,
      kill: () => {
        throw createFsError('ESRCH', 'owner exited');
      },
    },
    workspace: { ...workspace, removeReclaimingTrash: (dir: string) => removeReclaimingTrash(dir) },
  };
  const makeRepo = () => {
    const repo = makeTempDir('dlg-gc-source-');
    workspace.currentCommit(repo);
    workspace.writeFile(repo, 'seed.txt', 'seed\n');
    workspace.commit(repo);
    return repo;
  };
  const clean = (cwd: string, ...args: string[]) => captureCli(['clean', ...args], { cwd, ports });
  return { home, ports, makeRepo, workspace, clean, now: clock.now() };
}

const makeCfg = (overrides: Parameters<typeof makeBatchConfig>[0] = {}) =>
  makeBatchConfig({
    ...overrides,
    defaults: {
      keepRuns: 0,
      ...overrides.defaults,
    },
  });

test('dirSizeBytes skips symlinks and directory junctions without following targets', () => {
  const base = makeTempDir('dlg-dirsize-');
  const outside = makeTempDir('dlg-dirsize-out-');
  fs.writeFileSync(path.join(base, 'local.bin'), Buffer.alloc(128, 1));
  fs.writeFileSync(path.join(outside, 'big.bin'), Buffer.alloc(10_000, 2));
  fs.symlinkSync(outside, path.join(base, 'ext-dir'), dirSymlinkType());
  assert.equal(dirSizeBytes(base), 128);
});

test('global GC reclaims expired runs across projects, enforces LRU maxBytes, and preserves receipts and apply', () => {
  const { makeRepo, ports, workspace, now } = fixture();
  const repoA = makeRepo();
  const repoB = makeRepo();
  const patch = (dir: string) => {
    workspace.writeFile(dir, 'seed.txt', 'seed\nadded\n');
    return workspace.extractPatch(dir).patch;
  };

  const runBExpired = seedModernRun(store, ports, repoB, 'dlg_b_exp', {
    endedAtMs: now - 2 * 3_600_000,
    payloadBytes: 4096,
    patch,
  });
  const runAWarmOld = seedModernRun(store, ports, repoA, 'dlg_a_old', {
    endedAtMs: now - 40 * 60_000,
    payloadBytes: 8192,
  });
  const runAWarmNew = seedModernRun(store, ports, repoA, 'dlg_a_new', {
    endedAtMs: now - 5 * 60_000,
    payloadBytes: 8192,
  });

  const cfg = makeCfg({
    defaults: {
      worktrees: {
        maxBytes: 10_000,
        gcIntervalMs: 3_600_000,
        abandonedUnfinishedMs: 72 * 3_600_000,
        autoGc: true,
      },
    },
  });

  const report = store.gcWorktrees({
    ports,
    scope: { kind: 'global' },
    mode: 'policy',
    dryRun: false,
    config: cfg,
    nowMs: now,
  });
  assert.equal(report.scannedProjects, 2);
  assert.equal(fs.existsSync(runBExpired.dir), false, 'expired checkout in project B must be reclaimed');
  assert.equal(fs.existsSync(runAWarmOld.dir), false, 'older warm checkout must be LRU-evicted under maxBytes');
  assert.equal(fs.existsSync(runAWarmNew.dir), true, 'newest warm checkout stays within budget');
  assert.equal(report.skipped['continuation-ttl'], 1);
  assert.equal(report.budget.unmeetable, false);

  store.setRunsProject(repoB, ports);
  assert.ok(store.readEnvelope('dlg_b_exp', ports));
  const appliedEnv = applyRun('dlg_b_exp', cfg, ports);
  assert.equal(appliedEnv.changes.applied, true);
  assert.match(workspace.files(repoB).get('seed.txt')!, /added/);
});

test('chain slot protects an active run during manual GC even with a corrupt sibling', () => {
  const { makeRepo, ports, now } = fixture();
  const repo = makeRepo();

  const activeRun = seedModernRun(store, ports, repo, 'dlg_active1', {
    endedAtMs: now - 5 * 3_600_000,
    payloadBytes: 2048,
  });
  const staleRun = seedModernRun(store, ports, repo, 'dlg_stale1', {
    endedAtMs: now - 5 * 3_600_000,
    payloadBytes: 2048,
  });
  const corruptDir = path.join(path.dirname(path.dirname(store.eventsPath('dlg_stale1', ports))), 'dlg_corrupt');
  fs.mkdirSync(corruptDir, { recursive: true });
  fs.writeFileSync(path.join(corruptDir, 'meta.json'), '{broken');

  withHeldChainSlot(store.chainLockScope(projectKey(repo), 'dlg_active1'), 'live-child', ports, () => {
    const manual = store.gcWorktrees({
      ports,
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
  });
});

test('autoGcIfDue throttles by gcIntervalMs (1h) and respects autoGc=false', () => {
  const { makeRepo, ports } = fixture();
  const repo = makeRepo();
  const t0 = 1_700_000_000_000;
  seedModernRun(store, ports, repo, 'dlg_th1', { endedAtMs: t0 - 2 * 3_600_000, payloadBytes: 1024 });

  const cfgDisabled = makeCfg({
    defaults: {
      worktrees: {
        maxBytes: 20 * 1024 ** 3,
        gcIntervalMs: 3_600_000,
        abandonedUnfinishedMs: 72 * 3_600_000,
        autoGc: false,
      },
    },
  });
  assert.equal(store.autoGcIfDue(cfgDisabled, t0, ports), null);

  const cfg = makeCfg({
    defaults: {
      worktrees: {
        maxBytes: 20 * 1024 ** 3,
        gcIntervalMs: 3_600_000,
        abandonedUnfinishedMs: 72 * 3_600_000,
        autoGc: true,
      },
    },
  });
  const first = store.autoGcIfDue(cfg, t0, ports);
  assert.ok(first && first.dropped === 1);
  assert.ok(fs.existsSync(gcStatePath()));

  seedModernRun(store, ports, repo, 'dlg_th2', { endedAtMs: t0 - 2 * 3_600_000, payloadBytes: 1024 });
  assert.equal(store.autoGcIfDue(cfg, t0 + 30 * 60_000, ports), null, 'must skip within 1h gcInterval');
  const afterHour = store.autoGcIfDue(cfg, t0 + 61 * 60_000, ports);
  assert.ok(afterHour && afterHour.dropped === 1, 'must run again after 1h');
});

test('CLI clean --worktrees --all-projects --dry-run and live clean work across projects', async () => {
  const { makeRepo, clean, ports, now } = fixture();
  const repoA = makeRepo();
  const repoB = makeRepo();
  const runA = seedModernRun(store, ports, repoA, 'dlg_clia', { endedAtMs: now - 5 * 60_000, payloadBytes: 2048 });
  const runB = seedModernRun(store, ports, repoB, 'dlg_clib', { endedAtMs: now - 5 * 60_000, payloadBytes: 2048 });

  const dry = await clean(repoA, '--worktrees', '--all-projects', '--dry-run', '--json');
  assert.equal(dry.exitCode, 0, dry.stderr);
  const dryJson = JSON.parse(dry.stdout) as GcReport;
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.dropped, 2);
  assert.equal(fs.existsSync(runA.dir), true, 'dry-run must not delete');
  assert.equal(fs.existsSync(runB.dir), true, 'dry-run must not delete');

  const live = await clean(repoA, '--worktrees', '--all-projects', '--json');
  assert.equal(live.exitCode, 0, live.stderr);
  const liveJson = JSON.parse(live.stdout) as GcReport;
  assert.equal(liveJson.dropped, 2);
  assert.equal(fs.existsSync(runA.dir), false);
  assert.equal(fs.existsSync(runB.dir), false);
});

test('adversarial GC regressions: containment, config isolation, CLI guards, corrupt envelope, dry-run', async () => {
  const { home, makeRepo, clean, ports, now } = fixture();
  fs.writeFileSync(path.join(home, 'providers.yaml'), 'version: 1\nproviders: {}\nworkers: {}\ntiers: {}\n', 'utf8');

  const repoA = makeRepo();
  const repoB = makeRepo();
  fs.writeFileSync(path.join(repoB, '.delegator.yaml'), 'defaults:\n  worktreeRetention: keep\n', 'utf8');
  const outsideDir = makeTempDir('dlg-outside-victim-');
  fs.writeFileSync(path.join(outsideDir, 'precious.txt'), 'do not touch\n');

  const runBKeep = seedModernRun(store, ports, repoB, 'dlg_b_keep', {
    endedAtMs: now - 5 * 3_600_000,
    retention: 'keep',
  });
  store.setRunsProject(repoB, ports);
  store.updateMeta('dlg_b_keep', { checkout: undefined }, ports);

  const runForged = seedModernRun(store, ports, repoA, 'dlg_forged', { endedAtMs: now - 5 * 3_600_000 });
  store.setRunsProject(repoA, ports);
  store.updateMeta('dlg_forged', { worktree: outsideDir }, ports);

  const runMissingEnv = seedModernRun(store, ports, repoA, 'dlg_noenv', { endedAtMs: now - 5 * 3_600_000 });
  fs.rmSync(path.join(path.dirname(store.eventsPath('dlg_noenv', ports)), 'envelope.json'), { force: true });

  const corrupt = seedModernRun(store, ports, repoA, 'dlg_badenv', { endedAtMs: now - 5 * 3_600_000 });
  fs.writeFileSync(path.join(path.dirname(store.eventsPath('dlg_badenv', ports)), 'envelope.json'), '{bad');
  seedModernRun(store, ports, repoA, 'dlg_orphan', { state: 'running', ownerPid: 999999 });

  store.setRunsProject(repoA, ports);
  const callerCfgOnFinish = makeCfg({ defaults: { worktreeRetention: 'on-finish' } });

  const dryReport = store.gcWorktrees({
    ports,
    scope: { kind: 'global' },
    mode: 'policy',
    dryRun: true,
    config: callerCfgOnFinish,
    nowMs: now,
  });
  assert.equal(dryReport.dryRun, true);
  assert.equal(store.readMeta('dlg_orphan', ports).state, 'running', 'dry-run must not reap orphan state');
  assert.equal(store.readEnvelope('dlg_orphan', ports), null, 'dry-run must not write orphan envelope');

  store.gcWorktrees({
    ports,
    scope: { kind: 'global' },
    mode: 'policy',
    dryRun: false,
    config: callerCfgOnFinish,
    nowMs: now,
  });
  assert.equal(
    fs.existsSync(path.join(outsideDir, 'precious.txt')),
    true,
    'forged worktree path outside run store MUST NEVER be touched',
  );
  assert.equal(
    fs.existsSync(runBKeep.dir),
    true,
    'repoB worktreeRetention=keep must not be overridden by repoA on-finish',
  );
  assert.equal(
    fs.existsSync(runMissingEnv.dir),
    true,
    'missing envelope must be retained conservatively as unfinished',
  );
  assert.ok(fs.existsSync(corrupt.dir), 'corrupt envelope must be retained as unfinished');
  assert.equal(fs.existsSync(runForged.dir), false, 'real run worktree dir under projectsRoot is still cleaned');

  const invalid = [
    ['--all', '--dry-run'],
    ['dlg_b_keep', '--dry-run'],
    ['dlg_b_keep', '--worktrees'],
  ];
  await Promise.all(
    invalid.map(async (args) => {
      const r = await clean(repoB, ...args);
      assert.equal(r.exitCode, 2, args.join(' '));
    }),
  );
  assert.equal(fs.existsSync(runBKeep.dir), true, 'rejected CLI commands must not delete anything');
});
