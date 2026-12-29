import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { init, parse } from 'es-module-lexer';
import { createVitest } from 'vitest/node';
import { cliSpawnAllowList, processAllowlist, processFiles } from '../tests/process-allowlist.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const projects = ['unit', 'integration', 'process'];
const permissions = ['--permission', '--allow-fs-read=*', '--allow-fs-write=*', '--allow-worker', '--allow-addons'];
const windows = process.platform === 'win32';
const active = new Set();
const strict = process.env.DELEGATOR_STRICT_TIMING === '1';

function killTree(child) {
  if (!child.pid) return;
  if (windows) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5000,
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') console.error(error.message);
    }
  }
  child.kill('SIGKILL');
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function stopChildren() {
  for (const child of active) killTree(child);
}

function run(label, command, args, { env = process.env, timeout = 120_000, quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env,
      windowsHide: true,
      detached: !windows,
      stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    active.add(child);
    let diagnostics = '';
    let failure;
    const collect = (chunk) => {
      diagnostics = (diagnostics + chunk).slice(-12000);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    const timer = setTimeout(() => {
      failure = new Error(label + ' exceeded hard timeout of ' + timeout + ' ms');
      killTree(child);
    }, timeout);
    child.once('error', (error) => {
      failure = error;
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      active.delete(child);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(label + ' failed (' + (signal ?? code) + ')\n' + diagnostics.trim()));
      else resolve(diagnostics);
    });
  });
}

