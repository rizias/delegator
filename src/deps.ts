import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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

export async function copyNodeModules(repo: string, worktree: string): Promise<{ copied: boolean; externalLinks: string[] }> {
  const repoRoot = path.resolve(repo);
  const src = path.resolve(repo, 'node_modules');
  const dest = path.resolve(worktree, 'node_modules');
  const sourceStat = await lstatIfExists(src);
  if (!sourceStat || await lstatIfExists(dest)) return { copied: false, externalLinks: [] };
  const sourceRoot = sourceStat.isSymbolicLink() ? fs.realpathSync(src) : src;
  const externalLinks: string[] = [];
  const links: Array<{ source: string; dest: string }> = [];

  const walk = async (source: string, destination: string): Promise<void> => {
    await fs.promises.mkdir(destination);
    for (const entry of await fs.promises.readdir(source, { withFileTypes: true })) {
      const from = path.join(source, entry.name);
      const to = path.join(destination, entry.name);
      const stat = await fs.promises.lstat(from);
      if (stat.isSymbolicLink()) links.push({ source: from, dest: to });
      else if (stat.isDirectory()) await walk(from, to);
      else if (stat.isFile()) await fs.promises.copyFile(from, to);
      else throw new Error('unsupported dependency entry: ' + from);
    }
  };

  await walk(sourceRoot, dest);
  for (const link of links) {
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
    try { directory = fs.statSync(link.source).isDirectory(); } catch {}
    if (process.platform === 'win32' && directory) {
      newTarget = path.resolve(path.dirname(link.source), newTarget);
    } else if (process.platform !== 'win32' && newTarget !== original && !path.isAbsolute(original)) {
      newTarget = path.relative(path.dirname(link.dest), newTarget) || '.';
    }
    await fs.promises.symlink(newTarget, link.dest, directory ? process.platform === 'win32' ? 'junction' : 'dir' : 'file');
  }
  await fs.promises.writeFile(path.resolve(worktree, '..', 'deps-copied'), '');
  return { copied: true, externalLinks };
}

export function depsPathspec(wt: string): string[] {
  if (!fs.existsSync(path.resolve(wt, '..', 'deps-copied'))) return [];
  const ignored = spawnSync('git', ['check-ignore', '-q', 'node_modules'], { cwd: wt, windowsHide: true }).status === 0;
  return ignored ? [] : [':(exclude)node_modules'];
}
