import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { depsPathspec } from './deps.js';
import { workspaceFilter } from './workspace-filter.js';
import { spawnChildSync } from './node-spawn.js';
import { defaultProcessPort, normalizeEnvPath } from './proc.js';
import { isFsErrorCode, type ProcessPort, type RepoClassification } from './ports.js';
import { configHome, ensureDir, pristineDir, workspaceDir, worktreeDir } from './paths.js';

const gitPathOptions = ['-c', 'core.quotepath=false'];

function runGit(args: string[], cwd: string): string {
  const command = args[0] === 'diff' || args[0] === 'status' ? [...gitPathOptions, ...args] : args;
  const result = spawnChildSync('git', command, {
    cwd,
    env: normalizeEnvPath(process.env),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.status !== 0) {
    const stderr = result.stderr ?? '';
    throw new Error(`git ${args[0]} failed: ${stderr}`);
  }
  return result.stdout ?? '';
}

const workspaceGitOptions = ['-c', 'core.autocrlf=false'];

function runGitNoIndex(args: string[], cwd: string): string {
  const result = spawnChildSync('git', [...workspaceGitOptions, ...gitPathOptions, ...args], {
    cwd,
    env: normalizeEnvPath(process.env),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.status !== 0 && result.status !== 1) {
    const stderr = result.stderr ?? '';
    throw new Error(`git ${args[0]} failed: ${stderr}`);
  }
  return result.stdout ?? '';
}

function classifyHead(probe: (args: string[]) => ReturnType<ProcessPort['spawnSync']>): RepoClassification {
  const head = probe(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (head.error) return 'error';
  if (head.status === 0) return 'git';
  if (head.status !== 1) return 'error';
  const branch = probe(['symbolic-ref', '-q', 'HEAD']);
  const ref = String(branch.stdout ?? '').trim();
  if (branch.error || branch.status !== 0 || !ref.startsWith('refs/heads/')) return 'error';
  const exists = probe(['show-ref', '--verify', '--quiet', ref]);
  return !exists.error && exists.status === 1 ? 'unborn' : 'error';
}

export function classifyRepo(
  cwd: string,
  proc: Pick<ProcessPort, 'spawnSync'> = defaultProcessPort,
): RepoClassification {
  const probe = (args: string[]) =>
    proc.spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      env: normalizeEnvPath({ ...process.env, LC_ALL: 'C' }),
    });
  try {
    const status = probe([
      'rev-parse',
      '--is-bare-repository',
      '--git-dir',
      '--git-common-dir',
      '--is-inside-work-tree',
    ]);
    if (status.error) throw status.error;
    if (status.status === 128 && /not a git repository/i.test(String(status.stderr))) return 'none';
    if (status.status !== 0) return 'error';
    const [bare, gitDir, commonDir, inside] = String(status.stdout ?? '')
      .trimEnd()
      .split(/\r?\n/);
    if (bare === 'true') return 'bare';
    if (bare !== 'false' || !gitDir || !commonDir || inside !== 'true') return 'error';
    if (path.relative(path.resolve(cwd, gitDir), path.resolve(cwd, commonDir))) return 'linked';
    return classifyHead(probe);
  } catch (error) {
    return isFsErrorCode(error, 'ENOENT') ? 'none' : 'error';
  }
}

export function assertGitRepo(cwd: string): void {
  try {
    runGit(['rev-parse', '--is-inside-work-tree'], cwd);
  } catch {
    throw new Error('delegator requires a git repository (run git init)');
  }
}

export function currentCommit(cwd: string): string {
  try {
    return runGit(['rev-parse', 'HEAD'], cwd).trim();
  } catch {
    throw new Error('repository has no commits yet; make an initial commit first');
  }
}

export function createWorktree(repo: string, runId: string): { dir: string; baseCommit: string } {
  const dir = worktreeDir(repo, runId);
  ensureDir(path.dirname(dir));
  const baseCommit = currentCommit(repo);
  runGit(['worktree', 'add', '--detach', dir, baseCommit], repo);
  return { dir, baseCommit };
}

function hasSymlinkInPath(root: string, target: string): boolean {
  let current = path.resolve(root);
  const rel = path.relative(current, path.resolve(target));
  for (const part of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function createDirtySnapshot(
  repo: string,
  runId: string,
  options: { includeUntracked?: boolean } = {},
): { dir: string; baseCommit: string } {
  const topLevel = path.resolve(runGit(['rev-parse', '--show-toplevel'], repo).trim());
  const tracked = runGit(['ls-files', '-z'], topLevel).split('\0');
  if (options.includeUntracked) {
    tracked.push(...runGit(['ls-files', '--others', '--exclude-standard', '-z'], topLevel).split('\0'));
  }

  const dir = worktreeDir(repo, runId);
  ensureDir(path.dirname(dir));
  fs.rmSync(dir, { recursive: true, force: true });
  ensureDir(dir);
  for (const file of new Set(tracked.filter(Boolean))) {
    const source = path.resolve(topLevel, ...file.split('/'));
    const rel = path.relative(topLevel, source);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || hasSymlinkInPath(topLevel, source)) continue;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(source);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const dest = path.join(dir, ...file.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(source, dest);
  }
  return { dir, baseCommit: 'dirty' };
}

function removeLink(p: string): void {
  if (process.platform === 'win32') {
    try {
      fs.rmdirSync(p);
      return;
    } catch {}
    try {
      fs.unlinkSync(p);
    } catch {}
  } else {
    try {
      fs.unlinkSync(p);
      return;
    } catch {}
    try {
      fs.rmdirSync(p);
    } catch {}
  }
}

function scrubReparsePoints(dir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) removeLink(full);
    else if (st.isDirectory()) scrubReparsePoints(full);
  }
}

export function diffHash(wt: string, baseCommit?: string): string {
  try {
    const pathspec = depsPathspec(wt);
    const status = runGit(['status', '--porcelain', '--', '.', ...pathspec], wt);
    const unstaged = runGit(['diff', '--', '.', ...pathspec], wt);
    const staged = runGit(['diff', '--cached', ...(baseCommit ? [baseCommit] : []), '--', '.', ...pathspec], wt);
    const h = createHash('sha1').update(status).update('\0').update(unstaged).update('\0').update(staged);
    const others = runGit(['ls-files', '--others', '--exclude-standard', '-z', '--', '.', ...pathspec], wt)
      .split('\0')
      .filter(Boolean);
    for (const f of others) {
      try {
        const st = fs.statSync(path.join(wt, f));
        h.update('\0')
          .update(f)
          .update(':')
          .update(String(st.size))
          .update(':')
          .update(String(Math.round(st.mtimeMs)));
      } catch {
        h.update('\0').update(f);
      }
    }
    return h.digest('hex');
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return `err:${msg}`;
  }
}

export function captureTree(wt: string): string {
  runGit(['add', '-A', '--', '.', ...depsPathspec(wt)], wt);
  return runGit(['write-tree'], wt).trim();
}

export function extractPatch(
  wt: string,
  base = 'HEAD',
): {
  patch: string;
  diffStat: string;
  filesTouched: string[];
} {
  const pathspec = depsPathspec(wt);
  runGit(['add', '-A', '--', '.', ...pathspec], wt);
  const patch = runGit(['diff', '--cached', '--binary', base, '--', '.', ...pathspec], wt);
  const rawStat = runGit(['diff', '--cached', '--stat', base, '--', '.', ...pathspec], wt);
  const statLines = rawStat.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const diffStat = statLines.length > 0 ? statLines[statLines.length - 1]!.trim() : '';
  const nameOnly = runGit(['diff', '--cached', '--name-only', '-z', base, '--', '.', ...pathspec], wt);
  const filesTouched = nameOnly.split('\0').filter(Boolean);
  return { patch, diffStat, filesTouched };
}

export function patchDeletesBaseFile(patch: string): boolean {
  let inHeader = false;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) inHeader = true;
    else if (line.startsWith('@@ ') || line === 'GIT binary patch') inHeader = false;
    else if (inHeader && line.startsWith('deleted file mode ')) return true;
    else if (inHeader && line.startsWith('+++ ') && decodeGitPath(line.slice(4).split('\t')[0]!) === '/dev/null') {
      return true;
    }
  }
  return false;
}

