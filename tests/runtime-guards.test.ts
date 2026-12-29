import { expect, test, vi } from 'vitest';
import { ConfigError } from '../src/config.ts';
import { getParser, getResponseParser } from '../src/parsers/registry.ts';
import { verificationExitCode } from '../src/verify.ts';
import { piNdjsonParser } from '../src/parsers/pi-ndjson.ts';
import { opencodeMajorVersion, checkOpenCodeSession } from '../src/runtimes/factory.ts';
import type { ProcessPort } from '../src/ports.ts';

test.each(['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty'])(
  'parser registries reject inherited name %s',
  (name) => {
    expect(() => getParser(name)).toThrow(ConfigError);
    expect(() => getResponseParser(name)).toThrow(ConfigError);
    expect(() => getResponseParser('builtin:' + name)).toThrow(ConfigError);
  },
);

test.each([
  { status: 0, signal: null, error: undefined, code: 0 },
  { status: null, signal: 'SIGTERM', error: undefined, code: 1 },
  { status: 0, signal: 'SIGTERM', error: undefined, code: 1 },
  { status: 0, signal: null, error: new Error('failed'), code: 1 },
  { status: null, signal: null, error: undefined, code: 1 },
  { status: 12, signal: null, error: undefined, code: 12 },
] as const)('verification rejects abnormal termination $status / $signal / $error', ({ code, ...result }) => {
  expect(verificationExitCode(result)).toBe(code);
});

test.each([
  { input: { type: 'error', error: { message: 'out of quota' } }, detail: 'out of quota' },
  { input: { errorMessage: 'provider offline' }, detail: 'provider offline' },
  { input: { type: 'message_end', message: { role: 'assistant', errorMessage: 'denied' } }, detail: 'denied' },
  { input: { type: 'turn_end', stopReason: 'error' }, detail: 'Pi assistant stopped with an error' },
  {
    input: { type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', error: 'failed' }] },
    detail: 'failed',
  },
])('Pi reports $detail as the final error', ({ input, detail }) => {
  const event = piNdjsonParser.parseLine(JSON.stringify(input), 'stdout');
  expect(event).toMatchObject({ kind: 'error', text: detail, isError: true });
  expect(piNdjsonParser.finalSummary('raw', [event])).toBe(detail);
});

const spec = { command: 'opencode', args: ['--standalone', '--server', 'test address'], cwd: '.', env: {} };
const session = 's & %PATH% !x!';

test('batch version and session probes forward each argument through its own variable', () => {
  const binary = 'C:/my tools/opencode.cmd';
  const spawnSync = vi.fn<ProcessPort['spawnSync']>(() => ({ status: 0, stdout: 'opencode v2.4.0' }));
  const options = { platform: 'win32', probe: () => binary, spawnSync } as const;
  expect(opencodeMajorVersion(spec.command, options)).toBe(2);
  expect(checkOpenCodeSession(spec, session, options)).toBeNull();
  expect(spawnSync).toHaveBeenCalledTimes(2);
  expect(spawnSync.mock.calls[0]?.[2]?.env?.DELEGATOR_OPENCODE_ARG_1).toBe('--version');
  const [, args, opts] = spawnSync.mock.calls[1]!;
  expect(args?.slice(0, 4)).toEqual(['/d', '/v:off', '/s', '/c']);
  expect(args?.at(-1)).not.toContain(session);
  expect(args?.at(-1)).toContain('"%DELEGATOR_OPENCODE_ARG_3%"');
  expect(opts?.windowsVerbatimArguments).toBe(true);
  expect(opts?.env).toMatchObject({
    DELEGATOR_OPENCODE_ARG_0: binary,
    DELEGATOR_OPENCODE_ARG_3: session,
    DELEGATOR_OPENCODE_ARG_4: '--sanitize',
    DELEGATOR_OPENCODE_ARG_7: 'test address',
  });
});

test('PowerShell shims get an argument array and backend errors remain distinct', () => {
  const spawnSync = vi.fn<ProcessPort['spawnSync']>(() => ({ status: 1, stdout: null, stderr: 'Session not found' }));
  const result = checkOpenCodeSession(spec, 'abc', {
    platform: 'win32',
    probe: () => 'tool.ps1',
    readVersion: () => 2,
    spawnSync,
  });
  expect(result?.errType).toBe('continue-session-not-found');
  expect(spawnSync.mock.calls[0]?.[0]).toBe('powershell.exe');
  expect(spawnSync.mock.calls[0]?.[1]).toEqual([
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    'tool.ps1',
    'session',
    'export',
    'abc',
    '--sanitize',
    ...spec.args,
  ]);
});

test.each(['a"b', 'a\nb'])('unsafe batch argument %j is rejected before spawn', (id) => {
  const spawnSync = vi.fn<ProcessPort['spawnSync']>();
  const result = checkOpenCodeSession(spec, id, {
    platform: 'win32',
    probe: () => 'tool.bat',
    readVersion: () => 2,
    spawnSync,
  });
  expect(result?.errType).toBe('internal');
  expect(spawnSync).not.toHaveBeenCalled();
});
