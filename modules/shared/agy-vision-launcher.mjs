import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

let cachedAgyVisionPath = null;

/**
 * Discovers the agy-vision binary across standard user/system install locations,
 * optional sibling checkout build output, and PATH without hardcoding usernames.
 */
export function resolveAgyVisionBin({ bypassCache = false, candidatesOverride = null } = {}) {
  const hasOverride = Array.isArray(candidatesOverride);
  if (!bypassCache && !hasOverride && cachedAgyVisionPath !== null) return cachedAgyVisionPath;

  const envBin = String(process.env.AGY_VISION_BIN || '').trim();
  if (envBin) {
    try {
      if (fs.statSync(envBin).isFile()) {
        if (!hasOverride) cachedAgyVisionPath = envBin;
        return envBin;
      }
    } catch {
      // Ignore invalid override path
    }
  }

  const exeName = process.platform === 'win32' ? 'agy-vision.exe' : 'agy-vision';
  const siblingRelease = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'agy-vision',
    'target',
    'release',
    exeName,
  );
  const candidates = hasOverride ? candidatesOverride : [];

  if (!hasOverride) {
    if (process.platform === 'win32') {
      const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      candidates.push(
        path.join(localApp, 'Programs', 'agy-vision', 'agy-vision.exe'),
        path.join(os.homedir(), '.cargo', 'bin', 'agy-vision.exe'),
        path.join(localApp, 'Microsoft', 'WinGet', 'Links', 'agy-vision.exe'),
        siblingRelease,
      );
    } else {
      candidates.push(
        path.join(os.homedir(), '.local', 'bin', 'agy-vision'),
        path.join(os.homedir(), '.cargo', 'bin', 'agy-vision'),
        '/usr/local/bin/agy-vision',
        siblingRelease,
      );
    }
  }

  let bestCand = '';
  let bestMtimeMs = -1;
  for (const cand of candidates) {
    if (!cand) continue;
    try {
      const st = fs.statSync(cand);
      if (st.isFile() && st.mtimeMs > bestMtimeMs) {
        bestMtimeMs = st.mtimeMs;
        bestCand = cand;
      }
    } catch {
      // Candidate not found or unreadable
    }
  }
  if (bestCand) {
    if (!hasOverride) cachedAgyVisionPath = bestCand;
    return bestCand;
  }

  try {
    execFileSync(exeName, ['--version'], { stdio: 'ignore', timeout: 2500, windowsHide: true });
    if (!hasOverride) cachedAgyVisionPath = exeName;
    return exeName;
  } catch {
    // Not on PATH
  }

  if (!hasOverride) cachedAgyVisionPath = '';
  return '';
}

function main() {
  const bin = resolveAgyVisionBin({ bypassCache: true });
  if (!bin) {
    process.stderr.write(
      '[agy-toolkit] agy-vision binary not found. Install it by running: pwsh -NoProfile -File scripts/install.ps1 -InstallDeps\n',
    );
    process.exit(1);
  }

  const child = spawn(bin, process.argv.slice(2), {
    stdio: 'inherit',
    windowsHide: true,
  });

  child.on('error', (err) => {
    process.stderr.write(`[agy-toolkit] Failed to launch agy-vision (${bin}): ${err?.message || err}\n`);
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
