import path from 'node:path';
import { defaultFs, type FsPort } from './ports.js';
function globToRegex(glob: string): RegExp {
  const esc = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '<<DSTARSLASH>>')
    .replace(/\*\*/g, '<<DSTAR>>')
    .replace(/\*/g, '[^/]*')
    .replace(/<<DSTARSLASH>>/g, '(?:.*/)?')
    .replace(/<<DSTAR>>/g, '.*');
  return new RegExp('^' + esc + '$', 'i');
}

export function sensitiveMatcher(patterns: string[]): (file: string) => boolean {
  const matchers = patterns.map(globToRegex);
  return (file) => {
    const normalized = file.replace(/\\/g, '/');
    return matchers.some((matcher) => matcher.test(normalized));
  };
}

interface IgnoreRule {
  readonly base: string;
  readonly pattern: string;
  readonly directoryOnly: boolean;
  readonly negated: boolean;
  readonly anchored: boolean;
}

function readRules(base: string, fs: FsPort): IgnoreRule[] {
  const file = path.join(base, '.gitignore');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [];
  const rules: IgnoreRule[] = [];
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.replace(/(?<!\\) +$/, '');
    if (!line || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    const body = line.slice(Number(negated)).replace(/\/$/, '');
    if (!body) continue;
    rules.push({
      base,
      pattern: body.replace(/^\//, '').replace(/^\\([!#])/, '$1'),
      directoryOnly: line.endsWith('/'),
      anchored: body.includes('/'),
      negated,
    });
  }
  return rules;
}

function isIgnored(file: string, rules: IgnoreRule[], fs: FsPort): boolean {
  const name = path.basename(file);
  for (const rule of rules) {
    const relative = rule.anchored ? path.relative(rule.base, file).split(path.sep).join('/') : name;
    if (!path.posix.matchesGlob(relative, rule.pattern)) continue;
    if (rule.directoryOnly && !fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) continue;
    return !rule.negated;
  }
  return false;
}

const excludedNames = new Set(['.git', '.delegator', 'node_modules']);

export function workspaceFilter(
  root: string,
  sensitivePaths?: string[],
  fs: FsPort = defaultFs,
): (entry: string) => boolean {
  const base = path.resolve(root);
  const sensitive = sensitiveMatcher(sensitivePaths ?? ['**/.env', '**/.env.*']);
  const cache = new Map<string, IgnoreRule[]>();
  function rulesFor(dir: string): IgnoreRule[] {
    const cached = cache.get(dir);
    if (cached) return cached;
    const inherited = dir === base ? [] : rulesFor(path.dirname(dir));
    const rules = [...readRules(dir, fs).reverse(), ...inherited];
    cache.set(dir, rules);
    return rules;
  }
  return (entry) => {
    const file = path.resolve(entry);
    const relative = path.relative(base, file);
    if (!relative) return true;
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return false;
    let parent = base;
    for (const part of relative.split(path.sep)) {
      const next = path.join(parent, part);
      if (excludedNames.has(part) || sensitive(path.relative(base, next)) || isIgnored(next, rulesFor(parent), fs))
        return false;
      parent = next;
    }
    return true;
  };
}
