import fs from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';
import type { FsPort, ProcessPort, RuntimePorts, SpawnSpec } from '../../src/ports.ts';
import type { Worker } from './integration.ts';
import type { SpawnEvent } from './in-memory-ports.ts';
import { parse as parseYaml, stringify } from 'yaml';
import { resolveBinary } from '../../src/proc.ts';
import { acquireSlot } from '../../src/semaphore.ts';
import type { DelegatorConfig } from '../../src/types.ts';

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

export function captureWarnings<T>(fn: (warn: (message: string) => void) => T): { value: T; stderr: string } {
  const lines: string[] = [];
  const value = fn((message) => lines.push(message));
  return { value, stderr: lines.join('\n') };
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

function argument(args: string[], flag: string): string | undefined {
  const pos = args.indexOf(flag);
  return pos < 0 ? undefined : args[pos + 1];
}

function failure(line: string): SpawnEvent[] {
  return [
    { type: 'stderr', line },
    { type: 'close', exitCode: 1 },
  ];
}

function ocEvents(id: string, text: string): SpawnEvent[] {
  return [
    { type: 'step_start', sessionID: id, part: { type: 'step-start' } },
    { type: 'text', sessionID: id, part: { type: 'text', text } },
    { type: 'step_finish', sessionID: id, part: { type: 'step-finish', tokens: { input: 10, output: 2 } } },
  ].map((event) => ({ type: 'stdout', line: JSON.stringify(event) }));
}

function sessionChanges(spec: SpawnSpec, workspace: Parameters<Worker>[1], prompt: string) {
  for (const match of prompt.matchAll(/WRITE (\S+) ([^\r\n]+)/g)) workspace.writeFile(spec.cwd, match[1]!, match[2]!);
  for (const match of prompt.matchAll(/delete (\S+)/g)) workspace.deleteFile(spec.cwd, match[1]!);
}

export function sessionWorker() {
  const history = new Map<string, string>();
  const backend = { version: 1, unavailable: false, retryOnce: false };
  const probe = vi.fn<ProcessPort['spawnSync']>((_command, args = []) => {
    if (args[0] !== 'session' || args[1] !== 'export') throw new Error('unexpected OpenCode probe');
    if (backend.unavailable) return { status: 1, stdout: '', stderr: 'Session service unavailable' };
    if (!history.has(args[2]!)) return { status: 1, stdout: '', stderr: 'Session not found: ' + args[2] };
    return { status: 0, stdout: 'private-export-content' };
  });
  const opencode: Worker = (spec, workspace, attempt) => {
    const requested = argument(spec.args, '--session');
    const id = requested && (history.has(requested) || backend.version === 2) ? requested : 'oc-' + attempt;
    const prompt = spec.args.at(-1)!;
    const answer = [history.get(id), prompt].join('\n');
    history.set(id, answer);
    sessionChanges(spec, workspace, prompt);
    return ocEvents(id, answer);
  };
  const worker: Worker = (spec, workspace, attempt) => {
    if (spec.command === 'opencode') return opencode(spec, workspace, attempt);
    if (spec.command !== 'fake') throw new Error('ENOENT: ' + spec.command);
    const resume = argument(spec.args, 'resume');
    if (resume && !history.has(resume))
      return failure((spec.env.FAKE_MISSING_SESSION_ERROR ?? 'no session') + ' ' + resume);
    if (spec.env.FAKE_FAIL === '1') return failure('HTTP 503 server unavailable');
    const id = resume ?? argument(spec.args, '--sid') ?? 'session-' + attempt;
    const prompt = spec.stdinData!;
    const prior = history.get(id);
    const started: SpawnEvent = { type: 'stdout', line: JSON.stringify({ type: 'thread.started', thread_id: id }) };
    if (resume && backend.retryOnce) {
      backend.retryOnce = false;
      return [started, ...failure('HTTP 503 server unavailable')];
    }
    history.set(id, [prior, prompt].join('\n'));
    sessionChanges(spec, workspace, prompt);
    if (spec.args.includes('--wait')) return [started, { type: 'close', afterMs: 60_000 }];
    return [
      started,
      {
        type: 'stdout',
        line: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: prior ?? 'DONE' } }),
      },
      {
        type: 'stdout',
        line: JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }),
      },
    ];
  };
  return { worker, probe, backend };
}

export async function withHeldSlot<T>(
  scope: string,
  runId: string,
  ports: RuntimePorts,
  fn: () => Promise<T>,
): Promise<T> {
  const slot = await acquireSlot(
    scope,
    {
      limit: 1,
      runId,
      queueTimeoutMs: 0,
      pollMs: 1,
    },
    ports,
  );
  if (!slot) throw new Error(`expected to acquire slot ${scope}`);
  try {
    return await fn();
  } finally {
    slot.release();
  }
}

export function editYamlRecord(fs: FsPort, filePath: string, edit: (raw: Record<string, unknown>) => void): void {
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
  if (isWin32() && !overrides.npm_package_version) {
    const git = mustExist(resolveBinary('git'), 'git');
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'path') delete env[key];
    }
    env.PATH = [
      path.dirname(process.execPath),
      path.dirname(git),
      path.dirname(mustExist(process.env.ComSpec, 'ComSpec')),
    ].join(';');
  }
  return { ...env, ...overrides };
}

export function writeOpencodeShim(cwd: string): string {
  const batch = [
    '@echo off',
    'if "%~1"=="--version" (echo opencode v2.4.0 & exit /b 0)',
    'if not "%~1 %~2"=="session export" exit /b 2',
    'if not "%~3"=="id & space !x!" exit /b 3',
    'if not "%~4 %~5 %~6"=="--sanitize --server local address" exit /b 4',
    'exit /b 0',
  ].join('\r\n');

  const shell = [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "opencode v2.4.0"; exit 0; fi',
    '[ "$1 $2" = "session export" ] && [ "$3" = "id & space !x!" ] || exit 3',
    '[ "$4 $5 $6" = "--sanitize --server local address" ]',
  ].join('\n');

  const command = path.join(cwd, isWin32() ? 'local opencode.cmd' : 'local opencode.sh');
  fs.writeFileSync(command, isWin32() ? batch : shell, { mode: 0o755 });
  return command;
}
