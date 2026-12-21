import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const pwshCache = new Map();

export function isWindowsAppsPwshStub(p) {
  return /\\Microsoft\\WindowsApps\\pwsh(?:\.exe)?$/i.test(String(p || ''));
}

function existsIfAbs(bin) {
  if (!bin || !path.isAbsolute(bin)) return true;
  // Node's fs.statSync/existsSync returns EACCES/false on WindowsApps App Execution Aliases
  // (IO_REPARSE_TAG_APPEXECLINK), so let testPowerShellBin validate them by executing `exit 0`.
  if (isWindowsAppsPwshStub(bin)) return true;
  try {
    return fs.statSync(bin).isFile();
  } catch {
    return false;
  }
}

function testPowerShellBin(bin) {
  if (!bin || !existsIfAbs(bin)) return false;
  try {
    // Real MSIX App Execution Aliases (e.g. Store PowerShell 7) report size 0,
    // so execute `-Command "exit 0"` to distinguish working installs from uninstalled stubs.
    execFileSync(bin, ['-NoProfile', '-Command', 'exit 0'], {
      stdio: 'ignore',
      timeout: 1500,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

function findPwshCandidatesOnPath(env) {
  const pathEnv = String(env.PATH || env.Path || '');
  const exeName = process.platform === 'win32' ? 'pwsh.exe' : 'pwsh';
  const seen = new Set();
  const out = [];
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    const cand = path.join(dir, exeName);
    const key = process.platform === 'win32' ? cand.toLowerCase() : cand;
    if (seen.has(key)) continue;
    seen.add(key);
    if (existsIfAbs(cand)) out.push(cand);
  }
  // Prefer non-WindowsApps binaries ahead of Store App Execution Aliases
  return out.sort((a, b) => Number(isWindowsAppsPwshStub(a)) - Number(isWindowsAppsPwshStub(b)));
}

/**
 * Resolves a real PowerShell 7+ (`pwsh`) binary, explicitly rejecting 0-byte /
 * uninstalled MSIX `WindowsApps\pwsh.exe` App Execution Alias stubs.
 * Returns '' when PowerShell 7+ is unavailable (never falls back to powershell.exe).
 */
export function resolvePwshBin({ bypassCache = false, env = process.env } = {}) {
  const hasOverride = Object.hasOwn(env, 'AGY_PWSH_BIN');
  const overrideVal = hasOverride ? String(env.AGY_PWSH_BIN || '').trim() : '';
  const cacheKey = hasOverride ? `override:${overrideVal}` : 'auto';
  const useCache = !bypassCache && env === process.env;
  if (useCache && pwshCache.has(cacheKey)) return pwshCache.get(cacheKey);

  const remember = (val) => {
    if (env === process.env) pwshCache.set(cacheKey, val);
    return val;
  };

  if (hasOverride) {
    if (!overrideVal) return remember('');
    if (testPowerShellBin(overrideVal)) return remember(overrideVal);
    return remember('');
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    candidates.push(
      path.join(pf, 'PowerShell', '7', 'pwsh.exe'),
      path.join(pf, 'PowerShell', '7-preview', 'pwsh.exe'),
    );
  }
  candidates.push(...findPwshCandidatesOnPath(env));

  const seen = new Set();
  for (const cand of candidates) {
    const key = process.platform === 'win32' ? cand.toLowerCase() : cand;
    if (seen.has(key)) continue;
    seen.add(key);
    if (testPowerShellBin(cand)) return remember(cand);
  }

  return remember('');
}

/**
 * Resolves PowerShell executable for running commands/scripts: prefers verified
 * PowerShell 7+ (`pwsh.exe`), falling back cleanly to `'powershell.exe'` on Windows.
 */
export function resolvePowerShellBin(opts = {}) {
  const pwsh = resolvePwshBin(opts);
  if (pwsh) return pwsh;
  return process.platform === 'win32' ? 'powershell.exe' : '';
}
