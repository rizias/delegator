import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { captureCli } from './helpers/in-memory-ports.ts';
import { integration, codexTurn } from './helpers/integration.ts';
import type { Envelope } from '../src/types.ts';
import { stringify } from 'yaml';
import { loadPackagedRuntimes } from '../src/config.ts';
import { assertAll, createEnvWithoutCi, extractMatchGroup } from './helpers/batch-a.ts';
import { makeTempDir } from './helpers/temp.ts';

const root = path.resolve('.');
const shippedSkillPath = path.join(root, 'skills', 'delegator', 'SKILL.md');

function runCli(args: string[], env: NodeJS.ProcessEnv = {}, cwd?: string) {
  const { home, ports } = integration({ home: env.DELEGATOR_HOME });
  return captureCli(args, {
    cwd: cwd ?? home,
    ports: { ...ports, warn: undefined },
    env: { HOME: home, USERPROFILE: home, DELEGATOR_HOME: home, ...env, CI: env.CI ?? '1' },
  });
}

function startup(home: string, env: NodeJS.ProcessEnv) {
  const { ports } = integration({ home: env.DELEGATOR_HOME });
  return captureCli(['doctor'], { ports, env, cwd: home, isTTY: false });
}

test('package is publishable and both bin names point at the CLI', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    private: boolean;
    scripts: Record<string, string>;
    publishConfig: Record<string, string>;
    bin: Record<string, string>;
    files: string[];
  };
  assert.equal(pkg.private, false);
  assert.equal(pkg.scripts.prepublishOnly, 'npm run check');
  assert.deepEqual(pkg.publishConfig, { access: 'public' });
  assert.ok(pkg.bin.dlg);
  assert.equal(pkg.bin.dlg, pkg.bin.delegator);
  assert.ok(pkg.files.includes('skills'));
  assert.equal(pkg.files.includes('adapters'), false);
});

test('dlg update help exposes the self-update command', async () => {
  const r = await runCli(['update', '--help']);
  assert.equal(r.exitCode, 0);
  assert.match(r.stdout, /self-update: npm i -g @rizias\/delegator@latest/);
});

test('doctor discovers extra runtimes and API-key environment names only', async () => {
  const secret = 'sk-test-should-not-print';
  const r = await runCli(['doctor'], {
    OPENAI_API_KEY: secret,
    ZAI_API_KEY: '',
    DEEPSEEK_API_KEY: '',
    NVIDIA_API_KEY: '',
  });
  assert.equal(r.exitCode, 0);
  assertAll(['git', 'claude', 'codex', 'opencode', 'pi'], (bin) => {
    assert.match(r.stdout, new RegExp(`^${bin}: `, 'm'));
  });
  assert.match(r.stdout, /^OPENAI_API_KEY: set$/m);
  assert.match(r.stdout, /^ZAI_API_KEY: not set$/m);
  assert.match(r.stdout, /^DEEPSEEK_API_KEY: not set$/m);
  assert.match(r.stdout, /^NVIDIA_API_KEY: not set$/m);
  assert.doesNotMatch(r.stdout, new RegExp(secret));
});

test('startup version check stays silent in CI and non-TTY JSON commands', async () => {
  const home = makeTempDir('dlg-version-check-');
  const result = await runCli(['status', '--json'], { DELEGATOR_HOME: home });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stderr, '');
  const out = result.stdout;
  assert.deepEqual(JSON.parse(out), []);
});

test('doctor reports redundant user runtime copies without changing configuration', async () => {
  const home = makeTempDir('dlg-doctor-runtimes-');
  const packaged = loadPackagedRuntimes();
  const providers = stringify({ version: 1, providers: {}, runtimes: { grok: packaged.grok } });
  const runtimes = stringify({ runtimes: { codex: packaged.codex, claude: { command: 'custom-claude' } } });
  fs.writeFileSync(path.join(home, 'providers.yaml'), providers);
  fs.writeFileSync(path.join(home, 'runtimes.yaml'), runtimes);
  const invocations: Array<{ args: string[]; readWarnings: (stdout: string) => string }> = [
    {
      args: ['doctor', '--json'],
      readWarnings: (stdout) => (JSON.parse(stdout) as { warnings: string[] }).warnings.join('\n'),
    },
    { args: ['doctor'], readWarnings: (stdout) => stdout },
  ];
  await Promise.all(
    invocations.map(async ({ args, readWarnings }) => {
      const result = await runCli(args, { DELEGATOR_HOME: home });
      assert.equal(result.exitCode, 0, result.stderr);
      const warnings = readWarnings(result.stdout);
      assert.match(warnings, /runtime "codex" in runtimes.yaml matches the built-in/);
      assert.match(warnings, /runtime "grok" in providers.yaml runtimes matches the built-in/);
      assert.doesNotMatch(warnings, /runtime "claude".*matches the built-in/);
    }),
  );
  assert.equal(fs.readFileSync(path.join(home, 'providers.yaml'), 'utf8'), providers);
  assert.equal(fs.readFileSync(path.join(home, 'runtimes.yaml'), 'utf8'), runtimes);
});

