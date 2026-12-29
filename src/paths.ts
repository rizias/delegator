import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { isFsErrorCode, type FsPort } from './ports.js';
import type { ProjectKey, RunId } from './types.js';

function isSafePathSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('..') &&
    !value.includes('/') &&
    !value.includes('\\') &&
    value === path.basename(value)
  );
}

export function isRunId(value: string): value is RunId {
  return isSafePathSegment(value);
}

export function parseRunId(value: string): RunId {
  if (!isRunId(value)) {
    throw new Error(`invalid run id: ${JSON.stringify(value)}`);
  }
  return value;
}

export function isProjectKey(value: string): value is ProjectKey {
  return isSafePathSegment(value);
}

export function parseProjectKey(value: string): ProjectKey {
  if (!isProjectKey(value)) {
    throw new Error(`invalid project key: ${JSON.stringify(value)}`);
  }
  return value;
}

export function configHome(): string {
  return process.env.DELEGATOR_HOME ?? path.join(os.homedir(), '.delegator');
}

export const globalConfigPath = (home = configHome()): string => path.join(home, 'providers.yaml');
export const runtimesConfigPath = (home = configHome()): string => path.join(home, 'runtimes.yaml');
export const secretsPath = (home = configHome()): string => path.join(home, 'secrets.yaml');
export const stateFilePath = (home = configHome()): string => path.join(home, 'state.json');
export const runsJournalPath = (home = configHome()): string => path.join(home, 'runs.jsonl');
export const projectsRoot = (home = configHome()): string => path.join(home, 'projects');
export const gcStatePath = (home = configHome()): string => path.join(home, 'gc-state.json');
export const runsRoot = (home = configHome()): string => path.join(home, 'runs');

export const projectConfigPath = (cwd: string): string => path.join(cwd, '.delegator.yaml');

export function projectKey(repo: string): ProjectKey {
  const resolved = path.resolve(repo);
  const hashInput = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const hash = createHash('sha1').update(hashInput).digest('hex').slice(0, 8);
  const base =
    path
      .basename(resolved)
      .replace(/[^a-z0-9._-]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
      .replace(/[-.]+$/g, '') || 'project';
  return parseProjectKey(`${base}-${hash}`);
}

const projectDir = (repo: string): string => path.join(projectsRoot(), projectKey(repo));
const projectRunDir = (repo: string, id: string): string => path.join(projectDir(repo), id);
export const worktreeDir = (repo: string, id: string): string => path.join(projectRunDir(repo, id), 'worktree');
export const workspaceDir = (repo: string, id: string): string => path.join(projectRunDir(repo, id), 'workspace');
export const pristineDir = (repo: string, id: string): string => path.join(projectRunDir(repo, id), 'pristine');

export function ensureDir(p: string): void {
  fs.mkdirSync(p, { recursive: true });
}

export function dirSizeBytes(dir: string, fsPort: Pick<FsPort, 'readdirSync' | 'lstatSync'> = fs): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fsPort.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM')) return 0;
    throw err;
  }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const p = path.join(dir, e.name);
    try {
      if (e.isDirectory()) total += dirSizeBytes(p, fsPort);
      else total += fsPort.lstatSync(p).size;
    } catch (err) {
      if (!isFsErrorCode(err, 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM')) throw err;
    }
  }
  return total;
}

export function tailOf(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return '…' + text.slice(text.length - maxChars);
}
