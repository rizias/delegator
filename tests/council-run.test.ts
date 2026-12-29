import { test } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { CouncilEnvelope, DelegatorConfig, RuntimeDescriptor } from '../src/types.ts';
import { makeDefaultConfig, mustExist } from './helpers/batch-a.ts';
import { errorField } from './helpers/errors.ts';
import { captureCli } from './helpers/in-memory-ports.ts';
import { integration, memoryRunFs, scriptedWorkers } from './helpers/integration.ts';
import { runCouncil } from '../src/council.ts';

function descriptor(command: string): RuntimeDescriptor {
  return { mode: 'command', command, prompt: { mode: 'stdin' }, parser: 'builtin:generic-lines' };
}

function setup(keepRuns = 50, classify: 'git' | 'none' = 'git') {
  const long = `${'x'.repeat(9500)}TAIL-SURVIVES`;
  const { ports, cwd, home } = integration({
    home: path.resolve('mem-council'),
    fs: memoryRunFs(),
    customRuntimesOnly: true,
    classify,
    worker: scriptedWorkers({
      a: { stdout: long },
      b: { stdout: 'short answer' },
      broken: { stderr: 'broken worker', exitCode: 9 },
    }),
  });
  const cfg: DelegatorConfig = makeDefaultConfig({
    defaults: { ...makeDefaultConfig().defaults, keepRuns },
    runtimes: { a: descriptor('a'), b: descriptor('b'), broken: descriptor('broken') },
    providers: {
      p: { kind: 'openai-compatible', protocol: 'none', auth: 'none' },
    },
    workers: {
      a: { provider: 'p', model: 'unused', runtime: 'a' },
      b: { provider: 'p', model: 'unused', runtime: 'b' },
      broken: { provider: 'p', model: 'unused', runtime: 'broken' },
    },
  });
  const run = (second = 'b', maxRetriesPerWorker = 0, aggregateWith?: string) =>
    runCouncil(
      {
        task: 'answer',
        cwd,
        aggregateWith,
        options: { models: [{ handle: 'a' }, { handle: second }], minProposers: 2, maxRetriesPerWorker },
      },
      cfg,
      { ports },
    );
  const cli = (workers: string) => {
    const { version, runtimes, providers, workers: definitions } = cfg;
    ports.fs.writeFileSync(
      path.join(home, 'providers.yaml'),
      JSON.stringify({
        version,
        runtimes,
        providers,
        workers: definitions,
      }),
    );
    return captureCli(['council', '-w', workers, '-m', 'answer', '--json'], { cwd, ports });
  };
  return { run, cli };
}

test('runCouncil gathers full answers, bundle, and usage from two workers', async () => {
  const env = await setup().run();
  assert.equal(env.candidates.length, 2);
  assert.equal(env.quorumMet, true);
  assert.equal(env.usage.calls, 2);
  assert.ok(mustExist(env.candidates[0]).answer.endsWith('TAIL-SURVIVES'));
  assert.ok(env.bundle.includes('TAIL-SURVIVES'));
});

test('runCouncil keeps failed workers as candidates and returns degraded result', async () => {
  const result = await setup().cli('a,broken');
  assert.equal(result.exitCode, 4, result.stderr);
  const env = JSON.parse(result.stdout) as CouncilEnvelope;
  assert.equal(env.candidates.length, 2);
  assert.equal(mustExist(env.candidates.find((c) => c.workerId === 'broken')).status, 'failed');
  assert.equal(env.quorumMet, false);
  assert.equal(env.stopReason, 'degraded');
  assert.match(env.warnings.join('\n'), /quorum not met/);
});

test('runCouncil works in a non-git directory', async () => {
  const env = await setup(50, 'none').run();
  assert.equal(env.candidates.length, 2);
  assert.ok(env.candidates.every((c) => c.answer.trim()));
});

test('runCouncil retries a failed worker when requested', async () => {
  const env = await setup().run('broken', 1);
  assert.equal(mustExist(env.candidates.find((c) => c.workerId === 'broken')).attempts, 2);
});

test('runCouncil defers pruning until both worker envelopes are readable', async () => {
  const env = await setup(1).run();
  assert.equal(env.candidates.length, 2);
  assert.ok(env.candidates.some((c) => c.answer.endsWith('TAIL-SURVIVES')));
  assert.ok(env.candidates.some((c) => c.answer === 'short answer'));
});

test('dlg council rejects a single worker list', async () => {
  const r = await setup().cli('a');
  assert.equal(r.exitCode, 2, r.stderr);
  assert.match(r.stderr, /at least 2 different models/);
});

test('runCouncil --aggregate runs one more worker over the bundle and attaches final', async () => {
  const env = await setup().run('b', 0, 'b');
  assert.equal(env.final?.workerId, 'b');
  assert.equal(env.final?.answer, 'short answer');
  assert.equal(env.usage.calls, 3);
  assert.equal(env.candidates.length, 2);
});

test('a failed aggregate never masquerades as final synthesis', async () => {
  const env = await setup().run('b', 0, 'broken');
  assert.equal(env.final, undefined);
  assert.match(env.warnings.join('\n'), /aggregate broken:/);
  assert.equal(env.usage.calls, 3);
});

test('runCouncil fails fast on an unknown worker handle instead of degrading', async () => {
  await assert.rejects(setup().run('no-such-worker'), (e: unknown) =>
    /no-such-worker/.test(String(errorField(e, 'message'))),
  );
});
