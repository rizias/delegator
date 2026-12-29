import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProviderConfig, RuntimeContext, WorkerEvent } from '../src/types.ts';
import { descriptorToAdapter } from '../src/runtimes/factory.ts';
import { mergedRuntimeDescriptors } from '../src/config.ts';
import { failureText } from '../src/runner.ts';
import { classifyFailure } from '../src/classify.ts';
import { workerEnv } from '../src/proc.ts';
import { assertAll, isWin32, mustExist, withEnv } from './helpers/batch-a.ts';

process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-claude-runtime-'));
const claudeDescriptor = mustExist(mergedRuntimeDescriptors({}).claude, 'claude descriptor');
const claudeRuntime = descriptorToAdapter('claude', claudeDescriptor);

test('top-level assistant message counts as a turn', () => {
  const line = JSON.stringify({ type: 'assistant', message: { content: [] } });
  const ev = claudeRuntime.parseLine(line, 'stdout');
  assert.equal(ev.kind, 'turn');
});

test('sub-agent assistant message (parent_tool_use_id) does NOT count as a turn', () => {
  const line = JSON.stringify({ type: 'assistant', parent_tool_use_id: 'toolu_123', message: { content: [] } });
  const ev = claudeRuntime.parseLine(line, 'stdout');
  assert.equal(ev.kind, 'output');
});

test('a synthetic claude message is noise, not a turn (locally injected CLI notice, no provider round-trip)', () => {
  const line = JSON.stringify({
    type: 'assistant',
    message: { model: '<synthetic>', content: [{ type: 'text', text: 'You are not authorized. 403 Forbidden.' }] },
    usage: { input_tokens: 0, output_tokens: 0 },
  });
  const ev = claudeRuntime.parseLine(line, 'stdout');
  assert.equal(ev.kind, 'noise', 'synthetic message must be noise, never a turn');
  assert.equal(ev.synthetic, true, 'synthetic flag must be set for failureText to exclude it');
});

test('failureText still scans NON-synthetic noise (codex tags error items noise — they must classify)', () => {
  const codexNoise: WorkerEvent = {
    ts: 1,
    stream: 'stdout',
    kind: 'noise',
    raw: '{"type":"item.completed","item":{"item_type":"error","message":"429 too many requests"}}',
  };
  assert.equal(
    classifyFailure(failureText([codexNoise]))?.class,
    'rate-limit',
    'non-synthetic noise must still classify',
  );
});

test('a result line MIRRORING a synthetic notice does not classify either (real CLI behavior)', () => {
  const noticeText = 'API Error: unauthorized 401';
  const synthetic = claudeRuntime.parseLine(
    JSON.stringify({
      type: 'assistant',
      message: { model: '<synthetic>', content: [{ type: 'text', text: noticeText }] },
    }),
    'stdout',
  );
  const mirror = claudeRuntime.parseLine(
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: true,
      result: noticeText,
    }),
    'stdout',
  );
  assert.equal(classifyFailure(failureText([synthetic, mirror])), null, 'the mirrored result must not classify');

  const realErr = claudeRuntime.parseLine(
    JSON.stringify({
      type: 'result',
      is_error: true,
      result: 'authentication_error: 401',
    }),
    'stdout',
  );
  assert.equal(
    classifyFailure(failureText([synthetic, realErr]))?.class,
    'auth',
    'a non-mirror result still classifies',
  );
});

test('a synthetic notice still surfaces in finalSummary when it is the only explanation', () => {
  const notice = claudeRuntime.parseLine(
    JSON.stringify({
      type: 'assistant',
      message: { model: '<synthetic>', content: [{ type: 'text', text: 'Usage limit reached.' }] },
    }),
    'stdout',
  );
  const errResult = claudeRuntime.parseLine(
    JSON.stringify({ type: 'result', is_error: true, subtype: 'error_during_execution' }),
    'stdout',
  );
  assert.match(
    claudeRuntime.finalSummary('', [notice, errResult]),
    /Usage limit reached\./,
    'error summary must carry the notice',
  );
  assert.match(
    claudeRuntime.finalSummary('', [notice]),
    /Usage limit reached\./,
    'no-result fallback must carry the notice',
  );
});

