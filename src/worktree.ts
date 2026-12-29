import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { depsPathspec } from './deps.js';
import { configHome, ensureDir, pristineDir, workspaceDir, worktreeDir } from './paths.js';

function runGit(args: string[], cwd: string): string {
  const result = spawnSync('git', args, {
    cwd,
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

function runGitNoIndex(args: string[], cwd: string): string {
  const result = spawnSync('git', args, {
    cwd,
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

// In-process Git admin calls are synchronous; cross-process coordination relies on Git's own worktree locks.

export function assertGitRepo(cwd: string): void {
  try {
    runGit(['rev-parse', '--is-inside-work-tree'], cwd);
  } catch {
    throw new Error(
      'delegator requires a git repository (run git init)',
    );
  }
}

export function currentCommit(cwd: string): string {
  try {
    return runGit(['rev-parse', 'HEAD'], cwd).trim();
  } catch (e) {
    throw new Error(
      'repository has no commits yet; make an initial commit first',
    );
  }
}

export function createWorktree(
  repo: string,
  runId: string,
): { dir: string; baseCommit: string } {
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
    try { stat = fs.lstatSync(source); } catch { continue; }
    if (!stat.isFile()) continue;
    const dest = path.join(dir, ...file.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(source, dest);
  }
  return { dir, baseCommit: 'dirty' };
}

function removeLink(p: string): void {
  if (process.platform === 'win32') {
    try { fs.rmdirSync(p); return; } catch {  }
    try { fs.unlinkSync(p); } catch {  }
  } else {
    try { fs.unlinkSync(p); return; } catch {  }
    try { fs.rmdirSync(p); } catch {  }
  }
}

// Following a reparse point during teardown could delete real project files outside the worktree.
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

export function diffHash(wt: string): string {
  try {
    const pathspec = depsPathspec(wt);
    const status = runGit(['status', '--porcelain', '--', '.', ...pathspec], wt);
    const unstaged = runGit(['diff', '--', '.', ...pathspec], wt);
    const staged = runGit(['diff', '--cached', '--', '.', ...pathspec], wt);
    const h = createHash('sha1')
      .update(status).update('\0')
      .update(unstaged).update('\0')
      .update(staged);
    // Untracked names alone do not change with file contents, which would cause false idle detection.
    const others = runGit(['ls-files', '--others', '--exclude-standard', '-z', '--', '.', ...pathspec], wt).split('\0').filter(Boolean);
    for (const f of others) {
      try {
        const st = fs.statSync(path.join(wt, f));
        h.update('\0').update(f).update(':').update(String(st.size)).update(':').update(String(Math.round(st.mtimeMs)));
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

export function extractPatch(wt: string, base = 'HEAD'): {
  patch: string;
  diffStat: string;
  filesTouched: string[];
} {
  const pathspec = depsPathspec(wt);
  runGit(['add', '-A', '--', '.', ...pathspec], wt);
  const patch = runGit(['diff', '--cached', '--binary', base, '--', '.', ...pathspec], wt);
  const rawStat = runGit(['diff', '--cached', '--stat', base, '--', '.', ...pathspec], wt);
  const statLines = rawStat
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  const diffStat = statLines.length > 0
    ? statLines[statLines.length - 1]!.trim()
    : '';
  const nameOnly = runGit(['diff', '--cached', '--name-only', base, '--', '.', ...pathspec], wt);
  const filesTouched = nameOnly
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  return { patch, diffStat, filesTouched };
}

export function removeWorktree(repo: string, dir: string): void {
  // Reject unexpected paths before recursive removal can reach outside the run store.
  const resolved = path.resolve(dir);
  const runtimeRoot = path.resolve(configHome(), 'projects');
  const rel = path.relative(runtimeRoot, resolved);
  const insideRuntime = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  if (!insideRuntime || path.basename(resolved) !== 'worktree') {
    throw new Error(
      `removeWorktree refused: '${dir}' is not a delegator worktree under '${runtimeRoot}'`,
    );
  }
  // Git for Windows may follow junctions during removal, so detach reparse points first.
  scrubReparsePoints(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // A transient filesystem lock must leave recovery possible after the patch has already been applied.
  }
  try {
    runGit(['worktree', 'prune'], repo);
  } catch {
  }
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
  } catch {
    // Transient filesystem lock; caller checks existence and retries on a later pass.
  }
  if (repo && fs.existsSync(repo)) {
    pruneWorktreeAdmin(repo);
  }
  return !fs.existsSync(resolved);
}

export function pruneWorktreeAdmin(repo: string): void {
  try {
    runGit(['worktree', 'prune'], repo);
  } catch {
  }
}

function shouldCopyEntry(src: string, root: string): boolean {
  if (path.resolve(src) === root) return true;
  const name = path.basename(src);
  return name !== '.git' && name !== 'node_modules' && name !== '.delegator';
}

function copyWorkspaceTree(src: string, dest: string): void {
  const root = path.resolve(src);
  fs.cpSync(src, dest, {
    recursive: true,
    filter: (entry) => shouldCopyEntry(entry, root),
  });
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeDiffPath(p: string): string {
  return p.replace(/\\/g, '/');
}

function rewriteWorkspacePatchPaths(patch: string, pristine: string, workspace: string): string {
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
    const normalized = normalizeDiffPath(token);
    for (const [from, to] of tokenPrefixes) {
      if (normalized.startsWith(from)) return to + normalized.slice(from.length);
    }
    return normalized;
  };
  const rewriteBinaryLine = (line: string): string => {
    let rewritten = normalizeDiffPath(line);
    for (const [from, to] of tokenPrefixes) {
      rewritten = rewritten.replace(new RegExp(escapeRegex(from), 'g'), to);
    }
    return rewritten;
  };
  // Hunk bodies are file contents, so path normalization must not alter their backslashes or header-like text.
  let inHunk = false;
  return patch
    .split('\n')
    .map((line) => {
      const diff = line.match(/^diff --git (.+) (.+)$/);
      if (diff) {
        inHunk = false;
        return `diff --git ${rewriteToken(diff[1]!)} ${rewriteToken(diff[2]!)}`;
      }
      if (line.startsWith('@@ ')) { inHunk = true; return line; }
      if (inHunk) return line;
      const fileHeader = line.match(/^(---|\+\+\+) (.+)$/);
      if (fileHeader) return `${fileHeader[1]!} ${rewriteToken(fileHeader[2]!)}`;
      const moveHeader = line.match(/^((?:rename|copy) (?:from|to)) (.+)$/);
      if (moveHeader) return `${moveHeader[1]!} ${rewriteToken(moveHeader[2]!)}`;
      if (line.startsWith('Binary files ')) return rewriteBinaryLine(line);
      return line;
    })
    .join('\n');
}

function filesTouchedFromPatch(patch: string): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const line of patch.split(/\r?\n/)) {
    const m = line.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (!m) continue;
    const file = m[2] !== '/dev/null' ? m[2] : m[1];
    if (file === undefined || file === '/dev/null' || seen.has(file)) continue;
    seen.add(file);
    files.push(file);
  }
  return files;
}

export function createWorkspace(
  srcDir: string,
  runId: string,
): { dir: string; baseCommit: string } {
  const workspace = workspaceDir(srcDir, runId);
  const pristine = pristineDir(srcDir, runId);
  ensureDir(path.dirname(workspace));
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(pristine, { recursive: true, force: true });
  copyWorkspaceTree(srcDir, workspace);
  copyWorkspaceTree(srcDir, pristine);
  return { dir: workspace, baseCommit: 'no-git' };
}

export function extractWorkspacePatch(pristine: string, workspace: string): {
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
  const statLines = rawStat
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  const diffStat = statLines.length > 0
    ? statLines[statLines.length - 1]!.trim()
    : '';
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

// Windows may retain file handles briefly after worker exit; retry those transient removal failures.
export function removeWorkspace(pristine: string, workspace: string): void {
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.rmSync(pristine, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export function applyPatch(repo: string, patchFile: string): void {
  runGit(['apply', patchFile], repo);
}

export function applyWorkspacePatch(dir: string, patchFile: string): void {
  runGit(['apply', patchFile], dir);
}

export function reverseApplyPatch(repo: string, patchFile: string): void {
  // Exact reverse application prevents partially undoing work after the user's tree has changed.
  runGit(['apply', '--reverse', patchFile], repo);
}

export function reverseApplyWorkspacePatch(dir: string, patchFile: string): void {
  runGit(['apply', '--reverse', patchFile], dir);
}

export function countDiffLines(diffStat: string): number {
  const insertMatch = diffStat.match(/(\d+)\s+insertion/);
  const deleteMatch = diffStat.match(/(\d+)\s+deletion/);
  const ins = insertMatch !== null ? parseInt(insertMatch[1]!, 10) : 0;
  const del = deleteMatch !== null ? parseInt(deleteMatch[1]!, 10) : 0;
  if (insertMatch === null && deleteMatch === null) return 0;
  return ins + del;
}
