import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const store = await import('../dist/runstore.js');

for (const record of ['meta', 'envelope']) {
  test(`${record} readers see complete records during overlapping publications`, (t) => {
    process.env.DELEGATOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-record-publish-'));
    const meta = store.createRun({ id: 'dlg_atomic', createdAt: new Date().toISOString(), state: 'running',
      request: { workerId: 'w', cwd: process.cwd(), policy: 'review', budget: { wallClockMs: 1 } },
      workerId: 'w', providerId: 'p', runtime: 'api', worktree: '', baseCommit: 'no-git' }, 'brief');
    const envelope = { envelopeVersion: 1, runId: meta.id, status: 'completed', workerId: 'w', runtime: 'api',
      summary: 'original', changes: { diffStat: '', filesTouched: [], applied: false },
      verification: { build: { status: 'skipped' }, test: { status: 'skipped' }, lint: { status: 'skipped' } },
      usage: { wallClockMs: 1 }, stopReason: 'done', errors: [], logsPath: store.eventsPath(meta.id) };
    store.writeEnvelope(meta.id, envelope);
    const read = () => record === 'meta' ? store.readMeta(meta.id) : store.readEnvelope(meta.id);
    const publish = (summary) => record === 'meta'
      ? store.updateMeta(meta.id, { model: summary })
      : store.writeEnvelope(meta.id, { ...envelope, summary });
    const previous = read();
    const write = fs.writeFileSync;
    const rename = fs.renameSync;
    let interrupted = false;
    let interleaved = false;
    t.mock.method(fs, 'writeFileSync', function(file, data, ...args) {
      if (!interrupted && path.basename(String(file)).startsWith(`${record}.json`)) {
        interrupted = true;
        write.call(this, file, '{broken', ...args);
        assert.deepEqual(read(), previous);
      }
      return write.call(this, file, data, ...args);
    });
    t.mock.method(fs, 'renameSync', function(from, to) {
      if (!interleaved && path.basename(String(to)) === `${record}.json`) {
        interleaved = true;
        publish('inner');
      }
      return rename.call(this, from, to);
    });
    publish('outer');
    assert.equal(interrupted, true);
    assert.equal(interleaved, true);
    assert.equal(record === 'meta' ? read().model : read().summary, 'outer');
  });
}
