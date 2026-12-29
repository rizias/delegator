import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (process.env.DELEGATOR_HOME === undefined) {
  process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'delegator-test-'));
}
