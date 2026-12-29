import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  applyRun,
  undoRun,
  findPendingOpInChain,
  isContiguousAppliedPrefix,
  selectChainPatch,
  findAppliedDescendants,
  ChainEnvelopeError,
} from '../src/chain-apply.ts';
import { parseRunId } from '../src/paths.ts';
import * as store from '../src/runstore.ts';
import type { WorkspacePort } from '../src/ports.ts';
import { makeEnvelope, makeRunMeta } from './helpers/batch-c.ts';
import { makeTempDir } from './helpers/temp.ts';
import { createRuntimePorts, defaultWorkspace } from '../src/default-ports.ts';
import { createFaultFs, createFsError } from './helpers/ports.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

function fixture() {
  process.env.DELEGATOR_HOME = makeTempDir('dlg-receipts-');
  store.setRunsProject(makeTempDir('dlg-strict-'));
  const root = store.createRun(makeRunMeta({ id: 'dlg_root', state: 'done' }), 'brief');
  const child = store.createRun(
    makeRunMeta({ id: 'dlg_child', state: 'done', rootRunId: root.id, parentRunId: root.id }),
    'brief',
  );
  const patch = store.writePatch(child.id, 'patch');
  store.writeEnvelope(
    child.id,
    makeEnvelope(child.id, { changes: { filesTouched: ['test'], diffStat: '', applied: true, patchFile: patch } }),
  );
  const file = path.join(store.resolveRunDir(root.id), 'envelope.json');
  return { root, child, file, chain: [root, child], patch };
}

function assertRefused({ chain, root, child, patch }: ReturnType<typeof fixture>) {
  const apply = vi.fn<WorkspacePort['applyPatch']>();
  const reverse = vi.fn<WorkspacePort['reverseApplyPatch']>();
  const remove = vi.fn<WorkspacePort['removeWorktree']>();
  const ports = createRuntimePorts({
    workspace: { ...defaultWorkspace, applyPatch: apply, reverseApplyPatch: reverse, removeWorktree: remove },
  });
  const publish = vi.spyOn(store, 'writeEnvelope');
  expect(() => applyRun(child.id, undefined, ports)).toThrow(ChainEnvelopeError);
  expect(() => undoRun(child.id, ports)).toThrow(ChainEnvelopeError);
  expect(() => findPendingOpInChain(chain, ports)).toThrow(ChainEnvelopeError);
  expect(() => isContiguousAppliedPrefix(chain, [], undefined, ports)).toThrow(ChainEnvelopeError);
  expect(() => selectChainPatch(child, patch, undefined, ports)).toThrow(ChainEnvelopeError);
  expect(() => findAppliedDescendants(chain, root.id, ports)).toThrow(ChainEnvelopeError);
  expect(apply).not.toHaveBeenCalled();
  expect(reverse).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(fs.readFileSync(patch, 'utf8')).toBe('patch');
}

test('a missing completed parent blocks every change to the chain', () => {
  const data = fixture();
  expect(store.readEnvelopeStrict(data.root.id)).toEqual({ kind: 'missing' });
  expect(store.readEnvelopeStrict(data.child.id)).toMatchObject({ kind: 'ok', envelope: { runId: data.child.id } });
  assertRefused(data);
});

test.each([
  '{',
  '{}',
  JSON.stringify(makeEnvelope('dlg_other')),
  JSON.stringify({
    ...makeEnvelope('dlg_root'),
    changes: { applied: true, filesTouched: [], diffStat: '', pendingOp: 'invalid' },
  }),
])('a corrupt envelope %s stays untouched', (raw) => {
  const data = fixture();
  const id = parseRunId(data.root.id);
  fs.writeFileSync(data.file, raw);
  expect(store.readEnvelopeStrict(id)).toMatchObject({ kind: 'corrupt', runId: id, reason: expect.any(String) });
  expect(store.readEnvelopeInProjectStrict(store.currentProjectKey(), id).kind).toBe('corrupt');
  expect(store.readEnvelope(id)).toBeNull();
  expect(store.readEnvelopeInProject(store.currentProjectKey(), id)).toBeNull();
  assertRefused(data);
  expect(fs.readFileSync(data.file, 'utf8')).toBe(raw);
});

test('read errors are corrupt rather than absent', () => {
  const { root } = fixture();
  const ports = createRuntimePorts({
    fs: createFaultFs({
      readFileSync() {
        throw createFsError('EACCES', 'denied');
      },
    }),
  });
  expect(store.readEnvelopeStrict(root.id, ports)).toMatchObject({
    kind: 'corrupt',
    reason: expect.stringMatching(/denied/),
  });
});

test('reaping an orphan preserves an unreadable receipt and does not close the run', () => {
  const { root, file } = fixture();
  store.updateMeta(root.id, { state: 'running', ownerPid: 2147483646 });
  fs.writeFileSync(file, '{broken');
  store.listRuns();
  expect(store.readMeta(root.id).state).toBe('running');
  expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
});
