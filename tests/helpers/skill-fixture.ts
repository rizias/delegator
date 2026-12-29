import path from 'node:path';
import { vi } from 'vitest';
import type { FsPort } from '../../src/ports.ts';
import { bundledSkillPath, templatesDir } from '../../src/skills/setup.ts';
import { readRegistry, toSlash, type AgentKind } from '../../src/skills/updaterState.ts';
import { integration, memoryRunFs } from './integration.ts';
import { captureCli } from './in-memory-ports.ts';
import { createFsError } from './ports.ts';

function skillFileSystem(): FsPort {
  const base = memoryRunFs();
  const key = (file: unknown) => path.normalize(String(file));
  function mkdir(dir: string) {
    const parent = path.dirname(dir);
    if (parent !== dir && !base.existsSync(parent)) mkdir(parent);
    base.mkdirSync(dir, { recursive: true });
  }
  return {
    ...base,
    mkdirSync: ((dir: string) => mkdir(key(dir))) as FsPort['mkdirSync'],
    chmodSync() {},
    existsSync: (file) => base.existsSync(key(file)),
    readdirSync: ((dir: string, opts: { withFileTypes: true }) =>
      base.readdirSync(key(dir), opts)) as FsPort['readdirSync'],
    statSync: ((file: string) => base.statSync(key(file))) as FsPort['statSync'],
    lstatSync: ((file: string) =>
      base.existsSync(key(file)) ? base.lstatSync(key(file)) : undefined) as FsPort['lstatSync'],
    readFileSync: ((file: string) => base.readFileSync(key(file), 'utf8')) as FsPort['readFileSync'],
    writeFileSync(file, data) {
      mkdir(path.dirname(key(file)));
      base.writeFileSync(key(file), data);
    },
    copyFileSync(from, to) {
      base.writeFileSync(key(to), base.readFileSync(key(from), 'utf8'));
    },
    renameSync: (from, to) => base.renameSync(key(from), key(to)),
    rmSync: (file) => base.rmSync(key(file)),
    unlinkSync: (file) => base.unlinkSync(key(file)),
    rmdirSync(dir) {
      if (base.readdirSync(key(dir)).length) throw createFsError('ENOTEMPTY', String(dir));
      base.rmSync(key(dir));
    },
  };
}

export const currentSkill = '---\ndelegator-skill-version: "2"\n---\nnew';
export const legacySkill = '---\nmetadata:\n  delegator-skill-version: "1"\n---\nold';

export function skillFixture() {
  const fs = skillFileSystem();
  const homeDir = path.resolve('virtual-home');
  const stateDir = path.join(homeDir, '.delegator');
  const pkgName = '@rizias/delegator';
  const version = '2.0.0';
  const templates = templatesDir();
  const { ports: base, cwd, clock } = integration({ home: stateDir, fs });
  const stdout = vi.fn<(chunk: string) => void>();
  const warn = vi.fn<(message: string) => void>();
  const notify = vi.fn<typeof base.notifier.notify>();
  const ports = { ...base, fs, homeDir, clock, stdout, warn, notifier: { notify } };
  const options = { pkgName, version, skill: 'delegator', stateDir, templates, ports };
  fs.writeFileSync(path.join(templates, '..', 'package.json'), JSON.stringify({ name: pkgName, version }));
  fs.writeFileSync(bundledSkillPath(), currentSkill);
  const target = (kind: AgentKind, root = homeDir) => toSlash(path.join(root, '.' + kind, 'skills', 'delegator'));
  const registry = () => readRegistry(stateDir, ports)[pkgName];
  const doc = (dir: string) => path.join(dir, 'SKILL.md');
  const read = (file: string) => fs.readFileSync(file, 'utf8');
  const run = (args: string[], isTTY = true, ci = false) =>
    captureCli(args, { ports, cwd, isTTY, env: { HOME: homeDir, CI: ci ? '1' : undefined } });
  return { fs, cwd, warn, stdout, notify, options, ports, target, doc, read, registry, run };
}
