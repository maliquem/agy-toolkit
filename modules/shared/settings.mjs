import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export const DEFAULT_TOOLKIT_SETTINGS = Object.freeze({
  language: 'auto', // 'auto' | 'pt-BR' | 'en'
  dismissedOnboarding: false,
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

export function loadToolkitSettings() {
  const raw = readJsonObjSafe(getToolkitSettingsPath());
  const normLang = normalizeLanguageSetting(raw.language) || 'auto';
  return {
    language: normLang,
    dismissedOnboarding: Boolean(raw.dismissedOnboarding),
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
  writeJsonAtomic(cfgPath, current);
  return loadToolkitSettings();
}
