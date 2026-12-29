import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_OC_COMMAND_LOG, args.slice(0, 2).join(' ') + '\n');
if (args[0] === 'session' && args[1] === 'export') {
  if (process.env.FAKE_OC_EXPORT_ERROR) {
    console.error('Session service unavailable');
    process.exit(1);
  }
  if (!fs.existsSync(path.join(process.env.FAKE_SESSIONS, args[2]))) {
    console.error(`Session not found: ${args[2]}`);
    process.exit(1);
  }
  console.log(JSON.stringify({ transcript: 'private-export-content' }));
} else {
  process.env.FAKE_OC_REUSE_REQUESTED_ID = '1';
  await import('./fake-opencode-session-worker.mjs');
}
