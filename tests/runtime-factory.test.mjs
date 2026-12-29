import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { opencodeVersionCommand } from './fixtures/opencode-version-command.mjs';

import { descriptorToAdapter } from '../dist/runtimes/factory.js';
import { buildRuntimeRegistry } from '../dist/runtimes/index.js';
import { ConfigError, mergedRuntimeDescriptors } from '../dist/config.js';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-runtime-factory-'));
const runtimeDescriptors = mergedRuntimeDescriptors({});
runtimeDescriptors.opencode.command = opencodeVersionCommand('1.18.34').command;

function ctx(runtime, workerOver = {}, providerOver = {}) {
  return {
    brief: 'line one\nline two',
    worktree: '/wt',
    budget: { wallClockMs: 1000 },
    tier: { chain: ['w'], fallback: 'report', tools: ['Read'] },
    resolved: {
      workerId: 'w',
      providerId: providerOver.id ?? 'p',
      worker: {
        provider: providerOver.id ?? 'p',
        model: 'm',
        runtime,
        reasoningEffort: 'high',
        equip: { tools: ['Read', 'Edit'] },
        ...workerOver,
      },
      provider: {
        kind: 'anthropic-compatible',
        baseUrl: 'https://x.example/anthropic',
        ...providerOver,
      },
      apiKey: 'k',
    },
  };
}

test('session groups drop empty IDs, preassign UUIDs and render full resumeArgs', () => {
  const descriptor = { command: 'node', parser: 'builtin:codex-exec-json-events',
    args: ['start', ['-s', '{{session.id}}']],
    session: { preassign: 'none', resumeArgs: ['resume', '{{session.id}}', ['-m', '{{model.id}}']] } };
  const adapter = descriptorToAdapter('fake', descriptor);
  assert.deepEqual(adapter.buildSpawn(ctx('fake')).args, ['start']);
  const session = { id: 'saved-id', source: 'parsed' };
  assert.deepEqual(adapter.buildSpawn({ ...ctx('fake'), session: { ...session, mode: 'new' } }).args,
    ['start', '-s', 'saved-id']);
  const resumed = adapter.buildSpawn({ ...ctx('fake'), session: { ...session, mode: 'resume' } });
  assert.deepEqual(resumed.args, ['resume', 'saved-id', '-m', 'm']);
  assert.equal(resumed.stdinData, 'line one\nline two');
  const generated = descriptorToAdapter('fake', { ...descriptor,
    session: { ...descriptor.session, preassign: 'uuid' } }).buildSpawn(ctx('fake'));
  assert.match(generated.session.id, /^[0-9a-f-]{36}$/);
  assert.equal(generated.session.source, 'preassigned');
  assert.deepEqual(generated.args, ['start', '-s', generated.session.id]);
  assert.equal(adapter.sessionId([adapter.parseLine('{"type":"thread.started","thread_id":"id"}', 'stdout')]), 'id');
});

test('resuming an unsupported runtime fails with continue-unsupported', () => {
  const adapter = descriptorToAdapter('fake', { command: 'node', parser: 'builtin:generic-lines' });
  assert.throws(() => adapter.buildSpawn({ ...ctx('fake'),
    session: { mode: 'resume', id: 'id', source: 'parsed' } }),
  (err) => err.type === 'continue-unsupported' && /fake.*session.resumeArgs/.test(err.message));
  assert.throws(() => descriptorToAdapter('fake', { command: 'node', parser: 'builtin:generic-lines',
    session: { preassign: 'none', resumeArgs: ['{{typo}}'] } }), /unknown template token/);
});

