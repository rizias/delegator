import fs from 'node:fs';
import path from 'node:path';

import type { LoggedCommandExit, TimerHandle, VerifierPort, VerifyPorts } from './ports.js';
import type { VerifySpec, VerifyCommand, VerificationResult, CmdResult } from './types.js';

const PREVIEW_CHARS = 2000;

export function skippedBecause(reason: string): CmdResult {
  return { status: 'skipped', outputTail: reason };
}

function resolveCommand(spec: string | VerifyCommand | undefined, platform: NodeJS.Platform): string | undefined {
  if (spec === undefined) return undefined;
  if (typeof spec === 'string') return spec;
  if (platform === 'win32') {
    return spec.win ?? spec.command;
  }
  return spec.posix ?? spec.command;
}

export function shellInvocation(
  cmd: string,
  shell: string | undefined,
  platform: NodeJS.Platform,
): { file: string; args: string[] } {
  if (platform !== 'win32') return { file: shell ?? 'sh', args: ['-c', cmd] };
  const sh = shell ?? 'powershell';
  const usePosix = !!shell && !/(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$/i.test(sh);
  return { file: sh, args: usePosix ? ['-c', cmd] : ['-NoProfile', '-Command', cmd] };
}

interface CommandExit extends LoggedCommandExit {
  timedOut?: boolean;
}

export function verificationExitCode(result: Pick<CommandExit, 'status' | 'signal'> & { error?: Error }): number {
  if (result.signal === null && result.status === 0 && !result.error) return 0;
  return result.status || 1;
}

interface VerificationDiagnostic {
  exitCode: number;
  signal?: NodeJS.Signals | null;
  spawnError?: Error;
  timedOutAfterMs?: number;
}

export function verificationOutputTail(output: string, diagnostic?: VerificationDiagnostic): string {
  if (!diagnostic?.exitCode || output.trim()) return output.slice(-PREVIEW_CHARS);
  const { timedOutAfterMs, signal, spawnError, exitCode } = diagnostic;
  if (timedOutAfterMs !== undefined) return `verification timed out after ${timedOutAfterMs}ms`;
  if (signal) return `terminated by signal ${signal}`;
  return spawnError?.message || `verification exited with code ${exitCode}`;
}

function readFdTail(fd: number, start: number, bytesToRead: number): { buf: Buffer; totalRead: number } {
  const buf = Buffer.alloc(bytesToRead);
  let totalRead = 0;
  while (totalRead < bytesToRead) {
    const chunk = fs.readSync(fd, buf, totalRead, bytesToRead - totalRead, start + totalRead);
    if (chunk === 0) break;
    totalRead += chunk;
  }
  return { buf, totalRead };
}

export function readFileTail(filePath: string, maxChars = PREVIEW_CHARS): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return '';
    const bytesToRead = Math.min(size, maxChars * 4 + 64);
    const start = size - bytesToRead;
    const { buf, totalRead } = readFdTail(fd, start, bytesToRead);
    let offset = 0;
    if (start > 0) {
      while (offset < totalRead && (buf[offset]! & 0xc0) === 0x80) offset += 1;
    }
    return buf.subarray(offset, totalRead).toString('utf8').slice(-maxChars);
  } finally {
    fs.closeSync(fd);
  }
}

async function waitForCommand(
  handle: ReturnType<VerifyPorts['spawnLogged']>,
  timeoutMs: number,
  ports: VerifyPorts,
): Promise<CommandExit> {
  let timer: TimerHandle | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = ports.clock.setTimeout(() => resolve(null), timeoutMs);
  });
  const result = await Promise.race([handle.exited, deadline]);
  if (timer !== undefined) ports.clock.clearTimeout(timer);
  if (result) return result;
  if (handle.pid !== undefined) {
    const { terminated } = await ports.killTree(handle.pid);
    if (!terminated) handle.forceKill();
  }
  return { ...(await handle.exited), timedOut: true };
}

async function runCmd(
  cmd: string,
  wt: string,
  timeoutMs: number,
  logFile: string,
  shell: string | undefined,
  ports: VerifyPorts,
): Promise<CmdResult> {
  const start = ports.clock.now();
  const { file, args } = shellInvocation(cmd, shell, ports.platform);
  const handle = ports.spawnLogged(file, args, wt, logFile);
  const { status, signal, timedOut, spawnError } = await waitForCommand(handle, timeoutMs, ports);
  const durationMs = ports.clock.now() - start;
  const output = ports.readLogTail(logFile, PREVIEW_CHARS);
  const exitCode = verificationExitCode({ status, signal, error: timedOut ? new Error('timed out') : spawnError });
  const timedOutAfterMs = timedOut ? timeoutMs : undefined;
  return {
    status: exitCode === 0 ? 'passed' : 'failed',
    exitCode,
    outputTail: verificationOutputTail(output, { exitCode, signal, spawnError, timedOutAfterMs }),
    outputFile: logFile,
    durationMs,
  };
}

export function createVerifier(ports: VerifyPorts): VerifierPort {
  return {
    async runVerification(spec: VerifySpec | undefined, wt: string, logDir: string): Promise<VerificationResult> {
      const timeoutMs = spec?.timeoutMs ?? 300_000;
      const noConfig = skippedBecause(
        'no verify.* commands configured — add build/test/lint to .delegator.yaml to verify patches',
      );

      async function runStep(step: 'build' | 'test' | 'lint'): Promise<CmdResult> {
        const cmd = resolveCommand(spec?.[step], ports.platform);
        if (cmd === undefined) return noConfig;
        return runCmd(cmd, wt, timeoutMs, path.join(logDir, `verify-${step}.log`), spec?.shell, ports);
      }

      return { build: await runStep('build'), test: await runStep('test'), lint: await runStep('lint') };
    },
  };
}
