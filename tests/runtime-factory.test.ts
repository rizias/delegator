import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProviderConfig, RuntimeContext, RuntimeDescriptor, WorkerConfig } from '../src/types.ts';
import { asAdapter, assertPackagedSessionDescriptor, loadOpencodeVersionCommand } from './helpers/batch-c.ts';

import { descriptorToAdapter } from '../src/runtimes/factory.ts';
import { buildRuntimeRegistry } from '../src/runtimes/index.ts';
import { ConfigError, mergedRuntimeDescriptors } from '../src/config.ts';

const opencodeVersionCommand = await loadOpencodeVersionCommand();

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-runtime-factory-'));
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

test('session groups drop empty IDs, preassign UUIDs and render full resumeArgs', () => {
  const descriptor: RuntimeDescriptor = {
    command: 'node',
    parser: 'builtin:codex-exec-json-events',
    args: ['start', ['-s', '{{session.id}}']],
    session: { preassign: 'none', resumeArgs: ['resume', '{{session.id}}', ['-m', '{{model.id}}']] },
  };
  const adapter = descriptorToAdapter('fake', descriptor);
  assert.deepEqual(adapter.buildSpawn(ctx('fake')).args, ['start']);
  const session = { id: 'saved-id', source: 'parsed' as const };
  assert.deepEqual(adapter.buildSpawn({ ...ctx('fake'), session: { ...session, mode: 'new' } }).args, [
    'start',
    '-s',
    'saved-id',
  ]);
  const resumed = adapter.buildSpawn({ ...ctx('fake'), session: { ...session, mode: 'resume' } });
  assert.deepEqual(resumed.args, ['resume', 'saved-id', '-m', 'm']);
  assert.equal(resumed.stdinData, 'line one\nline two');
  const baseSession = descriptor.session;
  assert.ok(baseSession);
  const generated = descriptorToAdapter('fake', {
    ...descriptor,
    session: { ...baseSession, preassign: 'uuid' },
  }).buildSpawn(ctx('fake'));
  assert.ok(generated.session);
  assert.match(generated.session.id, /^[0-9a-f-]{36}$/);
  assert.equal(generated.session.source, 'preassigned');
  assert.deepEqual(generated.args, ['start', '-s', generated.session.id]);
  assert.ok(adapter.sessionId);
  assert.equal(adapter.sessionId([adapter.parseLine('{"type":"thread.started","thread_id":"id"}', 'stdout')]), 'id');
});

test('resuming an unsupported runtime fails with continue-unsupported', () => {
  const adapter = descriptorToAdapter('fake', { command: 'node', parser: 'builtin:generic-lines' });
  assert.throws(
    () => adapter.buildSpawn({ ...ctx('fake'), session: { mode: 'resume', id: 'id', source: 'parsed' } }),
    (err: unknown) =>
      typeof err === 'object' &&
      err !== null &&
      'type' in err &&
      'message' in err &&
      err.type === 'continue-unsupported' &&
      /fake.*session.resumeArgs/.test(String(err.message)),
  );
  assert.throws(
    () =>
      descriptorToAdapter('fake', {
        command: 'node',
        parser: 'builtin:generic-lines',
        session: { preassign: 'none', resumeArgs: ['{{typo}}'] },
      }),
    /unknown template token/,
  );
});

test.each([
  ['codex', 'resume'],
  ['grok', '-r'],
  ['claude', '--resume'],
  ['opencode', '--session'],
] as const)('packaged session descriptor for %s preserves runtime flags and prompt delivery', (id, flag) => {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-descriptor-session-'));
  const worktree = path.join(runRoot, 'worktree');
  fs.mkdirSync(worktree);
  const adapter = descriptorToAdapter(id, getDescriptor(id));
  const c = { ...ctx(id), worktree };
  const first = adapter.buildSpawn(c);
  const resumed = adapter.buildSpawn({ ...c, session: { mode: 'resume', id: 'saved-id', source: 'parsed' } });
  assert.equal(resumed.args[resumed.args.indexOf(flag) + 1], 'saved-id');
  assertPackagedSessionDescriptor(id, first.args, first.session?.id, resumed.args, resumed.stdinData, c.brief);
});

