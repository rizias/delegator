import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const args = process.argv.slice(2);
const resume = args.indexOf('resume');
const id = resume >= 0 ? args[resume + 1]
  : process.env.FAKE_PREASSIGN === '1' ? args[args.indexOf('--sid') + 1] : randomUUID();
const dir = process.env.FAKE_SESSIONS;
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `${id}.txt`);
if (resume >= 0 && !fs.existsSync(file)) {
  console.error(`${process.env.FAKE_MISSING_SESSION_ERROR ?? 'no session'} ${id}`);
  process.exit(1);
}
if (process.env.FAKE_FAIL === '1') { console.error('HTTP 503 server unavailable'); process.exit(1); }
console.log(JSON.stringify({ type: 'thread.started', thread_id: id }));
if (resume >= 0 && process.env.FAKE_RETRY_FILE && !fs.existsSync(process.env.FAKE_RETRY_FILE)) {
  fs.writeFileSync(process.env.FAKE_RETRY_FILE, 'retry');
  console.error('HTTP 503 server unavailable');
  process.exit(1);
}
const history = resume >= 0 ? fs.readFileSync(file, 'utf8') : '';
fs.writeFileSync(file, `${history}\n${prompt}`);
for (const match of prompt.matchAll(/WRITE (\S+) ([^\r\n]+)/g)) fs.writeFileSync(match[1], match[2]);
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: history ? `History: ${history}` : 'DONE' } }));
// Like codex, FAKE_SESSION_TOTALS reports the running total of the whole session.
let scale = 1;
if (process.env.FAKE_SESSION_TOTALS === '1') {
  const turnsFile = `${file}.turns`;
  scale = (fs.existsSync(turnsFile) ? Number(fs.readFileSync(turnsFile, 'utf8')) : 0) + 1;
  fs.writeFileSync(turnsFile, String(scale));
}
if (args.includes('--wait')) await new Promise((resolve) => setTimeout(resolve, 60_000));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10 * scale, output_tokens: 2 * scale } }));
