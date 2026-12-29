import os from 'node:os';
import path from 'node:path';
import { isFsErrorCode } from '../ports.js';
import {
  defaultSkillPorts,
  type SkillFsPorts,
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
  withSkillsRegistryLock,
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

const planJobs = (
  templates: Templates,
  bases: string[],
  skills: string[],
  ports: SkillFsPorts,
): { jobs: Job[]; duplicates: Job[] } => {
  const jobs: Job[] = [];
  const duplicates: Job[] = [];
  for (const base of bases) {
    for (const skill of skills) {
      const kind = kindOfBase(base);
      if (resolveTemplate(templates, kind, skill, ports) === undefined) continue;
      const dest = toSlash(path.join(base, skill));
      const job = { skill, dest, kind };
      const taken = jobs.find((other) => samePath(other.dest, dest));
      if (taken === undefined) jobs.push(job);
      else if (taken.skill !== skill) duplicates.push(job);
    }
  }
  return { jobs, duplicates };
};

const recordedOrLegacy = (
  registry: Registry,
  pkgName: string,
  skill: string,
  dest: string,
  ports: SkillFsPorts,
): string[] => {
  const recorded = recordedFiles(registry, pkgName, skill, dest).filter(isSafeRelative);
  if (recorded.some((file) => file.toLowerCase() === 'skill.md')) return recorded;
  return stampOf(dest, skill, ports) !== undefined ? [...recorded, 'SKILL.md'] : recorded;
};

const installJob = async (
  options: InstallOptions,
  job: Job,
  report: InstallReport,
  ports: SkillFsPorts,
): Promise<void> => {
  const template = resolveTemplate(options.templates, job.kind, job.skill, ports);
  if (template === undefined) {
    report.skipped.push({ path: job.dest, reason: 'failed', message: `no template for ${job.skill}` });
    note(ports, false, `${options.pkgName}: no template for ${job.skill} — skipped ${job.dest}`);
    return;
  }
  try {
    const initialRegistry = readRegistry(options.stateDir, ports);
    const recorded = recordedOrLegacy(initialRegistry, options.pkgName, job.skill, job.dest, ports);
    const clash = collisions(job.dest, template, recorded, ports);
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
    withSkillsRegistryLock(
      `install-${job.skill}`,
      () => {
        const registry = readRegistry(options.stateDir, ports);
        const shipped = listFiles(template, '', ports);
        const claimed = [...new Set([...recorded, ...clash, ...shipped])];
        recordInstall(registry, options.pkgName, options.version, job.skill, job.dest, claimed);
        writeRegistry(options.stateDir, registry, ports);
        placeSkill(template, job.dest, claimed, ports);
        recordInstall(registry, options.pkgName, options.version, job.skill, job.dest, shipped);
        writeRegistry(options.stateDir, registry, ports);
      },
      ports,
    );
    report.installed.push(job.dest);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    report.skipped.push({ path: job.dest, reason: 'failed', message: msg });
    note(ports, false, `${options.pkgName}: could not install ${job.dest} (${msg})`);
  }
};

export const installSkills = async (options: InstallOptions): Promise<InstallReport> => {
  const ports = options.ports ?? defaultSkillPorts;
  const { removed: pruned } = pruneRegistry({ pkgName: options.pkgName, stateDir: options.stateDir }, ports);
  const projectDir = path.resolve(options.projectDir ?? process.cwd());
  const skills = scanSkills(options.templates, ports);
  const report: InstallReport = { skills, installed: [], skipped: [], pruned };
  if (skills.length === 0) return report;

  const chosen = await options.ask.chooseTargets({ skills, options: targetOptions(projectDir, ports.homeDir) });
  const bases = chosen.flatMap((choice) => basesFor(choice, projectDir, ports.homeDir));
  const { jobs, duplicates } = planJobs(options.templates, bases, skills, ports);
  if (jobs.length === 0) return report;

  const message = `install ${new Set(jobs.map((job) => job.skill)).size} skill(s) into ${jobs.length} path(s)`;
  const approved = await options.ask.confirm({ message, paths: jobs.map((job) => job.dest) });
  if (!approved) return report;

  for (const job of duplicates) {
    const dupMsg = `${options.pkgName}: skill ${job.skill} was skipped — its destination collides with another skill.`;
    report.skipped.push({ path: job.dest, reason: 'failed', message: dupMsg });
    note(ports, false, `${options.pkgName}: duplicate destination for skill ${job.skill} — skipped ${job.dest}`);
  }
  for (const job of jobs) {
    await installJob(options, job, report, ports);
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
  ports?: SkillFsPorts;
}

export const installSingleHarness = (
  options: SingleHarnessInstallOptions,
): { installed: true; path: string } | { installed: false; reason: SkipReason; path: string; message: string } => {
  const ports = options.ports ?? defaultSkillPorts;
  const base = path.join(options.homeDir ?? ports.homeDir ?? os.homedir(), ...SUFFIX_BY_KIND[options.kind].split('/'));
  const dest = path.join(base, options.skill);
  const template = resolveTemplate(options.templates, options.kind, options.skill, ports);
  if (template === undefined) {
    return { installed: false, reason: 'failed', path: dest, message: `no template for ${options.skill}` };
  }
  try {
    return withSkillsRegistryLock(
      `install-${options.kind}`,
      () => {
        const registry = readRegistry(options.stateDir, ports);
        const recorded = recordedOrLegacy(registry, options.pkgName, options.skill, dest, ports);
        const clash = collisions(dest, template, recorded, ports);
        if (clash.length > 0) {
          return {
            installed: false as const,
            reason: 'foreign-files' as const,
            path: dest,
            message: conflictMessage(options.pkgName, dest, clash),
          };
        }
        const shipped = listFiles(template, '', ports);
        const claimed = [...new Set([...recorded, ...clash, ...shipped])];
        recordInstall(registry, options.pkgName, options.version, options.skill, dest, claimed);
        writeRegistry(options.stateDir, registry, ports);
        placeSkill(template, dest, claimed, ports);
        recordInstall(registry, options.pkgName, options.version, options.skill, dest, shipped);
        writeRegistry(options.stateDir, registry, ports);
        return { installed: true as const, path: dest };
      },
      ports,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { installed: false, reason: 'failed', path: dest, message };
  }
};

export interface AdoptLegacyOptions {
  pkgName: string;
  version: string;
  skill: string;
  stateDir: string;
  homeDir?: string;
  ports?: SkillFsPorts;
}

export const adoptLegacySkills = (options: AdoptLegacyOptions): string[] => {
  const ports = options.ports ?? defaultSkillPorts;
  const home = options.homeDir ?? ports.homeDir ?? os.homedir();
  try {
    return withSkillsRegistryLock(
      'adopt-legacy',
      () => {
        const registry = readRegistry(options.stateDir, ports);
        const existingCopies = registry[options.pkgName]?.skills[options.skill] ?? [];
        const adopted: string[] = [];

        for (const suffix of KNOWN_SUFFIXES) {
          const dest = path.join(home, ...suffix.split('/'), options.skill);
          if (existingCopies.some((copy) => samePath(copy.path, toSlash(dest)))) continue;
          const skillFile = path.join(dest, 'SKILL.md');
          if (!ports.fs.existsSync(skillFile)) continue;
          try {
            const legacyStamp = readStamp(ports.fs.readFileSync(skillFile, 'utf8'), options.skill);
            if (legacyStamp === undefined) continue;
            recordInstall(registry, options.pkgName, legacyStamp, options.skill, dest, ['SKILL.md']);
            adopted.push(toSlash(dest));
          } catch (err) {
            if (!isFsErrorCode(err, 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM')) {
              const msg = err instanceof Error ? err.message : String(err);
              note(ports, false, `${options.pkgName}: skipped legacy copy ${skillFile} (${msg})`);
            }
            continue;
          }
        }
        if (adopted.length > 0) writeRegistry(options.stateDir, registry, ports);
        return adopted;
      },
      ports,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    note(ports, false, `${options.pkgName}: skipped legacy skill adoption (${message})`);
    return [];
  }
};

type RefreshOutcome = { kind: 'current' } | { kind: 'refreshed' } | { kind: 'skipped'; skipped: SkippedPath };

const refreshOne = (
  options: RefreshOptions,
  registry: Registry,
  skill: string,
  copy: InstalledCopy,
  ports: SkillFsPorts,
): RefreshOutcome => {
  const template = resolveTemplate(options.templates, kindOfBase(path.dirname(copy.path)), skill, ports);
  if (template === undefined) {
    return { kind: 'skipped', skipped: { path: copy.path, reason: 'failed', message: `no template for ${skill}` } };
  }
  if (!ports.fs.existsSync(path.dirname(copy.path))) {
    return { kind: 'skipped', skipped: { path: copy.path, reason: 'unavailable' } };
  }
  if (stampOf(copy.path, skill, ports) === stampOf(template, skill, ports)) return { kind: 'current' };
  const recorded = copy.files.filter(isSafeRelative);
  const clash = collisions(copy.path, template, recorded, ports);
  if (clash.length > 0) {
    note(
      ports,
      options.quiet,
      `${options.pkgName}: ${copy.path} update would overwrite user files (${clash.join(', ')}) — skipped`,
    );
    return {
      kind: 'skipped',
      skipped: {
        path: copy.path,
        reason: 'foreign-files',
        files: clash,
        message: conflictMessage(options.pkgName, copy.path, clash),
      },
    };
  }
  try {
    const shipped = listFiles(template, '', ports);
    copy.files = [...new Set([...recorded, ...shipped])].sort();
    writeRegistry(options.stateDir, registry, ports);
    placeSkill(template, copy.path, copy.files, ports);
    copy.files = shipped;
    writeRegistry(options.stateDir, registry, ports);
    return { kind: 'refreshed' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { kind: 'skipped', skipped: { path: copy.path, reason: 'failed', message } };
  }
};

const announceUnavailable = (
  options: RefreshOptions,
  dest: string,
  seen: Record<string, number>,
  ports: SkillFsPorts,
): boolean => {
  if (options.quiet === true) return false;
  const now = ports.clock.now();
  const key = findPathKey(seen, dest);
  if (now - (key === undefined ? 0 : (seen[key] ?? 0)) <= DAY_MS) return false;
  note(ports, false, `${options.pkgName}: path unavailable, skipped: ${dest}`);
  seen[key ?? dest] = now;
  return true;
};

const refreshEntry = (
  options: RefreshOptions,
  registry: Registry,
  entry: RegistryEntry,
  report: RefreshReport,
  ports: SkillFsPorts,
): { announced: boolean; seen: Record<string, number> } => {
  const seen = { ...entry.unavailable };
  let announced = false;
  for (const [skill, copies] of Object.entries(entry.skills)) {
    for (const copy of copies) {
      const outcome = refreshOne(options, registry, skill, copy, ports);
      switch (outcome.kind) {
        case 'current':
          break;
        case 'refreshed':
          report.refreshed.push(copy.path);
          break;
        case 'skipped': {
          const { skipped } = outcome;
          report.skipped.push(skipped);
          if (skipped.reason === 'failed')
            note(ports, options.quiet, `${options.pkgName}: could not refresh ${skipped.path}`);
          if (skipped.reason === 'unavailable') {
            announced = announceUnavailable(options, skipped.path, seen, ports) || announced;
          }
          break;
        }
        default: {
          const _exhaustive: never = outcome;
          throw new Error(`unexpected refresh outcome: ${String(_exhaustive)}`);
        }
      }
    }
  }
  return { announced, seen };
};

export const maybeRefreshSkills = (options: RefreshOptions): RefreshReport => {
  const ports = options.ports ?? defaultSkillPorts;
  const report: RefreshReport = { refreshed: [], skipped: [] };
  try {
    withSkillsRegistryLock(
      'refresh',
      () => {
        const registry = readRegistry(options.stateDir, ports);
        const entry = registry[options.pkgName];
        if (entry === undefined) return;

        const versionChanged = entry.version !== options.version;
        entry.version = options.version;
        const { announced, seen } = refreshEntry(options, registry, entry, report, ports);
        if (announced) {
          entry.unavailable = seen;
          writeRegistry(options.stateDir, registry, ports);
        }
        if (versionChanged && report.refreshed.length === 0) writeRegistry(options.stateDir, registry, ports);
        if (report.refreshed.length > 0) {
          note(
            ports,
            options.quiet,
            `${options.pkgName}: refreshed ${report.refreshed.length} skill(s) (${options.version})`,
          );
        }
      },
      ports,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    note(ports, options.quiet, `${options.pkgName}: skipped skill refresh (${msg})`);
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

const pruneRegistry = (options: { pkgName: string; stateDir: string }, ports: SkillFsPorts): { removed: string[] } => {
  const removed: string[] = [];
  try {
    withSkillsRegistryLock(
      'prune',
      () => {
        const registry = readRegistry(options.stateDir, ports);
        const entry = registry[options.pkgName];
        if (entry === undefined) return;
        for (const [skill, copies] of Object.entries(entry.skills)) {
          const kept = copies.filter((copy) => {
            if (ports.fs.existsSync(path.dirname(copy.path))) return true;
            removed.push(copy.path);
            return false;
          });
          if (kept.length > 0) entry.skills[skill] = kept;
          else delete entry.skills[skill];
        }
        pruneUnavailable(entry, removed);
        if (removed.length > 0) writeRegistry(options.stateDir, registry, ports);
      },
      ports,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    note(ports, false, `${options.pkgName}: skipped registry prune (${msg})`);
  }
  return { removed };
};
