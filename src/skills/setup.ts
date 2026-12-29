import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { configHome, tailOf } from '../paths.js';
import { adoptLegacySkills, installSingleHarness, installSkills, maybeRefreshSkills } from './updater.js';
import { note, type AgentKind, type Ask, type ChosenTarget, type InstallReport } from './updaterState.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL_NAME = 'delegator';
const UPDATE_CHECK_INTERVAL_MS = 1000 * 60 * 60 * 24;

export interface HostMapping {
  host: 'claude-code' | 'codex' | 'agent-skills';
  kind: AgentKind;
  installedMsg: string;
}

export const HOST_MAPPINGS: readonly HostMapping[] = [
  {
    host: 'claude-code',
    kind: 'claude',
    installedMsg: 'new Claude Code sessions now know when and how to use delegator (/delegator).',
  },
  {
    host: 'codex',
    kind: 'codex',
    installedMsg: 'new Codex sessions now know when and how to use delegator (/delegator).',
  },
  {
    host: 'agent-skills',
    kind: 'agents',
    installedMsg: 'any Agent Skills-compatible agent now discovers the delegator skill.',
  },
];

export const resolveHostMapping = (host: string): HostMapping | undefined => {
  const normalized = host === 'agents-skills' ? 'agent-skills' : host;
  return HOST_MAPPINGS.find((entry) => entry.host === normalized);
};

export function packageMeta(): { name: string; version: string } {
  const parsed = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as {
    name: string;
    version: string;
  };
  return parsed;
}

export function stateDir(): string {
  return configHome();
}

export function templatesDir(): string {
  return path.join(packageRoot, 'skills');
}

export function bundledSkillPath(): string {
  return path.join(templatesDir(), SKILL_NAME, 'SKILL.md');
}

interface Terminal {
  question(prompt: string): Promise<string>;
  close(): void;
}

function createTerminal(): Terminal {
  const reader = readline.createInterface({ input: process.stdin, output: process.stdout });
  const lines: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  reader.on('line', (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else lines.push(line);
  });
  reader.on('close', () => {
    while (waiters.length > 0) waiters.shift()?.('');
  });
  return {
    question(prompt: string): Promise<string> {
      process.stdout.write(prompt);
      const ready = lines.shift();
      if (ready !== undefined) return Promise.resolve(ready);
      return new Promise((resolve) => waiters.push(resolve));
    },
    close(): void {
      reader.close();
    },
  };
}

const VALID_HARNESSES = new Set<AgentKind>(['claude', 'codex', 'agents']);

function parseHarnesses(raw: string): AgentKind[] {
  const parts = raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  return parts.filter((part): part is AgentKind => VALID_HARNESSES.has(part as AgentKind));
}

function createAsk(terminal: Terminal): Ask {
  return {
    async chooseTargets({ skills, options }) {
      console.log(`Skills available: ${skills.join(', ')}`);
      options.forEach((option, index) => {
        console.log(`  ${index + 1}. ${option.label}`);
      });
      const picked = await terminal.question('Install scope (number, blank to skip): ');
      const option = options[Number(picked.trim()) - 1];
      if (option === undefined) return [];
      const chosen: ChosenTarget[] = [];
      if (option.id === 'custom') {
        const root = (await terminal.question('Target directory path: ')).trim();
        if (root !== '') chosen.push({ id: 'custom', root });
        return chosen;
      }
      const root =
        option.id === 'project' ? (await terminal.question('Project directory path (blank for current): ')).trim() : '';
      const rawAgents = await terminal.question('Harnesses (comma-separated: claude, codex, agents): ');
      const agents = parseHarnesses(rawAgents);
      if (agents.length === 0) return [];
      chosen.push(root ? { id: option.id, root, agents } : { id: option.id, agents });
      return chosen;
    },
    async confirm({ message, paths }) {
      for (const target of paths) console.log(`  ${target}`);
      const answer = await terminal.question(`${message} [y/N]: `);
      return ['y', 'yes'].includes(answer.trim().toLowerCase());
    },
  };
}

export async function runInteractiveSkillInstall(projectDir: string = process.cwd()): Promise<InstallReport> {
  const meta = packageMeta();
  const terminal = createTerminal();
  try {
    return await installSkills({
      pkgName: meta.name,
      version: meta.version,
      templates: templatesDir(),
      stateDir: stateDir(),
      ask: createAsk(terminal),
      projectDir,
    });
  } finally {
    terminal.close();
  }
}

export function installSkillForHost(host: string) {
  const mapping = resolveHostMapping(host);
  if (!mapping) return { ok: false as const, error: 'unknown-host' as const };
  const meta = packageMeta();
  const result = installSingleHarness({
    pkgName: meta.name,
    version: meta.version,
    templates: templatesDir(),
    stateDir: stateDir(),
    skill: SKILL_NAME,
    kind: mapping.kind,
  });
  return { ok: true as const, mapping, result };
}

export function runUpdate(opts?: { json?: boolean }): number {
  const meta = packageMeta();
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npm, ['i', '-g', `${meta.name}@latest`], {
    stdio: ['inherit', opts?.json ? 'ignore' : 'inherit', 'pipe'],
    encoding: 'utf8',
    windowsHide: false,
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? '').trim();
    if (stderr) console.error(tailOf(stderr, 4000));
    else if (result.error) console.error(result.error.message);
  }
  return result.status ?? 1;
}

export async function keepInstalledSkillsFresh(opts?: {
  quiet?: boolean;
  skipNotifier?: boolean;
  skipRefresh?: boolean;
}): Promise<void> {
  try {
    if (process.stdout.isTTY && !opts?.skipNotifier) {
      const { default: updateNotifier } = await import('update-notifier');
      updateNotifier({ pkg: packageMeta(), updateCheckInterval: UPDATE_CHECK_INTERVAL_MS }).notify();
    }
    if (opts?.skipRefresh) return;
    const meta = packageMeta();
    adoptLegacySkills({
      pkgName: meta.name,
      version: meta.version,
      skill: SKILL_NAME,
      stateDir: stateDir(),
    });
    maybeRefreshSkills({
      pkgName: meta.name,
      version: meta.version,
      templates: templatesDir(),
      stateDir: stateDir(),
      quiet: opts?.quiet,
    });
  } catch (error) {
    note(opts?.quiet, `could not refresh installed skills: ${error instanceof Error ? error.message : String(error)}`);
  }
}