export function removeWorktree(repo: string, dir: string): void {
  const resolved = path.resolve(dir);
  const runtimeRoot = path.resolve(configHome(), 'projects');
  const rel = path.relative(runtimeRoot, resolved);
  const insideRuntime = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  if (!insideRuntime || path.basename(resolved) !== 'worktree') {
    throw new Error(`removeWorktree refused: '${dir}' is not a delegator worktree under '${runtimeRoot}'`);
  }
  scrubReparsePoints(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {}
  try {
    runGit(['worktree', 'prune'], repo);
  } catch {}
}

export function removeDirtySnapshot(dir: string): void {
  const resolved = path.resolve(dir);
  const runtimeRoot = path.resolve(configHome(), 'projects');
  const rel = path.relative(runtimeRoot, resolved);
  const insideRuntime = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  if (!insideRuntime || path.basename(resolved) !== 'worktree') {
    throw new Error(`removeDirtySnapshot refused: '${dir}' is not a delegator worktree`);
  }
  scrubReparsePoints(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export function removeReclaimingTrash(trashDir: string, repo?: string): boolean {
  const resolved = path.resolve(trashDir);
  const runtimeRoot = path.resolve(configHome(), 'projects');
  const rel = path.relative(runtimeRoot, resolved);
  const insideRuntime = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  if (!insideRuntime || !path.basename(resolved).startsWith('.reclaiming-')) {
    throw new Error(
      `removeReclaimingTrash refused: '${trashDir}' is not a delegator reclaiming directory under '${runtimeRoot}'`,
    );
  }
  scrubReparsePoints(resolved);
  try {
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {}
  if (repo && fs.existsSync(repo)) {
    pruneWorktreeAdmin(repo);
  }
  return !fs.existsSync(resolved);
}

export function pruneWorktreeAdmin(repo: string): void {
  try {
    runGit(['worktree', 'prune'], repo);
  } catch {}
}

const gitEscapes: Record<string, string> = {
  '"': '"',
  '\\': '\\',
  t: '\t',
  n: '\n',
  r: '\r',
  b: '\b',
  f: '\f',
  a: '\x07',
  v: '\v',
};
const gitCodes = new Map(Object.entries(gitEscapes).map(([code, char]) => [char, '\\' + code]));

function decodeGitPath(token: string): string {
  if (!token.startsWith('"') || !token.endsWith('"')) return normalizeDiffPath(token);
  return token.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\(["\\tnrbfav])/g, (escape: string, code?: string) => {
    if (code !== undefined) return gitEscapes[code]!;
    const bytes = escape
      .slice(1)
      .split('\\')
      .map((octal) => parseInt(octal, 8));
    return Buffer.from(bytes).toString('utf8');
  });
}

function quoteGitPath(file: string): string {
  const escaped = file.replace(/["\\\p{Cc}]/gu, (char) => {
    const code = char.charCodeAt(0);
    if (code > 127) return char;
    return gitCodes.get(char) ?? '\\' + code.toString(8).padStart(3, '0');
  });
  return '"' + escaped + '"';
}

function diffPaths(line: string): [string, string] | undefined {
  if (!line.startsWith('diff --git ')) return undefined;
  const sameFile = line.match(/^diff --git (a\/(?:[^/]+\/)?(.+)) (b\/(?:[^/]+\/)?\2)$/);
  if (sameFile) return [sameFile[1]!, sameFile[3]!];
  const pair = line.match(/^diff --git ("(?:\\.|[^"\\])*"|[^"]+?) ("?b[\\/].+|"?\/dev\/null"?)$/);
  if (pair) return [pair[1]!, pair[2]!];
}

function normalizeDiffPath(p: string): string {
  return p.replace(/\\/g, '/');
}

export function rewriteWorkspacePatchPaths(patch: string, pristine: string, workspace: string): string {
  const pristineName = normalizeDiffPath(path.basename(pristine));
  const workspaceName = normalizeDiffPath(path.basename(workspace));
  const pristineAbs = normalizeDiffPath(path.resolve(pristine));
  const workspaceAbs = normalizeDiffPath(path.resolve(workspace));
  const tokenPrefixes: Array<[string, string]> = [
    [`a/${pristineAbs}/`, 'a/'],
    [`a/${workspaceAbs}/`, 'a/'],
    [`b/${pristineAbs}/`, 'b/'],
    [`b/${workspaceAbs}/`, 'b/'],
    [`${pristineAbs}/`, ''],
    [`${workspaceAbs}/`, ''],
    [`a/${pristineName}/`, 'a/'],
    [`a/${workspaceName}/`, 'a/'],
    [`b/${pristineName}/`, 'b/'],
    [`b/${workspaceName}/`, 'b/'],
    [`${pristineName}/`, ''],
    [`${workspaceName}/`, ''],
  ];
  const rewriteToken = (token: string): string => {
    const file = decodeGitPath(token);
    const prefix = tokenPrefixes.find(([from]) => file.startsWith(from));
    const rewritten = prefix ? prefix[1] + file.slice(prefix[0].length) : file;
    return token.startsWith('"') ? quoteGitPath(rewritten) : rewritten;
  };
  let inHunk = false;
  return patch
    .split('\n')
    .map((line) => {
      const diff = diffPaths(line);
      if (diff) {
        inHunk = false;
        return `diff --git ${rewriteToken(diff[0])} ${rewriteToken(diff[1])}`;
      }
      if (line.startsWith('@@ ')) {
        inHunk = true;
        return line;
      }
      if (inHunk) return line;
      const header = line.match(/^(---|\+\+\+|(?:rename|copy) (?:from|to)) ([^\t]+)(\t.*)?$/);
      if (header) return `${header[1]} ${rewriteToken(header[2]!)}${header[3] ?? ''}`;
      const binary = line.match(/^Binary files ("(?:\\.|[^"\\])*"|[^"]+?) and (.+) differ$/);
      if (binary) return `Binary files ${rewriteToken(binary[1]!)} and ${rewriteToken(binary[2]!)} differ`;
      return line;
    })
    .join('\n');
}

