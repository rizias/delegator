import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { stringify } from 'yaml';
import { loadPackagedRuntimes } from '../src/config.ts';
import { assertAll, createEnvWithoutCi, extractMatchGroup } from './helpers/batch-a.ts';
import { makeTempDir } from './helpers/git.ts';

const root = path.resolve('.');
const shippedSkillPath = path.join(root, 'skills', 'delegator', 'SKILL.md');

function runCli(args: string[], env: Record<string, string | undefined> = {}): SpawnSyncReturns<string> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-cli-surface-'));
  return spawnSync(process.execPath, ['dist/cli.js', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CI: '1', DELEGATOR_HOME: home, ...env },
  });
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
  assert.equal(pkg.bin.dlg, './dist/cli.js');
  assert.equal(pkg.bin.delegator, './dist/cli.js');
  assert.ok(pkg.files.includes('skills'));
  assert.equal(pkg.files.includes('adapters'), false);
});

test('dlg update help exposes the self-update command', () => {
  const r = runCli(['update', '--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /self-update: npm i -g @rizias\/delegator@latest/);
});

test('doctor discovers extra runtimes and API-key environment names only', () => {
  const secret = 'sk-test-should-not-print';
  const r = runCli(['doctor'], {
    OPENAI_API_KEY: secret,
    ZAI_API_KEY: '',
    DEEPSEEK_API_KEY: '',
    NVIDIA_API_KEY: '',
  });
  assert.equal(r.status, 0);
  assertAll(['git', 'claude', 'codex', 'opencode', 'pi'], (bin) => {
    assert.match(r.stdout, new RegExp(`^${bin}: `, 'm'));
  });
  assert.match(r.stdout, /^OPENAI_API_KEY: set$/m);
  assert.match(r.stdout, /^ZAI_API_KEY: not set$/m);
  assert.match(r.stdout, /^DEEPSEEK_API_KEY: not set$/m);
  assert.match(r.stdout, /^NVIDIA_API_KEY: not set$/m);
  assert.doesNotMatch(r.stdout, new RegExp(secret));
});

test('startup version check stays silent in CI and non-TTY JSON commands', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-version-check-'));
  const out = execFileSync(process.execPath, ['dist/cli.js', 'status', '--json'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CI: '1', DELEGATOR_HOME: home },
  });
  assert.deepEqual(JSON.parse(out), []);
});

test('doctor reports redundant user runtime copies without changing configuration', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-doctor-runtimes-'));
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
  assertAll(invocations, ({ args, readWarnings }) => {
    const result = runCli(args, { DELEGATOR_HOME: home });
    assert.equal(result.status, 0, result.stderr);
    const warnings = readWarnings(result.stdout);
    assert.match(warnings, /runtime "codex" in runtimes.yaml matches the built-in/);
    assert.match(warnings, /runtime "grok" in providers.yaml runtimes matches the built-in/);
    assert.doesNotMatch(warnings, /runtime "claude".*matches the built-in/);
  });
  assert.equal(fs.readFileSync(path.join(home, 'providers.yaml'), 'utf8'), providers);
  assert.equal(fs.readFileSync(path.join(home, 'runtimes.yaml'), 'utf8'), runtimes);
});

test('skill help distinguishes a host skill from worker runtime equipment', () => {
  const r = runCli(['skill', '--help']);
  assert.equal(r.status, 0);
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

test('codex skill install copies the bundled skill to ~/.codex/skills/delegator/SKILL.md, leaves AGENTS.md', () => {
  const shipped = fs.readFileSync(shippedSkillPath, 'utf8');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-codex-home-'));
  const dlgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-codex-dlg-'));
  const r = spawnSync(process.execPath, [path.join(root, 'dist', 'cli.js'), 'skill', 'install', 'codex'], {
    cwd: home,
    encoding: 'utf8',
    env: { ...process.env, CI: '1', HOME: home, USERPROFILE: home, DELEGATOR_HOME: dlgHome },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(home, '.codex', 'skills', 'delegator', 'SKILL.md'), 'utf8'), shipped);
  assert.equal(fs.existsSync(path.join(home, 'AGENTS.md')), false);
});

test('read commands accept --json and emit parseable JSON', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-json-contract-'));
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
      '  api:',
      '    mode: direct-api',
      '    protocol: openai',
      '    auth: none',
      '    request: { method: POST, path: /chat/completions }',
      '    output: { parser: builtin:openai-chat }',
      'providers:',
      '  p: { protocol: openai, auth: none, models: [a] }',
      'workers: {}',
      'tiers: {}',
      '',
    ].join('\n'),
    'utf8',
  );

  assertAll(['providers', 'doctor', 'gain', 'route'], (cmd) => {
    const r = spawnSync(process.execPath, ['dist/cli.js', cmd, '--json'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, CI: '1', DELEGATOR_HOME: home },
    });
    assert.notEqual(r.stderr.includes("unknown option '--json'"), true, `${cmd} rejected --json`);
    assert.equal(r.status, 0, `${cmd} failed\nstderr:\n${r.stderr}`);
    assert.doesNotThrow(() => JSON.parse(r.stdout), `${cmd} did not emit JSON:\n${r.stdout}`);
  });
});

