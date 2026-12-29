import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DelegatorConfig, WorkerEvent } from '../src/types.ts';
import { findFilesNamed, makeBatchConfig } from './helpers/batch-c.ts';
import { makeTempGitRepo } from './helpers/git.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-spawnrec-'));
process.env.DELEGATOR_HOME = home;

const { executeRun } = await import('../src/runner.ts');
const { describeSpawn } = await import('../src/proc.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');

_assumeBinariesForTest(['node']);

const script = "process.stdout.write(JSON.stringify({ type: 'text', data: 'ok' }) + '\\n')";

function config(): DelegatorConfig {
  return makeBatchConfig({
    runtimes: {
      'flag-sim': {
        mode: 'command',
        command: 'node',
        args: ['-e', script, '--', '--no-subagents'],
        prompt: { mode: 'stdin' },
        parser: 'builtin:grok-streaming-json-events',
      },
    },
    providers: { sim: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { simmer: { provider: 'sim', model: 'unused', runtime: 'flag-sim' } },
  });
}

test('describeSpawn writes command, args and cwd verbatim', () => {
  const line = describeSpawn({ command: 'grok', args: ['-m', 'grok-4.6', '--no-subagents'], env: {}, cwd: '/wt' });
  assert.equal(line, 'spawn: grok -m grok-4.6 --no-subagents (cwd: /wt)');
});

test('describeSpawn replaces the secret value with <secret>, also inside an argument', () => {
  const line = describeSpawn(
    { command: 'tool', args: ['--key', 'sk-123', '--header=Bearer sk-123'], env: {}, cwd: '/wt' },
    'sk-123',
  );
  assert.equal(line, 'spawn: tool --key <secret> --header=Bearer <secret> (cwd: /wt)');
});

test('a run records its worker command line in events.jsonl before worker output', async () => {
  const repo = makeTempGitRepo('dlg-spawnrec-repo-');
  const env = await executeRun({ workerId: 'simmer', brief: 'say ok', cwd: repo, policy: 'review' }, config());
  assert.equal(env.status, 'completed', env.stopReason);

  const files = findFilesNamed(home, 'events.jsonl');
  assert.equal(files.length, 1);
  const eventsFile = files[0];
  assert.ok(eventsFile);
  const events = fs
    .readFileSync(eventsFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as WorkerEvent);
  const spawnIdx = events.findIndex((e) => e.stream === 'system' && e.raw.startsWith('spawn: '));
  const firstStdoutIdx = events.findIndex((e) => e.stream === 'stdout');
  assert.ok(spawnIdx >= 0, 'spawn record present');
  assert.ok(spawnIdx < firstStdoutIdx, 'spawn record precedes worker output');
  const spawnEvent = events[spawnIdx];
  assert.ok(spawnEvent);
  assert.ok(spawnEvent.raw.includes('--no-subagents'), spawnEvent.raw);
  assert.ok(spawnEvent.raw.includes('(cwd: '), spawnEvent.raw);
});
