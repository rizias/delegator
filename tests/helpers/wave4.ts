import fs from 'node:fs';
import { defaultFs, type FsPort, type RuntimePorts } from '../../src/ports.ts';
import { createFaultFs, createFsError, createRuntimePorts } from './ports.ts';

export function countJsonlLines(filePath: string): number {
  if (!fs.existsSync(filePath)) return 0;
  return fs
    .readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line.length > 0).length;
}

export function createLockedRenameFs(lockedSource: string): FsPort {
  return createFaultFs({
    renameSync: (src, dst) => {
      if (String(src) === lockedSource) {
        throw createFsError('EBUSY', 'EBUSY: resource busy or locked');
      }
      defaultFs.renameSync(src, dst);
    },
  });
}

export function createLockedRenamePorts(lockedSource: string): RuntimePorts {
  return createRuntimePorts({ fs: createLockedRenameFs(lockedSource) });
}

export function setPresentCheckoutTtl(
  store: { readMeta: (id: string) => { checkout?: { kind: string } }; updateMeta: (id: string, p: object) => void },
  rootId: string,
  retention: 'keep-unfinished' | 'on-finish' | 'keep',
  continueTtlMs: number,
): void {
  const checkout = store.readMeta(rootId).checkout;
  if (checkout?.kind === 'present') {
    store.updateMeta(rootId, { checkout: { ...checkout, retention, continueTtlMs } });
  }
}

export function expectedOpenCodeV2LegacyArgs(brief: string): string[] {
  return [
    'run',
    '--auto',
    '-m',
    'provider/model#high',
    ...(process.platform === 'win32' ? ['--standalone'] : []),
    '--agent',
    'custom',
    brief,
  ];
}

export interface AppendFaultController {
  readonly fs: FsPort;
  readonly calls: () => number;
  reset(failLimit?: number): void;
}

export function createAppendFault(
  suffix: string,
  code: string,
  message: string,
  initialLimit = Infinity,
): AppendFaultController {
  let calls = 0;
  let limit = initialLimit;
  const faultFs = createFaultFs({
    appendFileSync: (file, data, opts) => {
      if (String(file).endsWith(suffix)) {
        calls += 1;
        if (calls <= limit) throw createFsError(code, message);
      }
      defaultFs.appendFileSync(file, data, opts);
    },
  });
  return {
    fs: faultFs,
    calls: () => calls,
    reset: (failLimit = Infinity) => {
      calls = 0;
      limit = failLimit;
    },
  };
}

export interface RenameFaultController {
  readonly fs: FsPort;
  readonly calls: () => number;
}

export function createRenameFault(suffix: string, code: string, message: string): RenameFaultController {
  let calls = 0;
  const faultFs = createFaultFs({
    renameSync: (src, dst) => {
      if (String(dst).endsWith(suffix)) {
        calls += 1;
        throw createFsError(code, message);
      }
      defaultFs.renameSync(src, dst);
    },
  });
  return { fs: faultFs, calls: () => calls };
}

export function createRenameAfterCallsFault(
  suffix: string,
  failFromCall: number,
  code: string,
  message: string,
): RenameFaultController {
  let calls = 0;
  const faultFs = createFaultFs({
    renameSync: (src, dst) => {
      if (String(dst).endsWith(suffix)) {
        calls += 1;
        if (calls >= failFromCall) {
          throw createFsError(code, message);
        }
      }
      defaultFs.renameSync(src, dst);
    },
  });
  return { fs: faultFs, calls: () => calls };
}

export function createRenameFailFirstNFault(
  suffix: string,
  failCount: number,
  code: string,
  message: string,
): RenameFaultController {
  let calls = 0;
  const faultFs = createFaultFs({
    renameSync: (src, dst) => {
      if (String(dst).endsWith(suffix)) {
        calls += 1;
        if (calls <= failCount) {
          throw createFsError(code, message);
        }
      }
      defaultFs.renameSync(src, dst);
    },
  });
  return { fs: faultFs, calls: () => calls };
}

export function createMetaDoneRenameFault(failLimit: number, errFactory: () => Error): RenameFaultController {
  let calls = 0;
  const faultFs = createFaultFs({
    renameSync: (src, dst) => {
      if (String(dst).endsWith('meta.json')) {
        const raw = defaultFs.readFileSync(src, 'utf8') as string;
        if (raw.includes('"state": "done"')) {
          calls += 1;
          if (calls <= failLimit) {
            throw errFactory();
          }
        }
      }
      defaultFs.renameSync(src, dst);
    },
  });
  return { fs: faultFs, calls: () => calls };
}
