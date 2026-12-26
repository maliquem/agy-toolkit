import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const activeFileLocks = new Set();

function normalizeLockKey(lockPath) {
  const resolved = path.resolve(String(lockPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPidAliveForLock(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readLockInfoSafe(lockPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isStaleLockFile(lockPath, staleMs) {
  let st;
  try {
    st = fs.statSync(lockPath);
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
  const ageMs = Date.now() - st.mtimeMs;
  if (ageMs > staleMs) return true;
  if (ageMs > 500) {
    const parsed = readLockInfoSafe(lockPath);
    const pid = Number(parsed?.pid);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !isPidAliveForLock(pid)) {
      return true;
    }
  }
  return false;
}

function tryReclaimStaleLock(lockPath, staleMs) {
  const claimPath = `${lockPath}.reclaim.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockPath, claimPath);
  } catch {
    return false;
  }
  // Guard against the narrow window where another contender replaced lockPath right before renameSync
  if (!isStaleLockFile(claimPath, staleMs)) {
    try {
      fs.linkSync(claimPath, lockPath);
    } catch {
      // A newer lock already exists at lockPath; keep it intact
    }
    try {
      fs.rmSync(claimPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    return false;
  }
  try {
    fs.rmSync(claimPath, { force: true });
  } catch {
    // ignore cleanup error
  }
  return true;
}

/**
 * Acquires an exclusive cross-process `.lock` file around synchronous JSON read-modify-write
 * operations, preventing concurrent Desktop/MCP writers from clobbering edits. Re-entrant
 * within the same Node call stack.
 */
export function withJsonFileLock(filePath, fn, { timeoutMs = 5000, staleMs = 10_000 } = {}) {
  const target = path.resolve(String(filePath || ''));
  const lockPath = `${target}.lock`;
  const lockKey = normalizeLockKey(lockPath);
  if (activeFileLocks.has(lockKey)) {
    return fn();
  }

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 5000);
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  let acquired = false;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      let writeOk = false;
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), token }), 'utf8');
        writeOk = true;
      } finally {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close errors
        }
        if (!writeOk) {
          try {
            fs.rmSync(lockPath, { force: true });
          } catch {
            // ignore orphan cleanup errors
          }
        }
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }
      if (isStaleLockFile(lockPath, staleMs) && tryReclaimStaleLock(lockPath, staleMs)) {
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out acquiring config lock for ${path.basename(target)}.`);
      }
      const waitMs = Math.min(remaining, 10 + crypto.randomInt(0, 16));
      Atomics.wait(SLEEP_BUF, 0, 0, waitMs);
    }
  }

  activeFileLocks.add(lockKey);
  try {
    return fn();
  } finally {
    activeFileLocks.delete(lockKey);
    if (acquired) {
      try {
        const holder = readLockInfoSafe(lockPath);
        if (holder && holder.token === token) {
          fs.rmSync(lockPath, { force: true });
        }
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

export const DEFAULT_TOOLKIT_SETTINGS = Object.freeze({
  language: 'auto', // 'auto' | 'pt-BR' | 'en'
  dismissedOnboarding: false,
  goldQuality: true,
  goldQualityMode: 'gold', // 'gold' | 'balanced' | 'prototype'
  ramGuardEnabled: true,
  minFreeRamMb: 1536,
  sessionSnapshot: true,
  visualAutoQa: true,
  visualAutoQaGateCommit: true,
});

export function getConfigDir() {
  if (process.env.AGY_TOOLKIT_CONFIG_DIR) return process.env.AGY_TOOLKIT_CONFIG_DIR;
  return path.join(os.homedir(), '.gemini', 'config');
}

export function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

export function readJsonObjSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(stripBom(fs.readFileSync(filePath, 'utf8')));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function readJsonObjStrictForWrite(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = stripBom(fs.readFileSync(filePath, 'utf8'));
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid JSON object in ${path.basename(filePath)}.`);
  }
  return parsed;
}

export function writeJsonAtomic(filePath, obj, { mode } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  const writeOpts = mode !== undefined ? { encoding: 'utf8', mode } : 'utf8';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', writeOpts);
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      if (mode !== undefined && process.platform !== 'win32') {
        try {
          fs.chmodSync(filePath, mode);
        } catch {
          // ignore chmod failures on unsupported filesystems
        }
      }
      return;
    } catch (err) {
      if (attempt < 3 && (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES')) {
        Atomics.wait(SLEEP_BUF, 0, 0, 15 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try {
    fs.copyFileSync(tmp, filePath);
    if (mode !== undefined && process.platform !== 'win32') {
      try {
        fs.chmodSync(filePath, mode);
      } catch {
        // ignore chmod failures on unsupported filesystems
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function getToolkitSettingsPath() {
  return path.join(getConfigDir(), 'agy-toolkit.json');
}

export function normalizeLanguageSetting(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'auto') return 'auto';
  if (s === 'pt' || s.startsWith('pt-') || s.startsWith('pt_')) return 'pt-BR';
  if (s === 'en' || s.startsWith('en-') || s.startsWith('en_')) return 'en';
  return null;
}

export function detectSystemLanguage() {
  const envLang = process.env.AGY_TOOLKIT_LANG || process.env.LC_ALL || process.env.LANG || '';
  const fromEnv = normalizeLanguageSetting(envLang);
  if (fromEnv && fromEnv !== 'auto') return fromEnv;

  try {
    const loc = Intl.DateTimeFormat().resolvedOptions().locale || '';
    if (String(loc).toLowerCase().startsWith('pt')) return 'pt-BR';
  } catch {
    // ignore locale lookup errors
  }
  return 'en';
}

export function normalizeGoldQualityMode(raw) {
  const s = String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
  if (!s) return null;
  if (s === 'gold' || s === 'ouro' || s === 'sota' || s === 'max') return 'gold';
  if (s === 'balanced' || s === 'equilibrado' || s === 'standard') return 'balanced';
  if (s === 'prototype' || s === 'prototipo' || s === 'fast' || s === 'off') return 'prototype';
  return null;
}

export function loadToolkitSettings() {
  const raw = readJsonObjSafe(getToolkitSettingsPath());
  const normLang = normalizeLanguageSetting(raw.language) || 'auto';
  const goldQuality = raw.goldQuality === undefined ? DEFAULT_TOOLKIT_SETTINGS.goldQuality : Boolean(raw.goldQuality);
  const normGoldMode = normalizeGoldQualityMode(raw.goldQualityMode);
  const goldQualityMode = !goldQuality
    ? 'prototype'
    : (normGoldMode || DEFAULT_TOOLKIT_SETTINGS.goldQualityMode);
  const ramGuardEnabled = raw.ramGuardEnabled === undefined ? DEFAULT_TOOLKIT_SETTINGS.ramGuardEnabled : Boolean(raw.ramGuardEnabled);
  const ramNum = Number(raw.minFreeRamMb);
  const minFreeRamMb = Number.isInteger(ramNum) && ramNum >= 512 && ramNum <= 8192
    ? ramNum
    : DEFAULT_TOOLKIT_SETTINGS.minFreeRamMb;
  const sessionSnapshot = raw.sessionSnapshot === undefined ? DEFAULT_TOOLKIT_SETTINGS.sessionSnapshot : Boolean(raw.sessionSnapshot);
  const visualAutoQa = raw.visualAutoQa === undefined ? DEFAULT_TOOLKIT_SETTINGS.visualAutoQa : Boolean(raw.visualAutoQa);
  const visualAutoQaGateCommit = raw.visualAutoQaGateCommit === undefined ? DEFAULT_TOOLKIT_SETTINGS.visualAutoQaGateCommit : Boolean(raw.visualAutoQaGateCommit);
  return {
    language: normLang,
    dismissedOnboarding: Boolean(raw.dismissedOnboarding),
    goldQuality,
    goldQualityMode,
    ramGuardEnabled,
    minFreeRamMb,
    sessionSnapshot,
    visualAutoQa,
    visualAutoQaGateCommit,
  };
}

export function resolveLanguage(preferred) {
  const explicit = normalizeLanguageSetting(preferred);
  if (explicit && explicit !== 'auto') return explicit;
  const settings = loadToolkitSettings();
  if (settings.language !== 'auto') return settings.language;
  return detectSystemLanguage();
}

export function saveToolkitSettings(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Toolkit settings patch must be an object.');
  }
  const cfgPath = getToolkitSettingsPath();
  return withJsonFileLock(cfgPath, () => {
    const current = readJsonObjStrictForWrite(cfgPath);
    if (Object.hasOwn(patch, 'language')) {
      const norm = normalizeLanguageSetting(patch.language);
      if (!norm) {
        throw new Error(`Unsupported language: ${String(patch.language)} (expected auto, pt-BR, or en).`);
      }
      current.language = norm;
    }
    if (Object.hasOwn(patch, 'dismissedOnboarding')) {
      if (typeof patch.dismissedOnboarding !== 'boolean') {
        throw new Error('dismissedOnboarding must be a boolean.');
      }
      current.dismissedOnboarding = patch.dismissedOnboarding;
    }
    if (Object.hasOwn(patch, 'goldQuality')) {
      if (typeof patch.goldQuality !== 'boolean') {
        throw new Error('goldQuality must be a boolean.');
      }
      current.goldQuality = patch.goldQuality;
      if (!Object.hasOwn(patch, 'goldQualityMode')) {
        if (!patch.goldQuality) {
          current.goldQualityMode = 'prototype';
        } else if (normalizeGoldQualityMode(current.goldQualityMode) === 'prototype' || !current.goldQualityMode) {
          current.goldQualityMode = 'gold';
        }
      }
    }
    if (Object.hasOwn(patch, 'goldQualityMode')) {
      const normMode = normalizeGoldQualityMode(patch.goldQualityMode);
      if (!normMode) {
        throw new Error(`Unsupported goldQualityMode: ${String(patch.goldQualityMode)} (expected gold, balanced, or prototype).`);
      }
      current.goldQualityMode = normMode;
      if (!Object.hasOwn(patch, 'goldQuality')) {
        current.goldQuality = normMode !== 'prototype';
      }
    }
    if (Object.hasOwn(patch, 'ramGuardEnabled')) {
      if (typeof patch.ramGuardEnabled !== 'boolean') {
        throw new Error('ramGuardEnabled must be a boolean.');
      }
      current.ramGuardEnabled = patch.ramGuardEnabled;
    }
    if (Object.hasOwn(patch, 'minFreeRamMb')) {
      const n = Number(patch.minFreeRamMb);
      if (!Number.isInteger(n) || n < 512 || n > 8192) {
        throw new Error('minFreeRamMb must be an integer between 512 and 8192.');
      }
      current.minFreeRamMb = n;
    }
    if (Object.hasOwn(patch, 'sessionSnapshot')) {
      if (typeof patch.sessionSnapshot !== 'boolean') {
        throw new Error('sessionSnapshot must be a boolean.');
      }
      current.sessionSnapshot = patch.sessionSnapshot;
    }
    if (Object.hasOwn(patch, 'visualAutoQa')) {
      if (typeof patch.visualAutoQa !== 'boolean') {
        throw new Error('visualAutoQa must be a boolean.');
      }
      current.visualAutoQa = patch.visualAutoQa;
    }
    if (Object.hasOwn(patch, 'visualAutoQaGateCommit')) {
      if (typeof patch.visualAutoQaGateCommit !== 'boolean') {
        throw new Error('visualAutoQaGateCommit must be a boolean.');
      }
      current.visualAutoQaGateCommit = patch.visualAutoQaGateCommit;
    }
    writeJsonAtomic(cfgPath, current);
    return loadToolkitSettings();
  });
}
