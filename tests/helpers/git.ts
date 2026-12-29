import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { copyTree, makeTempDir } from './temp.ts';

export { makeTempDir } from './temp.ts';

let templateDir: string | undefined;

export function gitExec(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
}

export function makeTempGitRepo(prefix: string, seedFiles: Record<string, string> = { 'seed.txt': 'seed\n' }): string {
  const dir = makeTempDir(prefix);
  gitExec(dir, 'init', '-q');
  fs.appendFileSync(
    path.join(dir, '.git', 'config'),
    '\n[user]\n\temail = test@example.com\n\tname = test\n[commit]\n\tgpgsign = false\n',
  );
  for (const [name, content] of Object.entries(seedFiles)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  gitExec(dir, 'add', '-A');
  gitExec(dir, 'commit', '-q', '-m', 'seed');
  return dir;
}

export function cloneTemplateGitRepo(prefix = 'dlg-repo-'): string {
  if (!templateDir || !fs.existsSync(templateDir)) templateDir = makeTempGitRepo('dlg-template-');
  const dir = makeTempDir(prefix);
  copyTree(templateDir, dir);
  return dir;
}
