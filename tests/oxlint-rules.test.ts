import { afterAll, expect, test } from 'vitest';
import assert from 'node:assert/strict';
import { cleanupTempDirs } from './helpers/git.ts';
import { runOxlintFixture } from './helpers/cli.ts';

afterAll(() => cleanupTempDirs());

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
];

test.each(forbiddenTestCases)('local/no-test-logic rejects %s in tests/', (_label, code) => {
  const res = runOxlintFixture('tests/sample.test.ts', code);
  expect(res.status).toBe(1);
  expect(res.diagnostics.some((d) => d.code === 'local(no-test-logic)')).toBe(true);
});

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

test.each(forbiddenHelperCases)('local/no-builtin-patch rejects %s', (_label, code) => {
  const res = runOxlintFixture('tests/helpers/sample.ts', code);
  expect(res.status).toBe(1);
  expect(res.diagnostics.some((d) => d.code === 'local(no-builtin-patch)')).toBe(true);
});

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
    'helper globalThis.fetch assignment allowed',
    'tests/helpers/sample.ts',
    'export function stubFetch(impl: typeof fetch): void {\n  globalThis.fetch = impl;\n}\n',
  ],
  [
    'helper process.stderr.write capture allowed',
    'tests/helpers/sample.ts',
    'export function cap(): typeof process.stderr.write {\n  const orig = process.stderr.write;\n  return orig;\n}\n',
  ],
];

test.each(validTestCases)('local/no-test-logic accepts %s', (_label, filePath, code) => {
  const res = runOxlintFixture(filePath, code);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  expect(res.diagnostics).toEqual([]);
});