test('packaged session descriptors preserve runtime flags and prompt delivery', () => {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-descriptor-session-'));
  const worktree = path.join(runRoot, 'worktree');
  fs.mkdirSync(worktree);
  for (const [id, flag] of [['codex', 'resume'], ['grok', '-r'], ['claude', '--resume'], ['opencode', '--session']]) {
    const adapter = descriptorToAdapter(id, runtimeDescriptors[id]);
    const c = { ...ctx(id), worktree };
    const first = adapter.buildSpawn(c);
    const resumed = adapter.buildSpawn({ ...c, session: { mode: 'resume', id: 'saved-id', source: 'parsed' } });
    assert.equal(resumed.args[resumed.args.indexOf(flag) + 1], 'saved-id');
    if (id === 'codex') {
      assert.equal(resumed.args[resumed.args.indexOf('--sandbox') + 1], 'workspace-write');
      assert.ok(resumed.args.includes('--skip-git-repo-check'));
      assert.equal(resumed.stdinData, c.brief);
    } else if (id === 'grok') {
      assert.equal(first.args[first.args.indexOf('-s') + 1], first.session.id);
      assert.ok(!resumed.args.includes('-s'));
      assert.equal(resumed.args[resumed.args.indexOf('--disallowed-tools') + 1], 'Agent');
      assert.ok(resumed.args.includes('--no-subagents'));
      assert.equal(fs.readFileSync(resumed.args[resumed.args.indexOf('--prompt-file') + 1], 'utf8'), c.brief);
    } else if (id === 'claude') {
      assert.equal(first.args[first.args.indexOf('--session-id') + 1], first.session.id);
      assert.ok(!resumed.args.includes('--session-id'));
      assert.equal(resumed.args[resumed.args.indexOf('--disallowedTools') + 1], 'Task');
      assert.ok(resumed.args.includes('--append-system-prompt'));
    } else {
      assert.equal(resumed.args.at(-1), c.brief);
    }
  }
  assert.equal(runtimeDescriptors.pi.session, undefined);
  assert.equal(runtimeDescriptors.api.session, undefined);
  assert.ok(descriptorToAdapter('pi', runtimeDescriptors.pi).buildSpawn(ctx('pi')).args.includes('--no-session'));
});

test('claude continuation reuses its session config directory in the root run area', () => {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-session-config-'));
  const worktree = path.join(runRoot, 'worktree');
  fs.mkdirSync(worktree);
  const adapter = descriptorToAdapter('claude', { ...runtimeDescriptors.claude,
    session: { preassign: 'uuid', resumeArgs: ['--resume', '{{session.id}}'] } });
  const context = { ...ctx('claude', {}, { auth: 'api-key' }), worktree };
  const first = adapter.buildSpawn(context);
  assert.equal(path.dirname(first.session.configDir), runRoot);
  fs.writeFileSync(path.join(first.session.configDir, 'transcript.txt'), 'kept');
  const resumed = adapter.buildSpawn({ ...context, session: { ...first.session, mode: 'resume' } });
  assert.equal(resumed.env.CLAUDE_CONFIG_DIR, first.session.configDir);
  assert.equal(resumed.session.configDir, first.session.configDir);
  assert.equal(fs.readFileSync(path.join(resumed.session.configDir, 'transcript.txt'), 'utf8'), 'kept');
});

test('claude command wrappers receive new and resume arguments, stdin and the same clean profile', () => {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-claude-wrapper-'));
  const worktree = path.join(runRoot, 'worktree');
  fs.mkdirSync(worktree);
  const prefix = ['wrapper.js', 'claude', '--provider', 'configured-provider'];
  const base = runtimeDescriptors.claude;
  const adapter = descriptorToAdapter('claude', { ...base, command: process.execPath,
    args: [...prefix, ...base.args],
    session: { ...base.session, resumeArgs: [...prefix, ...base.session.resumeArgs] } });
  const context = { ...ctx('claude', { equip: { profile: 'clean' } }, { auth: 'subscription' }), worktree };
  delete context.resolved.apiKey;
  const first = adapter.buildSpawn(context);
  const resumed = adapter.buildSpawn({ ...context, session: { ...first.session, mode: 'resume' } });
  for (const spec of [first, resumed]) {
    assert.equal(spec.command, process.execPath);
    assert.deepEqual(spec.args.slice(0, prefix.length), prefix);
    assert.equal(spec.stdinData, context.brief);
    assert.equal(spec.cwd, worktree);
    assert.equal(spec.env.ANTHROPIC_AUTH_TOKEN, undefined, 'the wrapper owns authentication');
    assert.equal(spec.env.CLAUDE_CONFIG_DIR, first.session.configDir);
  }
  assert.equal(resumed.args[resumed.args.indexOf('--resume') + 1], first.session.id);
  assert.equal(resumed.session.configDir, first.session.configDir);
});

