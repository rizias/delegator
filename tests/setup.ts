import { cleanupTempDirs, makeTempDir } from './helpers/temp.ts';

const initialEnv = { ...process.env };

if (process.env.DELEGATOR_REQUIRE_PERMISSION === '1' && process.permission?.has('child') !== false) {
  throw new Error('test worker must run with subprocess permissions denied');
}

if (process.env.DELEGATOR_TEST_PROJECT !== 'unit') {
  process.env.DELEGATOR_HOME ??= makeTempDir('delegator-test-');
}

process.once('exit', () => cleanupTempDirs('exit'));

function restoreEnv(snapshot: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(process.env)) {
    if (!Object.hasOwn(snapshot, name)) delete process.env[name];
  }
  for (const [name, value] of Object.entries(snapshot)) {
    if (value !== undefined && process.env[name] !== value) process.env[name] = value;
  }
}

if ('__vitest_worker__' in globalThis) {
  const { beforeEach, afterEach, afterAll } = await import('vitest');

  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    env = { ...process.env };
  });

  afterEach(() => {
    restoreEnv(env);
  });

  afterAll(() => {
    restoreEnv(initialEnv);
    cleanupTempDirs();
  });
}
