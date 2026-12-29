import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanupTempDirs, trackTempDir } from './helpers/git.ts';

if (process.env.DELEGATOR_HOME === undefined) {
  process.env.DELEGATOR_HOME = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'delegator-test-')));
}

process.once('exit', () => {
  cleanupTempDirs();
});

if ('__vitest_worker__' in globalThis) {
  const { afterAll } = await import('vitest');
  afterAll(() => {
    cleanupTempDirs();
  });
}
