import { fileURLToPath } from 'node:url';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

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
  console.error(`skill-version: ${reason}`);
  process.exit(1);
}

function hasSkillDoc(dir) {
  try {
    return statSync(path.join(dir, 'SKILL.md')).isFile();
  } catch {
    return false;
  }
}

function discoverSkillFile() {
  let entries;
  try {
    entries = readdirSync('skills', { withFileTypes: true });
  } catch {
    fail('skills directory not found');
  }
  const names = entries
    .filter((entry) => entry.isDirectory() && hasSkillDoc(path.join('skills', entry.name)))
    .map((entry) => entry.name);
  if (names.length !== 1) {
    const suffix = names.length > 0 ? ` (${names.join(', ')})` : '';
    fail(`expected exactly one skill in skills/, found ${names.length}${suffix}`);
  }
  return path.join('skills', names[0], 'SKILL.md');
}

export function stampSkillVersion(text, skill, version) {
  const line = new RegExp(`^${skill.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-skill-version: .*$`, 'm');
  if (!line.test(text)) throw new Error(`line ${skill}-skill-version not found`);
  return text.replace(line, () => `${skill}-skill-version: ${version}`);
}

export function stampSkillFile(file, version) {
  const skill = path.basename(path.dirname(path.resolve(file)));
  const text = readFileSync(file, 'utf8');
  writeFileSync(file, stampSkillVersion(text, skill, version), 'utf8');
}

function main() {
  const version = resolveVersion();
  if (!version) {
    fail('version is not defined');
  }

  const file = process.env.SKILL_FILE ?? discoverSkillFile();
  try {
    stampSkillFile(file, version);
  } catch (error) {
    fail(error.code === 'ENOENT' ? `file ${file} not found` : `${error.message} in ${file}`);
  }
  console.error(`skill-version: wrote ${version} to ${file}`);

  if (!process.env.SKILL_FILE) {
    try {
      execFileSync('git', ['add', file], { stdio: 'pipe' });
    } catch (error) {
      console.error(`skill-version: git add ${file} failed (${error.message})`);
    }
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
