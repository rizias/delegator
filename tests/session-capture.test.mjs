import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-session-capture-'));
const { executeRun } = await import('../dist/runner.js');
const { loadConfig } = await import('../dist/config.js');
const { _assumeBinariesForTest } = await import('../dist/registry.js');
const store = await import('../dist/runstore.js');
_assumeBinariesForTest(['node']);

function setup(script, session) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-session-capture-'));
  process.env.DELEGATOR_HOME = home;
  fs.writeFileSync(path.join(home, 'providers.yaml'), 'version: 1\nproviders: {}\nworkers: {}\ntiers: {}\n');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-session-repo-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed');
  git('add', '-A'); git('commit', '-qm', 'seed');
  const cfg = loadConfig(repo);
  cfg.providers.fake = { kind: 'openai-compatible', protocol: 'none', auth: 'none' };
  cfg.workers.fake = { provider: 'fake', runtime: 'fake', model: 'fake', reasoningEffort: 'high' };
  cfg.runtimes = { fake: { command: 'node', args: ['-e', script, ['--', '{{session.id}}']],
    parser: 'builtin:codex-exec-json-events', ...(session ? { session } : {}) } };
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
  assert.equal(meta.session.source, 'preassigned');
  assert.match(meta.session.id, /^[0-9a-f-]{36}$/);
  assert.equal(env.sessionId, meta.session.id);
});
