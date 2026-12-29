import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { ProcessPort } from '../src/ports.ts';
import type { RuntimeContext, RuntimeDescriptor, WorkerRuntimeAdapter } from '../src/types.ts';
import { expectedOpenCodeV2LegacyArgs } from './helpers/wave4.ts';
import {
  assertOpenCodeV2Flags,
  opencodeSessionCtx,
  requireDefined,
  variantFlagValue,
  assertOpenCodeV2StandaloneOverrides,
  withReasoningEffort,
} from './helpers/batch-b.ts';
import { makeTempDir } from './helpers/temp.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-oc-');
const { descriptorToAdapter } = await import('../src/runtimes/factory.ts');
const { loadConfig, mergedRuntimeDescriptors } = await import('../src/config.ts');
const { resolveWorkerHandle } = await import('../src/registry.ts');

const descriptor = requireDefined(mergedRuntimeDescriptors({}).opencode, 'opencode descriptor');
const opencodeRuntime = descriptorToAdapter('opencode', descriptor, undefined, { readVersion: () => 1 });

function ctxFor(model: string, brief = 'multi\nline\nbrief'): RuntimeContext {
  return {
    brief,
    worktree: '/wt',
    budget: { wallClockMs: 1000 },
    resolved: {
      workerId: 'w',
      providerId: 'opencode',
      worker: { provider: 'opencode', model, runtime: 'opencode' },
      provider: { kind: 'opencode', auth: 'subscription' },
    },
  };
}

test('Windows OpenCode selects --standalone by default for v2 unless overridden', () => {
  const baseCtx = ctxFor('provider/model', 'BRIEF');
  baseCtx.resolved.worker.reasoningEffort = 'high';
  const build = (id: string, desc: RuntimeDescriptor, major: number) =>
    descriptorToAdapter(id, desc, undefined, { readVersion: () => major, platform: 'win32' });
  [false, true].forEach((dirty) => {
    const ctx = { ...baseCtx, dirty };
    const v1 = build('opencode', descriptor, 1).buildSpawn(ctx).args;
    const v2 = build('opencode', descriptor, 2).buildSpawn(ctx).args;
    assert.ok(v1.includes('--pure') && !v1.includes('--standalone') && !v1.includes('--auto'));
    assert.ok(!v2.includes('--pure') && v2.includes('--standalone') && v2.includes('--auto'));
    assert.equal(v1[v1.indexOf('-m') + 1], 'provider/model');
    assert.equal(v2[v2.indexOf('-m') + 1], 'provider/model#high');
    assert.equal(v1.at(-1), 'BRIEF');
    assert.equal(v2.at(-1), 'BRIEF');
    assertOpenCodeV2StandaloneOverrides(descriptor, ctx, build);
  });
});

test('brief travels via argv (last positional), NEVER stdin', () => {
  const brief = 'line one\nline two\nline three';
  const spec = opencodeRuntime.buildSpawn(ctxFor('opencode/big-pickle', brief));
  assert.equal(spec.stdinData, undefined);
  assert.equal(spec.args[spec.args.length - 1], brief);
});

test('model is passed through as -m provider/model', () => {
  const spec = opencodeRuntime.buildSpawn(ctxFor('github-copilot/gpt-6.1-sol'));
  const i = spec.args.indexOf('-m');
  assert.notEqual(i, -1);
  assert.equal(spec.args[i + 1], 'github-copilot/gpt-6.1-sol');
});

test('spawns headless: json format, clean profile, skip-permissions; root via cwd, NOT --dir', () => {
  const spec = opencodeRuntime.buildSpawn(ctxFor('opencode/deepseek-v4-flash-free'));
  assert.equal(spec.command, descriptor.command);
  assert.equal(spec.args[0], 'run');
  assert.ok(spec.args.includes('--format') && spec.args[spec.args.indexOf('--format') + 1] === 'json');
  assert.ok(spec.args.includes('--pure'));
  assert.ok(spec.args.includes('--dangerously-skip-permissions'));
  assert.ok(!spec.args.includes('--dir'));
  assert.equal(spec.cwd, '/wt');
  assert.equal(spec.env.PWD, '/wt');
});

test('extraArgs are appended verbatim before the brief', () => {
  const ctx = ctxFor('opencode/big-pickle', 'BRIEF');
  ctx.resolved.worker.extraArgs = ['--variant', 'high'];
  const spec = opencodeRuntime.buildSpawn(ctx);
  const v = spec.args.indexOf('--variant');
  assert.notEqual(v, -1);
  assert.equal(spec.args[v + 1], 'high');
  assert.equal(spec.args[spec.args.length - 1], 'BRIEF');
});

