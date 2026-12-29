import { expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRuntimePorts, defaultSpawn } from '../src/default-ports.ts';
import {
  binaryOnPath,
  listWorkers,
  resolveCandidate,
  resolveForRun,
  resolveRunPlan,
  workerInfo,
} from '../src/registry.ts';
import { fetchProviderModels } from '../src/models.ts';
import { defaultProcessPort } from '../src/proc.ts';
import { defaultFs, type ProcessPort, type NotifierPort } from '../src/ports.ts';
import { keepInstalledSkillsFresh, runUpdate } from '../src/skills/setup.ts';
import { writeRegistry } from '../src/skills/updaterState.ts';
import { createFakeClock, createFaultFs } from './helpers/ports.ts';
import { makeTempDir } from './helpers/temp.ts';
import { makeBatchConfig } from './helpers/batch-c.ts';

test('discovery uses the injected binary resolver, clock and state directory', async () => {
  const configHome = makeTempDir('dlg-probes-');
  const clock = createFakeClock(500);
  const resolveBinary = vi.fn<typeof defaultSpawn.resolveBinary>(() => 'found');
  const ports = createRuntimePorts({ clock, configHome, spawn: { ...defaultSpawn, resolveBinary } });
  const cfg = makeBatchConfig({
    providers: { p: { kind: 'anthropic-compatible', auth: 'none' } },
    workers: { w: { runtime: 'claude', provider: 'p', model: 'test' } },
    tiers: { t: { chain: ['w'], fallback: 'report' } },
  });
  fs.writeFileSync(path.join(configHome, 'runtimes.yaml'), 'runtimes:\n  claude:\n    command: local-tool\n');
  fs.writeFileSync(
    path.join(configHome, 'state.json'),
    JSON.stringify({
      breaker: { w: { state: 'open', failures: 2, openedAt: 500, cooldownMs: 3000 } },
    }),
  );
  expect(workerInfo('w', cfg, undefined, ports).reason).toContain('recovery in 3s');
  expect(listWorkers(cfg, ports)[0]?.status).toBe('degraded');
  expect(resolveRunPlan(cfg, { tier: 't' }, { ports }).candidates[0]?.available).toBe(true);
  expect((await resolveForRun(cfg, { workerId: 'w' }, ports)).resolved.workerId).toBe('w');
  expect(new Set(resolveBinary.mock.calls.map(([name]) => name))).toEqual(new Set(['local-tool']));
  expect(binaryOnPath('unknown', { resolveBinary: () => null })).toBe(false);
});

test('both HTTP model discovery paths share fetch and route the selection notice to warn', async () => {
  const cfg = makeBatchConfig({
    providers: { local: { kind: 'openai-compatible', auth: 'none', baseUrl: 'http://localhost:1234/v1' } },
    workers: { w: { runtime: 'api', provider: 'local' } },
  });
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ models: [] }))
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'b' }, { id: 'a' }] }));
  const warn = vi.fn<(msg: string) => void>();
  const ports = { configHome: makeTempDir('dlg-local-probe-'), fetchImpl, warn };
  const plan = resolveRunPlan(cfg, { workerId: 'w' }, { ports });
  const result = await resolveCandidate(plan.candidates[0]!, cfg, ports);
  expect(result.worker.model).toBe('a');
  expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
    'http://localhost:1234/api/ps',
    'http://localhost:1234/v1/models',
  ]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('auto-selected "a"'));
});

test('OpenCode model discovery uses only the supplied resolver and process', async () => {
  const cfg = makeBatchConfig({ providers: { oc: { kind: 'opencode' } } });
  const spawnSync = vi.fn<ProcessPort['spawnSync']>(() => ({ status: 0, stdout: 'p/model\n' }));
  const result = await fetchProviderModels('oc', cfg, {
    spawn: { resolveBinary: () => '/fake/opencode' },
    proc: { ...defaultProcessPort, spawnSync },
  });
  expect(result.models).toEqual(['p/model']);
  expect(spawnSync).toHaveBeenCalledWith('/fake/opencode', ['models'], expect.objectContaining({ encoding: 'utf8' }));
});

test('skill updates route notification, process failures and staging names through explicit dependencies', async () => {
  const notify = vi.fn<NotifierPort['notify']>();
  const warn = vi.fn<(message: string) => void>();
  const spawnSync = vi.fn<ProcessPort['spawnSync']>(() => ({ status: 1, stdout: '', stderr: 'update failed' }));
  const pid = 713;
  const staging: string[] = [];
  const storage = createFaultFs({
    renameSync(source, dest) {
      staging.push(path.basename(String(source)));
      defaultFs.renameSync(source, dest);
    },
  });
  const ports = { pid, warn, fs: storage, clock: createFakeClock(), proc: { ...defaultProcessPort, spawnSync } };
  await keepInstalledSkillsFresh({ ports, notifier: { notify }, skipRefresh: true });
  expect(notify).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ updateCheckInterval: 86400000 }));
  expect(runUpdate({ ports })).toBe(1);
  expect(spawnSync).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith('update failed');
  writeRegistry(makeTempDir('dlg-ports-skills-'), {}, ports);
  expect(staging).toEqual([expect.stringMatching(/^skills-registry\.json\.713\./)]);
});
