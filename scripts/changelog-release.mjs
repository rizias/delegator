import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const releaseHeading = /^## \[(?:Не выпущено|Unreleased)\]$/m;

function resolveVersion() {
  if (process.env.npm_package_version) {
    return process.env.npm_package_version;
  }
  try {
    return JSON.parse(readFileSync('package.json', 'utf8')).version;
  } catch {
    return undefined;
  }
}

function fail(reason) {
  console.error(`changelog-release: ${reason}`);
  process.exit(1);
}

export function promoteChangelog(text, version, date) {
  if (!releaseHeading.test(text)) throw new Error('heading "## [Не выпущено]" or "## [Unreleased]" not found');
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  return text.replace(releaseHeading, (heading) => [heading, '', `## [${version}] — ${date}`].join(newline));
}

export function promoteChangelogFile(file, version, date) {
  const text = readFileSync(file, 'utf8');
  writeFileSync(file, promoteChangelog(text, version, date), 'utf8');
}

function main() {
  const version = resolveVersion();
  if (!version) {
    fail('version is not defined');
  }

  const file = process.env.CHANGELOG_FILE ?? 'CHANGELOG.md';
  const date = new Date().toISOString().slice(0, 10);

  try {
    promoteChangelogFile(file, version, date);
  } catch (error) {
    fail(error.code === 'ENOENT' ? `file ${file} not found` : `${error.message} in ${file}`);
  }
  console.error(`changelog-release: promoted section to [${version}] — ${date}`);

  if (!process.env.CHANGELOG_FILE) {
    try {
      execFileSync('git', ['add', file], { stdio: 'pipe' });
    } catch (error) {
      console.error(`changelog-release: git add ${file} failed (${error.message})`);
    }
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
