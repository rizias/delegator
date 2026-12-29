import fs from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parse as parseYaml, stringify } from 'yaml';
import { acquireSlot } from '../../src/semaphore.ts';
import type { DelegatorConfig, RunMeta } from '../../src/types.ts';
import { makeTempDir } from './git.ts';

export function makeDefaultConfig(overrides: Partial<DelegatorConfig> = {}): DelegatorConfig {
  return {
    version: 1,
    defaults: {
      policy: 'review',
      budget: { wallClockMs: 30_000 },
      checkpointSeconds: 90,
      stallSeconds: 120,
      silenceKillSeconds: 300,
      keepRuns: 50,
      worktreeRetention: 'keep-unfinished',
      deps: { mode: 'copy', copyConcurrency: 16 },
      continue: { keepWorktreeMs: 3_600_000, cacheTtlWarnMs: 300_000 },
      worktrees: {
        maxBytes: 20 * 1024 ** 3,
        gcIntervalMs: 3_600_000,
        abandonedUnfinishedMs: 72 * 3_600_000,
        autoGc: true,
      },
      queueTimeoutSeconds: 5,
      queuePollSeconds: 1,
      autoApply: { maxFiles: 10, maxLines: 400 },
      retries: { rateLimit: 0, server: 0 },
      breaker: { failures: 3, cooldownMs: 600_000 },
      keyCooldownMs: 900_000,
      ...overrides.defaults,
    },
    privacy: overrides.privacy ?? { sensitivePaths: [] },
    providers: overrides.providers ?? {},
    workers: overrides.workers ?? {},
    tiers: overrides.tiers ?? {},
    ...(overrides.runtimes !== undefined ? { runtimes: overrides.runtimes } : {}),
    ...(overrides.verify !== undefined ? { verify: overrides.verify } : {}),
    ...(overrides.restrict !== undefined ? { restrict: overrides.restrict } : {}),
    ...(overrides.warnings !== undefined ? { warnings: overrides.warnings } : {}),
  };
}

export function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export async function withGlobalFetch<T>(impl: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const orig = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

export function withStderrCapture<T>(fn: () => T): { value: T; stderr: string } {
  const orig = process.stderr.write;
  let stderr = '';
  const capture = (chunk: string | Uint8Array, ...args: unknown[]): boolean => {
    stderr += String(chunk);
    const cb = args.at(-1);
    if (typeof cb === 'function') (cb as () => void)();
    return true;
  };
  process.stderr.write = capture as typeof process.stderr.write;
  try {
    return { value: fn(), stderr };
  } finally {
    process.stderr.write = orig;
  }
}

export function withConsoleErrorCapture<T>(fn: () => T): { value: T; stderr: string } {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(' '));
  });
  try {
    return { value: fn(), stderr: lines.join('\n') };
  } finally {
    spy.mockRestore();
  }
}

export interface MockResponseInit {
  ok: boolean;
  status: number;
  headers?: Record<string, string>;
  json?: () => Promise<unknown>;
  text?: () => Promise<string>;
}

export function mockResponse(init: MockResponseInit): Response {
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(init.headers ?? {})) {
    map.set(k.toLowerCase(), v);
  }
  const fake = {
    ok: init.ok,
    status: init.status,
    headers: {
      get: (name: string) => map.get(name.toLowerCase()) ?? null,
    },
    json: init.json ?? (async () => ({})),
    text: init.text ?? (async () => ''),
  };
  return fake as unknown as Response;
}

export interface CapturedFetchCall {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: string;
}

function normalizeHeaders(headers: NonNullable<Parameters<typeof fetch>[1]>['headers']): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers.map(([k, v]) => [k, String(v)]));
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

export function createCapturingFetch(response: MockResponseInit): {
  fetchImpl: typeof fetch;
  calls: CapturedFetchCall[];
} {
  const calls: CapturedFetchCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method,
      headers: normalizeHeaders(init?.headers),
      body: typeof init?.body === 'string' ? init.body : '',
    });
    return mockResponse(response);
  };
  return { fetchImpl, calls };
}

export function makeHeadersObject(init?: Record<string, string>): Record<string, string> {
  return { ...init };
}

export function buildOptionalAuthHeader(includeAuth: boolean, apiKey: string | undefined): Record<string, string> {
  return includeAuth ? { authorization: `Bearer ${apiKey}` } : {};
}

export function makeFailingCopyFile(
  original: typeof fs.promises.copyFile,
  failSource: string,
  onFail: (destDir: string) => void,
): typeof fs.promises.copyFile {
  return async (from, to, mode) => {
    if (String(from) === failSource) {
      const dir = path.dirname(String(to));
      onFail(dir);
      throw new Error('injected dependency read failure');
    }
    return original(from, to, mode);
  };
}

export function isWin32(): boolean {
  return process.platform === 'win32';
}

export function npmExecOptions(): { command: string; shell: boolean } {
  return isWin32() ? { command: 'npm.cmd', shell: true } : { command: 'npm', shell: false };
}

