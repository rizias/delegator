import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function buildWinScript(version, probes, handler) {
  const probeLines = `:version\r\necho probe>>"${probes}"\r\necho ${version}\r\n`;
  if (!handler) return `@echo off\r\necho probe>>"${probes}"\r\necho ${version}\r\n`;
  return (
    `@echo off\r\nif "%~1"=="--version" goto version\r\n` +
    `"${process.execPath}" "${handler}" %*\r\nexit /b %ERRORLEVEL%\r\n${probeLines}`
  );
}

function buildPosixScript(version, probes, handler, quote) {
  if (!handler) return `#!/bin/sh\nprintf 'probe\\n' >> ${quote(probes)}\nprintf '%s\\n' ${quote(version)}\n`;
  return (
    `#!/bin/sh\nif [ "$1" = "--version" ]; then\n` +
    `printf 'probe\\n' >> ${quote(probes)}\nprintf '%s\\n' ${quote(version)}\nexit 0\nfi\n` +
    `exec ${quote(process.execPath)} ${quote(handler)} "$@"\n`
  );
}

export function opencodeVersionCommand(version, handler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-oc-version-'));
  const command = path.join(dir, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  const probes = path.join(dir, 'probes');
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  const script =
    process.platform === 'win32'
      ? buildWinScript(version, probes, handler)
      : buildPosixScript(version, probes, handler, quote);
  fs.writeFileSync(command, script, { mode: 0o700 });
  return { command, probes };
}
