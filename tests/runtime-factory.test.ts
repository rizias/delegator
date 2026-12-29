import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { ProviderConfig, RuntimeContext, RuntimeDescriptor, WorkerConfig } from '../src/types.ts';
import { assertPackagedSessionDescriptor, loadOpencodeVersionCommand } from './helpers/batch-c.ts';
import { descriptorToAdapter } from '../src/runtimes/factory.ts';
import { mergedRuntimeDescriptors } from '../src/config.ts';
import { makeTempDir } from './helpers/git.ts';

const opencodeVersionCommand = await loadOpencodeVersionCommand();

process.env.DELEGATOR_HOME = makeTempDir('dlg-runtime-factory-');
const runtimeDescriptors = mergedRuntimeDescriptors({});
const opencodeDesc = runtimeDescriptors.opencode;
assert.ok(opencodeDesc);
opencodeDesc.command = opencodeVersionCommand('1.18.34').command;

function getDescriptor(id: string): RuntimeDescriptor {
  const desc = runtimeDescriptors[id];
  assert.ok(desc, `missing descriptor for ${id}`);
  return desc;
}

function ctx(
  runtime: string,
  workerOver: Partial<WorkerConfig> = {},
  providerOver: Partial<ProviderConfig> & { id?: string } = {},
): RuntimeContext {
  const providerId = providerOver.id ?? 'p';
  const providerRest: Partial<ProviderConfig> = { ...providerOver };
  delete (providerRest as { id?: string }).id;
  return {
    brief: 'line one\nline two',
    worktree: '/wt',
    budget: { wallClockMs: 1000 },
    tier: { chain: ['w'], fallback: 'report', tools: ['Read'] },
    resolved: {
      workerId: 'w',
      providerId,
      worker: {
        provider: providerId,
        model: 'm',
        runtime,
        reasoningEffort: 'high',
        equip: { tools: ['Read', 'Edit'] },
        ...workerOver,
      },
      provider: {
        kind: 'anthropic-compatible',
        baseUrl: 'https://x.example/anthropic',
        ...providerRest,
      },
      apiKey: 'k',
    },
  };
}

test('packaged session descriptor for opencode preserves runtime flags and prompt delivery', () => {
  const runRoot = makeTempDir('dlg-descriptor-session-');
  const worktree = path.join(runRoot, 'worktree');
  fs.mkdirSync(worktree);
  const adapter = descriptorToAdapter('opencode', getDescriptor('opencode'));
  const c = { ...ctx('opencode'), worktree };
  const first = adapter.buildSpawn(c);
  const resumed = adapter.buildSpawn({ ...c, session: { mode: 'resume', id: 'saved-id', source: 'parsed' } });
  assert.equal(resumed.args[resumed.args.indexOf('--session') + 1], 'saved-id');
  assertPackagedSessionDescriptor('opencode', first.args, first.session?.id, resumed.args, resumed.stdinData, c.brief);
});

test('reasoning effort wires to each runtime flag and drops when unset', () => {
  const args = (rt: string, eff: string | undefined) =>
    descriptorToAdapter(rt, getDescriptor(rt)).buildSpawn(ctx(rt, { reasoningEffort: eff })).args;
  const cl = args('claude', 'high');
  assert.equal(cl[cl.indexOf('--effort') + 1], 'high');
  assert.ok(!args('claude', undefined).includes('--effort'), 'claude --effort drops when effort unset');
  assert.ok(args('codex', 'high').includes('model_reasoning_effort="high"'));
  assert.ok(
    !args('codex', undefined).some((a) => a.startsWith('model_reasoning_effort=')),
    'codex effort drops when unset (uses codex default)',
  );
  const oc = args('opencode', 'high');
  assert.equal(oc[oc.indexOf('--variant') + 1], 'high');
  assert.ok(!args('opencode', undefined).includes('--variant'), 'opencode --variant drops when effort unset');
});

test('built-in opencode descriptor builds the opencode spawn spec', () => {
  const c = ctx('opencode', { model: 'opencode/big-pickle' }, { id: 'opencode', kind: 'opencode' });
  const opencode = getDescriptor('opencode');
  const spec = descriptorToAdapter('opencode', opencode).buildSpawn(c);
  assert.equal(spec.command, opencode.command);
  assert.equal(spec.stdinData, undefined);
  assert.equal(spec.args.at(-1), c.brief);
  assert.equal(spec.env.PWD, c.worktree);
});
