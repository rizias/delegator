import { writeOpencodeShim } from './helpers/batch-a.ts';
import { expect, test } from 'vitest';
import { checkOpenCodeSession, opencodeMajorVersion } from '../src/runtimes/factory.ts';
import { makeTempDir } from './helpers/temp.ts';

test('local OpenCode shim in a path with spaces receives the version and session arguments intact', () => {
  const cwd = makeTempDir('dlg open code ');
  const command = writeOpencodeShim(cwd);
  expect(opencodeMajorVersion(command)).toBe(2);
  const spec = { command, cwd, args: ['run', '--server', 'local address'], env: {} };
  expect(checkOpenCodeSession(spec, 'id & space !x!')).toBeNull();
});