async function build() {
  if (process.argv.includes('--skip-build')) {
    console.log('[1/5] Using existing dist (--skip-build)');
    return;
  }
  if (process.env.npm_execpath) await run('build', process.execPath, [process.env.npm_execpath, 'run', 'build']);
  else if (windows) await run('build', process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', 'npm run build']);
  else await run('build', 'npm', ['run', 'build']);
  console.log('[1/5] Build passed');
}

function relative(file) {
  return path.relative(root, file).replaceAll('\\', '/');
}

function filesUnder(dir, suffix) {
  const base = path.join(root, dir);
  return fs
    .readdirSync(base, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => relative(path.join(entry.parentPath, entry.name)))
    .sort();
}

function edges(file) {
  const [imports] = parse(fs.readFileSync(path.join(root, file), 'utf8'), file);
  return imports
    .filter((item) => item.n?.startsWith('.'))
    .map(({ n }) => {
      const ref = n.split(/[?#]/)[0];
      return path.posix.join(path.posix.dirname(file), ref);
    });
}

function assertNoPath(graph, source, target) {
  const seen = new Set();
  function visit(file, via) {
    if (seen.has(file)) return;
    seen.add(file);
    const imports = graph.get(file);
    assert(imports, 'Unresolved module ' + file + ' from ' + via.join(' -> '));
    for (const next of imports) {
      const chain = [...via, file];
      assert.notEqual(next, target, 'Forbidden ESM dependency: ' + [...chain, next].join(' -> '));
      visit(next, chain);
    }
  }
  visit(source, []);
}

async function checkModules() {
  await init;
  const graph = new Map(filesUnder('dist', '.js').map((file) => [file, edges(file)]));
  const composition = 'dist/default-ports.js';
  assert.deepEqual(graph.get('dist/ports.js'), [], 'ports.js must have no local imports');
  assertNoPath(graph, composition, composition);
  const skills = [...graph.keys()].filter((file) => file.startsWith('dist/skills/'));
  assert(skills.length, 'No compiled skills found');
  for (const file of skills) assertNoPath(graph, file, composition);
  console.log('[2/5] ESM boundaries passed (ports, default-ports, skills)');
}

function checkProject(project) {
  const { name, config } = project;
  if (name === 'process') {
    assert.equal(config.fileParallelism, false, 'process must run serially');
    assert.equal(config.pool, 'forks', 'process must use forks');
    const paths = Object.entries(config.env ?? {}).filter(([key]) => key.toLowerCase() === 'path');
    for (const [, value] of paths) assert.doesNotMatch(value, /mingw64/i, 'process cannot inject mingw64 into PATH');
    assert.deepEqual([...config.include].sort(), [...processFiles].sort(), 'process include differs from allowlist');
  } else {
    assert.equal(config.pool, 'threads', name + ' must use threads');
    assert.equal(config.isolate, true, name + ' requires file isolation');
    assert.equal(config.env?.DELEGATOR_TEST_PROJECT, name);
    assert.equal(config.env?.DELEGATOR_FORBID_SUBPROCESS, '1', name + ' requires the subprocess guard');
  }
}

async function checkPartition() {
  assert.deepEqual(cliSpawnAllowList, ['tests/cli-smoke.process.test.ts'], 'Only CLI smoke can launch the CLI');
  const batch = processAllowlist.filter((entry) => entry.batchedLint).map((entry) => entry.file);
  assert.deepEqual(batch, ['tests/oxlint-rules.test.ts'], 'Only the batched oxlint fixtures may be excluded');
  const vitest = await createVitest({ root, watch: false, run: true });
  try {
    assert.deepEqual(vitest.projects.map((p) => p.name).sort(), [...projects].sort(), 'Unexpected Vitest projects');
    for (const project of vitest.projects) checkProject(project);
    const files = Object.fromEntries(projects.map((name) => [name, []]));
    for (const spec of await vitest.globTestSpecifications()) {
      files[spec.project.name].push(relative(spec.moduleId));
    }
    assert.deepEqual(Object.values(files).flat().sort(), filesUnder('tests', '.test.ts'), 'Every test needs one owner');
    assert.deepEqual(files.process.sort(), [...processFiles].sort(), 'Discovered process files differ from allowlist');
    for (const name of projects) assert(files[name].length, name + ' has no tests');
    console.log('[3/5] Vitest partition passed (' + Object.values(files).flat().length + ' files, serial process)');
    return files;
  } finally {
    await vitest.close();
  }
}

async function checkPermission() {
  const worker = [
    "const { spawnSync } = require('node:child_process');",
    "const { parentPort } = require('node:worker_threads');",
    'let code;',
    "try { code = spawnSync(process.execPath,['--version']).error?.code; } catch (e) { code = e.code; }",
    'parentPort.postMessage(code);',
  ].join('\n');
  const program = [
    "const { Worker } = require('node:worker_threads');",
    "const assert = require('node:assert/strict');",
    'const w = new Worker(' + JSON.stringify(worker) + ',{eval:true,execArgv:' + JSON.stringify(permissions) + '});',
    "w.once('message',code=>{assert.equal(code,'ERR_ACCESS_DENIED');console.log(code)});",
  ].join('\n');
  const output = await run('worker permission probe', process.execPath, [...permissions, '-e', program], {
    quiet: true,
    timeout: 15_000,
  });
  assert.match(output, /^ERR_ACCESS_DENIED$/m, 'Worker failed to prove subprocess denial');
  console.log('[4/5] Worker spawnSync blocked (ERR_ACCESS_DENIED)');
}

function canSymlink(dir) {
  const target = path.join(dir, 'target');
  fs.writeFileSync(target, 'ok');
  try {
    fs.symlinkSync(target, path.join(dir, 'link'), 'file');
    return true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
    return false;
  }
}

function validateReport(file, started, expected) {
  assert(fs.statSync(file).size > 0, 'Empty report ' + file);
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert(report.startTime >= started && report.startTime <= Date.now(), 'Stale report ' + file);
  assert.equal(report.success, true, 'Unsuccessful report ' + file);
  assert.equal(report.numFailedTests, 0);
  assert.equal(report.numFailedTestSuites, 0);
  for (const suite of report.testResults) {
    assert.equal(suite.status, 'passed', suite.name + ' did not pass');
    assert(suite.assertionResults.length > 0, 'No cases reported for ' + suite.name);
  }
  const files = report.testResults.map((suite) => relative(suite.name));
  assert.deepEqual(files.sort(), [...expected].sort(), 'Incomplete or duplicated suites in ' + file);
  const cases = report.testResults.flatMap((suite) => suite.assertionResults);
  assert(cases.length > 0 && report.numTotalTests === cases.length, 'Empty or incomplete report ' + file);
  const executed = cases.filter((test) => test.status === 'passed').length;
  assert.equal(report.numPassedTests, executed);
  return { executed, suites: report.testResults };
}

function validateProcess(report, symlinks) {
  const byFile = new Map(report.suites.map((suite) => [relative(suite.name), suite.assertionResults]));
  let lint = 0;
  for (const entry of processAllowlist) {
    const cases = byFile.get(entry.file);
    const required = entry.requiredCasesByPlatform;
    const platform = required[process.platform];
    assert(platform, 'Missing platform requirements for ' + entry.file);
    assert(platform.length, 'Empty platform case list for ' + entry.file);
    const titles = [...platform, ...(symlinks ? (required.requiresFileSymlink ?? []) : [])];
    for (const title of titles) {
      const statuses = cases.filter((test) => test.title === title).map((test) => test.status);
      assert.deepEqual(statuses, ['passed'], entry.file + ' requires exactly one pass for ' + title);
    }
    const executed = cases.filter((test) => test.status === 'passed').length;
    if (entry.batchedLint) {
      assert.equal(executed, entry.expectedFixtures, 'Unexpected oxlint fixture count');
      lint += executed;
    }
  }
  assert(lint > 0, 'Missing batched lint fixtures');
  return { lint, executed: report.executed - lint };
}

function audit(dir, name) {
  const file = path.join(dir, name + '.log');
  const header = 'INIT ' + randomUUID() + '\n';
  fs.writeFileSync(file, header, { flag: 'wx' });
  return {
    env: { ...process.env, DELEGATOR_SUBPROCESS_LOG: file, DELEGATOR_REQUIRE_PERMISSION: '1' },
    check() {
      const actual = fs.readFileSync(file, 'utf8');
      assert.equal(
        actual,
        header,
        name + ' subprocess log was modified or contains violations: ' + actual.slice(0, 1000),
      );
    },
  };
}

async function runProject(name, dir) {
  const fast = name !== 'process';
  const log = fast ? audit(dir, name) : undefined;
  const file = path.join(dir, name + '.json');
  assert(!fs.existsSync(file), 'Refusing an existing report ' + file);
  const args = [
    ...(fast ? permissions : []),
    './node_modules/vitest/vitest.mjs',
    'run',
    '--project',
    name,
    '--reporter=json',
    '--outputFile=' + file,
  ];
  const started = Date.now();
  try {
    await run(name, process.execPath, args, { env: log?.env, quiet: true, timeout: fast ? 60_000 : 180_000 });
  } catch (error) {
    if (fs.existsSync(file)) {
      const report = JSON.parse(fs.readFileSync(file, 'utf8'));
      const failed = report.testResults.filter((s) => s.status === 'failed');
      for (const suite of failed)
        console.error(suite.name, suite.message, suite.assertionResults.flatMap((t) => t.failureMessages).join('\n'));
    }
    throw error;
  }
  log?.check();
  return { file, started };
}

async function runFast(dir) {
  const runs = ['unit', 'integration'].map((name) => runProject(name, dir));
  try {
    return await Promise.all(runs);
  } catch (error) {
    stopChildren();
    await Promise.allSettled(runs);
    throw error;
  }
}

function summary(rows, fastWallMs, processWallMs) {
  const [unit, integration, osTests] = rows.map((row) => row[2]);
  const total = unit + integration + osTests;
  const ratio = osTests / total;
  console.log('Project        Files    Passed');
  for (const [name, count, passed] of rows) {
    console.log(name.padEnd(14) + String(count).padStart(6) + String(passed).padStart(10));
  }
  console.log('processShare  ' + osTests + '/' + total + ' (' + (100 * ratio).toFixed(2) + '%)');
  console.log('fastWallMs    ' + fastWallMs);
  console.log('processWallMs ' + processWallMs);
  assert(osTests <= 60, 'Process test limit exceeded (60)');
  assert(ratio <= 0.1, 'Process share exceeds 10%');
  if (strict) {
    assert(fastWallMs <= 5000, 'Fast projects exceeded 5000 ms');
    assert(processWallMs <= 90000, 'Process project exceeded 90000 ms');
  }
  console.log('[5/5] Pyramid passed, 0 fast subprocess violations' + (strict ? ' (strict timing)' : ''));
}

async function checkTests(dir, files) {
  const canLink = canSymlink(dir);
  const startFast = performance.now();
  const [unit, integration] = await runFast(dir);
  const fastWallMs = Math.ceil(performance.now() - startFast);
  const startProcess = performance.now();
  const real = await runProject('process', dir);
  const processWallMs = Math.ceil(performance.now() - startProcess);
  const reports = [unit, integration, real].map(({ file, started }, i) =>
    validateReport(file, started, files[projects[i]]),
  );
  const [u, i, p] = reports;
  const { lint, executed } = validateProcess(p, canLink);
  summary(
    [
      ['unit', u.suites.length, u.executed],
      ['integration', i.suites.length, i.executed],
      ['process', p.suites.length - 1, executed],
      ['oxlint', 1, lint],
    ],
    fastWallMs,
    processWallMs,
  );
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-pyramid-'));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  const stop = (signal) => {
    stopChildren();
    cleanup();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  const watchdog = setTimeout(() => {
    console.error('Test pyramid exceeded the five-minute hard timeout');
    stop('timeout');
  }, 300_000);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await build();
    await checkModules();
    const files = await checkPartition();
    await checkPermission();
    await checkTests(dir, files);
  } finally {
    clearTimeout(watchdog);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    stopChildren();
    cleanup();
  }
}

main().catch((error) => {
  console.error('Test pyramid failed:', error.message);
  process.exitCode = 1;
});