test('a synthetic auth-looking notice does NOT classify as a provider failure (no false breaker trip)', () => {
  const synthetic = claudeRuntime.parseLine(
    JSON.stringify({
      type: 'assistant',
      message: { model: '<synthetic>', content: [{ type: 'text', text: 'unauthorized: 401' }] },
      usage: { input_tokens: 0, output_tokens: 0 },
    }),
    'stdout',
  );
  assert.equal(classifyFailure(failureText([synthetic])), null, 'synthetic notice must not trip auth');

  const real = claudeRuntime.parseLine(
    JSON.stringify({
      type: 'assistant',
      message: { model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'authentication_error: 401' }] },
    }),
    'stdout',
  );
  assert.equal(classifyFailure(failureText([real]))?.class, 'auth', 'a genuine 401 still classifies as auth');
});

test('result event carries token usage', () => {
  const line = JSON.stringify({ type: 'result', result: 'done', usage: { input_tokens: 10, output_tokens: 5 } });
  const ev = claudeRuntime.parseLine(line, 'stdout');
  assert.equal(ev.kind, 'result');
  assert.equal(mustExist(ev.tokens, 'ev.tokens').total, 15);
});

test('claude result subtype is not reclassified as a partial exit', () => {
  const event = claudeRuntime.parseLine(JSON.stringify({ type: 'result', subtype: 'error_max_turns' }), 'stdout');
  assert.equal(claudeRuntime.classifyExit?.(1, [event]) ?? null, null);
});

test('long final message survives the 4000-char raw truncation (summary not lost/garbled)', () => {
  const longText = 'CONCLUSION: ' + 'x'.repeat(6000);
  const asstLine = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: longText }] } });
  const resultLine = JSON.stringify({ type: 'result', result: longText, usage: { input_tokens: 1, output_tokens: 1 } });
  assert.ok(asstLine.length > 4000 && resultLine.length > 4000, 'precondition: lines exceed the 4000 truncation');

  const asst = claudeRuntime.parseLine(asstLine, 'stdout');
  const result = claudeRuntime.parseLine(resultLine, 'stdout');
  assert.equal(asst.raw, asstLine, 'raw keeps the complete line');
  assert.equal(result.raw, resultLine, 'raw keeps the complete line');
  assert.ok(asst.text && asst.text.length > 4000, 'full text is captured at parse time');

  const summary = claudeRuntime.finalSummary('', [asst, result]);
  assert.ok(summary.startsWith('CONCLUSION:'), 'the real final message is the summary, not garbled JSON');
  assert.ok(summary.length > 1500, 'more than the old 1500-char clip survives');
});

