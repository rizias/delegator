import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { opencodeVersionCommand } from './fixtures/opencode-version-command.mjs';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-oc-'));
const { descriptorToAdapter } = await import('../dist/runtimes/factory.js');
const { loadConfig, mergedRuntimeDescriptors } = await import('../dist/config.js');
const { resolveWorkerHandle } = await import('../dist/registry.js');

const descriptor = mergedRuntimeDescriptors({}).opencode;
const legacyCommand = opencodeVersionCommand('1.18.34');
const opencodeRuntime = descriptorToAdapter('opencode', { ...descriptor, command: legacyCommand.command });

function ctxFor(model, brief = 'multi\nline\nbrief') {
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

test('Windows dirty OpenCode reviews select a private server only for v2', { skip: process.platform !== 'win32' }, () => {
  const descriptor = mergedRuntimeDescriptors({}).opencode;
  const ctx = { ...ctxFor('provider/model', 'BRIEF'), dirty: true };
  ctx.resolved.worker.reasoningEffort = 'high';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg oc versions '));
  try {
    for (const [major, version] of [[1, '1.18.34'], [2, 'opencode v2.4.1']]) {
      const command = path.join(dir, 'opencode' + major + '.cmd');
      fs.writeFileSync(command, '@echo off\r\necho ' + version + '\r\n');
      const runtime = descriptorToAdapter('opencode', { ...descriptor, command });
      ctx.resolved.worker.extraArgs = [];
      const args = runtime.buildSpawn(ctx).args;
      assert.equal(args.includes('--standalone'), major === 2);
      assert.equal(args.includes('--auto'), major === 2);
      assert.equal(args.includes('--pure'), major === 1);
      assert.equal(args[args.indexOf('-m') + 1], major === 2 ? 'provider/model#high' : 'provider/model');
      assert.equal(args.at(-1), 'BRIEF');
      if (major === 2) {
        for (const explicit of [['--server', 'http://localhost:4096'], ['--server=http://localhost:4096'], ['--standalone=true'], ['--standalone=false']]) {
          ctx.resolved.worker.extraArgs = explicit;
          const configured = runtime.buildSpawn(ctx).args;
          assert.ok(!configured.includes('--standalone'));
          assert.deepEqual(configured.slice(-explicit.length - 1), [...explicit, 'BRIEF']);
        }
        ctx.resolved.worker.extraArgs = [];
        const positional = descriptorToAdapter('opencode', { ...descriptor, command, args: ['run', '--', '--server'] });
        assert.deepEqual(positional.buildSpawn(ctx).args, ['run', '--standalone', '--', '--server', 'BRIEF']);
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('brief travels via argv (last positional), NEVER stdin', () => {
  const brief = 'line one\nline two\nline three';
  const spec = opencodeRuntime.buildSpawn(ctxFor('opencode/big-pickle', brief));
  // opencode ignores stdin (verified live) — unlike claude/codex there is no stdinData.
  assert.equal(spec.stdinData, undefined);
  // The multiline brief is the final argv argument, intact.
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
  assert.equal(spec.command, legacyCommand.command);
  assert.equal(spec.args[0], 'run');
  assert.ok(spec.args.includes('--format') && spec.args[spec.args.indexOf('--format') + 1] === 'json');
  assert.ok(spec.args.includes('--pure'));
  assert.ok(spec.args.includes('--dangerously-skip-permissions'));
  // --dir would remap the project to a virtual /workspace and the worker's writes
  // would escape the worktree (verified live) — the worktree is the spawn cwd instead.
  assert.ok(!spec.args.includes('--dir'));
  assert.equal(spec.cwd, '/wt');
  // opencode roots on PWD, not the OS cwd — pin it to the worktree or the worker
  // writes into the parent process's directory and escapes isolation (verified live).
  assert.equal(spec.env.PWD, '/wt');
});

test('extraArgs are appended verbatim before the brief', () => {
  const ctx = ctxFor('opencode/big-pickle', 'BRIEF');
  ctx.resolved.worker.extraArgs = ['--variant', 'high'];
  const spec = opencodeRuntime.buildSpawn(ctx);
  const v = spec.args.indexOf('--variant');
  assert.notEqual(v, -1);
  assert.equal(spec.args[v + 1], 'high');
  assert.equal(spec.args[spec.args.length - 1], 'BRIEF'); // brief still last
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
  // reasoning is reported separately; total includes input + output + reasoning.
  assert.equal(ev.tokens.input, 100);
  assert.equal(ev.tokens.output, 10);
  assert.equal(ev.tokens.reasoning, 5);
  assert.equal(ev.tokens.total, 115);
});

test('finalUsage sums per-turn tokens and counts completed turns', () => {
  const events = [
    opencodeRuntime.parseLine(JSON.stringify({ type: 'step_finish', part: { type: 'step-finish', tokens: { input: 100, output: 10, reasoning: 0 } } }), 'stdout'),
    opencodeRuntime.parseLine(JSON.stringify({ type: 'step_finish', part: { type: 'step-finish', tokens: { input: 200, output: 20, reasoning: 5 } } }), 'stdout'),
  ];
  const u = opencodeRuntime.finalUsage(events);
  assert.equal(u.iterations, 2);
  assert.equal(u.tokens.input, 300);
  assert.equal(u.tokens.output, 30);
  assert.equal(u.tokens.reasoning, 5);
  assert.equal(u.tokens.total, 335);
});

test('finalSummary prefers assistant text, else falls back to the last tool', () => {
  const textEv = opencodeRuntime.parseLine(JSON.stringify({ type: 'text', part: { type: 'text', text: 'all done' } }), 'stdout');
  assert.equal(opencodeRuntime.finalSummary('', [textEv]), 'all done');

  // No text part (the common case for weak free workers): summarise the last tool.
  const toolEv = opencodeRuntime.parseLine(JSON.stringify({ type: 'tool_use', part: { type: 'tool', tool: 'write', state: { status: 'completed', output: 'Wrote file successfully.' } } }), 'stdout');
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
  const home = process.env.DELEGATOR_HOME;
  fs.writeFileSync(path.join(home, 'providers.yaml'), [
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
  ].join('\n'), 'utf8');
  const cfg = loadConfig(home);
  assert.equal(cfg.workers['oc-free'].runtime, 'opencode');
});

test('OpenCode adds a variant only for effort requested by config or CLI', () => {
  const home = process.env.DELEGATOR_HOME;
  fs.writeFileSync(path.join(home, 'providers.yaml'), [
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
  ].join('\n'), 'utf8');
  const cfg = loadConfig(home);
  const runtimes = {
    1: opencodeRuntime,
    2: descriptorToAdapter('opencode', { ...descriptor, command: opencodeVersionCommand('opencode v2.0.28').command }),
  };
  const spawnFor = (major, model, effort) => {
    const ctx = ctxFor(model);
    ctx.resolved.worker = resolveWorkerHandle(`opencode/${model}`, cfg);
    if (effort) ctx.resolved.worker.reasoningEffort = effort;
    const args = runtimes[major].buildSpawn(ctx).args;
    const variant = args.indexOf('--variant');
    return { model: args[args.indexOf('-m') + 1], variant: variant >= 0 ? args[variant + 1] : undefined };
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
  const fixture = opencodeVersionCommand('opencode v2.0.28');
  const runtime = descriptorToAdapter('opencode', { ...descriptor, command: fixture.command });
  for (const mode of ['new', 'resume']) {
    for (const effort of ['high', '', undefined]) {
      const ctx = ctxFor('provider/model', 'BRIEF');
      ctx.resolved.worker.reasoningEffort = effort;
      if (mode === 'resume') ctx.session = { mode, id: 'saved-session', source: 'parsed' };
      const spec = runtime.buildSpawn(ctx);
      assert.equal(spec.args[spec.args.indexOf('-m') + 1], effort ? 'provider/model#high' : 'provider/model');
      assert.ok(spec.args.includes('--auto'));
      for (const flag of ['--pure', '--variant', '--dangerously-skip-permissions']) {
        assert.ok(!spec.args.includes(flag), flag);
      }
      if (mode === 'resume') assert.equal(spec.args[spec.args.indexOf('--session') + 1], 'saved-session');
      assert.equal(spec.args.at(-1), 'BRIEF');
      assert.equal(spec.cwd, ctx.worktree);
      assert.equal(spec.env.PWD, ctx.worktree);
    }
  }
  assert.equal(fs.readFileSync(fixture.probes, 'utf8').trim().split(/\r?\n/).length, 1);
});

test('OpenCode 2 adapts legacy descriptor flags and preserves explicit extraArgs', () => {
  const fixture = opencodeVersionCommand('opencode v2.0.28');
  const runtime = descriptorToAdapter('opencode', { ...descriptor, command: fixture.command,
    args: ['run', '--pure', '--dangerously-skip-permissions', ['-m', '{{model.id}}'], ['--variant', '{{reasoningEffort}}']] });
  const ctx = ctxFor('provider/model');
  ctx.resolved.worker.reasoningEffort = 'high';
  ctx.resolved.worker.extraArgs = ['--agent', 'custom'];
  assert.deepEqual(runtime.buildSpawn(ctx).args,
    ['run', '--auto', '-m', 'provider/model#high', '--agent', 'custom', ctx.brief]);
});

test('OpenCode 1 keeps model selection when effort is empty on first turns and resumes', () => {
  for (const mode of ['new', 'resume']) {
    const ctx = ctxFor('provider/model');
    ctx.resolved.worker.reasoningEffort = '';
    if (mode === 'resume') ctx.session = { mode, id: 'saved-session', source: 'parsed' };
    const spec = opencodeRuntime.buildSpawn(ctx);
    assert.equal(spec.args[spec.args.indexOf('-m') + 1], 'provider/model');
    assert.ok(!spec.args.includes('--variant'));
    assert.ok(spec.args.includes('--dangerously-skip-permissions'));
  }
});
