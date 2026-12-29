import { test } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import { canonicalTmpDir } from './helpers/temp.ts';
import type { DelegatorConfig, RuntimeContext, TierConfig, WorkerConfig } from '../src/types.ts';
import { makeDefaultConfig, mustExist } from './helpers/batch-a.ts';
import { integration, jsonLine, memoryRunFs } from './helpers/integration.ts';
import { descriptorToAdapter } from '../src/runtimes/factory.ts';
import { mergedRuntimeDescriptors } from '../src/config.ts';
import { executeRun } from '../src/runner.ts';
const codexRuntime = descriptorToAdapter('codex', mustExist(mergedRuntimeDescriptors({}).codex, 'codex descriptor'));

function cxCtx(workerOver: Partial<WorkerConfig>): RuntimeContext {
  return {
    brief: 'b',
    worktree: 'wt',
    budget: { wallClockMs: 1000 },
    resolved: {
      workerId: 'cx',
      providerId: 'oc',
      worker: { provider: 'oc', model: 'gpt-6.1-sol', runtime: 'codex', ...workerOver },
      provider: { kind: 'codex-cli' },
    },
  };
}

test('codex descriptor renders exec --json, sandbox, model, effort, and stdin marker', () => {
  const spec = codexRuntime.buildSpawn(cxCtx({ reasoningEffort: 'high' }));
  assert.deepEqual(spec.args, [
    'exec',
    '--json',
    '--sandbox',
    'workspace-write',
    '--skip-git-repo-check',
    '-m',
    'gpt-6.1-sol',
    '-c',
    'model_reasoning_effort="high"',
    '-',
  ]);
});

test('no reasoningEffort → no model_reasoning_effort flag (codex uses its own default)', () => {
  const spec = codexRuntime.buildSpawn(cxCtx({}));
  assert.ok(
    !spec.args.some((a) => a.startsWith('model_reasoning_effort=')),
    'the -c model_reasoning_effort group drops when effort is unset, so codex applies its own default',
  );
});

test('extraArgs reasoning effort wins — never a duplicate -c (migration safety)', () => {
  const spec = codexRuntime.buildSpawn(
    cxCtx({ reasoningEffort: 'high', extraArgs: ['-c', 'model_reasoning_effort="low"'] }),
  );
  const efforts = spec.args.filter((a) => a.includes('model_reasoning_effort'));
  assert.equal(efforts.length, 1, 'exactly one effort setting, not both');
  assert.equal(efforts[0], 'model_reasoning_effort="low"', 'the explicit extraArgs value wins');
});

const BRIEF = '## Goal\nwrite specs\n## Definition of done\nfiles exist\n';

function baseConfig(tiers: Record<string, TierConfig>): DelegatorConfig {
  return makeDefaultConfig({
    providers: { oc: { kind: 'codex-cli', auth: 'subscription' } },
    workers: { cx: { provider: 'oc', model: 'm', runtime: 'codex' } },
    tiers,
  });
}

function codexRun(fileChangePath: string) {
  const events = [
    { type: 'thread.started', thread_id: 'test-thread' },
    {
      type: 'item.completed',
      item: {
        id: 'item_1',
        type: 'file_change',
        changes: [{ path: fileChangePath, kind: 'add' }],
        status: 'completed',
      },
    },
    { type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'done' } },
    { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2, reasoning_output_tokens: 0 } },
  ];
  const { request } = integration({
    home: path.resolve('mem-codex'),
    fs: memoryRunFs(false),
    worker: ({ cwd }, workspace) => {
      workspace.writeFile(cwd, 'out.txt', 'ok');
      return events.map(jsonLine);
    },
  });
  return executeRun({ ...request, tier: 't', brief: BRIEF }, cfg, { codex: codexRuntime });
}

const cfg = baseConfig({ t: { chain: ['cx'], fallback: 'report' } });

test('E2E: outside file_change path → status failed, isolation-unverified error', async () => {
  const env = await codexRun(path.join(canonicalTmpDir(), 'dlg-cx-outside.txt'));
  assert.equal(env.status, 'failed', `expected failed but got ${env.status}: ${env.stopReason}`);
  assert.ok(
    env.errors.some((e) => e.type === 'isolation-unverified'),
    `expected isolation-unverified error; got: ${JSON.stringify(env.errors)}`,
  );
});

test('E2E: inside file_change path → status completed, no isolation-unverified error, out.txt touched', async () => {
  const env = await codexRun('out.txt');
  assert.equal(env.status, 'completed', `expected completed but got ${env.status}: ${env.stopReason}`);
  assert.ok(
    !env.errors.some((e) => e.type === 'isolation-unverified'),
    `unexpected isolation-unverified error: ${JSON.stringify(env.errors)}`,
  );
  assert.ok(
    env.changes.filesTouched.includes('out.txt'),
    `expected out.txt in filesTouched; got: ${JSON.stringify(env.changes.filesTouched)}`,
  );
});

function effortCfg(): DelegatorConfig {
  const c = baseConfig({ t: { chain: ['cx'], fallback: 'report' } });
  c.workers = { cx: { provider: 'oc', model: 'm', runtime: 'codex', reasoningEffort: 'low' } };
  return c;
}

async function effortArgs(effortOverride?: string) {
  const { request, spawn } = integration({
    home: path.resolve('mem-codex-effort'),
    fs: memoryRunFs(false),
    worker: () => [],
  });
  const env = await executeRun({ ...request, tier: 't', brief: BRIEF, effortOverride }, effortCfg(), {
    codex: codexRuntime,
  });
  assert.equal(env.status, 'completed', env.stopReason);
  return mustExist(spawn.spawnStreaming.mock.calls[0])[0].args;
}

test('effortOverride replaces the worker default at run time', async () => {
  assert.ok((await effortArgs('xhigh')).includes('model_reasoning_effort="xhigh"'));
});

test('no override → the worker default reasoningEffort is used', async () => {
  assert.ok((await effortArgs()).includes('model_reasoning_effort="low"'));
});
