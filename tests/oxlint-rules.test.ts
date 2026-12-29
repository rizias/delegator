import { afterAll, beforeAll, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cleanupTempDirs } from './helpers/temp.ts';
import { lintFixtures } from './helpers/cli.ts';

const forbiddenTestCases: ReadonlyArray<[string, string]> = [
  ['IfStatement', 'import { test } from "vitest";\ntest("x", () => {\n  if (true) { throw new Error("no"); }\n});\n'],
  ['SwitchStatement', 'import { test } from "vitest";\ntest("x", () => {\n  switch (1) { case 1: break; }\n});\n'],
  [
    'TryStatement catch',
    'import { test } from "vitest";\ntest("x", () => {\n  try { Number(1); } catch (e) { void e; }\n});\n',
  ],
  [
    'TryStatement finally',
    'import { test } from "vitest";\ntest("x", () => {\n  try { Number(1); } finally { Number(2); }\n});\n',
  ],
  [
    'ForStatement',
    'import { test } from "vitest";\ntest("x", () => {\n  for (let i = 0; i < 1; i += 1) { void i; }\n});\n',
  ],
  [
    'ForInStatement',
    'import { test } from "vitest";\ntest("x", () => {\n  const o = { a: 1 };\n  for (const k in o) { void k; }\n});\n',
  ],
  ['ForOfStatement', 'import { test } from "vitest";\ntest("x", () => {\n  for (const v of [1]) { void v; }\n});\n'],
  ['WhileStatement', 'import { test } from "vitest";\ntest("x", () => {\n  while (false) { Number(1); }\n});\n'],
  ['DoWhileStatement', 'import { test } from "vitest";\ntest("x", () => {\n  do { Number(1); } while (false);\n});\n'],
  [
    'ConditionalExpression',
    'import { test, expect } from "vitest";\ntest("x", () => {\n  expect(true ? 1 : 2).toBe(1);\n});\n',
  ],
  [
    'fs monkey-patch',
    [
      'import fs from "node:fs";',
      'import { test } from "vitest";',
      'test("x", () => {',
      '  fs.appendFileSync = () => {};',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'aliased node:fs monkey-patch',
    [
      'import * as nodeFs from "node:fs";',
      'import { test } from "vitest";',
      'test("x", () => {',
      '  nodeFs.renameSync = () => {};',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'elapsed wall-clock comparison',
    [
      'import { test, expect } from "vitest";',
      'const elapsed = 10;',
      'test("x", () => {',
      '  expect(elapsed < 15000).toBe(true);',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'Date.now delta comparison',
    [
      'import { test, expect } from "vitest";',
      'const started = Date.now();',
      'test("x", () => {',
      '  expect(Date.now() - started < 5000).toBe(true);',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'performance.now delta comparison',
    [
      'import { test, expect } from "vitest";',
      'const t0 = performance.now();',
      'test("x", () => {',
      '  expect(performance.now() - t0 >= 100).toBe(false);',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'durationMs comparison',
    [
      'import { test, expect } from "vitest";',
      'const durationMs = 5;',
      'test("x", () => {',
      '  expect(durationMs > 200).toBe(false);',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'toBeLessThan on Date.now delta',
    [
      'import { test, expect } from "vitest";',
      'const started = Date.now();',
      'test("x", () => {',
      '  expect(Date.now() - started).toBeLessThan(5000);',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'toBeLessThanOrEqual on elapsed',
    [
      'import { test, expect } from "vitest";',
      'const elapsed = 10;',
      'test("x", () => {',
      '  expect(elapsed).toBeLessThanOrEqual(50);',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'toBeGreaterThan on performance.now delta',
    [
      'import { test, expect } from "vitest";',
      'const t0 = performance.now();',
      'test("x", () => {',
      '  expect(performance.now() - t0).not.toBeGreaterThan(100);',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'toBeGreaterThanOrEqual on durationMs',
    [
      'import { test, expect } from "vitest";',
      'const durationMs = 10;',
      'test("x", () => {',
      '  expect(durationMs).toBeGreaterThanOrEqual(1);',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'Object.defineProperty on fs',
    [
      'import fs from "node:fs";',
      'import { test } from "vitest";',
      'test("x", () => {',
      '  Object.defineProperty(fs, "readFileSync", { value: () => "" });',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'Object.defineProperty on childProcess',
    [
      'import childProcess from "node:child_process";',
      'import { test } from "vitest";',
      'test("x", () => {',
      '  Object.defineProperty(childProcess, "spawnSync", { value: () => ({}) });',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'Object.defineProperty on process',
    [
      'import { test } from "vitest";',
      'test("x", () => {',
      '  Object.defineProperty(process, "platform", { value: "linux" });',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'Windows sleep cmdlet in test',
    [
      'import { test, expect } from "vitest";',
      'test("x", () => {',
      '  expect("' + 'Start' + '-Sleep -Seconds 30").toBeTruthy();',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'shell sleep in test',
    [
      'import { test, expect } from "vitest";',
      'test("x", () => {',
      '  expect("echo ok; ' + 'sle' + 'ep 5").toBeTruthy();',
      '});',
      '',
    ].join('\n'),
  ],
];

const forbiddenHelperCases: ReadonlyArray<[string, string]> = [
  [
    'Object.defineProperty on fs in helper',
    [
      'import fs from "node:fs";',
      'export function patch(): void {',
      '  Object.defineProperty(fs, "readFileSync", { value: () => "" });',
      '}',
      '',
    ].join('\n'),
  ],
  [
    'Object.defineProperty on childProcess in helper',
    [
      'import childProcess from "node:child_process";',
      'export function patch(): void {',
      '  Object.defineProperty(childProcess, "spawnSync", { value: () => ({}) });',
      '}',
      '',
    ].join('\n'),
  ],
  [
    'Object.defineProperty on process in helper',
    [
      'export function patch(): void {',
      '  Object.defineProperty(process, "kill", { value: () => true });',
      '}',
      '',
    ].join('\n'),
  ],
];

const validTestCases: ReadonlyArray<[string, string, string]> = [
  [
    'linear test',
    'tests/sample.test.ts',
    'import { test, expect } from "vitest";\ntest("ok", () => {\n  expect(1 + 1).toBe(2);\n});\n',
  ],
  [
    'test.each table',
    'tests/sample.test.ts',
    [
      'import { test, expect } from "vitest";',
      'test.each([1, 2])("n %i", (n) => {',
      '  expect(n).toBeGreaterThan(0);',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'beforeEach and afterEach',
    'tests/sample.test.ts',
    [
      'import { beforeEach, afterEach, test, expect } from "vitest";',
      'let x = 0;',
      'beforeEach(() => { x = 1; });',
      'afterEach(() => { x = 0; });',
      'test("ok", () => { expect(x).toBe(1); });',
      '',
    ].join('\n'),
  ],
  [
    'expect toThrow',
    'tests/sample.test.ts',
    [
      'import { test, expect } from "vitest";',
      'test("err", () => {',
      '  expect(() => { throw new Error("boom"); }).toThrow("boom");',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'test.skipIf',
    'tests/sample.test.ts',
    [
      'import { test, expect } from "vitest";',
      'const flag = false;',
      'test.skipIf(flag)("ok", () => {',
      '  expect(true).toBe(true);',
      '});',
      '',
    ].join('\n'),
  ],
  [
    'src control flow untouched',
    'src/sample.ts',
    'export function pick(flag: boolean): number {\n  if (flag) return 1;\n  return 2;\n}\n',
  ],
  [
    'injected fetch allowed',
    'tests/helpers/sample.ts',
    'export const ports = {fetchImpl: async () => new Response()};',
  ],
  [
    'helper process.stderr.write capture allowed',
    'tests/helpers/sample.ts',
    'export function cap(): typeof process.stderr.write {\n  const orig = process.stderr.write;\n  return orig;\n}\n',
  ],
];

const subprocess = [
  "import { spawn } from 'node:child_process';",
  "import { createRequire } from 'node:module';",
  "export const builtin = process.getBuiltinModule('child_process');",
  'export const load = createRequire(import.meta.url);',
  'export { spawn };',
].join('\n');

const patch = 'local(no-builtin-patch)';
const fast = 'local(no-subprocess-in-fast-tests)';
const cli = 'local(no-cli-spawn)';
const directSpawn = 'local(no-direct-spawn)';
const globalTimers = 'local(no-global-timers)';
const tightTimeout = 'local(no-tight-test-timeout)';
const rules: Array<[string, string, string, string[]]> = [
  ['forbidden line comment', 'src/comment.ts', '// explanation\nexport const x = 1;', ['local(no-comments)']],
  ['forbidden block comment', 'tests/helpers/comment.mjs', '/* note */ export const x = 1;', ['local(no-comments)']],
  ['owner directive', 'src/owner.ts', '// owner: tooling\nexport const x = 1;', []],
  ['stub global', 'tests/helpers/stub.ts', 'import {vi} from "vitest"; vi.stubGlobal("fetch", fetch);', [patch]],
  ['fetch assignment', 'tests/helpers/fetch.ts', 'globalThis.fetch = () => Promise.reject();', [patch]],
  ['assign builtin', 'tests/helpers/assign.ts', 'import p from "node:path"; Object.assign(p, {});', [patch]],
  ['sync exports', 'tests/helpers/sync.mjs', 'import {syncBuiltinESMExports as sync} from "module";sync();', [patch]],
  ['assign stderr', 'tests/helpers/stderr.ts', 'process.stderr.write = () => false;', [patch]],
  ['raw temp', 'tests/helpers/raw.ts', 'import fs from "node:fs";fs.mkdtempSync("tmp");', [patch]],
  ['named temp', 'tests/helpers/named.ts', 'import {mkdtempSync as tmp} from "fs";tmp("tmp");', [patch]],
  [
    'tracked temp',
    'tests/helpers/temp.ts',
    'import fs from "node:fs";import os from "node:os";fs.mkdtempSync(os.tmpdir());',
    [],
  ],
  ['raw tmpdir', 'tests/helpers/tmpdir-raw.ts', 'import os from "node:os";export const d = os.tmpdir();', [patch]],
  ['named tmpdir', 'tests/helpers/tmpdir-named.ts', 'import {tmpdir as t} from "os";export const d = t();', [patch]],
  ['raw cpSync', 'tests/helpers/cp-raw.ts', 'import fs from "node:fs";fs.cpSync("a","b",{recursive:true});', [patch]],
  ['named cpSync', 'tests/helpers/cp-named.ts', 'import {cpSync as cp} from "fs";cp("a","b");', [patch]],
  [
    'tight test timeout',
    'tests/tight-test.process.test.ts',
    'import {test,expect} from "vitest";test("x",{timeout:5000},()=>{expect(1).toBe(1);});',
    [tightTimeout],
  ],
  [
    'tight waitFor timeout',
    'tests/helpers/tight-wait.ts',
    'import {vi} from "vitest";export const p = vi.waitFor(()=>{},{timeout:3000});',
    [tightTimeout],
  ],
  [
    'safe test timeout',
    'tests/safe-timeout.process.test.ts',
    'import {test,expect} from "vitest";test("x",{timeout:15_000},()=>{expect(1).toBe(1);});',
    [],
  ],
  [
    'safe waitFor timeout',
    'tests/helpers/safe-wait.ts',
    'import {vi} from "vitest";export const p = vi.waitFor(()=>{},{timeout:10_000});',
    [],
  ],
  ['literal CLI', 'tests/helpers/literal.ts', 'export const entry = "../dist/cli.js";', [cli]],
  ['runner template', 'tests/helpers/template.mjs', 'export const entry = `${base}/dist/runner.js`;', [cli]],
  [
    'joined proc',
    'tests/helpers/join.ts',
    'import path from "path";export const p=path.join("dist","proc.js");',
    [cli],
  ],
  ['registry URL', 'tests/helpers/url.ts', 'export const p = new URL("../dist/registry.js",import.meta.url);', [cli]],
  ['Windows CLI', 'tests/helpers/win.ts', 'export const p="..\\\\DIST\\\\CLI.JS";', [cli]],
  ['only smoke may run CLI', 'tests/cli-smoke.process.test.ts', 'export const entry = "../dist/cli.js";', []],
  ['other process cannot run CLI', 'tests/proc-shim.process.test.ts', 'export const p = "dist/proc.js";', [cli]],
  ['runtime import', 'tests/helpers/import.ts', 'import "node:child_process";', [fast]],
  ['import expression', 'tests/helpers/dynamic.mjs', 'export const child = import("child_process");', [fast]],
  [
    'require',
    'tests/helpers/require.ts',
    'export const child = require("node:child_process");',
    [fast, 'typescript(no-require-imports)'],
  ],
  ['createRequire import', 'tests/helpers/load.ts', 'export {createRequire} from "node:module";', [fast]],
  [
    'createRequire member',
    'tests/helpers/loader.ts',
    'import m from "module";m.createRequire(import.meta.url);',
    [fast],
  ],
  ['getBuiltinModule', 'tests/helpers/get.ts', 'process["getBuiltinModule"]("child_process");', [fast]],
  ['git helper', 'tests/git-import.ts', 'import "./helpers/git.ts";', [fast]],
  ['process helper', 'tests/helpers/process-import.ts', 'export * from "./process.js";', [fast]],
  ['contenders helper', 'tests/dynamic.ts', 'export const worker = import("./helpers/contenders.ts");', [fast]],
  ['notifier', 'tests/notifier.mjs', 'export const notifier = import("update-notifier");', [fast]],
  ['type-only', 'tests/helpers/types.ts', 'export type {ChildProcess} from "node:child_process";', []],
  ['process helper owner', 'tests/helpers/git.ts', 'import "node:child_process";', []],
  ['process test owner', 'tests/verify.process.test.ts', 'import "child_process";', []],
  ['injected spy', 'tests/helpers/fake.ts', 'import {vi} from "vitest"; vi.spyOn(ports.fs,"readFileSync");', []],
  [
    'direct node-spawn bypass',
    'src/bypass.ts',
    'import { spawnChild } from "./node-spawn.js"; export { spawnChild };',
    [directSpawn],
  ],
  [
    'adapter node-spawn allowed',
    'src/proc.ts',
    'import { spawnChild } from "./node-spawn.js"; export { spawnChild };',
    [],
  ],
  ['global setTimeout in src', 'src/timer.ts', 'export const t = setTimeout(() => {}, 10);', [globalTimers]],
  [
    'ClockPort setTimeout in src',
    'src/clock-ok.ts',
    'export function f(clock: { setTimeout(fn: () => void, ms: number): void }) { clock.setTimeout(() => {}, 10); }',
    [],
  ],
  ['global timers allowed in ports', 'src/ports.ts', 'export const t = globalThis.setTimeout(() => {}, 10);', []],
  [
    'global setTimeout in test',
    'tests/helpers/timer-bad.ts',
    'export const t = setTimeout(() => {}, 10);',
    [globalTimers],
  ],
  [
    'Atomics.wait in test',
    'tests/helpers/wait-bad.ts',
    'export const w = Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);',
    [globalTimers],
  ],
];
const spies = ['fs', 'child_process', 'os', 'path', 'module', 'process', 'globalThis'].map((name, i) => ({
  label: 'spy on ' + name,
  file: `tests/helpers/spy-${i}.ts`,
  code: 'import {vi} from "vitest";vi.spyOn(' + name + ',"method");',
  expected: [patch],
}));

const noExpect = 'vitest(expect-expect)';
const constant = 'eslint(no-constant-condition)';
const otherDiagnostics: Record<string, string[]> = {
  IfStatement: [noExpect, constant],
  SwitchStatement: [noExpect],
  'TryStatement catch': [noExpect],
  'TryStatement finally': [noExpect],
  ForStatement: [noExpect],
  ForInStatement: [noExpect],
  ForOfStatement: [noExpect],
  WhileStatement: [noExpect, constant],
  DoWhileStatement: [noExpect, constant],
  ConditionalExpression: [constant],
  'fs monkey-patch': [noExpect, patch],
  'aliased node:fs monkey-patch': [noExpect, patch, 'eslint(no-import-assign)'],
  'Object.defineProperty on fs': [noExpect, patch],
  'Object.defineProperty on childProcess': [noExpect, patch, fast],
  'Object.defineProperty on process': [noExpect, patch],
};

const manifest = [
  ...rules.map(([label, file, code, expected]) => ({ label, file, code, expected })),
  ...spies,
  ...forbiddenTestCases.map(([label, code], i) => ({
    label,
    code,
    file: `tests/bad-${i}.test.ts`,
    expected: ['local(no-test-logic)', ...(otherDiagnostics[label] ?? [])],
  })),
  ...forbiddenHelperCases.map(([label, code], i) => ({
    label,
    code,
    file: `tests/helpers/bad-${i}.ts`,
    expected: [patch, ...({ 'Object.defineProperty on childProcess in helper': [fast] }[label] ?? [])],
  })),
  ...validTestCases.map(([label, original, code], i) => ({
    label,
    code,
    file: original.replace('sample', `good-${i}`),
    expected: [],
  })),
  {
    label: 'child process imports and loaders',
    file: 'src/bad.ts',
    code: subprocess,
    expected: Array<string>(4).fill('local(no-node-child-process)'),
  },
  { label: 'guarded subprocess owner', file: 'src/node-spawn.ts', code: subprocess, expected: [] },
];

afterAll(() => cleanupTempDirs());

let report: ReturnType<typeof lintFixtures>;
beforeAll(() => {
  report = lintFixtures(spawnSync, manifest);
});

test('one invocation matches the complete oxlint fixture manifest', () => {
  expect(report.invocations).toBe(1);
  expect(report.status).toBe(1);
  const actual = report.findings.map(({ file, code }) => file + ' ' + code).sort();
  const expected = manifest.flatMap(({ file, expected }) => expected.map((code) => file + ' ' + code)).sort();
  expect(actual).toEqual(expected);
});

test.each(manifest)('$label ($file)', ({ file, expected }) => {
  const results = report.findings.filter((d) => d.file === file);
  expect(results.map((d) => d.code).sort()).toEqual([...expected].sort());
});

test('only the subprocess owner may import, createRequire or access the builtin', () => {
  expect(
    report.findings
      .filter((d) => d.file === 'src/bad.ts')
      .map((d) => d.line)
      .sort(),
  ).toEqual([1, 2, 3, 4]);
  expect(report.findings.filter((d) => d.file === 'src/node-spawn.ts')).toEqual([]);
});
