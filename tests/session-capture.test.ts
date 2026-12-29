import { test } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { RuntimeDescriptor } from '../src/types.ts';
import { makeBatchConfig } from './helpers/batch-c.ts';
import { integration, jsonLine } from './helpers/integration.ts';
import { executeRun } from '../src/runner.ts';
import * as store from '../src/runstore.ts';

function config(session?: RuntimeDescriptor['session']) {
  return makeBatchConfig({
    providers: { fake: { kind: 'openai-compatible', protocol: 'none', auth: 'none' } },
    workers: { fake: { provider: 'fake', runtime: 'fake', model: 'fake', reasoningEffort: 'high' } },
    runtimes: {
      fake: { command: 'fake', args: [['--', '{{session.id}}']], parser: 'builtin:codex-exec-json-events', session },
    },
  });
}

test('ordinary run persists a parsed session at the first event, even when the worker fails', async () => {
  const { request, ports } = integration({
    customRuntimesOnly: true,
    worker: () => [jsonLine({ type: 'thread.started', thread_id: 'parsed-id' }), { type: 'close', exitCode: 1 }],
  });
  const env = await executeRun({ ...request, workerId: 'fake', brief: 'capture session' }, config());
  assert.equal(env.status, 'failed');
  assert.equal(env.sessionId, 'parsed-id');
  assert.deepEqual(store.readMeta(env.runId, ports).session, { id: 'parsed-id', source: 'parsed' });
  assert.equal(store.readMeta(env.runId, ports).reasoningEffort, 'high');
});

test('preassigned session is in meta before the worker starts emitting events', async () => {
  const { request, ports } = integration({
    customRuntimesOnly: true,
    worker: ({ cwd, args }) => {
      const meta = JSON.parse(ports.fs.readFileSync(path.join(cwd, '..', 'meta.json'), 'utf8'));
      assert.equal(meta.session.id, args.at(-1));
      return [jsonLine({ type: 'thread.started', thread_id: meta.session.id })];
    },
  });
  const env = await executeRun(
    { ...request, workerId: 'fake', brief: 'capture uuid' },
    config({ preassign: 'uuid', resumeArgs: [] }),
  );
  assert.equal(env.status, 'completed', env.stopReason);
  const meta = store.readMeta(env.runId, ports);
  assert.ok(meta.session);
  assert.equal(meta.session.source, 'preassigned');
  assert.match(meta.session.id, /^[0-9a-f-]{36}$/);
  assert.equal(env.sessionId, meta.session.id);
});
