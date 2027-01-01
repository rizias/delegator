import fs from 'node:fs';
import path from 'node:path';
import { spawnChildSync } from './node-spawn.js';
import { normalizeEnvPath } from './proc.js';
import type { DepsProvisionResult, FsPort } from './ports.js';
import type { DepsMode } from './types.js';

export type { DepsProvisionResult };

type CopyOptions = { concurrency?: number; copyFile?: FsPort['copyFile'] };

const DEFAULT_COPY_CONCURRENCY = 16;

async function lstatIfExists(file: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.lstat(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

function contains(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function copyFilesBounded(
  files: ReadonlyArray<{ from: string; to: string }>,
  concurrency: number,
  copyFile: FsPort['copyFile'] = fs.promises.copyFile,
): Promise<void> {
  if (files.length === 0) return;
  const limit = Math.max(1, Math.min(64, Math.floor(concurrency)));
  let nextIndex = 0;
  let firstError: unknown;
  const worker = async (): Promise<void> => {
    while (firstError === undefined) {
      const idx = nextIndex++;
      if (idx >= files.length) return;
      const item = files[idx]!;
      try {
        await copyFile(item.from, item.to, fs.constants.COPYFILE_FICLONE);
      } catch (err) {
        if (firstError === undefined) firstError = err;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, files.length) }, () => worker()));
  if (firstError !== undefined) throw firstError;
}

async function collectDependencyEntries(
  source: string,
  destination: string,
  files: Array<{ from: string; to: string }>,
  links: Array<{ source: string; dest: string }>,
): Promise<void> {
  await fs.promises.mkdir(destination);
  for (const entry of await fs.promises.readdir(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    const stat = await fs.promises.lstat(from);
    if (stat.isSymbolicLink()) links.push({ source: from, dest: to });
    else if (stat.isDirectory()) await collectDependencyEntries(from, to, files, links);
    else if (stat.isFile()) files.push({ from, to });
    else throw new Error('unsupported dependency entry: ' + from);
  }
}

function resolveCopiedSymlinkTarget(
  link: { source: string; dest: string },
  sourceRoot: string,
  repoRoot: string,
  worktree: string,
  dest: string,
  externalLinks: string[],
): { newTarget: string; directory: boolean } {
  const original = fs.readlinkSync(link.source);
  let target = path.resolve(path.dirname(link.source), original);
  if (process.platform === 'win32' && target.startsWith('\\\\?\\')) target = target.slice(4);
  let newTarget: string;
  if (contains(sourceRoot, target)) newTarget = path.join(dest, path.relative(sourceRoot, target));
  else if (contains(repoRoot, target)) newTarget = path.resolve(worktree, path.relative(repoRoot, target));
  else {
    newTarget = original;
    externalLinks.push(path.relative(dest, link.dest) + ' -> ' + target);
  }
  let directory = false;
  try {
    directory = fs.statSync(link.source).isDirectory();
  } catch {}
  if (process.platform === 'win32' && directory) {
    newTarget = path.resolve(path.dirname(link.source), newTarget);
  } else if (process.platform !== 'win32' && newTarget !== original && !path.isAbsolute(original)) {
    newTarget = path.relative(path.dirname(link.dest), newTarget) || '.';
  }
  return { newTarget, directory };
}

async function copyNodeModulesInternal(
  repo: string,
  worktree: string,
  options?: CopyOptions,
): Promise<{ copied: boolean; externalLinks: string[]; fileCount: number }> {
  const repoRoot = path.resolve(repo);
  const src = path.resolve(repo, 'node_modules');
  const dest = path.resolve(worktree, 'node_modules');
  const sourceStat = await lstatIfExists(src);
  if (!sourceStat || (await lstatIfExists(dest))) return { copied: false, externalLinks: [], fileCount: 0 };
  const sourceRoot = sourceStat.isSymbolicLink() ? fs.realpathSync(src) : src;
  const externalLinks: string[] = [];
  const files: Array<{ from: string; to: string }> = [];
  const links: Array<{ source: string; dest: string }> = [];
  await collectDependencyEntries(sourceRoot, dest, files, links);
  await copyFilesBounded(files, options?.concurrency ?? DEFAULT_COPY_CONCURRENCY, options?.copyFile);
  for (const link of links) {
    const { newTarget, directory } = resolveCopiedSymlinkTarget(
      link,
      sourceRoot,
      repoRoot,
      worktree,
      dest,
      externalLinks,
    );
    const kind = directory ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file';
    await fs.promises.symlink(newTarget, link.dest, kind);
  }
  await fs.promises.writeFile(path.resolve(worktree, '..', 'deps-copied'), '');
  return { copied: true, externalLinks, fileCount: files.length };
}

export async function copyNodeModules(
  repo: string,
  worktree: string,
  options?: CopyOptions,
): Promise<{ copied: boolean; externalLinks: string[] }> {
  const res = await copyNodeModulesInternal(repo, worktree, options);
  return { copied: res.copied, externalLinks: res.externalLinks };
}

export async function provisionNodeModules(opts: {
  readonly repo: string;
  readonly worktree: string;
  readonly mode: DepsMode;
  readonly copyConcurrency: number;
  readonly baseDir?: string;
  readonly copyFile?: FsPort['copyFile'];
}): Promise<DepsProvisionResult> {
  switch (opts.mode) {
    case 'none':
      return { kind: 'skipped' };
    case 'copy': {
      const base = opts.baseDir ?? process.cwd();
      const res = await copyNodeModulesInternal(path.resolve(base, opts.repo), path.resolve(base, opts.worktree), {
        concurrency: opts.copyConcurrency,
        copyFile: opts.copyFile,
      });
      if (!res.copied) return { kind: 'absent' };
      return { kind: 'copied', fileCount: res.fileCount, externalLinks: res.externalLinks };
    }
    default: {
      const _exhaustive: never = opts.mode;
      throw new Error(`unsupported deps mode: ${String(_exhaustive)}`);
    }
  }
}

export function depsPathspec(wt: string): string[] {
  if (!fs.existsSync(path.resolve(wt, '..', 'deps-copied'))) return [];
  const ignored =
    spawnChildSync('git', ['check-ignore', '-q', 'node_modules'], {
      cwd: wt,
      env: normalizeEnvPath(process.env),
      windowsHide: true,
    }).status === 0;
  return ignored ? [] : [':(exclude)node_modules'];
}
