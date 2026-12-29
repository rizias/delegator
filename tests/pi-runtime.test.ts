import { makeTempDir } from './helpers/temp.ts';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { RuntimeContext, WorkerConfig } from '../src/types.ts';
import { requireDefined } from './helpers/batch-b.ts';

const { descriptorToAdapter } = await import('../src/runtimes/factory.ts');
const { mergedRuntimeDescriptors } = await import('../src/config.ts');

process.env.DELEGATOR_HOME = makeTempDir('dlg-pi-runtime-');
const piDescriptor = requireDefined(mergedRuntimeDescriptors({}).pi, 'pi runtime descriptor');
const piRuntime = descriptorToAdapter('pi', piDescriptor);

function ctx(workerOver: Partial<WorkerConfig> = {}): RuntimeContext {
  return {
    brief: 'line one\nline two',
    worktree: '/wt',
    budget: { wallClockMs: 1000 },
    resolved: {
      workerId: 'pi-gpt',
      providerId: 'openai-codex',
      worker: { provider: 'openai-codex', model: 'gpt-6.1-sol', runtime: 'pi', ...workerOver },
      provider: { kind: 'codex-cli', protocol: 'openai', auth: 'subscription' },
    },
  };
}

test('buildSpawn sends the brief via stdinData, not argv', () => {
  const spec = piRuntime.buildSpawn(ctx());
  assert.equal(spec.command, 'pi');
  assert.equal(spec.stdinData, 'line one\nline two');
  assert.ok(!spec.args.includes('line one\nline two'));
});

test('buildSpawn maps provider/model and reasoningEffort to pi flags', () => {
  const spec = piRuntime.buildSpawn(ctx({ reasoningEffort: 'xhigh' }));
  assert.equal(spec.args[spec.args.indexOf('--provider') + 1], 'openai-codex');
  assert.equal(spec.args[spec.args.indexOf('--model') + 1], 'openai-codex/gpt-6.1-sol');
  assert.equal(spec.args[spec.args.indexOf('--thinking') + 1], 'xhigh');
});

test('buildSpawn defaults thinking to medium and passes no api key', () => {
  const spec = piRuntime.buildSpawn(ctx());
  assert.equal(spec.args[spec.args.indexOf('--thinking') + 1], 'medium');
  assert.ok(!spec.args.includes('--api-key'));
  assert.deepEqual(spec.env, {});
});

test('buildSpawn maps equip skills and tools', () => {
  const spec = piRuntime.buildSpawn(ctx({ equip: { skills: ['qa-review', 'ts'], tools: ['Read', 'Edit'] } }));
  const skillPositions = spec.args
    .map((arg, i) => [arg, i] as const)
    .filter(([arg]) => arg === '--skill')
    .map(([, i]) => i);
  assert.deepEqual(
    skillPositions.map((i) => spec.args[i + 1]),
    ['qa-review', 'ts'],
  );
  assert.equal(spec.args[spec.args.indexOf('--tools') + 1], 'Read,Edit');
});

test('buildSpawn maps explicit empty tools to --no-tools', () => {
  const spec = piRuntime.buildSpawn(ctx({ equip: { tools: [] } }));
  assert.ok(spec.args.includes('--no-tools'));
  assert.ok(!spec.args.includes('--tools'));
});

test.each([
  [{ type: 'error', error: 'network issue' }, 'network issue'],
  [{ type: 'error', error: { message: 'nested' }, errorMessage: 'preferred' }, 'preferred'],
  [{ type: 'error', detail: 'bad request' }, 'bad request'],
  [{ type: 'error' }, 'Pi reported an error'],
  [
    { type: 'agent_end', messages: [{ role: 'assistant', errorMessage: 'overloaded' }, { role: 'tool' }] },
    'overloaded',
  ],
  [{ type: 'turn_end', stopReason: 'error', detail: 'timeout' }, 'timeout'],
  [{ message: { role: 'assistant', stopReason: 'error', error: 'bad token' } }, 'bad token'],
  [{ stopReason: 'error' }, 'Pi assistant stopped with an error'],
] as const)('Pi surfaces the failure in %j as the final summary', (input, message) => {
  const event = piRuntime.parseLine(JSON.stringify(input), 'stdout');
  assert.equal(event.kind, 'error');
  assert.equal(event.isError, true);
  assert.equal(piRuntime.finalSummary('fallback', [event]), message);
});

