import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function opencodeVersionCommand(version, handler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-oc-version-'));
  const command = path.join(dir, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  const probes = path.join(dir, 'probes');
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  let script = process.platform === 'win32'
    ? `@echo off\r\necho probe>>"${probes}"\r\necho ${version}\r\n`
    : `#!/bin/sh\nprintf 'probe\\n' >> ${quote(probes)}\nprintf '%s\\n' ${quote(version)}\n`;
  if (handler) {
    script = process.platform === 'win32'
      ? `@echo off\r\nif "%~1"=="--version" goto version\r\n"${process.execPath}" "${handler}" %*\r\nexit /b %ERRORLEVEL%\r\n:version\r\necho probe>>"${probes}"\r\necho ${version}\r\n`
      : `#!/bin/sh\nif [ "$1" = "--version" ]; then\nprintf 'probe\\n' >> ${quote(probes)}\nprintf '%s\\n' ${quote(version)}\nexit 0\nfi\nexec ${quote(process.execPath)} ${quote(handler)} "$@"\n`;
  }
  fs.writeFileSync(command, script, { mode: 0o700 });
  return { command, probes };
}