test('skill help distinguishes a host skill from worker runtime equipment', async () => {
  const r = await runCli(['skill', '--help']);
  assert.equal(r.exitCode, 0);
  const help = r.stdout.replace(/\s+/g, ' ');
  assert.match(help, /install a host skill/);
  assert.match(help, /NOT the per-worker equip\.skills CLI toggles/);
});

test('single bundled skill is a valid host-neutral Agent Skill with top-level version stamp', () => {
  assert.equal(fs.existsSync(path.join(root, 'adapters')), false);
  const text = fs.readFileSync(shippedSkillPath, 'utf8').replace(/\r\n/g, '\n');
  assert.match(text, /^---\n/);
  assert.match(text, /^name: delegator$/m);
  assert.match(text, /^description: .+/m);
  assert.match(text, /^delegator-skill-version: \d+\.\d+\.\d+$/m);
  assert.match(text, /\n---\n/);
  assert.match(text, /User files may live in this skill folder/);
  assertAll(['delegator', 'delegate', 'worker', 'save tokens'], (trig) => {
    assert.match(text, new RegExp(trig, 'i'), `missing trigger word "${trig}"`);
  });
  assert.match(text, /never read[^\n]*secrets\.yaml/i);
  assertAll(['dlg providers', 'dlg plan', 'dlg run', 'dlg result', 'dlg apply'], (cmd) => {
    assert.ok(text.includes(cmd), `body missing command "${cmd}"`);
  });
  assertAll(
    [
      /for a Codex orchestrator/,
      /Under a (Claude|Codex) orchestrator/,
      /model_reasoning_effort/,
      /Invoke this skill with \/delegator/,
    ],
    (leak) => {
      assert.doesNotMatch(text, leak, `host-specific phrasing leaked: ${leak}`);
    },
  );
});

test('codex install copies the bundled skill into ~/.codex/skills and leaves AGENTS.md untouched', async () => {
  const shipped = fs.readFileSync(shippedSkillPath, 'utf8');
  const home = makeTempDir('dlg-codex-home-');
  const dlgHome = makeTempDir('dlg-codex-dlg-');
  const r = await runCli(
    ['skill', 'install', 'codex'],
    { HOME: home, USERPROFILE: home, DELEGATOR_HOME: dlgHome },
    home,
  );
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(home, '.codex', 'skills', 'delegator', 'SKILL.md'), 'utf8'), shipped);
  assert.equal(fs.existsSync(path.join(home, 'AGENTS.md')), false);
});

