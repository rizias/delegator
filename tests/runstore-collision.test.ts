import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { RunMeta } from '../src/types.ts';
import { makeRunMeta } from './helpers/batch-c.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-runstore-home-'));
process.env.DELEGATOR_HOME = home;

const { createRun } = await import('../src/runstore.ts');

test('createRun retries when the first short run id already exists', () => {
  const first = 'dlg_00000000';
  const second = 'dlg_11111111';
  fs.mkdirSync(path.join(home, 'projects', 'default', first), { recursive: true });

  const meta = makeRunMeta({ id: first });

  const created = createRun(meta, 'brief', () => second);

  assert.equal(created.id, second);
  const metaFile = path.join(home, 'projects', 'default', second, 'meta.json');
  assert.equal(fs.existsSync(metaFile), true);
  const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as RunMeta;
  assert.equal(parsed.id, second);
});
