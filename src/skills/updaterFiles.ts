import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { Dirent } from 'node:fs';
import { isFsErrorCode } from '../ports.js';
import {
  defaultSkillPorts,
  type SkillFsPorts,
  ALL_KINDS,
  KNOWN_SUFFIXES,
  SUFFIX_BY_KIND,
  samePath,
  toSlash,
  withTransientFsRetry,
  type AgentKind,
  type ChosenTarget,
  type TargetOption,
  type Templates,
} from './updaterState.js';

const FRONTMATTER = /^---\n([\s\S]*?)\n---(?=\n|$)/;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const stampKey = (skill: string): string => `${skill}-skill-version`;

const normalizeDoc = (text: string): string => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

export const readStamp = (text: string, skill: string): string | undefined => {
  const block = FRONTMATTER.exec(normalizeDoc(text));
  if (block === null) return undefined;
  const frontmatter = block[1] ?? '';
  const pattern = new RegExp(`^\\s*${escapeRegExp(stampKey(skill))}:\\s*["']?([^"'\\n]+?)["']?\\s*$`, 'm');
  const line = pattern.exec(frontmatter);
  return line?.[1]?.trim();
};

export const listFiles = (dir: string, prefix = '', ports: SkillFsPorts = defaultSkillPorts): string[] => {
  const found: string[] = [];
  for (const entry of ports.fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) found.push(...listFiles(path.join(dir, entry.name), relative, ports));
    else found.push(relative);
  }
  return found.sort();
};

export const conflictMessage = (pkgName: string, dest: string, files: readonly string[]): string =>
  `${pkgName}: ${dest} was not updated because these files already exist there and were not placed by this program: ` +
  `${files.join(', ')}. They are the user's own files. Report this conflict to the user and let the user decide.`;

const pathKey = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value);

export const isSafeRelative = (relative: string): boolean =>
  relative !== '' &&
  !relative.includes(':') &&
  relative.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

const assertNoLinkedParents = (dest: string, relative: string, ports: SkillFsPorts): void => {
  const parts = relative.split('/');
  let current = dest;
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = path.join(current, parts[i] ?? '');
    const stat = ports.fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat !== undefined && stat.isSymbolicLink()) {
      throw new Error(`refusing to write through a link: ${current}`);
    }
  }
};

export const collisions = (
  dest: string,
  template: string,
  recorded: readonly string[],
  ports: SkillFsPorts = defaultSkillPorts,
): string[] => {
  if (!ports.fs.existsSync(dest)) return [];
  const owned = new Set(recorded.map(pathKey));
  const shipped = new Set(listFiles(template, '', ports).map(pathKey));
  return listFiles(dest, '', ports).filter(
    (relative) => shipped.has(pathKey(relative)) && !owned.has(pathKey(relative)),
  );
};

const pruneEmptyDirs = (dest: string, relative: string, ports: SkillFsPorts): void => {
  let dir = path.dirname(path.join(dest, relative));
  const stop = path.resolve(dest);
  while (path.resolve(dir) !== stop) {
    try {
      ports.fs.rmdirSync(dir);
    } catch (err) {
      if (isFsErrorCode(err, 'ENOENT', 'ENOTEMPTY', 'EEXIST', 'EBUSY', 'EPERM', 'EACCES')) return;
      throw err;
    }
    dir = path.dirname(dir);
  }
};

const under = (base: string, suffixes: string[]): string[] =>
  suffixes.map((suffix) => path.join(base, ...suffix.split('/')));

const uniqueKinds = (agents: readonly AgentKind[] | undefined): AgentKind[] => {
  if (agents === undefined || agents.length === 0) return [];
  const seen = new Set<AgentKind>();
  for (const agent of agents) {
    if (Object.hasOwn(SUFFIX_BY_KIND, agent)) seen.add(agent);
  }
  return [...seen];
};

export const kindOfBase = (base: string): AgentKind => {
  const asSlash = toSlash(base).replace(/\/+$/, '').toLowerCase();
  for (const [kind, suffix] of Object.entries(SUFFIX_BY_KIND)) {
    if (asSlash.endsWith(`/${suffix}`)) return kind as AgentKind;
  }
  return 'agents';
};

export const targetOptions = (projectDir: string, home = os.homedir()): TargetOption[] => [
  {
    id: 'global',
    label: 'global (choose harnesses)',
    roots: under(home, KNOWN_SUFFIXES),
    agents: [...ALL_KINDS],
  },
  {
    id: 'project',
    label: 'project directory (choose harnesses)',
    roots: under(path.resolve(projectDir), KNOWN_SUFFIXES),
    agents: [...ALL_KINDS],
  },
  { id: 'custom', label: 'a path you type', roots: [] },
];

export const basesFor = (choice: ChosenTarget, projectDir: string, home = os.homedir()): string[] => {
  if (choice.id === 'global') {
    const kinds = uniqueKinds(choice.agents);
    return kinds.length === 0
      ? []
      : under(
          home,
          kinds.map((kind) => SUFFIX_BY_KIND[kind]),
        );
  }
  if (choice.id === 'project') {
    const kinds = uniqueKinds(choice.agents);
    const baseDir = choice.root?.trim() ? path.resolve(choice.root) : path.resolve(projectDir);
    return kinds.length === 0
      ? []
      : under(
          baseDir,
          kinds.map((kind) => SUFFIX_BY_KIND[kind]),
        );
  }
  return customBasesFor(choice);
};