test('pi and api packaged descriptors have no session and pi passes --no-session', () => {
  assert.equal(getDescriptor('pi').session, undefined);
  assert.equal(getDescriptor('api').session, undefined);
  assert.ok(descriptorToAdapter('pi', getDescriptor('pi')).buildSpawn(ctx('pi')).args.includes('--no-session'));
});

test('claude continuation reuses its session config directory in the root run area', () => {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-session-config-'));
  const worktree = path.join(runRoot, 'worktree');
  fs.mkdirSync(worktree);
  const adapter = descriptorToAdapter('claude', {
    ...getDescriptor('claude'),
    session: { preassign: 'uuid', resumeArgs: ['--resume', '{{session.id}}'] },
  });
  const context = { ...ctx('claude', {}, { auth: 'api-key' }), worktree };
  const first = adapter.buildSpawn(context);
  assert.ok(first.session?.configDir);
  assert.equal(path.dirname(first.session.configDir), runRoot);
  fs.writeFileSync(path.join(first.session.configDir, 'transcript.txt'), 'kept');
  const resumed = adapter.buildSpawn({ ...context, session: { ...first.session, mode: 'resume' } });
  assert.ok(resumed.session?.configDir);
  assert.equal(resumed.env.CLAUDE_CONFIG_DIR, first.session.configDir);
  assert.equal(resumed.session.configDir, first.session.configDir);
  assert.equal(fs.readFileSync(path.join(resumed.session.configDir, 'transcript.txt'), 'utf8'), 'kept');
});