test('Pi skips malformed usage and user turns and keeps the last reported cumulative counts', () => {
  const lines = [
    { type: 'turn_start' },
    { type: 'error', message: 'failed', usage: { input: 2, output: 1 } },
    { type: 'turn_start' },
    { type: 'turn_end', usage: { input: 11, output: 4, totalTokens: 15 } },
    { type: 'message_end', message: { role: 'user', errorMessage: 'quoted', usage: { input: 80 } } },
    { type: 'agent_end', usage: { output: 'invalid' } },
    null,
  ];
  const events = lines.map((line) => piRuntime.parseLine(JSON.stringify(line), 'stdout'));
  const malformed = piRuntime.parseLine('{truncated', 'stdout');
  assert.equal(malformed.kind, 'output');
  assert.equal(events[4]?.kind, 'output');
  assert.equal(events[1]?.tokens?.input, 2);
  assert.deepEqual(piRuntime.finalUsage([...events, malformed]), {
    tokens: { input: 11, output: 4, total: 15 },
    iterations: 2,
  });
  assert.equal(piRuntime.finalSummary('', events), 'failed');
});

test('Pi falls back to terminal assistant text and ignores non-text parts and malformed trailing lines', () => {
  const message = { role: 'assistant', content: [null, { type: 'thinking' }, { type: 'text', text: 'answer' }] };
  const last = piRuntime.parseLine(JSON.stringify({ type: 'agent_end', message, sessionId: 'foreign' }), 'stdout');
  const noise = piRuntime.parseLine('   ', 'stderr');
  const warning = piRuntime.parseLine('warning', 'stderr');
  const invalid = piRuntime.parseLine('[]', 'stdout');
  assert.equal(noise.kind, 'noise');
  assert.equal(warning.kind, 'output');
  assert.equal(piRuntime.finalSummary('tail', [last, noise, warning, invalid]), 'answer');
  assert.equal(piRuntime.finalSummary('first\n\nlast\n', [noise, invalid]), 'first\nlast');
  assert.equal(piRuntime.sessionId, undefined);
});

test('Pi recovers result text and usage from raw events without cached fields', () => {
  const message = { role: 'assistant', content: [{ type: 'text', text: 'saved' }], usage: { totalTokens: 30 } };
  const raw = JSON.stringify({ type: 'message_end', message });
  const result = { ts: 0, stream: 'stdout', kind: 'result', raw } as const;
  const broken = { ...result, kind: 'turn', raw: '{' } as const;
  assert.equal(piRuntime.finalSummary('', [result]), 'saved');
  assert.deepEqual(piRuntime.finalUsage([result, broken]), {
    tokens: { input: undefined, output: undefined, total: 30 },
  });
});

test('parseLine maps turn_start to turn', () => {
  const ev = piRuntime.parseLine(JSON.stringify({ type: 'turn_start' }), 'stdout');
  assert.equal(ev.kind, 'turn');
});

test('parseLine maps assistant message_end to result with text and tokens', () => {
  const ev = piRuntime.parseLine(
    JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'hello' },
          { type: 'text', text: ' world' },
        ],
        usage: { input: 10, output: 5, totalTokens: 15 },
      },
    }),
    'stdout',
  );
  assert.equal(ev.kind, 'result');
  assert.equal(ev.text, 'hello world');
  assert.deepEqual(ev.tokens, { input: 10, output: 5, total: 15 });
});

test('finalUsage reads the last usage and counts turn_start iterations', () => {
  const events = [
    piRuntime.parseLine(JSON.stringify({ type: 'turn_start' }), 'stdout'),
    piRuntime.parseLine(JSON.stringify({ type: 'turn_start' }), 'stdout'),
    piRuntime.parseLine(
      JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', content: [], usage: { input: 10, output: 5, totalTokens: 15 } },
      }),
      'stdout',
    ),
  ];
  const usage = piRuntime.finalUsage(events);
  assert.equal(usage.iterations, 2);
  assert.deepEqual(usage.tokens, { input: 10, output: 5, total: 15 });
});
