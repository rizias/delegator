import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { VerifySpec, VerifyCommand, VerificationResult, CmdResult } from './types.js';

const PREVIEW_CHARS = 2000;

// A skipped check without a reason is indistinguishable from omitted verification.
export function skippedBecause(reason: string): CmdResult {
  return { status: 'skipped', outputTail: reason };
}

function resolveCommand(
  spec: string | VerifyCommand | undefined,
): string | undefined {
  if (spec === undefined) return undefined;
  if (typeof spec === 'string') return spec;
  if (os.platform() === 'win32') {
    return spec.win ?? spec.command;
  }
  return spec.posix ?? spec.command;
}

function shellInvocation(cmd: string, shell?: string): { file: string; args: string[] } {
  if (os.platform() !== 'win32') return { file: shell ?? 'sh', args: ['-c', cmd] };
  const sh = shell ?? 'powershell';
  const usePosix = !!shell && !/(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$/i.test(sh);
  return { file: sh, args: usePosix ? ['-c', cmd] : ['-NoProfile', '-Command', cmd] };
}

function runCmd(
  cmd: string,
  wt: string,
  timeoutMs: number,
  logFile: string,
  shell?: string,
): CmdResult {
  const start = Date.now();
  const { file, args } = shellInvocation(cmd, shell);
  const fd = fs.openSync(logFile, 'w');
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(file, args, { cwd: wt, timeout: timeoutMs, stdio: ['ignore', fd, fd], windowsHide: true });
  } finally {
    fs.closeSync(fd);
  }

  const durationMs = Date.now() - start;
  const output = fs.readFileSync(logFile, 'utf8');
  const exitCode = result.status ?? (result.error ? 1 : 0);

  return {
    status: exitCode === 0 ? 'passed' : 'failed',
    exitCode,
    outputTail: output.length > PREVIEW_CHARS ? output.slice(output.length - PREVIEW_CHARS) : output,
    outputFile: logFile,
    durationMs,
  };
}

export function runVerification(
  spec: VerifySpec | undefined,
  wt: string,
  logDir: string,
): VerificationResult {
  const timeoutMs = spec?.timeoutMs ?? 300_000;
  const noConfig = skippedBecause(
    'no verify.* commands configured — add build/test/lint to .delegator.yaml to verify patches',
  );

  function runStep(step: 'build' | 'test' | 'lint'): CmdResult {
    const cmd = resolveCommand(spec?.[step]);
    if (cmd === undefined) return noConfig;
    return runCmd(cmd, wt, timeoutMs, path.join(logDir, `verify-${step}.log`), spec?.shell);
  }

  return { build: runStep('build'), test: runStep('test'), lint: runStep('lint') };
}
