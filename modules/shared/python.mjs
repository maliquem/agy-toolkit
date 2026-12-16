import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

let cachedPythonBin = null;

function isWindowsAppsStub(p) {
  return /\\Microsoft\\WindowsApps\\python(?:\d*(?:\.\d+)*)?\.exe$/i.test(String(p || ''));
}

function testPythonExe(bin) {
  if (!bin) return false;
  try {
    execFileSync(bin, ['--version'], {
      stdio: 'ignore',
      timeout: 4000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

function collectPythonFromDirs(roots) {
  const found = [];
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    try {
      const entries = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^Python/i.test(e.name))
        .map((e) => e.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const dirName of entries) {
        const exe = path.join(root, dirName, 'python.exe');
        if (fs.existsSync(exe)) found.push(exe);
      }
    } catch {
      // ignore unreadable root
    }
  }
  return found;
}

/**
 * Resolves a real Python executable across PATH and standard Windows install folders,
 * mirroring scripts/install.ps1 Resolve-PythonExe (rejecting the Microsoft Store stub).
 */
export function resolvePythonBin({ bypassCache = false, env = process.env } = {}) {
  const useCache = !bypassCache && env === process.env;
  if (useCache && cachedPythonBin) return cachedPythonBin;

  const setResult = (val) => {
    if (env === process.env) {
      cachedPythonBin = val || null;
    }
    return val;
  };

  if (process.platform === 'win32') {
    const pathEnv = String(env.PATH || env.Path || '');
    const seen = new Set();

    // 1. Check python.exe on PATH, rejecting the Microsoft Store WindowsApps stub
    for (const rawDir of pathEnv.split(';')) {
      const dir = rawDir.trim().replace(/^"|"$/g, '');
      if (!dir) continue;
      const cand = path.join(dir, 'python.exe');
      const key = cand.toLowerCase();
      if (seen.has(key) || isWindowsAppsStub(cand)) continue;
      seen.add(key);
      if (fs.existsSync(cand) && testPythonExe(cand)) {
        return setResult(cand);
      }
    }

    // 2. Check standard Windows Python installation roots (newest version first)
    const localApp = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const dirCandidates = collectPythonFromDirs([
      path.join(localApp, 'Programs', 'Python'),
      programFiles,
      'C:\\',
    ]);
    for (const cand of dirCandidates) {
      const key = cand.toLowerCase();
      if (seen.has(key) || isWindowsAppsStub(cand)) continue;
      seen.add(key);
      if (testPythonExe(cand)) {
        return setResult(cand);
      }
    }

    // 3. Fallback to Windows Python Launcher (`py -3`)
    try {
      const out = execFileSync('py', ['-3', '-c', 'import sys; print(sys.executable)'], {
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env,
      });
      const resolved = String(out || '').split(/\r?\n/)[0]?.trim() || '';
      if (resolved && !isWindowsAppsStub(resolved) && fs.existsSync(resolved)) {
        return setResult(resolved);
      }
    } catch {
      // py launcher not available
    }

    return setResult('');
  }

  for (const cand of ['python3', 'python']) {
    if (testPythonExe(cand)) return setResult(cand);
  }
  return setResult('');
}