test('read commands accept --json and emit parseable JSON', async () => {
  const home = makeTempDir('dlg-json-contract-');
  fs.writeFileSync(
    path.join(home, 'providers.yaml'),
    [
      'version: 1',
      'defaults:',
      '  model: p/a',
      '  budget: { wallClock: 10m }',
      'privacy:',
      '  sensitivePaths: []',
      'runtimes:',
      '  fake:',
      '    command: fake',
      '    parser: builtin:codex-exec-json-events',
      '    session: { preassign: none, resumeArgs: [resume, "{{session.id}}"] }',
      '  api:',
      '    mode: direct-api',
      '    protocol: openai',
      '    auth: none',
      '    request: { method: POST, path: /chat/completions }',
      '    output: { parser: builtin:openai-chat }',
      'providers:',
      '  p: { protocol: openai, auth: none, baseUrl: "https://example.test/v1", models: [a] }',
      '  local: { protocol: none, auth: none, defaultRuntime: fake, models: [local] }',
      'workers:',
      '  author: { provider: local, runtime: fake, model: local }',
      'tiers: {}',
      '',
    ].join('\n'),
    'utf8',
  );

  const { ports, cwd, clock } = integration({
    home,
    realDirs: true,
    fetchImpl: async () => Response.json({ data: [{ id: 'a' }] }),
    worker: ({ stdinData }) => codexTurn('cli-session', stdinData!),
  });
  fs.mkdirSync(cwd);
  const json = async (...args: string[]) => {
    const result = await captureCli([...args, '--json'], { ports, cwd });
    assert.equal(result.exitCode, 0, args.join(' ') + ' ' + result.stderr);
    return JSON.parse(result.stdout);
  };
  await Promise.all(['providers', 'doctor', 'gain', 'route', 'status', 'queue'].map((cmd) => json(cmd)));
  const models = await json('models', 'p', '--filter', 'a');
  assert.deepEqual(models[0].models, ['a']);
  const plan = await json('plan', '-w', 'author', '--task', 'review');
  assert.equal(plan.candidates[0].workerId, 'author');
  const parent = (await json('run', '-w', 'author', '-m', 'first', '--no-deps')) as Envelope;
  await clock.advanceByAsync(1);
  const child = (await json('continue', '--last', '--task', 'second', '--policy', 'review')) as Envelope;
  assert.equal(child.continuation?.parentRunId, parent.runId);
  assert.equal((await json('result', child.runId)).summary, 'second');
  assert.ok((await json('logs', child.runId, '--tail', '5')).lines.length);
  assert.equal((await json('compare-runs', parent.runId, child.runId)).rows.length, 2);
  assert.equal((await json('restrict', '-w', 'author')).written, true);
  assert.equal((await json('restrict', '--clear')).written, false);
  assert.equal((await json('clean', parent.runId, '--chain')).removed.length, 2);
  assert.equal(fs.existsSync(path.dirname(parent.logsPath)), false);
  assert.equal(fs.existsSync(path.dirname(child.logsPath)), false);
  assert.deepEqual(await json('status'), []);
  assert.deepEqual(ports.unexpectedCalls, []);
});

test('skill install --help lists agent-skills and no longer mentions agents-md', async () => {
  const r = await runCli(['skill', 'install', '--help']);
  assert.equal(r.exitCode, 0);
  assert.match(r.stdout, /agent-skills/);
  assert.doesNotMatch(r.stdout, /agents-md/);
});

test('agent-skills skill install writes ~/.agents/skills/delegator/SKILL.md; agents-skills alias works', async () => {
  await Promise.all(
    ['agent-skills', 'agents-skills'].map(async (host) => {
      const home = makeTempDir('dlg-agentskills-home-');
      const dlgHome = makeTempDir('dlg-agentskills-dlg-');
      const r = await runCli(
        ['skill', 'install', host],
        { HOME: home, USERPROFILE: home, DELEGATOR_HOME: dlgHome },
        home,
      );
      assert.equal(r.exitCode, 0, r.stderr);
      const dest = path.join(home, '.agents', 'skills', 'delegator', 'SKILL.md');
      const installed = fs.readFileSync(dest, 'utf8').replace(/\r\n/g, '\n');
      assert.match(installed, /^---\n/);
      assert.match(installed, /^name: delegator$/m);
      assert.equal(fs.existsSync(path.join(home, 'AGENTS.md')), false);
    }),
  );
});

test('removed agents-md host is rejected and lists the current hosts', async () => {
  const r = await runCli(['skill', 'install', 'agents-md']);
  assert.notEqual(r.exitCode, 0);
  assert.match(r.stderr, /unknown host "agents-md"/);
  assert.match(r.stderr, /claude-code, codex, agent-skills/);
});

test('skill show prints the bundled SKILL.md, not an AGENTS.md block', async () => {
  const r = await runCli(['skill', 'show']);
  assert.equal(r.exitCode, 0);
  const text = r.stdout.replace(/\r\n/g, '\n');
  assert.match(text, /^---\n/);
  assert.match(text, /^name: delegator$/m);
  assert.doesNotMatch(text, /delegator:begin/);
});