test('step-start counts as one model turn (counted for stats)', () => {
  const line = JSON.stringify({ type: 'step_start', part: { type: 'step-start' } });
  assert.equal(opencodeRuntime.parseLine(line, 'stdout').kind, 'turn');
});

test('step-finish is usage, NOT a turn (counting both would double iterations)', () => {
  const line = JSON.stringify({
    type: 'step_finish',
    part: { type: 'step-finish', tokens: { input: 100, output: 10, reasoning: 5, total: 115 } },
  });
  const ev = opencodeRuntime.parseLine(line, 'stdout');
  assert.equal(ev.kind, 'usage');
  const tokens = requireDefined(ev.tokens, 'ev.tokens');
  assert.equal(tokens.input, 100);
  assert.equal(tokens.output, 10);
  assert.equal(tokens.reasoning, 5);
  assert.equal(tokens.total, 115);
});

test('finalUsage sums per-turn tokens and counts completed turns', () => {
  const events = [
    opencodeRuntime.parseLine(
      JSON.stringify({
        type: 'step_finish',
        part: { type: 'step-finish', tokens: { input: 100, output: 10, reasoning: 0 } },
      }),
      'stdout',
    ),
    opencodeRuntime.parseLine(
      JSON.stringify({
        type: 'step_finish',
        part: { type: 'step-finish', tokens: { input: 200, output: 20, reasoning: 5 } },
      }),
      'stdout',
    ),
  ];
  const u = opencodeRuntime.finalUsage(events);
  assert.equal(u.iterations, 2);
  const tokens = requireDefined(u.tokens, 'u.tokens');
  assert.equal(tokens.input, 300);
  assert.equal(tokens.output, 30);
  assert.equal(tokens.reasoning, 5);
  assert.equal(tokens.total, 335);
});

test('finalSummary prefers assistant text, else falls back to the last tool', () => {
  const textEv = opencodeRuntime.parseLine(
    JSON.stringify({ type: 'text', part: { type: 'text', text: 'all done' } }),
    'stdout',
  );
  assert.equal(opencodeRuntime.finalSummary('', [textEv]), 'all done');

  const toolEv = opencodeRuntime.parseLine(
    JSON.stringify({
      type: 'tool_use',
      part: { type: 'tool', tool: 'write', state: { status: 'completed', output: 'Wrote file successfully.' } },
    }),
    'stdout',
  );
  const fb = opencodeRuntime.finalSummary('', [toolEv]);
  assert.match(fb, /no final message/);
  assert.match(fb, /write/);
});

test('stdout type:error is an error signal, not a successful answer', () => {
  const line = JSON.stringify({
    type: 'error',
    error: { name: 'APIError', data: { message: 'Unauthorized', statusCode: 401 } },
  });
  assert.equal(opencodeRuntime.parseLine(line, 'stdout').kind, 'error');
});

test('stderr ANSI TUI noise is classified noise, not summary content', () => {
  assert.equal(opencodeRuntime.parseLine('\x1b[0m', 'stderr').kind, 'noise');
  assert.equal(opencodeRuntime.parseLine('', 'stderr').kind, 'noise');
});

test('runtime is INFERRED from provider kind opencode (worker entry needs no runtime:)', () => {
  const home = requireDefined(process.env.DELEGATOR_HOME, 'DELEGATOR_HOME');
  fs.writeFileSync(
    path.join(home, 'providers.yaml'),
    [
      'version: 1',
      'providers:',
      '  opencode:',
      '    kind: opencode',
      'workers:',
      '  oc-free:',
      '    provider: opencode',
      '    model: opencode/big-pickle',
      'tiers: {}',
      '',
    ].join('\n'),
    'utf8',
  );
  const cfg = loadConfig(home);
  assert.equal(requireDefined(cfg.workers['oc-free'], 'oc-free worker').runtime, 'opencode');
});

