import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Envelope, RunMeta } from '../src/types.ts';
import { makeTempDir } from './helpers/temp.ts';
import { createRuntimePorts } from '../src/default-ports.ts';
import { createFakeClock } from './helpers/ports.ts';
import { createAppendFault, createRenameFault } from './helpers/wave4.ts';

process.env.DELEGATOR_HOME = makeTempDir('dlg-jres-unit-');
const store = await import('../src/runstore.ts');

function makeHomeAndProject(tag: string): { home: string; repo: string } {
  const home = makeTempDir(`dlg-jres-u-${tag}-`);
  const repo = makeTempDir(`dlg-jres-r-${tag}-`);
  process.env.DELEGATOR_HOME = home;
  store.setRunsProject(repo);
  return { home, repo };
}

function makeMeta(id: string, repo: string): RunMeta {
  return {
    id,
    createdAt: new Date().toISOString(),
    state: 'running',
    ownerPid: process.pid,
    workerId: 'fake',
    providerId: 'fake',
    runtime: 'fake',
    worktree: '',
    baseCommit: 'abc',
    request: { cwd: repo, workerId: 'fake', policy: 'review', budget: { wallClockMs: 5000 } },
  };
}

function makeEnvelope(id: string): Envelope {
  return {
    envelopeVersion: 1,
    runId: id,
    status: 'completed',
    workerId: 'fake',
    runtime: 'fake',
    summary: 'ok',
    changes: { diffStat: '', filesTouched: [], applied: false },
    verification: {
      build: { status: 'skipped' },
      test: { status: 'skipped' },
      lint: { status: 'skipped' },
    },
    usage: { wallClockMs: 1 },
    stopReason: 'ok',
    errors: [],
    logsPath: store.eventsPath(id),
  };
}

function sumBackoff(calls: readonly number[]): number {
  return calls.reduce((acc, ms) => acc + ms, 0);
}

test('appendEvent retries within a tight budget, cools down, recovers after cooldown, and resets dropped count', () => {
  const { repo } = makeHomeAndProject('evcool');
  const meta = store.createRun(makeMeta('dlg_evcool', repo), 'brief');
  const clock = createFakeClock(1_700_000_000_000);
  const fault = createAppendFault('events.jsonl', 'EBUSY', 'EBUSY simulated');
  const ports = createRuntimePorts({ clock, fs: fault.fs, eventCooldownMs: 1_500 });

  expect(() =>
    store.appendEvent(meta.id, { ts: clock.now(), stream: 'stdout', kind: 'output', raw: '1' }, ports),
  ).not.toThrow();
  const attemptsOnFirstFailure = fault.calls();
  const eventBackoffMs = sumBackoff(clock.sleepCalls);
  expect(attemptsOnFirstFailure).toBeGreaterThan(1);
  expect(eventBackoffMs).toBeGreaterThan(0);
  expect(eventBackoffMs).toBeLessThanOrEqual(50);

  expect(() =>
    store.appendEvent(meta.id, { ts: clock.now(), stream: 'stdout', kind: 'output', raw: '2' }, ports),
  ).not.toThrow();
  expect(() =>
    store.appendEvent(meta.id, { ts: clock.now(), stream: 'stdout', kind: 'output', raw: '3' }, ports),
  ).not.toThrow();
  expect(fault.calls()).toBe(attemptsOnFirstFailure);
  expect(store.consumeDroppedEvents(meta.id)).toBe(3);
  expect(store.consumeDroppedEvents(meta.id)).toBe(0);

  fault.reset(0);
  clock.advanceBy(1_600);
  expect(() =>
    store.appendEvent(meta.id, { ts: clock.now(), stream: 'stdout', kind: 'output', raw: '4' }, ports),
  ).not.toThrow();
  expect(fault.calls()).toBe(1);
  expect(fs.readFileSync(store.eventsPath(meta.id), 'utf8')).toContain('"raw":"4"');
});

test('writeRunRecord retries boundedly on EPERM/EACCES, cleans up .tmp, and createRun removes meta-less dirs', () => {
  const { home, repo } = makeHomeAndProject('meta');
  const clock = createFakeClock();
  const metaFault = createRenameFault('meta.json', 'EPERM', 'EPERM persistent');
  const metaPorts = createRuntimePorts({ clock, fs: metaFault.fs });

  expect(() => store.createRun(makeMeta('dlg_failmeta', repo), 'brief', store.newRunId, metaPorts)).toThrow(
    /EPERM persistent/,
  );
  expect(metaFault.calls()).toBeGreaterThan(1);
  const metaBackoffMs = sumBackoff(clock.sleepCalls);
  expect(metaBackoffMs).toBeGreaterThan(0);
  expect(metaBackoffMs).toBeLessThanOrEqual(1_000);
  const projDir = path.join(home, 'projects', store.currentProjectKey());
  expect(fs.existsSync(path.join(projDir, 'dlg_failmeta'))).toBe(false);
  expect(store.listRunsInProject(store.currentProjectKey(), { readonly: true }).unreadableIds).toEqual([]);

  const savedMeta = store.createRun(makeMeta('dlg_tmpclean', repo), 'brief');
  const clock2 = createFakeClock();
  const envFault = createRenameFault('envelope.json', 'EACCES', 'EACCES persistent');
  const envPorts = createRuntimePorts({ clock: clock2, fs: envFault.fs });

  expect(() => store.writeEnvelope(savedMeta.id, makeEnvelope(savedMeta.id), envPorts)).toThrow(/EACCES persistent/);
  const envBackoffMs = sumBackoff(clock2.sleepCalls);
  expect(envBackoffMs).toBeGreaterThan(0);
  expect(envBackoffMs).toBeLessThanOrEqual(1_000);
  const dir = path.dirname(store.eventsPath(savedMeta.id));
  expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
});

test('journalAppend retries on transient EBUSY, returns false on persistent failure, and true on recovery', () => {
  const { repo } = makeHomeAndProject('journal');
  const meta = store.createRun(makeMeta('dlg_jfail', repo), 'brief');
  const env = makeEnvelope(meta.id);
  const clock = createFakeClock();
  const fault = createAppendFault('runs.jsonl', 'EBUSY', 'EBUSY journal', 99);
  const ports = createRuntimePorts({ clock, fs: fault.fs });

  expect(store.journalAppend(env, store.currentProjectKey(), ports)).toBe(false);
  expect(fault.calls()).toBeGreaterThan(1);
  const journalBackoffMs = sumBackoff(clock.sleepCalls);
  expect(journalBackoffMs).toBeGreaterThan(0);
  expect(journalBackoffMs).toBeLessThanOrEqual(1_000);

  fault.reset(2);
  expect(store.journalAppend(env, store.currentProjectKey(), ports)).toBe(true);
  expect(fault.calls()).toBe(3);
});