test('claude command wrappers receive new and resume arguments, stdin and the same clean profile', () => {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-claude-wrapper-'));
  const worktree = path.join(runRoot, 'worktree');
  fs.mkdirSync(worktree);
  const prefix = ['wrapper.js', 'claude', '--provider', 'configured-provider'];
  const base = getDescriptor('claude');
  assert.ok(base.session);
  const adapter = descriptorToAdapter('claude', {
    ...base,
    command: process.execPath,
    args: [...prefix, ...(base.args ?? [])],
    session: { ...base.session, resumeArgs: [...prefix, ...base.session.resumeArgs] },
  });
  const context = { ...ctx('claude', { equip: { profile: 'clean' } }, { auth: 'subscription' }), worktree };
  delete context.resolved.apiKey;
  const first = adapter.buildSpawn(context);
  assert.ok(first.session);
  const resumed = adapter.buildSpawn({ ...context, session: { ...first.session, mode: 'resume' } });
  assert.ok(resumed.session);
  assert.equal(first.command, process.execPath);
  assert.deepEqual(first.args.slice(0, prefix.length), prefix);
  assert.equal(first.stdinData, context.brief);
  assert.equal(first.cwd, worktree);
  assert.equal(first.env.ANTHROPIC_AUTH_TOKEN, undefined, 'the wrapper owns authentication');
  assert.equal(first.env.CLAUDE_CONFIG_DIR, first.session.configDir);
  assert.equal(resumed.command, process.execPath);
  assert.deepEqual(resumed.args.slice(0, prefix.length), prefix);
  assert.equal(resumed.stdinData, context.brief);
  assert.equal(resumed.cwd, worktree);
  assert.equal(resumed.env.ANTHROPIC_AUTH_TOKEN, undefined, 'the wrapper owns authentication');
  assert.equal(resumed.env.CLAUDE_CONFIG_DIR, first.session.configDir);
  assert.equal(resumed.args[resumed.args.indexOf('--resume') + 1], first.session.id);
  assert.equal(resumed.session.configDir, first.session.configDir);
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

test('built-in claude descriptor builds the claude spawn spec', () => {
  const c = ctx('claude', { model: 'glm-5-turbo' });
  const spec = descriptorToAdapter('claude', getDescriptor('claude')).buildSpawn(c);
  assert.equal(spec.command, 'claude');
  assert.equal(spec.stdinData, c.brief);
  assert.equal(spec.env.ANTHROPIC_MODEL, 'glm-5-turbo');
});

test('built-in codex descriptor builds the codex spawn spec', () => {
  const c = ctx('codex', { model: 'gpt-6.1-sol' }, { kind: 'codex-cli' });
  const spec = descriptorToAdapter('codex', getDescriptor('codex')).buildSpawn(c);
  assert.equal(spec.command, 'codex');
  assert.equal(spec.stdinData, c.brief);
  assert.equal(spec.args.at(-1), '-');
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

test('built-in pi descriptor builds the pi spawn spec', () => {
  const c = ctx('pi', { model: 'gpt-6.1-sol' }, { id: 'openai-codex', kind: 'codex-cli' });
  const spec = descriptorToAdapter('pi', getDescriptor('pi')).buildSpawn(c);
  assert.equal(spec.command, 'pi');
  assert.equal(spec.stdinData, c.brief);
  assert.equal(spec.args[spec.args.indexOf('--model') + 1], 'openai-codex/gpt-6.1-sol');
});

test('buildRuntimeRegistry uses built-ins and cfg.runtimes overrides', () => {
  const registry = buildRuntimeRegistry({
    runtimes: {
      codex: {
        mode: 'command',
        command: 'node',
        args: ['-e', 'process.exit(0)'],
        prompt: { mode: 'stdin' },
        parser: 'builtin:generic-lines',
      },
    },
  });
  assert.ok(registry.claude);
  assert.ok(registry.codex);
  assert.ok(registry.api);
  assert.equal(asAdapter(registry.claude).buildSpawn(ctx('claude')).command, 'claude');
  assert.equal(asAdapter(registry.codex).buildSpawn(ctx('codex')).command, 'node');
  assert.equal(registry.api.id, 'api');
});

test('generic-lines maps every stdout line to output and summarizes last non-empty lines', () => {
  const adapter = descriptorToAdapter('x', {
    mode: 'command',
    command: 'x',
    args: [],
    prompt: { mode: 'stdin' },
    parser: 'builtin:generic-lines',
  });
  const ev = adapter.parseLine('hello', 'stdout');
  assert.equal(ev.kind, 'output');
  assert.equal(adapter.finalSummary('\nA\n\nB\n', [ev]), 'A\nB');
  assert.deepEqual(adapter.finalUsage([ev]), {});
});

test('unknown placeholder throws at factory-build time', () => {
  assert.throws(
    () =>
      descriptorToAdapter('bad-runtime', {
        mode: 'command',
        command: 'x',
        args: ['{{typo}}'],
        prompt: { mode: 'stdin' },
        parser: 'builtin:generic-lines',
      }),
    (e) => e instanceof ConfigError && /bad-runtime/.test(e.message) && /typo/.test(e.message),
  );
});

test('unknown parser throws at factory-build time', () => {
  assert.throws(
    () =>
      descriptorToAdapter('bad-parser', {
        mode: 'command',
        command: 'x',
        args: [],
        prompt: { mode: 'stdin' },
        parser: 'missing-parser',
      }),
    (e) => e instanceof ConfigError && /missing-parser/.test(e.message),
  );
});

test('conditional arg group is dropped when any placeholder renders empty', () => {
  const adapter = descriptorToAdapter('x', {
    mode: 'command',
    command: 'x',
    args: [['--model', '{{model.id}}'], 'run'],
    prompt: { mode: 'stdin' },
    parser: 'builtin:generic-lines',
  });
  assert.deepEqual(adapter.buildSpawn(ctx('x', { model: undefined })).args, ['run']);
});

test('defaulted placeholders render the default when empty and the value when present', () => {
  const adapter = descriptorToAdapter('x', {
    mode: 'command',
    command: 'x',
    args: ['{{anything:def}}', '{{model.id:def}}'],
    prompt: { mode: 'stdin' },
    parser: 'builtin:generic-lines',
  });
  assert.deepEqual(adapter.buildSpawn(ctx('x')).args, ['def', 'm']);
});

test('prompt.mode file writes the brief to a temp file and exposes promptFile', () => {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-factory-'));
  const worktree = path.join(runRoot, 'worktree');
  fs.mkdirSync(worktree);
  const adapter = descriptorToAdapter('x', {
    mode: 'command',
    command: 'x',
    args: ['--prompt', '{{promptFile}}'],
    prompt: { mode: 'file' },
    parser: 'builtin:generic-lines',
  });
  const spec = adapter.buildSpawn({ ...ctx('x'), brief: 'BRIEF', worktree });
  const promptPath = spec.args[spec.args.indexOf('--prompt') + 1];
  assert.ok(promptPath);
  assert.ok(promptPath.startsWith(runRoot + path.sep));
  assert.equal(fs.readFileSync(promptPath, 'utf8'), 'BRIEF');
  assert.equal(spec.stdinData, undefined);
});
