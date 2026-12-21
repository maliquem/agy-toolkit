import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export const DEFAULT_TOOLKIT_SETTINGS = Object.freeze({
  language: 'auto', // 'auto' | 'pt-BR' | 'en'
  dismissedOnboarding: false,
  goldQuality: true,
  goldQualityMode: 'gold', // 'gold' | 'balanced' | 'prototype'
  ramGuardEnabled: true,
  minFreeRamMb: 1536,
  sessionSnapshot: true,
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
  return {
    language: normLang,
    dismissedOnboarding: Boolean(raw.dismissedOnboarding),
    goldQuality,
    goldQualityMode,
    ramGuardEnabled,
    minFreeRamMb,
    sessionSnapshot,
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
  writeJsonAtomic(cfgPath, current);
  return loadToolkitSettings();
}
