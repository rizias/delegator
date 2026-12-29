import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
const at = args.indexOf('--session');
const requested = at >= 0 ? args[at + 1] : undefined;
const dir = process.env.FAKE_SESSIONS;
fs.mkdirSync(dir, { recursive: true });
const id =
  requested && (fs.existsSync(path.join(dir, requested)) || process.env.FAKE_OC_REUSE_REQUESTED_ID === '1')
    ? requested
    : randomUUID();
const file = path.join(dir, id);
const history = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
const brief = args.at(-1);
console.log(JSON.stringify({ type: 'step_start', sessionID: id, part: { type: 'step-start' } }));
for (const match of brief.matchAll(/WRITE (\S+) ([^\r\n]+)/g)) fs.writeFileSync(match[1], match[2]);
fs.writeFileSync(file, `${history}\n${brief}`);
console.log(JSON.stringify({ type: 'text', sessionID: id, part: { type: 'text', text: `${history}\n${brief}` } }));
console.log(
  JSON.stringify({
    type: 'step_finish',
    sessionID: id,
    part: { type: 'step-finish', tokens: { input: 10, output: 2 } },
  }),
);
