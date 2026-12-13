import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

let cachedRipwirePath = null;

/**
 * Discovers the ripwire binary across standard user/system install locations and PATH
 * without hardcoding machine-specific usernames or drive letters.
 */
export function resolveRipwireBin({ bypassCache = false } = {}) {
  if (!bypassCache && cachedRipwirePath !== null) return cachedRipwirePath;

  const envBin = String(process.env.RIPWIRE_BIN || '').trim();
  if (envBin && fs.existsSync(envBin)) {
    cachedRipwirePath = envBin;
    return cachedRipwirePath;
  }

  const exeName = process.platform === 'win32' ? 'ripwire.exe' : 'ripwire';
  const candidates = [];

  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(localApp, 'Programs', 'ripwire', 'ripwire.exe'),
      path.join(os.homedir(), '.cargo', 'bin', 'ripwire.exe'),
      path.join(localApp, 'Microsoft', 'WinGet', 'Links', 'ripwire.exe'),
      'K:\\src\\ripwire-0.6.10-windows-x64\\ripwire.exe',
    );
  } else {
    candidates.push(
      path.join(os.homedir(), '.local', 'bin', 'ripwire'),
      path.join(os.homedir(), '.cargo', 'bin', 'ripwire'),
      '/usr/local/bin/ripwire',
    );
  }

  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) {
      cachedRipwirePath = cand;
      return cachedRipwirePath;
    }
  }

  try {
    execFileSync(exeName, ['--version'], { stdio: 'ignore', timeout: 2500, windowsHide: true });
    cachedRipwirePath = exeName;
    return cachedRipwirePath;
  } catch {
    // Not on PATH
  }

  cachedRipwirePath = '';
  return '';
}

function main() {
  const bin = resolveRipwireBin({ bypassCache: true });
  if (!bin) {
    process.stderr.write(
      '[agy-toolkit] ripwire binary not found. Install it by running: pwsh -NoProfile -File scripts/install.ps1 -InstallDeps\n',
    );
    process.exit(1);
  }

  const child = spawn(bin, process.argv.slice(2), {
    stdio: 'inherit',
    windowsHide: true,
  });

  child.on('error', (err) => {
    process.stderr.write(`[agy-toolkit] Failed to launch ripwire (${bin}): ${err?.message || err}\n`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(typeof code === 'number' ? code : 0);
  });
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  main();
}