const customBasesFor = (choice: ChosenTarget): string[] => {
  if (choice.root === undefined || choice.root.trim() === '') return [];
  const resolved = path.resolve(choice.root);
  const asSlash = toSlash(resolved).replace(/\/+$/, '').toLowerCase();
  if (KNOWN_SUFFIXES.some((suffix) => asSlash.endsWith(`/${suffix}`))) return [resolved];
  const kinds = uniqueKinds(choice.agents);
  return kinds.length > 0
    ? under(
        resolved,
        kinds.map((kind) => SUFFIX_BY_KIND[kind]),
      )
    : [resolved];
};

const templateRoots = (templates: Templates): string[] => {
  if (typeof templates === 'string') return [templates];
  return [templates.common, templates.claude, templates.codex, templates.agents].filter(
    (root): root is string => root !== undefined,
  );
};

const hasSkillDoc = (dir: string, ports: SkillFsPorts): boolean =>
  ports.fs.statSync(path.join(dir, 'SKILL.md'), { throwIfNoEntry: false })?.isFile() === true;

export const resolveTemplate = (
  templates: Templates,
  kind: AgentKind,
  skill: string,
  ports: SkillFsPorts = defaultSkillPorts,
): string | undefined => {
  if (typeof templates === 'string') {
    const dir = path.join(templates, skill);
    return hasSkillDoc(dir, ports) ? dir : undefined;
  }
  const roots = [templates[kind], templates.common].filter((root): root is string => root !== undefined);
  for (const root of roots) {
    const dir = path.join(root, skill);
    if (hasSkillDoc(dir, ports)) return dir;
  }
  return undefined;
};

export const scanSkills = (templates: Templates, ports: SkillFsPorts = defaultSkillPorts): string[] => {
  const names = new Set<string>();
  for (const root of templateRoots(templates)) {
    let entries: Dirent[];
    try {
      entries = ports.fs.readdirSync(root, { withFileTypes: true });
    } catch (err) {
      if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR')) continue;
      throw err;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && hasSkillDoc(path.join(root, entry.name), ports)) names.add(entry.name);
    }
  }
  return [...names].sort();
};

export const stampOf = (dir: string, skill: string, ports: SkillFsPorts = defaultSkillPorts): string | undefined => {
  try {
    return readStamp(ports.fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), skill);
  } catch (err) {
    if (isFsErrorCode(err, 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM')) return undefined;
    throw err;
  }
};

const copyTemplateAssets = (template: string, dest: string, shipped: readonly string[], ports: SkillFsPorts): void => {
  for (const relative of shipped) {
    if (relative === 'SKILL.md') continue;
    assertNoLinkedParents(dest, relative, ports);
    const target = path.join(dest, relative);
    ports.fs.mkdirSync(path.dirname(target), { recursive: true });
    ports.fs.copyFileSync(path.join(template, relative), target);
  }
};

const removeStaleAssets = (
  dest: string,
  recorded: readonly string[],
  shippedKeys: Set<string>,
  ports: SkillFsPorts,
): void => {
  for (const relative of recorded) {
    if (!isSafeRelative(relative) || shippedKeys.has(pathKey(relative))) continue;
    try {
      assertNoLinkedParents(dest, relative, ports);
      ports.fs.rmSync(path.join(dest, relative), { force: true });
      pruneEmptyDirs(dest, relative, ports);
    } catch (err) {
      if (!isFsErrorCode(err, 'ENOENT', 'EBUSY', 'EPERM', 'EACCES')) {
        const msg = err instanceof Error ? err.message : String(err);
        (ports.warn ?? console.error)(`warning: could not remove stale skill asset ${relative}: ${msg}`);
      }
      continue;
    }
  }
};

export const placeSkill = (
  template: string,
  dest: string,
  recorded: readonly string[],
  ports: SkillFsPorts = defaultSkillPorts,
): void => {
  if (samePath(toSlash(path.resolve(template)), toSlash(path.resolve(dest)))) {
    throw new Error(`template and destination are the same directory: ${dest}`);
  }
  if (!hasSkillDoc(template, ports)) throw new Error(`template not found: ${template}`);
  ports.fs.mkdirSync(dest, { recursive: true });
  const shipped = listFiles(template, '', ports);
  copyTemplateAssets(template, dest, shipped, ports);
  removeStaleAssets(dest, recorded, new Set(shipped.map(pathKey)), ports);
  const staging = path.join(dest, `SKILL.md.${ports.pid ?? process.pid}.${crypto.randomUUID()}.tmp`);
  const target = path.join(dest, 'SKILL.md');
  try {
    withTransientFsRetry(() => ports.fs.copyFileSync(path.join(template, 'SKILL.md'), staging), ports);
    withTransientFsRetry(() => ports.fs.renameSync(staging, target), ports);
  } catch (err) {
    try {
      ports.fs.unlinkSync(staging);
    } catch (unlinkErr) {
      if (!isFsErrorCode(unlinkErr, 'ENOENT')) {
        const msg = unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr);
        (ports.warn ?? console.error)(`warning: could not remove staging file ${staging}: ${msg}`);
      }
    }
    throw err;
  }
};

export interface Job {
  skill: string;
  dest: string;
  kind: AgentKind;
}
