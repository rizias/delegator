import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DAY_MS,
  KNOWN_SUFFIXES,
  SUFFIX_BY_KIND,
  findPathKey,
  note,
  readRegistry,
  recordInstall,
  recordedFiles,
  samePath,
  toSlash,
  writeRegistry,
  type AgentKind,
  type InstallOptions,
  type InstallReport,
  type InstalledCopy,
  type RefreshOptions,
  type RefreshReport,
  type Registry,
  type RegistryEntry,
  type SkipReason,
  type SkippedPath,
  type Templates,
} from './updaterState.js';
import {
  basesFor,
  collisions,
  conflictMessage,
  isSafeRelative,
  kindOfBase,
  listFiles,
  placeSkill,
  readStamp,
  resolveTemplate,
  scanSkills,
  stampOf,
  targetOptions,
  type Job,
} from './updaterFiles.js';

const planJobs = (templates: Templates, bases: string[], skills: string[]): { jobs: Job[]; duplicates: Job[] } => {
  const jobs: Job[] = [];
  const duplicates: Job[] = [];
  for (const base of bases) {
    for (const skill of skills) {
      const kind = kindOfBase(base);
      if (resolveTemplate(templates, kind, skill) === undefined) continue;
      const dest = toSlash(path.join(base, skill));
      const job = { skill, dest, kind };
      const taken = jobs.find((other) => samePath(other.dest, dest));
      if (taken === undefined) jobs.push(job);
      else if (taken.skill !== skill) duplicates.push(job);
    }
  }
  return { jobs, duplicates };
};

const installJob = async (
  options: InstallOptions,
  job: Job,
  registry: Registry,
  report: InstallReport,
): Promise<void> => {
  const template = resolveTemplate(options.templates, job.kind, job.skill);
  if (template === undefined) {
    report.skipped.push({ path: job.dest, reason: 'failed' });
    note(false, `${options.pkgName}: no template for ${job.skill} — skipped ${job.dest}`);
    return;
  }
  try {
    const recorded = recordedFiles(registry, options.pkgName, job.skill, job.dest).filter(isSafeRelative);
    const clash = collisions(job.dest, template, recorded);
    if (clash.length > 0) {
      const prompt =
        `${job.dest}: installing would overwrite files this package did not place ` +
        `(${clash.join(', ')}) — overwrite?`;
      const approved = await options.ask.confirm({ message: prompt, paths: [job.dest] });
      if (!approved) {
        report.skipped.push({
          path: job.dest,
          reason: 'foreign-files',
          files: clash,
          message: conflictMessage(options.pkgName, job.dest, clash),
        });
        return;
      }
    }
    const shipped = listFiles(template);
    const claimed = [...new Set([...recorded, ...clash, ...shipped])];
    recordInstall(registry, options.pkgName, options.version, job.skill, job.dest, claimed);
    writeRegistry(options.stateDir, registry);
    placeSkill(template, job.dest, claimed);
    recordInstall(registry, options.pkgName, options.version, job.skill, job.dest, shipped);
    writeRegistry(options.stateDir, registry);
    report.installed.push(job.dest);
  } catch {
    report.skipped.push({ path: job.dest, reason: 'failed' });
    note(false, `${options.pkgName}: could not install ${job.dest}`);
  }
};

export const installSkills = async (options: InstallOptions): Promise<InstallReport> => {
  const { removed: pruned } = pruneRegistry({ pkgName: options.pkgName, stateDir: options.stateDir });
  const projectDir = path.resolve(options.projectDir ?? process.cwd());
  const skills = scanSkills(options.templates);
  const report: InstallReport = { skills, installed: [], skipped: [], pruned };
  if (skills.length === 0) return report;

  const chosen = await options.ask.chooseTargets({ skills, options: targetOptions(projectDir) });
  const bases = chosen.flatMap((choice) => basesFor(choice, projectDir));
  const { jobs, duplicates } = planJobs(options.templates, bases, skills);
  if (jobs.length === 0) return report;

  const message = `install ${new Set(jobs.map((job) => job.skill)).size} skill(s) into ${jobs.length} path(s)`;
  const approved = await options.ask.confirm({ message, paths: jobs.map((job) => job.dest) });
  if (!approved) return report;

  for (const job of duplicates) {
    const dupMsg = `${options.pkgName}: skill ${job.skill} was skipped — its destination collides with another skill.`;
    report.skipped.push({ path: job.dest, reason: 'failed', message: dupMsg });
    note(false, `${options.pkgName}: duplicate destination for skill ${job.skill} — skipped ${job.dest}`);
  }
  const registry = readRegistry(options.stateDir);
  for (const job of jobs) {
    await installJob(options, job, registry, report);
  }
  return report;
};