test('reasoning effort wires to each runtime flag and drops when unset', () => {
  const args = (rt, eff) =>
    descriptorToAdapter(rt, runtimeDescriptors[rt]).buildSpawn(ctx(rt, { reasoningEffort: eff })).args;
  // claude → --effort <level>
  const cl = args('claude', 'high');
  assert.equal(cl[cl.indexOf('--effort') + 1], 'high');
  assert.ok(!args('claude', undefined).includes('--effort'), 'claude --effort drops when effort unset');
  // codex → -c model_reasoning_effort="<level>"
  assert.ok(args('codex', 'high').includes('model_reasoning_effort="high"'));
  assert.ok(
    !args('codex', undefined).some((a) => a.startsWith('model_reasoning_effort=')),
    'codex effort drops when unset (uses codex default)',
  );
  // opencode → --variant <level>
  const oc = args('opencode', 'high');
  assert.equal(oc[oc.indexOf('--variant') + 1], 'high');
  assert.ok(!args('opencode', undefined).includes('--variant'), 'opencode --variant drops when effort unset');
});

test('built-in claude descriptor builds the claude spawn spec', () => {
  const c = ctx('claude', { model: 'glm-5-turbo' });
  const spec = descriptorToAdapter('claude', runtimeDescriptors.claude).buildSpawn(c);
  assert.equal(spec.command, 'claude');
  assert.equal(spec.stdinData, c.brief);
  assert.equal(spec.env.ANTHROPIC_MODEL, 'glm-5-turbo');
});

test('built-in codex descriptor builds the codex spawn spec', () => {
  const c = ctx('codex', { model: 'gpt-6.1-sol' }, { kind: 'codex-cli' });
  const spec = descriptorToAdapter('codex', runtimeDescriptors.codex).buildSpawn(c);
  assert.equal(spec.command, 'codex');
  assert.equal(spec.stdinData, c.brief);
  assert.equal(spec.args.at(-1), '-');
});

test('built-in opencode descriptor builds the opencode spawn spec', () => {
  const c = ctx('opencode', { model: 'opencode/big-pickle' }, { id: 'opencode', kind: 'opencode' });
  const spec = descriptorToAdapter('opencode', runtimeDescriptors.opencode).buildSpawn(c);
  assert.equal(spec.command, runtimeDescriptors.opencode.command);
  assert.equal(spec.stdinData, undefined);
  assert.equal(spec.args.at(-1), c.brief);
  assert.equal(spec.env.PWD, c.worktree);
});

test('built-in pi descriptor builds the pi spawn spec', () => {
  const c = ctx('pi', { model: 'gpt-6.1-sol' }, { id: 'openai-codex', kind: 'codex-cli' });
  const spec = descriptorToAdapter('pi', runtimeDescriptors.pi).buildSpawn(c);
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
  assert.equal(registry.claude.buildSpawn(ctx('claude')).command, 'claude');
  assert.equal(registry.codex.buildSpawn(ctx('codex')).command, 'node');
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
    () => descriptorToAdapter('bad-runtime', {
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
    () => descriptorToAdapter('bad-parser', {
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
  assert.ok(promptPath.startsWith(runRoot + path.sep));
  assert.equal(fs.readFileSync(promptPath, 'utf8'), 'BRIEF');
  assert.equal(spec.stdinData, undefined);
});