test('OpenCode adds a variant only for effort requested by config or CLI', () => {
  const home = requireDefined(process.env.DELEGATOR_HOME, 'DELEGATOR_HOME');
  fs.writeFileSync(
    path.join(home, 'providers.yaml'),
    [
      'version: 1',
      'providers:',
      '  opencode:',
      '    protocol: opencode',
      '    auth: subscription',
      '    models:',
      '      opencode/plain: {}',
      '      opencode/tuned:',
      '        reasoningEffort: { levels: [low, high], default: high }',
      '',
    ].join('\n'),
    'utf8',
  );
  const cfg = loadConfig(home);
  const runtimes: Record<1 | 2, WorkerRuntimeAdapter> = {
    1: opencodeRuntime,
    2: descriptorToAdapter('opencode', descriptor, undefined, { readVersion: () => 2 }),
  };
  const spawnFor = (major: 1 | 2, model: string, effort?: string) => {
    const base = ctxFor(model);
    const resolvedWorker = requireDefined(resolveWorkerHandle(`opencode/${model}`, cfg), `opencode/${model}`);
    const worker = withReasoningEffort(resolvedWorker, effort);
    const ctx: RuntimeContext = { ...base, resolved: { ...base.resolved, worker } };
    const args = runtimes[major].buildSpawn(ctx).args;
    return { model: args[args.indexOf('-m') + 1], variant: variantFlagValue(args) };
  };
  assert.deepEqual(spawnFor(2, 'opencode/plain'), { model: 'opencode/plain', variant: undefined });
  assert.deepEqual(spawnFor(2, 'opencode/tuned'), { model: 'opencode/tuned#high', variant: undefined });
  assert.deepEqual(spawnFor(2, 'opencode/plain', 'low'), { model: 'opencode/plain#low', variant: undefined });
  assert.deepEqual(spawnFor(1, 'opencode/plain'), { model: 'opencode/plain', variant: undefined });
  assert.deepEqual(spawnFor(1, 'opencode/tuned'), { model: 'opencode/tuned', variant: 'high' });
  assert.deepEqual(spawnFor(1, 'opencode/plain', 'low'), { model: 'opencode/plain', variant: 'low' });
});

test('equip.profile inherit lets opencode load the host profile by dropping --pure', () => {
  const ctx = ctxFor('opencode/big-pickle');
  ctx.resolved.worker.equip = { profile: 'inherit' };
  const spec = opencodeRuntime.buildSpawn(ctx);
  assert.ok(!spec.args.includes('--pure'));
});

test('equip.profile clean and absent keep opencode --pure', () => {
  const cleanCtx = ctxFor('opencode/big-pickle');
  cleanCtx.resolved.worker.equip = { profile: 'clean' };
  assert.ok(opencodeRuntime.buildSpawn(cleanCtx).args.includes('--pure'));

  const absentCtx = ctxFor('opencode/big-pickle');
  assert.ok(opencodeRuntime.buildSpawn(absentCtx).args.includes('--pure'));
});

test('OpenCode 2 uses model variants and auto permissions on first turns and resumes', () => {
  const spawnSync = vi.fn<ProcessPort['spawnSync']>(() => ({ status: 0, stdout: 'opencode v2.0.28' }));
  const runtime = descriptorToAdapter('opencode', descriptor, undefined, { spawnSync, probe: () => 'fake-opencode' });
  const modes: Array<'new' | 'resume'> = ['new', 'resume'];
  const efforts: Array<string | undefined> = ['high', '', undefined];
  modes.forEach((mode) => {
    efforts.forEach((effort) => {
      const ctx = opencodeSessionCtx(ctxFor('provider/model', 'BRIEF'), mode, effort);
      const spec = runtime.buildSpawn(ctx);
      assertOpenCodeV2Flags(spec.args, mode, effort, 'BRIEF');
      assert.equal(spec.cwd, ctx.worktree);
      assert.equal(spec.env.PWD, ctx.worktree);
    });
  });
  assert.equal(spawnSync.mock.calls.length, 1);
});

test('OpenCode 2 adapts legacy descriptor flags and preserves explicit extraArgs', () => {
  const runtime = descriptorToAdapter(
    'opencode',
    {
      ...descriptor,
      args: [
        'run',
        '--pure',
        '--dangerously-skip-permissions',
        ['-m', '{{model.id}}'],
        ['--variant', '{{reasoningEffort}}'],
      ],
    },
    undefined,
    { readVersion: () => 2 },
  );
  const ctx = ctxFor('provider/model');
  ctx.resolved.worker.reasoningEffort = 'high';
  ctx.resolved.worker.extraArgs = ['--agent', 'custom'];
  assert.deepEqual(runtime.buildSpawn(ctx).args, expectedOpenCodeV2LegacyArgs(ctx.brief));
});

test('OpenCode 1 keeps model selection when effort is empty on first turns and resumes', () => {
  const modes: Array<'new' | 'resume'> = ['new', 'resume'];
  modes.forEach((mode) => {
    const ctx = opencodeSessionCtx(ctxFor('provider/model'), mode, '');
    const spec = opencodeRuntime.buildSpawn(ctx);
    assert.equal(spec.args[spec.args.indexOf('-m') + 1], 'provider/model');
    assert.ok(!spec.args.includes('--variant'));
    assert.ok(spec.args.includes('--dangerously-skip-permissions'));
  });
});
