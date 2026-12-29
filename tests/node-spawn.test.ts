import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, expect, test } from 'vitest';
import {
  execFileChildSync,
  spawnChild,
  spawnChildSync,
  type ChildProcess,
  type ExecFileSyncOptions,
  type SpawnOptions,
  type SpawnSyncReturns,
} from '../src/node-spawn.ts';
import { startGuardian } from '../src/guardian.ts';
import { makeTempDir } from './helpers/temp.ts';

const command = 'forbidden-test-program';
const args = ['argument with spaces', 'two\nlines'];
let header: string;
let log: string;

beforeEach(() => {
  header = `INIT ${randomUUID()}`;
  log = path.join(makeTempDir('dlg-audit-'), 'subprocess.log');
  fs.writeFileSync(log, header + '\n');
  process.env.DELEGATOR_FORBID_SUBPROCESS = '1';
  process.env.DELEGATOR_SUBPROCESS_LOG = log;
});

function expectViolation(op: string, program: string, argv: readonly unknown[]): void {
  const lines = fs.readFileSync(log, 'utf8').split('\n');
  expect(lines).toEqual([header, expect.any(String), '']);
  expect(JSON.parse(lines[1]!)).toEqual({
    at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
    op,
    command: program,
    args: argv,
  });
}

const options: SpawnOptions = { windowsHide: true };
const utf8 = { encoding: 'utf8' } satisfies ExecFileSyncOptions;

test.each([
  { op: 'spawn', run: (): ChildProcess => spawnChild(command, args, options) },
  { op: 'spawnSync', run: (): SpawnSyncReturns<string> => spawnChildSync(command, args, { encoding: 'utf8' }) },
  { op: 'execFileSync', run: (): string => execFileChildSync(command, args, utf8) },
])('$op is forbidden and synchronously audited', ({ op, run }) => {
  expect(run).toThrow(new Error(`subprocess forbidden in this test project: ${op} ${command}`));
  expectViolation(op, command, args);
});

test('a caller swallowing the error cannot hide the violation', async () => {
  const result = Promise.resolve()
    .then((): Buffer => execFileChildSync(command, { windowsHide: true }))
    .catch(() => {});
  await expect(result).resolves.toBeUndefined();
  expectViolation('execFileSync', command, []);
});

test('an unwritable log still blocks the subprocess and identifies the failed append', () => {
  process.env.DELEGATOR_SUBPROCESS_LOG = path.dirname(log);
  expect(() => spawnChildSync(command)).toThrow(/subprocess forbidden.*spawnSync.*failed to append/);
  expect(fs.readFileSync(log, 'utf8')).toBe(header + '\n');
});

test('an empty log path still blocks the subprocess', () => {
  process.env.DELEGATOR_SUBPROCESS_LOG = '';
  expect(() => spawnChild(command)).toThrow(`subprocess forbidden in this test project: spawn ${command}`);
});

test.each([
  { env: '23', option: 7, expected: '7' },
  { env: '23', option: undefined, expected: '23' },
  { env: '12ms', option: undefined, expected: '500' },
  { env: '0', option: undefined, expected: '500' },
])('guardian forwards a safe polling interval for $env and $option', ({ env, option, expected }) => {
  process.env.DELEGATOR_GUARDIAN_POLL_MS = env;
  expect(() => startGuardian(11, 22, 'run', { pollMs: option })).toThrow('subprocess forbidden');
  expectViolation('spawn', process.execPath, [expect.stringMatching(/guardian\.[jt]s$/), '11', '22', 'run', expected]);
});