export function createDirectoryLink(target: string, link: string): void {
  const isWin = isWin32();
  const linkTarget = isWin ? target : path.relative(path.dirname(link), target);
  fs.symlinkSync(linkTarget, link, isWin ? 'junction' : 'dir');
}

export function createExternalDirLink(target: string, link: string): void {
  fs.symlinkSync(target, link, isWin32() ? 'junction' : 'dir');
}

export function assertIfPosix(fn: () => void): void {
  if (!isWin32()) fn();
}

export function assertFileDoesNotMatchIfExists(filePath: string, pattern: RegExp): void {
  if (fs.existsSync(filePath)) {
    const content = fs.readFileSync(filePath, 'utf8');
    if (pattern.test(content)) {
      throw new Error(`expected ${filePath} not to match ${String(pattern)}`);
    }
  }
}

export function writeOptionalFile(filePath: string, content: string | undefined): void {
  if (content !== undefined) {
    fs.writeFileSync(filePath, content, 'utf8');
  }
}

export function extractMatchGroup(text: string, pattern: RegExp, group = 1): string {
  const m = pattern.exec(text);
  const value = m?.[group];
  if (value === undefined) {
    throw new Error(`pattern ${String(pattern)} did not match group ${group} in: ${text}`);
  }
  return value;
}

export function createOpencodeVersionCommand(version: string, handler?: string): { command: string; probes: string } {
  const dir = makeTempDir('dlg-oc-version-');
  const isWin = isWin32();
  const command = path.join(dir, isWin ? 'opencode.cmd' : 'opencode');
  const probes = path.join(dir, 'probes');
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const script = isWin
    ? buildWinVersionScript(version, probes, handler)
    : buildPosixScript(version, probes, handler, quote);
  fs.writeFileSync(command, script, { mode: 0o700 });
  return { command, probes };
}

function buildWinVersionScript(version: string, probes: string, handler?: string): string {
  const probeLines = `:version\r\necho probe>>"${probes}"\r\necho ${version}\r\n`;
  if (!handler) return `@echo off\r\necho probe>>"${probes}"\r\necho ${version}\r\n`;
  return (
    `@echo off\r\nif "%~1"=="--version" goto version\r\n` +
    `"${process.execPath}" "${handler}" %*\r\nexit /b %ERRORLEVEL%\r\n${probeLines}`
  );
}

function buildPosixScript(
  version: string,
  probes: string,
  handler: string | undefined,
  quote: (value: string) => string,
): string {
  if (!handler) return `#!/bin/sh\nprintf 'probe\\n' >> ${quote(probes)}\nprintf '%s\\n' ${quote(version)}\n`;
  return (
    `#!/bin/sh\nif [ "$1" = "--version" ]; then\n` +
    `printf 'probe\\n' >> ${quote(probes)}\nprintf '%s\\n' ${quote(version)}\nexit 0\nfi\n` +
    `exec ${quote(process.execPath)} ${quote(handler)} "$@"\n`
  );
}

export async function withHttpServer<T>(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (port: number) => Promise<T>,
): Promise<T> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  try {
    return await fn(address.port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export async function withHeldSlot<T>(scope: string, runId: string, fn: () => Promise<T>): Promise<T> {
  const slot = await acquireSlot(scope, {
    limit: 1,
    runId,
    queueTimeoutMs: 0,
    pollMs: 1,
  });
  if (!slot) throw new Error(`expected to acquire slot ${scope}`);
  try {
    return await fn();
  } finally {
    slot.release();
  }
}

export async function waitForRunningSession(listRuns: () => RunMeta[], attempts = 200): Promise<RunMeta | undefined> {
  for (let i = 0; i < attempts; i++) {
    const meta = listRuns().find((m) => m.state === 'running' && m.session);
    if (meta) return meta;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return undefined;
}

export function editYamlRecord(filePath: string, edit: (raw: Record<string, unknown>) => void): void {
  const raw = parseYaml(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  edit(raw);
  fs.writeFileSync(filePath, stringify(raw));
}

export function buildContinueCliArgs(repo: string, args: string[]): string[] {
  const isGlobalCmd = args[0] === 'clean' || args[0] === 'gc';
  return isGlobalCmd ? [...args] : [...args, '--cwd', repo];
}

export function readNestedRecord(obj: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = obj[key];
  if (typeof value !== 'object' || value === null) {
    throw new Error(`expected nested object at key "${key}"`);
  }
  return value as Record<string, unknown>;
}

export function createEnvWithoutCi(home: string, dlgHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, DELEGATOR_HOME: dlgHome };
  delete env.CI;
  return env;
}

export function assertAll<T>(items: readonly T[], fn: (item: T) => void): void {
  for (const item of items) {
    fn(item);
  }
}

export function repeatCheck(count: number, fn: (index: number) => void): void {
  for (let i = 0; i < count; i++) {
    fn(i);
  }
}

export function mustExist<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) {
    throw new Error(`expected ${label} to be defined`);
  }
  return value;
}

export function cleanNpmEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^npm_/i.test(key)) {
      env[key] = value;
    }
  }
  return { ...env, ...overrides };
}
