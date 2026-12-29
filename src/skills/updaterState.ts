import fs from 'node:fs';
import path from 'node:path';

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

export interface SkippedPath {
  path: string;
  reason: SkipReason;
  files?: string[];
  message?: string;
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
}

export interface RefreshOptions {
  pkgName: string;
  version: string;
  templates: Templates;
  stateDir: string;
  quiet?: boolean;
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

export const note = (quiet: boolean | undefined, message: string): void => {
  if (quiet === true) return;
  process.stderr.write(`\x1b[2m${message}\x1b[0m\n`);
};

const registryPath = (stateDir: string): string => path.join(path.resolve(stateDir), 'skills-registry.json');

const readJsonFile = <T>(file: string, fallback: T): T => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
};

const writeJsonFile = (file: string, value: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const staging = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(staging, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(staging, file);
};

export const readRegistry = (stateDir: string): Registry => readJsonFile<Registry>(registryPath(stateDir), {});

export const writeRegistry = (stateDir: string, registry: Registry): void =>
  writeJsonFile(registryPath(stateDir), registry);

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
