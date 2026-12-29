import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tempDirs: string[] = [];

export function trackTempDir(dir: string): string {
  tempDirs.push(dir);
  return dir;
}

export function makeTempDir(prefix: string): string {
  return trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function cleanupTempDirs(): void {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {}
  }
}

export function gitExec(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
}

export function makeTempGitRepo(prefix: string, seedFiles: Record<string, string> = { 'seed.txt': 'seed\n' }): string {
  const dir = makeTempDir(prefix);
  gitExec(dir, 'init', '-q');
  gitExec(dir, 'config', 'user.email', 'test@example.com');
  gitExec(dir, 'config', 'user.name', 'test');
  gitExec(dir, 'config', 'commit.gpgsign', 'false');
  for (const [name, content] of Object.entries(seedFiles)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  gitExec(dir, 'add', '-A');
  gitExec(dir, 'commit', '-q', '-m', 'seed');
  return dir;
}