test('skill install --help lists agent-skills and no longer mentions agents-md', () => {
  const r = runCli(['skill', 'install', '--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /agent-skills/);
  assert.doesNotMatch(r.stdout, /agents-md/);
});

test('agent-skills skill install writes ~/.agents/skills/delegator/SKILL.md; agents-skills alias works', () => {
  assertAll(['agent-skills', 'agents-skills'], (host) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-agentskills-home-'));
    const dlgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-agentskills-dlg-'));
    const r = spawnSync(process.execPath, [path.join(root, 'dist', 'cli.js'), 'skill', 'install', host], {
      cwd: home,
      encoding: 'utf8',
      env: { ...process.env, CI: '1', HOME: home, USERPROFILE: home, DELEGATOR_HOME: dlgHome },
    });
    assert.equal(r.status, 0, r.stderr);
    const dest = path.join(home, '.agents', 'skills', 'delegator', 'SKILL.md');
    const installed = fs.readFileSync(dest, 'utf8').replace(/\r\n/g, '\n');
    assert.match(installed, /^---\n/);
    assert.match(installed, /^name: delegator$/m);
    assert.equal(fs.existsSync(path.join(home, 'AGENTS.md')), false);
  });
});

test('removed agents-md host is rejected and lists the current hosts', () => {
  const r = runCli(['skill', 'install', 'agents-md']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /unknown host "agents-md"/);
  assert.match(r.stderr, /claude-code, codex, agent-skills/);
});

test('skill show prints the bundled SKILL.md, not an AGENTS.md block', () => {
  const r = runCli(['skill', 'show']);
  assert.equal(r.status, 0);
  const text = r.stdout.replace(/\r\n/g, '\n');
  assert.match(text, /^---\n/);
  assert.match(text, /^name: delegator$/m);
  assert.doesNotMatch(text, /delegator:begin/);
});

test('startup adopts and refreshes a stale 0.6.x global skill with metadata stamp', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-auto-home-'));
  const env = createEnvWithoutCi(home, fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-auto-dlg-')));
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
  const r = spawnSync(process.execPath, [path.join(root, 'dist', 'cli.js'), 'doctor'], {
    cwd: home,
    encoding: 'utf8',
    env,
  });
  assert.equal(r.status, 0, r.stderr);
  const after = extractMatchGroup(fs.readFileSync(dest, 'utf8'), /^delegator-skill-version:\s*(\S+)/m);
  assert.equal(after, shippedVer);
});

test('startup skips an unstamped SKILL.md without overwriting user content', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-nostamp-home-'));
  const env = createEnvWithoutCi(home, fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-nostamp-dlg-')));
  const dir = path.join(home, '.agents', 'skills', 'delegator');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'SKILL.md');
  const custom = '---\nname: delegator\ndescription: custom user skill\n---\nuser rules\n';
  fs.writeFileSync(dest, custom, 'utf8');
  const r = spawnSync(process.execPath, [path.join(root, 'dist', 'cli.js'), 'doctor'], {
    cwd: home,
    encoding: 'utf8',
    env,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(dest, 'utf8'), custom);
});

test('startup ignores a delegator-skill-version line placed only in the body', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-bodystamp-home-'));
  const env = createEnvWithoutCi(home, fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-bodystamp-dlg-')));
  const dir = path.join(home, '.agents', 'skills', 'delegator');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'SKILL.md');
  const tampered = '---\nname: delegator\ndescription: custom\n---\n\ndelegator-skill-version: 0.0.1\n';
  fs.writeFileSync(dest, tampered, 'utf8');
  const r = spawnSync(process.execPath, [path.join(root, 'dist', 'cli.js'), 'doctor'], {
    cwd: home,
    encoding: 'utf8',
    env,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(dest, 'utf8'), tampered);
});

test('startup does NOT refresh skills under CI', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-ci-home-'));
  const dlgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-ci-dlg-'));
  const env = { ...process.env, CI: '1', HOME: home, USERPROFILE: home, DELEGATOR_HOME: dlgHome };
  const dir = path.join(home, '.agents', 'skills', 'delegator');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'SKILL.md');
  const stale = '---\nname: delegator\ndescription: old\ndelegator-skill-version: 0.0.1\n---\nold\n';
  fs.writeFileSync(dest, stale, 'utf8');
  const r = spawnSync(process.execPath, [path.join(root, 'dist', 'cli.js'), 'doctor'], {
    cwd: home,
    encoding: 'utf8',
    env,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(dest, 'utf8'), stale);
});

test('key list --json emits JSON (the parent command no longer shadows the flag)', () => {
  const r = runCli(['key', 'list', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotThrow(() => JSON.parse(r.stdout), `key list --json must emit JSON, got:\n${r.stdout}`);
});

test('dlg providers output has no trust column', () => {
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
  const out = execFileSync(process.execPath, ['dist/cli.js', 'providers', '--cwd', home], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CI: '1', DELEGATOR_HOME: home },
  });
  assert.match(out, /^w\s+available\s+api\s+qwen/m);
  assert.doesNotMatch(out, /\b(native|external-cloud|local)\b/);
});

test('CLI continues with valid JSON stdout and unknown-key warnings on stderr', () => {
  const home = makeTempDir('dlg-unknown-keys-cli-');
  fs.writeFileSync(path.join(home, 'providers.yaml'), stringify({ version: 1, defaults: { misspelled: true } }));
  const result = spawnSync(process.execPath, ['dist/cli.js', 'providers', '--json', '--cwd', home], {
    cwd: root,
    env: { ...process.env, CI: '1', DELEGATOR_HOME: home },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(Array.isArray(JSON.parse(result.stdout)));
  assert.match(result.stderr, /unknown key "defaults.misspelled" ignored/);
});
