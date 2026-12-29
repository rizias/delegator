import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeTempDir } from './git.ts';

export const repoRoot = path.resolve('.');

export interface OxlintDiagnostic {
  code: string;
  message: string;
}

export interface OxlintFixtureResult {
  status: number | null;
  diagnostics: OxlintDiagnostic[];
  stdout: string;
  stderr: string;
}

export function runOxlintFixture(filePath: string, code: string): OxlintFixtureResult {
  const dir = makeTempDir('dlg-oxlint-fixture-');
  const fullPath = path.join(dir, filePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, code, 'utf8');

  const rawCfg = JSON.parse(fs.readFileSync(path.join(repoRoot, '.oxlintrc.json'), 'utf8')) as {
    jsPlugins?: Array<{ name: string; specifier: string }>;
    [key: string]: unknown;
  };
  const cfg = {
    ...rawCfg,
    jsPlugins: (rawCfg.jsPlugins ?? []).map((plugin) => ({
      name: plugin.name,
      specifier:
        plugin.name === 'local'
          ? path.join(repoRoot, 'eslint.config.mjs')
          : path.join(repoRoot, 'node_modules', plugin.specifier),
    })),
  };
  const cfgPath = path.join(dir, '.oxlintrc.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

  const oxlintBin = path.join(repoRoot, 'node_modules', 'oxlint', 'bin', 'oxlint');
  const result = spawnSync(
    process.execPath,
    [oxlintBin, '-c', cfgPath, '--deny-warnings', '--format', 'json', filePath],
    { cwd: dir, encoding: 'utf8' },
  );
  const parsed = result.stdout.trim()
    ? (JSON.parse(result.stdout) as { diagnostics?: OxlintDiagnostic[] })
    : { diagnostics: [] };
  return {
    status: result.status,
    diagnostics: parsed.diagnostics ?? [],
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export function canCreateFileSymlink(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-symlink-probe-'));
  const target = path.join(dir, 'target.txt');
  const link = path.join(dir, 'link.txt');
  try {
    fs.writeFileSync(target, 'x', 'utf8');
    fs.symlinkSync(target, link, 'file');
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}
