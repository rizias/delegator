import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DelegatorConfig, RuntimeDescriptor } from '../src/types.ts';
import { makeTempGitRepo } from './helpers/git.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-session-capture-'));
const { executeRun } = await import('../src/runner.ts');
const { loadConfig } = await import('../src/config.ts');
const { _assumeBinariesForTest } = await import('../src/registry.ts');
const store = await import('../src/runstore.ts');
_assumeBinariesForTest(['node']);

function setup(script: string, session?: RuntimeDescriptor['session']): { repo: string; cfg: DelegatorConfig } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-session-capture-'));
  process.env.DELEGATOR_HOME = home;
  fs.writeFileSync(path.join(home, 'providers.yaml'), 'version: 1\nproviders: {}\nworkers: {}\ntiers: {}\n');
  const repo = makeTempGitRepo('dlg-session-repo-', { 'seed.txt': 'seed' });
  const cfg = loadConfig(repo);
  cfg.providers.fake = { kind: 'openai-compatible', protocol: 'none', auth: 'none' };
  cfg.workers.fake = { provider: 'fake', runtime: 'fake', model: 'fake', reasoningEffort: 'high' };
  cfg.runtimes = {
    fake: {
      command: 'node',
      args: ['-e', script, ['--', '{{session.id}}']],
      parser: 'builtin:codex-exec-json-events',
      session,
    },
  };
  cfg.defaults.retries = { rateLimit: 0, server: 0 };
  return { repo, cfg };
}

test('ordinary run persists a parsed session at the first event, even when the worker fails', async () => {
  const script = `console.log(JSON.stringify({type:'thread.started',thread_id:'parsed-id'}));process.exitCode=1;`;
  const { repo, cfg } = setup(script);
  const env = await executeRun({ workerId: 'fake', brief: 'capture session', cwd: repo, policy: 'review' }, cfg);
  assert.equal(env.status, 'failed');
  assert.equal(env.sessionId, 'parsed-id');
  assert.deepEqual(store.readMeta(env.runId).session, { id: 'parsed-id', source: 'parsed' });
  assert.equal(store.readMeta(env.runId).reasoningEffort, 'high');
});

test('preassigned session is in meta before the worker starts emitting events', async () => {
  const script = `const fs=require('node:fs'),path=require('node:path');
    const meta=JSON.parse(fs.readFileSync(path.join(process.cwd(),'..','meta.json'),'utf8'));
    if(meta.session.id!==process.argv[1])process.exit(1);
    console.log(JSON.stringify({type:'thread.started',thread_id:meta.session.id}));`;
  const { repo, cfg } = setup(script, { preassign: 'uuid', resumeArgs: [] });
  const env = await executeRun({ workerId: 'fake', brief: 'capture uuid', cwd: repo, policy: 'review' }, cfg);
  assert.equal(env.status, 'completed', env.stopReason);
  const meta = store.readMeta(env.runId);
  assert.ok(meta.session);
  assert.equal(meta.session.source, 'preassigned');
  assert.match(meta.session.id, /^[0-9a-f-]{36}$/);
  assert.equal(env.sessionId, meta.session.id);
});
