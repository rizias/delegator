import type { FsPort, ProcessPort } from '../../src/ports.ts';
import { createFakeClock, createFaultFs, createFsError } from './ports.ts';

export function memoryFiles(initial: Record<string, string>, dirs: string[] = []) {
  const files = new Map(Object.entries(initial));
  const links: Array<[string, string]> = [];
  const clock = createFakeClock(2000);
  const directory = new Set(dirs);
  const read = (name: string) => {
    const text = files.get(name);
    if (text === undefined) throw createFsError('ENOENT', name);
    return text;
  };
  const stat = (name: string) => {
    if (!files.has(name) && !directory.has(name)) return undefined;
    return { mtimeMs: 0, isDirectory: () => directory.has(name), isFile: () => files.has(name) };
  };
  const fs = createFaultFs({
    readFileSync: read as FsPort['readFileSync'],
    statSync: stat as FsPort['statSync'],
    lstatSync: stat as FsPort['lstatSync'],
    writeFileSync(file, content) {
      files.set(String(file), String(content));
    },
    linkSync(from, to) {
      const key = String(to);
      if (files.has(key)) throw createFsError('EEXIST', 'already owned');
      const data = read(String(from));
      files.set(key, data);
      links.push([key, data]);
    },
    unlinkSync(file) {
      files.delete(String(file));
    },
    rmSync(file) {
      files.delete(String(file));
    },
  });
  const proc: ProcessPort = {
    platform: 'linux',
    kill(pid) {
      if (pid !== process.pid) throw createFsError('ESRCH', 'dead');
    },
    readFileSync: read,
    spawnSync() {
      throw new Error('unexpected spawn');
    },
  };
  return { clock, fs, proc, files, links };
}