export interface SingleHarnessInstallOptions {
  pkgName: string;
  version: string;
  templates: Templates;
  stateDir: string;
  skill: string;
  kind: AgentKind;
  homeDir?: string;
}

export const installSingleHarness = (
  options: SingleHarnessInstallOptions,
): { installed: true; path: string } | { installed: false; reason: SkipReason; path: string; message: string } => {
  const base = path.join(options.homeDir ?? os.homedir(), ...SUFFIX_BY_KIND[options.kind].split('/'));
  const dest = path.join(base, options.skill);
  const template = resolveTemplate(options.templates, options.kind, options.skill);
  if (template === undefined) {
    return { installed: false, reason: 'failed', path: dest, message: `no template for ${options.skill}` };
  }
  const registry = readRegistry(options.stateDir);
  const recorded = recordedFiles(registry, options.pkgName, options.skill, dest).filter(isSafeRelative);
  const clash = collisions(dest, template, recorded);
  if (clash.length > 0) {
    return {
      installed: false,
      reason: 'foreign-files',
      path: dest,
      message: conflictMessage(options.pkgName, dest, clash),
    };
  }
  const shipped = listFiles(template);
  const claimed = [...new Set([...recorded, ...clash, ...shipped])];
  recordInstall(registry, options.pkgName, options.version, options.skill, dest, claimed);
  writeRegistry(options.stateDir, registry);
  placeSkill(template, dest, claimed);
  recordInstall(registry, options.pkgName, options.version, options.skill, dest, shipped);
  writeRegistry(options.stateDir, registry);
  return { installed: true, path: dest };
};

export interface AdoptLegacyOptions {
  pkgName: string;
  version: string;
  skill: string;
  stateDir: string;
  homeDir?: string;
}

export const adoptLegacySkills = (options: AdoptLegacyOptions): string[] => {
  const home = options.homeDir ?? os.homedir();
  const registry = readRegistry(options.stateDir);
  const existingCopies = registry[options.pkgName]?.skills[options.skill] ?? [];
  const adopted: string[] = [];

  for (const suffix of KNOWN_SUFFIXES) {
    const dest = path.join(home, ...suffix.split('/'), options.skill);
    if (existingCopies.some((copy) => samePath(copy.path, toSlash(dest)))) continue;
    const skillFile = path.join(dest, 'SKILL.md');
    if (!fs.existsSync(skillFile)) continue;
    try {
      const legacyStamp = readStamp(fs.readFileSync(skillFile, 'utf8'), options.skill);
      if (legacyStamp === undefined) continue;
      recordInstall(registry, options.pkgName, legacyStamp, options.skill, dest, ['SKILL.md']);
      adopted.push(toSlash(dest));
    } catch {
      continue;
    }
  }
  if (adopted.length > 0) writeRegistry(options.stateDir, registry);
  return adopted;
};

const refreshOne = (
  options: RefreshOptions,
  registry: Registry,
  skill: string,
  copy: InstalledCopy,
): { outcome: SkipReason | 'refreshed' | 'current'; clash?: string[] } => {
  const template = resolveTemplate(options.templates, kindOfBase(path.dirname(copy.path)), skill);
  if (template === undefined) return { outcome: 'failed' };
  if (!fs.existsSync(path.dirname(copy.path))) return { outcome: 'unavailable' };
  if (stampOf(copy.path, skill) === stampOf(template, skill)) return { outcome: 'current' };
  const recorded = copy.files.filter(isSafeRelative);
  const clash = collisions(copy.path, template, recorded);
  if (clash.length > 0) {
    note(
      options.quiet,
      `${options.pkgName}: ${copy.path} update would overwrite user files (${clash.join(', ')}) — skipped`,
    );
    return { outcome: 'foreign-files', clash };
  }
  try {
    const shipped = listFiles(template);
    copy.files = [...new Set([...recorded, ...shipped])].sort();
    writeRegistry(options.stateDir, registry);
    placeSkill(template, copy.path, copy.files);
    copy.files = shipped;
    writeRegistry(options.stateDir, registry);
    return { outcome: 'refreshed' };
  } catch {
    return { outcome: 'failed' };
  }
};

