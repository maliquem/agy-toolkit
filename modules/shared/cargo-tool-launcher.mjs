import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cachedPaths = new Map();

/**
 * Discovers a Cargo/Rust binary (e.g., agy-vision, agy-probe) across standard user/system
 * install locations, optional sibling checkout build output, and PATH without hardcoding usernames.
 */
export function resolveCargoToolBin(toolName, envVarName, { bypassCache = false, candidatesOverride = null } = {}) {
  const hasOverride = Array.isArray(candidatesOverride);
  if (!bypassCache && !hasOverride && cachedPaths.has(toolName)) return cachedPaths.get(toolName);

  const envBin = String(process.env[envVarName] || '').trim();
  if (envBin) {
    try {
      if (fs.statSync(envBin).isFile()) {
        if (!hasOverride) cachedPaths.set(toolName, envBin);
        return envBin;
      }
    } catch {
      // Ignore invalid override path
    }
  }

  const exeName = process.platform === 'win32' ? `${toolName}.exe` : toolName;
  const siblingBase = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    toolName,
    'target',
  );
  const siblingRelease = path.join(siblingBase, 'release', exeName);
  const siblingDebug = path.join(siblingBase, 'debug', exeName);
  const candidates = hasOverride ? candidatesOverride : [];

  if (!hasOverride) {
    if (process.platform === 'win32') {
      const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      candidates.push(
        path.join(localApp, 'Programs', toolName, exeName),
        path.join(os.homedir(), '.cargo', 'bin', exeName),
        path.join(localApp, 'Microsoft', 'WinGet', 'Links', exeName),
        siblingRelease,
        siblingDebug,
      );
    } else {
      candidates.push(
        path.join(os.homedir(), '.local', 'bin', toolName),
        path.join(os.homedir(), '.cargo', 'bin', toolName),
        `/usr/local/bin/${toolName}`,
        siblingRelease,
        siblingDebug,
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
    if (!hasOverride) cachedPaths.set(toolName, bestCand);
    return bestCand;
  }

  try {
    execFileSync(exeName, ['--version'], { stdio: 'ignore', timeout: 2500, windowsHide: true });
    if (!hasOverride) cachedPaths.set(toolName, exeName);
    return exeName;
  } catch {
    // Not on PATH
  }

  if (!hasOverride) cachedPaths.set(toolName, '');
  return '';
}

export function runCargoToolLauncher(toolName, envVarName) {
  const bin = resolveCargoToolBin(toolName, envVarName, { bypassCache: true });
  if (!bin) {
    process.stderr.write(
      `[agy-toolkit] ${toolName} binary not found. Install it by running: pwsh -NoProfile -File scripts/install.ps1 -InstallDeps\n`,
    );
    process.exit(1);
  }

  const child = spawn(bin, process.argv.slice(2), {
    stdio: 'inherit',
    windowsHide: true,
  });

  child.on('error', (err) => {
    process.stderr.write(`[agy-toolkit] Failed to launch ${toolName} (${bin}): ${err?.message || err}\n`);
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