test('finalSummary returns the result field from a truncated result event (no assistant fallback)', () => {
  const answer = 'FINAL ANSWER: ' + 'y'.repeat(6000);
  const resultLine = JSON.stringify({
    type: 'result',
    num_turns: 3,
    result: answer,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  assert.ok(resultLine.length > 4000, 'precondition: the result line exceeds the 4000-char truncation');

  const ev = claudeRuntime.parseLine(resultLine, 'stdout');
  assert.equal(ev.raw, resultLine, 'raw keeps the complete line');

  const summary = claudeRuntime.finalSummary('', [ev]);
  assert.equal(summary, answer, 'the exact result field is returned, not the fallback');
});

test('finalSummary reports the claude stop diagnostic from a truncated error result event', () => {
  const resultLine = JSON.stringify({
    type: 'result',
    is_error: true,
    subtype: 'error_max_turns',
    errors: ['boom'],
    session_id: 'z'.repeat(6000),
  });
  assert.ok(resultLine.length > 4000, 'precondition: the error result line exceeds the truncation');

  const ev = claudeRuntime.parseLine(resultLine, 'stdout');
  assert.equal(ev.raw, resultLine, 'raw keeps the complete line');

  const summary = claudeRuntime.finalSummary('', [ev]);
  assert.match(
    summary,
    /^claude stopped: error_max_turns/,
    'stop diagnostic built from captured fields, not re-parsed raw',
  );
  assert.match(summary, /boom/, 'the errors detail survives truncation');
});

test('finalUsage reads captured tokens/iterations from a truncated result event (not re-parsed raw)', () => {
  const answer = 'x'.repeat(6000);
  const resultLine = JSON.stringify({
    type: 'result',
    num_turns: 2,
    result: answer,
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  assert.ok(resultLine.length > 4000, 'precondition: the result line exceeds the 4000-char truncation');

  const ev = claudeRuntime.parseLine(resultLine, 'stdout');
  assert.equal(ev.raw, resultLine, 'raw keeps the complete line');

  const usage = claudeRuntime.finalUsage([ev]);
  assert.equal(usage.tokens?.total, 15, 'token usage survives the truncation');
  assert.equal(usage.iterations, 2, 'num_turns survives the truncation');
});

function ctxFor(kind: ProviderConfig['kind'], model: string): RuntimeContext {
  return {
    brief: 'b',
    worktree: 'wt',
    budget: { wallClockMs: 1000 },
    resolved: {
      workerId: 'w',
      providerId: 'p',
      worker: { provider: 'p', model, runtime: 'claude-headless' },
      provider: { kind, baseUrl: 'https://x.example/anthropic' },
      apiKey: 'k',
    },
  };
}

function tempWorktree(): string {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-claude-equip-'));
  const worktree = path.join(runRoot, 'worktree');
  fs.mkdirSync(worktree);
  return worktree;
}

const pinnedModelAliases = [
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
] as const;

test('anthropic-compatible providers get every model alias pinned', () => {
  const spec = claudeRuntime.buildSpawn(ctxFor('anthropic-compatible', 'glm-5-turbo'));
  assertAll(pinnedModelAliases, (k) => {
    assert.equal(spec.env[k], 'glm-5-turbo', k);
  });
});

test('workers cannot spawn sub-workers (Task tool disallowed)', () => {
  const spec = claudeRuntime.buildSpawn(ctxFor('anthropic-compatible', 'glm-5-turbo'));
  const i = spec.args.indexOf('--disallowedTools');
  assert.notEqual(i, -1);
  assert.equal(spec.args[i + 1], 'Task');
});

test('brief travels via stdin, never argv', () => {
  const spec = claudeRuntime.buildSpawn(ctxFor('anthropic-compatible', 'glm-5-turbo'));
  assert.equal(spec.stdinData, 'b');
  assert.ok(!spec.args.includes('b'));
});

test('headless workers run bypassPermissions (acceptEdits denied every Bash call, burning the budget)', () => {
  const spec = claudeRuntime.buildSpawn(ctxFor('anthropic-compatible', 'glm-5-turbo'));
  const i = spec.args.indexOf('--permission-mode');
  assert.notEqual(i, -1);
  assert.equal(spec.args[i + 1], 'bypassPermissions');
  assert.ok(!spec.args.includes('acceptEdits'), 'acceptEdits blocks Bash in headless — must not be used');
});

test('worktree-isolation reminder is appended to the system prompt', () => {
  const spec = claudeRuntime.buildSpawn(ctxFor('anthropic-compatible', 'glm-5-turbo'));
  const i = spec.args.indexOf('--append-system-prompt');
  assert.notEqual(i, -1);
  const prompt = mustExist(spec.args[i + 1], 'append-system-prompt value');
  assert.ok(prompt.includes('wt'), 'reminder must name the worktree path (cwd)');
  assert.match(prompt, /never write outside/i);
});

test('extraArgs are appended verbatim to the claude argv (escape hatch works on every runtime)', () => {
  const ctx = ctxFor('anthropic-compatible', 'glm-5-turbo');
  ctx.resolved.worker.extraArgs = ['--mcp-config', '.mcp.json'];
  const spec = claudeRuntime.buildSpawn(ctx);
  const i = spec.args.indexOf('--mcp-config');
  assert.notEqual(i, -1, 'extraArgs must reach argv (claude-headless silently dropped it before this fix)');
  assert.equal(spec.args[i + 1], '.mcp.json', 'the value follows the flag, in order');
});

test('equip.profile clean gives claude a throwaway config dir under the run area', () => {
  const ctx = ctxFor('anthropic-compatible', 'glm-5-turbo');
  ctx.worktree = tempWorktree();
  ctx.resolved.worker.equip = { profile: 'clean' };
  const spec = claudeRuntime.buildSpawn(ctx);
  const configDir = mustExist(spec.env.CLAUDE_CONFIG_DIR, 'clean profile must set CLAUDE_CONFIG_DIR');
  assert.ok(fs.existsSync(configDir), 'throwaway config dir must exist before spawn');
  assert.ok(configDir.startsWith(path.dirname(ctx.worktree) + path.sep));
});

test('equip.profile inherit and absent preserve claude host-profile inheritance', () => {
  const inheritCtx = ctxFor('anthropic-compatible', 'glm-5-turbo');
  inheritCtx.resolved.worker.equip = { profile: 'inherit' };
  assert.equal(claudeRuntime.buildSpawn(inheritCtx).env.CLAUDE_CONFIG_DIR, undefined);

  const absentCtx = ctxFor('anthropic-compatible', 'glm-5-turbo');
  assert.equal(claudeRuntime.buildSpawn(absentCtx).env.CLAUDE_CONFIG_DIR, undefined);
});

test('equip.tools drives claude allowedTools and takes precedence over tier tools', () => {
  const ctx = ctxFor('anthropic-compatible', 'glm-5-turbo');
  ctx.tier = { chain: ['w'], fallback: 'report', tools: ['Read'] };
  ctx.resolved.worker.equip = { tools: ['Read', 'Edit', 'Bash'] };
  const spec = claudeRuntime.buildSpawn(ctx);
  const i = spec.args.indexOf('--allowedTools');
  assert.notEqual(i, -1);
  assert.equal(spec.args[i + 1], 'Read,Edit,Bash');
});

test('subscription worker preserves the runtime-declared authEnv login namespace', () => {
  const ctx = ctxFor('anthropic', 'claude-opus-5-5');
  ctx.resolved.provider.auth = 'subscription';
  const spec = claudeRuntime.buildSpawn(ctx);
  assert.ok(spec.preserveEnv?.includes('ANTHROPIC'), 'subscription must preserve the ANTHROPIC login namespace');
  assert.ok(spec.preserveEnv?.includes('CLAUDE'), 'subscription must preserve the CLAUDE login namespace');
});

test('api-key worker on the claude runtime does NOT preserve host auth env (no cross-provider leak)', () => {
  const ctx = ctxFor('anthropic-compatible', 'glm-5-turbo');
  ctx.resolved.provider.auth = 'api-key';
  const spec = claudeRuntime.buildSpawn(ctx);
  assert.ok(!spec.preserveEnv || spec.preserveEnv.length === 0, 'api-key worker keeps the host stripped');
});

test('an api-key claude worker gets an isolated CLAUDE_CONFIG_DIR (host OAuth must not shadow its key)', () => {
  const ctx = ctxFor('anthropic-compatible', 'glm-5.2');
  ctx.worktree = tempWorktree();
  ctx.resolved.provider.auth = 'api-key';
  const spec = claudeRuntime.buildSpawn(ctx);
  const configDir = mustExist(spec.env.CLAUDE_CONFIG_DIR, 'api-key worker must use a clean CLAUDE_CONFIG_DIR');
  assert.ok(fs.existsSync(configDir));
});

test('a subscription claude worker still inherits the host profile (it NEEDS that login)', () => {
  const ctx = ctxFor('anthropic', 'claude-opus-5-5');
  ctx.worktree = tempWorktree();
  ctx.resolved.provider.auth = 'subscription';
  const spec = claudeRuntime.buildSpawn(ctx);
  assert.equal(spec.env.CLAUDE_CONFIG_DIR, undefined, 'subscription must inherit ~/.claude, not isolate');
});

test('explicit equip.profile inherit overrides the api-key clean default', () => {
  const ctx = ctxFor('anthropic-compatible', 'glm-5.2');
  ctx.worktree = tempWorktree();
  ctx.resolved.provider.auth = 'api-key';
  ctx.resolved.worker.equip = { profile: 'inherit' };
  const spec = claudeRuntime.buildSpawn(ctx);
  assert.equal(spec.env.CLAUDE_CONFIG_DIR, undefined, 'an explicit inherit profile must win');
});

test('native subscription worker clears a foreign ambient ANTHROPIC endpoint+token (z.ai leak)', () => {
  withEnv({ ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic', ANTHROPIC_AUTH_TOKEN: 'zai-key' }, () => {
    const ctx = ctxFor('anthropic', 'claude-opus-5-5');
    ctx.resolved.provider.auth = 'subscription';
    ctx.resolved.provider.baseUrl = undefined;
    const spec = claudeRuntime.buildSpawn(ctx);
    assert.ok(spec.clearEnv?.includes('ANTHROPIC_BASE_URL'), 'the foreign base URL must be cleared');
    assert.ok(spec.clearEnv?.includes('ANTHROPIC_AUTH_TOKEN'), 'the foreign token must be cleared');
  });
});

test('native subscription worker leaves a bare login token alone when no foreign base URL is present', () => {
  withEnv({ ANTHROPIC_BASE_URL: undefined, ANTHROPIC_AUTH_TOKEN: 'genuine-login-token' }, () => {
    const ctx = ctxFor('anthropic', 'claude-opus-5-5');
    ctx.resolved.provider.auth = 'subscription';
    ctx.resolved.provider.baseUrl = undefined;
    const spec = claudeRuntime.buildSpawn(ctx);
    assert.ok(!spec.clearEnv || spec.clearEnv.length === 0, 'nothing is cleared without a foreign base URL');
  });
});

test('native subscription worker keeps a genuine env login when the base URL IS the native endpoint', () => {
  withEnv({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com/', ANTHROPIC_AUTH_TOKEN: 'genuine-env-login' }, () => {
    const ctx = ctxFor('anthropic', 'claude-opus-5-5');
    ctx.resolved.provider.auth = 'subscription';
    ctx.resolved.provider.baseUrl = undefined;
    const spec = claudeRuntime.buildSpawn(ctx);
    assert.ok(
      !spec.clearEnv || spec.clearEnv.length === 0,
      'the native endpoint + its login token must be left untouched',
    );
  });
});

test('an empty-string ANTHROPIC_BASE_URL counts as the default endpoint, not a foreign leak', () => {
  withEnv({ ANTHROPIC_BASE_URL: '', ANTHROPIC_AUTH_TOKEN: 'genuine-env-login' }, () => {
    const ctx = ctxFor('anthropic', 'claude-opus-5-5');
    ctx.resolved.provider.auth = 'subscription';
    ctx.resolved.provider.baseUrl = undefined;
    const spec = claudeRuntime.buildSpawn(ctx);
    assert.ok(!spec.clearEnv || spec.clearEnv.length === 0, 'an empty base URL must not clear the login');
  });
});

test('a subscription runtime whose protocol has no known native endpoint clears nothing (no false strip)', () => {
  const unmapped = descriptorToAdapter('x-login', { ...claudeDescriptor, protocol: 'openai' });
  withEnv({ ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic', ANTHROPIC_AUTH_TOKEN: 'tok' }, () => {
    const ctx = ctxFor('anthropic', 'claude-opus-5-5');
    ctx.resolved.provider.auth = 'subscription';
    ctx.resolved.provider.baseUrl = undefined;
    const spec = unmapped.buildSpawn(ctx);
    assert.ok(!spec.clearEnv || spec.clearEnv.length === 0, 'an unmapped protocol must not clear anything');
  });
});

test.skipIf(!isWin32())('workerEnv removes a cleared var under Windows mixed-case env names', () => {
  withEnv({ Anthropic_Base_Url: 'https://api.z.ai/api/anthropic' }, () => {
    const env = workerEnv(undefined, ['ANTHROPIC'], ['ANTHROPIC_BASE_URL']);
    const survived = Object.keys(env).some((k) => k.toLowerCase() === 'anthropic_base_url');
    assert.ok(!survived, 'the mixed-case leaked base URL must be removed on Windows');
  });
});

test('a subscription provider that declares its OWN baseUrl never clears, even under a foreign ambient env', () => {
  withEnv({ ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic', ANTHROPIC_AUTH_TOKEN: 'tok' }, () => {
    const ctx = ctxFor('anthropic', 'claude-opus-5-5');
    ctx.resolved.provider.auth = 'subscription';
    assert.ok(ctx.resolved.provider.baseUrl, 'precondition: provider declares its own baseUrl');
    const spec = claudeRuntime.buildSpawn(ctx);
    assert.ok(!spec.clearEnv || spec.clearEnv.length === 0, 'a provider with its own baseUrl must never clear');
  });
});

test('workerEnv clearEnv removes a var even though it is inherited AND its namespace is preserved', () => {
  withEnv({ ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic' }, () => {
    const env = workerEnv({ ANTHROPIC_MODEL: 'claude-opus-5-5' }, ['ANTHROPIC'], ['ANTHROPIC_BASE_URL']);
    assert.equal(env.ANTHROPIC_BASE_URL, undefined, 'cleared var is absent despite host env + ANTHROPIC preserve');
    assert.equal(env.ANTHROPIC_MODEL, 'claude-opus-5-5', 'non-cleared spec.env still applies');
  });
});
