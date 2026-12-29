import fs from 'node:fs';
import path from 'node:path';
import type { spawnSync as spawnFixture } from 'node:child_process';
import { isFsErrorCode } from '../../src/ports.ts';
import { makeTempDir } from './temp.ts';

export const repoRoot = fs.realpathSync.native(path.resolve('.'));

interface OxlintDiagnostic {
  code: string;
  filename: string;
  labels: Array<{ span: { line: number } }>;
}

let invocations = 0;

export function lintFixtures(spawnSync: typeof spawnFixture, fixtures: readonly { file: string; code: string }[]) {
  const dir = makeTempDir('dlg-oxlint-fixtures-');
  for (const { file, code } of fixtures) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, code, 'utf8');
  }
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
  function runOxlint() {
    invocations++;
    return spawnSync(
      process.execPath,
      [oxlintBin, '-c', '.oxlintrc.json', '--deny-warnings', '--format', 'json', 'src', 'tests'],
      {
        cwd: dir,
        encoding: 'utf8',
        windowsHide: true,
      },
    );
  }
  const result = runOxlint();
  if (result.error) throw result.error;
  if (!result.stdout.trim()) throw new Error(result.stderr || 'oxlint produced no JSON');
  const { diagnostics } = JSON.parse(result.stdout) as { diagnostics: OxlintDiagnostic[] };
  const findings = diagnostics.map(({ filename, code, labels }) => ({
    file: path.relative(dir, path.resolve(dir, filename)).replaceAll('\\', '/'),
    code,
    line: labels[0]?.span.line,
  }));
  return { invocations, status: result.status, findings };
}

export function canCreateFileSymlink(): boolean {
  const dir = makeTempDir('dlg-symlink-probe-');
  const target = path.join(dir, 'target.txt');
  const link = path.join(dir, 'link.txt');
  fs.writeFileSync(target, 'x', 'utf8');
  try {
    fs.symlinkSync(target, link, 'file');
    return true;
  } catch (error) {
    if (!isFsErrorCode(error, 'EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP')) throw error;
    return false;
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}