export function filesTouchedFromPatch(patch: string): string[] {
  const files = new Set<string>();
  for (const line of patch.split(/\r?\n/)) {
    const paths = diffPaths(line);
    if (!paths) continue;
    const destination = decodeGitPath(paths[1]);
    const file = destination === '/dev/null' ? decodeGitPath(paths[0]) : destination;
    if (file !== '/dev/null') files.add(file.replace(/^[ab]\//, ''));
  }
  return [...files];
}

export function createWorkspace(
  srcDir: string,
  runId: string,
  sensitivePaths?: string[],
): { dir: string; baseCommit: string } {
  const workspace = workspaceDir(srcDir, runId);
  const pristine = pristineDir(srcDir, runId);
  ensureDir(path.dirname(workspace));
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(pristine, { recursive: true, force: true });
  const filter = workspaceFilter(srcDir, sensitivePaths);
  fs.cpSync(srcDir, workspace, { recursive: true, filter });
  fs.cpSync(srcDir, pristine, { recursive: true, filter });
  return { dir: workspace, baseCommit: 'no-git' };
}

export function extractWorkspacePatch(
  pristine: string,
  workspace: string,
): {
  patch: string;
  diffStat: string;
  filesTouched: string[];
} {
  const cwd = path.dirname(pristine);
  const pristineArg = path.basename(pristine);
  const workspaceArg = path.basename(workspace);
  const patch = rewriteWorkspacePatchPaths(
    runGitNoIndex(['diff', '--no-index', '--binary', '--', pristineArg, workspaceArg], cwd),
    pristine,
    workspace,
  );
  const rawStat = runGitNoIndex(['diff', '--no-index', '--stat', '--', pristineArg, workspaceArg], cwd);
  const statLines = rawStat.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const diffStat = statLines.length > 0 ? statLines[statLines.length - 1]!.trim() : '';
  return { patch, diffStat, filesTouched: filesTouchedFromPatch(patch) };
}

export function workspaceDiffHash(pristine: string, workspace: string): string {
  try {
    const cwd = path.dirname(pristine);
    const pristineArg = path.basename(pristine);
    const workspaceArg = path.basename(workspace);
    const diff = runGitNoIndex(['diff', '--no-index', '--', pristineArg, workspaceArg], cwd);
    return createHash('sha1').update(diff).digest('hex');
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return `err:${msg}`;
  }
}

export function removeWorkspace(pristine: string, workspace?: string): void {
  if (workspace !== undefined) fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.rmSync(pristine, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export function applyPatch(repo: string, patchFile: string): void {
  runGit(['apply', patchFile], repo);
}

export function applyWorkspacePatch(dir: string, patchFile: string): void {
  runGit([...workspaceGitOptions, 'apply', patchFile], dir);
}

export function reverseApplyPatch(repo: string, patchFile: string): void {
  runGit(['apply', '--reverse', patchFile], repo);
}

export function reverseApplyWorkspacePatch(dir: string, patchFile: string): void {
  runGit([...workspaceGitOptions, 'apply', '--reverse', patchFile], dir);
}

export function countDiffLines(diffStat: string): number {
  const insertMatch = diffStat.match(/(\d+)\s+insertion/);
  const deleteMatch = diffStat.match(/(\d+)\s+deletion/);
  const ins = insertMatch !== null ? parseInt(insertMatch[1]!, 10) : 0;
  const del = deleteMatch !== null ? parseInt(deleteMatch[1]!, 10) : 0;
  if (insertMatch === null && deleteMatch === null) return 0;
  return ins + del;
}
