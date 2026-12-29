import { test } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { canonicalTmpDir } from './helpers/temp.ts';

test('preload creates an isolated home only when none was supplied', () => {
  const preload = new URL('./setup.ts', import.meta.url).href;
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.DELEGATOR_HOME;
  const script =
    'const h=process.env.DELEGATOR_HOME;' +
    'console.log(JSON.stringify({home:h,exists:require("node:fs").existsSync(h)}))';
  const created = spawnSync(process.execPath, ['--import', preload, '-e', script], {
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(created.status, 0, created.stderr);
  const first = JSON.parse(created.stdout) as { home: string; exists: boolean };
  assert.equal(path.dirname(first.home), canonicalTmpDir());
  assert.equal(first.exists, true);
  const supplied = path.join(canonicalTmpDir(), 'provided-test-home');
  const retained = spawnSync(process.execPath, ['--import', preload, '-e', script], {
    env: { ...env, DELEGATOR_HOME: supplied },
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(retained.status, 0, retained.stderr);
  assert.equal((JSON.parse(retained.stdout) as { home: string }).home, supplied);
});
