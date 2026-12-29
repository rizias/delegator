import crypto from 'node:crypto';
import path from 'node:path';
import { defaultClock, defaultFs, isFsErrorCode, type ClockPort, type FsPort, type ProcessPort } from '../ports.js';
import { tryAcquireSlot } from '../semaphore.js';

export interface SkillFsPorts {
  configHome?: string;
  homeDir?: string;
  stdout?: (chunk: string) => void;
  fs: FsPort;
  clock: ClockPort;
  proc?: ProcessPort;
  pid?: number;
  warn?: (message: string) => void;
}
export const defaultSkillPorts: SkillFsPorts = { fs: defaultFs, clock: defaultClock };
export type AgentKind = 'claude' | 'codex' | 'agents';

export type Templates = string | { common: string; claude?: string; codex?: string; agents?: string };

export type TargetId = 'global' | 'project' | 'custom';

export interface TargetOption {
  id: TargetId;
  label: string;
  roots: string[];
  agents?: AgentKind[];
}

export interface ChosenTarget {
  id: TargetId;
  root?: string;
  agents?: AgentKind[];
}

export interface Ask {
  chooseTargets(request: { skills: string[]; options: TargetOption[] }): Promise<ChosenTarget[]>;
  confirm(request: { message: string; paths: string[] }): Promise<boolean>;
}

export type SkipReason = 'foreign-files' | 'unavailable' | 'failed';

export type SkippedPath =
  | { path: string; reason: 'foreign-files'; files: string[]; message: string }
  | { path: string; reason: 'unavailable'; message?: string }
  | { path: string; reason: 'failed'; message?: string };

export function formatSkippedPath(item: SkippedPath): string {
  switch (item.reason) {
    case 'foreign-files':
      return `${item.path}: foreign-files (${item.files.join(', ')})`;
    case 'unavailable':
      return item.message ? `${item.path}: unavailable (${item.message})` : `${item.path}: unavailable`;
    case 'failed':
      return item.message ? `${item.path}: failed (${item.message})` : `${item.path}: failed`;
    default: {
      const _exhaustive: never = item;
      return String(_exhaustive);
    }
  }
}

export interface InstallReport {
  skills: string[];
  installed: string[];
  skipped: SkippedPath[];
  pruned: string[];
}

export interface RefreshReport {
  refreshed: string[];
  skipped: SkippedPath[];
}

export interface InstalledCopy {
  path: string;
  files: string[];
}

export interface RegistryEntry {
  version: string;
  skills: Record<string, InstalledCopy[]>;
  unavailable?: Record<string, number>;
}

export type Registry = Record<string, RegistryEntry>;

export interface InstallOptions {
  pkgName: string;
  version: string;
  templates: Templates;
  stateDir: string;
  ask: Ask;
  projectDir?: string;
  ports?: SkillFsPorts;
}

export interface RefreshOptions {
  pkgName: string;
  version: string;
  templates: Templates;
  stateDir: string;
  quiet?: boolean;
  ports?: SkillFsPorts;
}

export const DAY_MS = 24 * 60 * 60 * 1000;

export const SUFFIX_BY_KIND: Record<AgentKind, string> = {
  claude: '.claude/skills',
  codex: '.codex/skills',
  agents: '.agents/skills',
};

export const ALL_KINDS: AgentKind[] = ['claude', 'codex', 'agents'];
export const KNOWN_SUFFIXES = Object.values(SUFFIX_BY_KIND);

export const toSlash = (value: string): string => value.replace(/\\/g, '/');

export const samePath = (a: string, b: string): boolean =>
  process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

export const findPathKey = (paths: Record<string, number>, target: string): string | undefined =>
  Object.keys(paths).find((key) => samePath(key, target));

export const note = (ports: SkillFsPorts, quiet: boolean | undefined, message: string): void => {
  if (quiet === true) return;
  (ports.warn ?? console.error)(message);
};

const RETRY_DELAYS_MS = [20, 40, 80, 160, 320] as const;

const isTransientFsError = (err: unknown): boolean => isFsErrorCode(err, 'EBUSY', 'EPERM', 'EACCES');

export const withTransientFsRetry = <T>(fn: () => T, ports: SkillFsPorts = defaultSkillPorts): T => {
  for (let i = 0; ; i += 1) {
    try {
      return fn();
    } catch (err) {
      if (i >= RETRY_DELAYS_MS.length || !isTransientFsError(err)) throw err;
      ports.clock.sleepSync(RETRY_DELAYS_MS[i]!);
    }
  }
};

export const withSkillsRegistryLock = <T>(runId: string, fn: () => T, ports: SkillFsPorts = defaultSkillPorts): T => {
  for (let i = 0; ; i += 1) {
    const slot = tryAcquireSlot('skills-registry', { limit: 1, runId }, ports);
    if (slot) {
      try {
        return fn();
      } finally {
        slot.release();
      }
    }
    if (i >= RETRY_DELAYS_MS.length) {
      throw new Error('skills-registry is busy in another delegator process');
    }
    ports.clock.sleepSync(RETRY_DELAYS_MS[i]!);
  }
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const registryPath = (stateDir: string): string => path.join(path.resolve(stateDir), 'skills-registry.json');

const unlinkStagingQuiet = (file: string, ports: SkillFsPorts): void => {
  try {
    ports.fs.unlinkSync(file);
  } catch (err) {
    if (!isFsErrorCode(err, 'ENOENT')) {
      const msg = err instanceof Error ? err.message : String(err);
      (ports.warn ?? console.error)(`warning: could not remove staging file ${file}: ${msg}`);
    }
  }
};

export const readRegistry = (stateDir: string, ports: SkillFsPorts = defaultSkillPorts): Registry => {
  const file = registryPath(stateDir);
  let raw: string;
  try {
    raw = withTransientFsRetry(() => ports.fs.readFileSync(file, 'utf8'), ports);
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT')) return {};
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`failed to read ${file}: ${msg}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`corrupt JSON in ${file}: ${msg}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`invalid ${file}: expected a JSON object`);
  }
  return parsed as Registry;
};

export const writeRegistry = (stateDir: string, registry: Registry, ports: SkillFsPorts = defaultSkillPorts): void => {
  const file = registryPath(stateDir);
  ports.fs.mkdirSync(path.dirname(file), { recursive: true });
  const staging = `${file}.${ports.pid ?? process.pid}.${crypto.randomUUID()}.tmp`;
  const payload = JSON.stringify(registry, null, 2);
  try {
    withTransientFsRetry(() => ports.fs.writeFileSync(staging, payload, 'utf8'), ports);
    withTransientFsRetry(() => ports.fs.renameSync(staging, file), ports);
  } catch (err) {
    unlinkStagingQuiet(staging, ports);
    throw err;
  }
};

export const recordInstall = (
  registry: Registry,
  pkgName: string,
  version: string,
  skill: string,
  dest: string,
  files: string[],
): void => {
  const entry = registry[pkgName] ?? { version, skills: {} };
  const copies = (entry.skills[skill] ?? []).filter((copy) => !samePath(copy.path, toSlash(dest)));
  copies.push({ path: toSlash(dest), files: [...files].sort() });
  entry.skills[skill] = copies.sort((a, b) => a.path.localeCompare(b.path));
  entry.version = version;
  registry[pkgName] = entry;
};

export const recordedFiles = (registry: Registry, pkgName: string, skill: string, dest: string): string[] =>
  registry[pkgName]?.skills[skill]?.find((copy) => samePath(copy.path, toSlash(dest)))?.files ?? [];
