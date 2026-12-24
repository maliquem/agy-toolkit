import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveAgyEngineBin } from './agy-engine-client.mjs';

let cachedBackend = null;

const AGY_CODE_ONLY_TOOLS = new Set(['ffi_bridge', 'recomp_symbol_map', 'diff_callers']);

function isEnvTruthy(name) {
  const v = String(process.env[name] || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

function isAgyEnginePath(binPath) {
  return path.basename(String(binPath || '')).toLowerCase().includes('agy-engine');
}

function resolveLegacyRipwireBin() {
  const envBin = String(process.env.RIPWIRE_BIN || '').trim();
  if (envBin && !isAgyEnginePath(envBin) && fs.existsSync(envBin)) {
    return envBin;
  }

  const exeName = process.platform === 'win32' ? 'ripwire.exe' : 'ripwire';
  const candidates = [];

  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(localApp, 'Programs', 'ripwire', 'ripwire.exe'),
      path.join(os.homedir(), '.cargo', 'bin', 'ripwire.exe'),
      path.join(localApp, 'Microsoft', 'WinGet', 'Links', 'ripwire.exe'),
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
      return cand;
    }
  }

  try {
    execFileSync(exeName, ['--version'], { stdio: 'ignore', timeout: 2500, windowsHide: true });
    return exeName;
  } catch {
    // Not on PATH
  }

  return '';
}

/**
 * Strips agy-code-only verbs from `--mcp-tools=...` when falling back to legacy external `ripwire.exe`.
 */
export function filterArgsForLegacyRipwire(argv) {
  return argv.map((arg) => {
    if (typeof arg === 'string' && arg.startsWith('--mcp-tools=')) {
      const kept = arg
        .slice('--mcp-tools='.length)
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t && !AGY_CODE_ONLY_TOOLS.has(t));
      return `--mcp-tools=${kept.join(',')}`;
    }
    return arg;
  });
}

/**
 * Resolves the code-intelligence MCP backend:
 * 1. Explicit legacy `RIPWIRE_BIN` pointing to a non-agy-engine binary -> legacy `ripwire`
 * 2. Native `agy-engine` (`mcp-code`, 14 tools, 8 language families) unless `RIPWIRE_FORCE_LEGACY=1` or `AGY_ENGINE_DISABLE=1`
 * 3. Fallback to legacy `ripwire` binary if installed
 */
export function resolveCodeIntelBackend({ bypassCache = false } = {}) {
  if (!bypassCache && cachedBackend !== null) return cachedBackend;

  const envBin = String(process.env.RIPWIRE_BIN || '').trim();
  const forceLegacy = isEnvTruthy('RIPWIRE_FORCE_LEGACY') || isEnvTruthy('AGY_ENGINE_DISABLE');

  if (envBin && fs.existsSync(envBin)) {
    if (!isAgyEnginePath(envBin)) {
      cachedBackend = { mode: 'ripwire', bin: envBin };
      return cachedBackend;
    }
    if (!forceLegacy) {
      cachedBackend = { mode: 'agy-engine', bin: envBin };
      return cachedBackend;
    }
  }

  if (!forceLegacy) {
    const engineBin = resolveAgyEngineBin({ bypassCache });
    if (engineBin) {
      cachedBackend = { mode: 'agy-engine', bin: engineBin };
      return cachedBackend;
    }
  }

  const legacyBin = resolveLegacyRipwireBin();
  if (legacyBin) {
    cachedBackend = { mode: 'ripwire', bin: legacyBin };
    return cachedBackend;
  }

  cachedBackend = { mode: 'none', bin: '' };
  return cachedBackend;
}

/**
 * Backwards-compatible resolver returning the active `agy-engine` (native `agy-code`)
 * or legacy `ripwire` binary path, or `''` when neither is available.
 */
export function resolveRipwireBin({ bypassCache = false } = {}) {
  return resolveCodeIntelBackend({ bypassCache }).bin;
}

function main() {
  const backend = resolveCodeIntelBackend({ bypassCache: true });
  if (!backend.bin) {
    process.stderr.write(
      '[agy-toolkit] agy-engine / ripwire binary not found. Install it by running: pwsh -NoProfile -File scripts/install.ps1 -InstallDeps\n',
    );
    process.exit(1);
  }

  const rawArgs = process.argv.slice(2);
  const cliArgs =
    backend.mode === 'agy-engine' ? ['mcp-code', ...rawArgs] : filterArgsForLegacyRipwire(rawArgs);

  const child = spawn(backend.bin, cliArgs, {
    stdio: 'inherit',
    windowsHide: true,
  });

  child.on('error', (err) => {
    process.stderr.write(
      `[agy-toolkit] Failed to launch ${backend.mode} (${backend.bin}): ${err?.message || err}\n`,
    );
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