const announceUnavailable = (options: RefreshOptions, dest: string, seen: Record<string, number>): boolean => {
  if (options.quiet === true) return false;
  const key = findPathKey(seen, dest);
  if (Date.now() - (key === undefined ? 0 : (seen[key] ?? 0)) <= DAY_MS) return false;
  note(false, `${options.pkgName}: path unavailable, skipped: ${dest}`);
  seen[key ?? dest] = Date.now();
  return true;
};

const refreshEntry = (
  options: RefreshOptions,
  registry: Registry,
  entry: RegistryEntry,
  report: RefreshReport,
): { announced: boolean; seen: Record<string, number> } => {
  const seen = { ...entry.unavailable };
  let announced = false;
  for (const [skill, copies] of Object.entries(entry.skills)) {
    for (const copy of copies) {
      const { outcome, clash } = refreshOne(options, registry, skill, copy);
      if (outcome === 'current') continue;
      if (outcome === 'refreshed') {
        report.refreshed.push(copy.path);
        continue;
      }
      const skipped: SkippedPath = { path: copy.path, reason: outcome };
      if (clash !== undefined) {
        skipped.files = clash;
        skipped.message = conflictMessage(options.pkgName, copy.path, clash);
      }
      report.skipped.push(skipped);
      if (outcome === 'failed') note(options.quiet, `${options.pkgName}: could not refresh ${copy.path}`);
      if (outcome === 'unavailable') announced = announceUnavailable(options, copy.path, seen) || announced;
    }
  }
  return { announced, seen };
};

export const maybeRefreshSkills = (options: RefreshOptions): RefreshReport => {
  const report: RefreshReport = { refreshed: [], skipped: [] };
  try {
    const registry = readRegistry(options.stateDir);
    const entry = registry[options.pkgName];
    if (entry === undefined) return report;

    const versionChanged = entry.version !== options.version;
    entry.version = options.version;
    const { announced, seen } = refreshEntry(options, registry, entry, report);
    if (announced) {
      entry.unavailable = seen;
      writeRegistry(options.stateDir, registry);
    }
    if (versionChanged && report.refreshed.length === 0) writeRegistry(options.stateDir, registry);
    if (report.refreshed.length > 0) {
      note(options.quiet, `${options.pkgName}: refreshed ${report.refreshed.length} skill(s) (${options.version})`);
    }
  } catch {
    return report;
  }
  return report;
};

const pruneUnavailable = (entry: RegistryEntry, removed: readonly string[]): void => {
  if (entry.unavailable === undefined) return;
  for (const dest of removed) {
    const key = findPathKey(entry.unavailable, dest);
    if (key !== undefined) delete entry.unavailable[key];
  }
  if (Object.keys(entry.unavailable).length === 0) delete entry.unavailable;
};

const pruneRegistry = (options: { pkgName: string; stateDir: string }): { removed: string[] } => {
  const registry = readRegistry(options.stateDir);
  const entry = registry[options.pkgName];
  const removed: string[] = [];
  if (entry === undefined) return { removed };
  for (const [skill, copies] of Object.entries(entry.skills)) {
    const kept = copies.filter((copy) => {
      if (fs.existsSync(path.dirname(copy.path))) return true;
      removed.push(copy.path);
      return false;
    });
    if (kept.length > 0) entry.skills[skill] = kept;
    else delete entry.skills[skill];
  }
  pruneUnavailable(entry, removed);
  if (removed.length > 0) writeRegistry(options.stateDir, registry);
  return { removed };
};
