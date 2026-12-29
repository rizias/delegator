import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, onTestFinished, vi } from 'vitest';
import { killQuietly } from './batch-c.ts';
import { makeTempDir } from './temp.ts';

const common = [
  "import fs from 'node:fs'",
  'const [role] = process.argv.slice(1)',
  "const mark = (event) => fs.appendFileSync('events', event + '\\n')",
  "const blocked = () => { if (!fs.existsSync('blocked')) fs.writeFileSync('blocked', role) }",
  "const enter = () => { mark(role); if (role === 'owner') fs.readFileSync(0, 'utf8') }",
];

const slot = [
  'import { acquireSlot } from ' + JSON.stringify(new URL('../../dist/semaphore.js', import.meta.url).href),
  'const opts = { limit: 1, runId: role, queueTimeoutMs: 5000, pollMs: 10, onWait: blocked }',
  "const handle = await acquireSlot('shared', opts)",
  "if (!handle) throw new Error('slot timed out')",
  'enter()',
  "mark('release-' + role)",
  'handle.release()',
];

const lock = [
  'import { withFileLock } from ' + JSON.stringify(new URL('../../dist/persistence.js', import.meta.url).href),
  'import { defaultFs, defaultClock } from ' + JSON.stringify(new URL('../../dist/ports.js', import.meta.url).href),
  'const clock = { ...defaultClock, sleepSync(ms) { blocked(); defaultClock.sleepSync(ms) } }',
  "withFileLock('data', defaultFs, clock, enter)",
];

export async function contenders(kind: 'slot' | 'lock') {
  const cwd = makeTempDir('dlg-contention-');
  const source = [...common, ...{ slot, lock }[kind]].join(';\n');
  const start = (role: string) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, role], {
      cwd,
      env: { ...process.env, DELEGATOR_HOME: cwd },
      windowsHide: true,
    });
    let errors = '';
    child.stderr.on('data', (data) => {
      errors += String(data);
    });
    const done = once(child, 'close');
    onTestFinished(async () => {
      killQuietly(child);
      await done;
    });
    const wait = (name: string) =>
      vi.waitFor(
        () => {
          expect(child.exitCode, errors).toBeNull();
          expect(fs.readFileSync(path.join(cwd, name), 'utf8').trim()).toBe(role);
        },
        { timeout: 10_000, interval: 10 },
      );
    return { child, done, wait };
  };
  const owner = start('owner');
  await owner.wait('events');
  const waiter = start('waiter');
  await waiter.wait('blocked');
  const events = () => fs.readFileSync(path.join(cwd, 'events'), 'utf8').trim().split('\n');
  expect(events()).toEqual(['owner']);
  return { owner, waiter, events, lockFile: path.join(cwd, 'data.lock') };
}
