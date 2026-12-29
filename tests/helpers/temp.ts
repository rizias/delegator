import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDirs = new Set<string>();

export function trackTempDir(dir: string): string {
  tempDirs.add(dir);
  return dir;
}

export function canonicalTmpDir(): string {
  return fs.realpathSync.native(os.tmpdir());
}

export function makeTempDir(prefix: string, parent = canonicalTmpDir()): string {
  return trackTempDir(fs.realpathSync.native(fs.mkdtempSync(path.join(parent, prefix))));
}

export function copyTree(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else fs.copyFileSync(from, to);
  }
}

export function cleanupTempDirs(mode: 'suite' | 'exit' = 'suite'): void {
  const failures: unknown[] = [];
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      tempDirs.delete(dir);
    } catch (error) {
      failures.push(error);
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write('Failed to remove ' + dir + ': ' + message + '\n');
    }
  }
  if (mode === 'suite' && failures.length) {
    throw new AggregateError(failures, 'Failed to remove temporary test directories');
  }
}
