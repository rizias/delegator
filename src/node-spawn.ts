import childProcess, {
  type ChildProcess,
  type ExecFileSyncOptions,
  type SpawnOptions,
  type SpawnSyncOptions,
  type SpawnSyncReturns,
} from 'node:child_process';
import fs from 'node:fs';

export type { ChildProcess, ExecFileSyncOptions, SpawnOptions, SpawnSyncOptions, SpawnSyncReturns };

type Operations = Pick<typeof childProcess, 'spawn' | 'spawnSync' | 'execFileSync'>;

function forbidSubprocess(op: keyof Operations, command: string, argsOrOptions: unknown): never {
  const args = Array.isArray(argsOrOptions) ? argsOrOptions : [];
  const line = JSON.stringify({ at: new Date().toISOString(), op, command, args });
  const message = `subprocess forbidden in this test project: ${op} ${command}`;
  const log = process.env.DELEGATOR_SUBPROCESS_LOG;
  if (log) {
    try {
      fs.appendFileSync(log, line + '\n');
    } catch (cause) {
      throw new Error(`${message} (failed to append to ${log})`, { cause });
    }
  }
  throw new Error(message);
}

function guarded<K extends keyof Operations>(op: K): Operations[K] {
  const run = (...params: [command: string, argsOrOptions?: unknown, options?: unknown]): unknown => {
    if (process.env.DELEGATOR_FORBID_SUBPROCESS === '1') forbidSubprocess(op, params[0], params[1]);
    return Reflect.apply(childProcess[op], childProcess, params);
  };
  return run as Operations[K];
}

export const spawnChild = guarded('spawn');
export const spawnChildSync = guarded('spawnSync');
export const execFileChildSync = guarded('execFileSync');