test('startup adopts and refreshes a stale 0.6.x global skill with metadata stamp', async () => {
  const home = makeTempDir('dlg-auto-home-');
  const env = createEnvWithoutCi(home, makeTempDir('dlg-auto-dlg-'));
  const shipped = fs.readFileSync(shippedSkillPath, 'utf8');
  const shippedVer = extractMatchGroup(shipped, /^delegator-skill-version:\s*(\S+)/m);
  const dir = path.join(home, '.agents', 'skills', 'delegator');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'SKILL.md');
  fs.writeFileSync(
    dest,
    '---\nname: delegator\ndescription: old\nmetadata:\n  delegator-skill-version: "2000-01-01T00:00:00Z"\n---\nold\n',
    'utf8',
  );
  const r = await startup(home, env);
  assert.equal(r.exitCode, 0, r.stderr);
  const after = extractMatchGroup(fs.readFileSync(dest, 'utf8'), /^delegator-skill-version:\s*(\S+)/m);
  assert.equal(after, shippedVer);
});

test('startup skips an unstamped SKILL.md without overwriting user content', async () => {
  const home = makeTempDir('dlg-nostamp-home-');
  const env = createEnvWithoutCi(home, makeTempDir('dlg-nostamp-dlg-'));
  const dir = path.join(home, '.agents', 'skills', 'delegator');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'SKILL.md');
  const custom = '---\nname: delegator\ndescription: custom user skill\n---\nuser rules\n';
  fs.writeFileSync(dest, custom, 'utf8');
  const r = await startup(home, env);
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(fs.readFileSync(dest, 'utf8'), custom);
});

test('startup ignores a delegator-skill-version line placed only in the body', async () => {
  const home = makeTempDir('dlg-bodystamp-home-');
  const env = createEnvWithoutCi(home, makeTempDir('dlg-bodystamp-dlg-'));
  const dir = path.join(home, '.agents', 'skills', 'delegator');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'SKILL.md');
  const tampered = '---\nname: delegator\ndescription: custom\n---\n\ndelegator-skill-version: 0.0.1\n';
  fs.writeFileSync(dest, tampered, 'utf8');
  const r = await startup(home, env);
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(fs.readFileSync(dest, 'utf8'), tampered);
});

test('startup does NOT refresh skills under CI', async () => {
  const home = makeTempDir('dlg-ci-home-');
  const dlgHome = makeTempDir('dlg-ci-dlg-');
  const env = { ...process.env, CI: '1', HOME: home, USERPROFILE: home, DELEGATOR_HOME: dlgHome };
  const dir = path.join(home, '.agents', 'skills', 'delegator');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'SKILL.md');
  const stale = '---\nname: delegator\ndescription: old\ndelegator-skill-version: 0.0.1\n---\nold\n';
  fs.writeFileSync(dest, stale, 'utf8');
  const r = await startup(home, env);
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(fs.readFileSync(dest, 'utf8'), stale);
});

test('key list --json emits JSON (the parent command no longer shadows the flag)', async () => {
  const r = await runCli(['key', 'list', '--json']);
  assert.equal(r.exitCode, 0, r.stderr);
  assert.doesNotThrow(() => JSON.parse(r.stdout), `key list --json must emit JSON, got:\n${r.stdout}`);
});

test('dlg providers output has no trust column', async () => {
  const home = makeTempDir('dlg-providers-no-trust-');
  fs.writeFileSync(
    path.join(home, 'providers.yaml'),
    [
      'version: 1',
      'privacy: { sensitivePaths: [] }',
      'providers:',
      '  p:',
      '    kind: openai-compatible',
      '    baseUrl: http://localhost:1234/v1',
      'workers:',
      '  w:',
      '    provider: p',
      '    model: qwen',
      '    runtime: api-oneshot',
      'tiers: {}',
      '',
    ].join('\n'),
    'utf8',
  );
  const { stdout: out, exitCode } = await runCli(['providers', '--cwd', home], { DELEGATOR_HOME: home });
  assert.equal(exitCode, 0);
  assert.match(out, /^w\s+available\s+api\s+qwen/m);
  assert.doesNotMatch(out, /\b(native|external-cloud|local)\b/);
});

test('CLI continues with valid JSON stdout and unknown-key warnings on stderr', async () => {
  const home = makeTempDir('dlg-unknown-keys-cli-');
  fs.writeFileSync(path.join(home, 'providers.yaml'), stringify({ version: 1, defaults: { misspelled: true } }));
  const result = await runCli(['providers', '--json', '--cwd', home], { DELEGATOR_HOME: home });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.ok(Array.isArray(JSON.parse(result.stdout)));
  assert.match(result.stderr, /unknown key "defaults.misspelled" ignored/);
});
