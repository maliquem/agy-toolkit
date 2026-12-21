import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  clearActivityLog,
  formatBytes,
  getToolkitDataDir,
  logActivity,
  readActivityEvents,
  redactSecrets,
} from '../../shared/activity.mjs';
import {
  getConfigDir,
  loadToolkitSettings,
  normalizeLanguageSetting,
  readJsonObjSafe,
  readJsonObjStrictForWrite,
  resolveLanguage,
  saveToolkitSettings,
  stripBom,
  writeJsonAtomic,
} from '../../shared/settings.mjs';
import { resolvePythonBin } from '../../shared/python.mjs';
import { resolvePwshBin as resolveSharedPwshBin } from '../../shared/ps_resolve.mjs';
import { resolveAgyVisionBin } from '../../shared/agy-vision-launcher.mjs';
import { resolveAgyProbeBin } from '../../shared/agy-probe-launcher.mjs';
import { DEFAULT_CONFIG as MEDIA_DEFAULTS } from '../../media-slim/lib/media.mjs';
import { DEFAULT_USER_CONFIG as ROUTER_DEFAULTS, normalizeRouterTier } from '../../model-router/lib/catalog.mjs';
import { DEFAULT_CONFIG as CACHE_DEFAULTS } from '../../inbox-and-cache-guard/lib/cache_guard.mjs';
import { getDefaultAiMemoryDbPath } from '../../inbox-and-cache-guard/lib/inbox.mjs';
import { queueStatus } from '../../recomp-lab/lib/runners.mjs';
import { getRuntimeActivity } from './runtime.mjs';
import {
  controlCarbonLoop,
  getCarbonLoopSnapshot,
  loadCarbonLoopConfig,
  saveCarbonLoopConfig,
} from './carbon_loop.mjs';
import { getTranscriptMetrics } from './transcript_metrics.mjs';

export { getConfigDir };

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..', '..');

const HEALTH_CACHE_MS = 30_000;
const POWER_CACHE_MS = 15_000;

let cachedHealth = null;
let cachedHealthAt = 0;
let cachedPower = null;
let cachedPowerAt = 0;

export const TOGGLE_SPECS = Object.freeze({
  'model-router': {
    file: 'model-router.json',
    key: 'enabled',
    defaultVal: true,
    label: 'Model Router',
    desc: 'Ajusta automaticamente o modelo/esforço de subagentes, swarm e sessões.',
    descEn: 'Automatically selects optimal model & effort for subagents, swarm, and sessions.',
  },
  'media-slim': {
    file: 'media-slim.json',
    key: 'enabled',
    defaultVal: true,
    label: 'Media Slim',
    desc: 'Comprime uploads pesados e gera previews <=1280px preservando originais.',
    descEn: 'Compresses heavy uploads and creates <=1280px previews while keeping originals intact.',
  },
  'cache-guard': {
    file: 'inbox-and-cache-guard.json',
    key: 'enabled',
    defaultVal: true,
    label: 'Cache Guard',
    desc: 'Avisa antes de perder o KV cache (>120K tokens / comandos >5 min).',
    descEn: 'Warns before KV cache expiration (>120K tokens / blocking commands >5 min).',
  },
  inbox: {
    file: 'inbox-and-cache-guard.json',
    key: 'checkInbox',
    defaultVal: true,
    label: 'Inbox ai-memory',
    desc: 'Notifica automaticamente mensagens pendentes entre projetos.',
    descEn: 'Automatically notifies pending cross-project agent messages.',
  },
});

export function getToggleStates() {
  const cfgDir = getConfigDir();
  const fileCache = new Map();
  const loadFile = (name) => {
    if (!fileCache.has(name)) fileCache.set(name, readJsonObjSafe(path.join(cfgDir, name)));
    return fileCache.get(name);
  };

  const out = {};
  for (const [id, spec] of Object.entries(TOGGLE_SPECS)) {
    const data = loadFile(spec.file);
    const val = typeof data[spec.key] === 'boolean' ? data[spec.key] : spec.defaultVal;
    out[id] = {
      id,
      enabled: val,
      label: spec.label,
      desc: spec.desc,
      descEn: spec.descEn,
      file: spec.file,
    };
  }
  // Inbox check only runs when the inbox-and-cache-guard hook itself is enabled
  out.inbox.effectiveEnabled = Boolean(out['cache-guard'].enabled && out.inbox.enabled);
  return out;
}

export function setToggleState(target, enabled) {
  if (typeof target !== 'string' || !Object.hasOwn(TOGGLE_SPECS, target)) {
    throw new Error(`Controle desconhecido / Unknown control: ${String(target)}`);
  }
  if (typeof enabled !== 'boolean') {
    throw new Error(`Valor inválido para ${target}: esperado boolean (expected boolean).`);
  }
  const spec = TOGGLE_SPECS[target];
  const cfgPath = path.join(getConfigDir(), spec.file);
  const current = readJsonObjStrictForWrite(cfgPath);
  current[spec.key] = enabled;
  writeJsonAtomic(cfgPath, current);

  const lang = resolveLanguage();
  logActivity({
    module: 'toolkit',
    action: 'toggle',
    status: enabled ? 'ok' : 'warn',
    title:
      lang === 'en'
        ? `${spec.label} · ${enabled ? 'enabled' : 'paused'}`
        : `${spec.label} · ${enabled ? 'ativado' : 'pausado'}`,
    detail:
      lang === 'en'
        ? `Updated in ${spec.file} (${spec.key}=${enabled})`
        : `Atualizado em ${spec.file} (${spec.key}=${enabled})`,
  });

  return getToggleStates();
}

export const QUICK_SETTING_SPECS = Object.freeze({
  cacheWarnTokens: {
    file: 'inbox-and-cache-guard.json',
    key: 'cacheWarnTokens',
    type: 'int',
    min: 40_000,
    max: 500_000,
    defaultVal: CACHE_DEFAULTS.cacheWarnTokens,
  },
  maxImageEdge: {
    file: 'media-slim.json',
    key: 'maxImageEdge',
    type: 'int',
    min: 512,
    max: 4096,
    defaultVal: MEDIA_DEFAULTS.maxImageEdge,
  },
  maxTier: {
    file: 'model-router.json',
    key: 'maxTier',
    type: 'int',
    min: 0,
    max: 5,
    defaultVal: ROUTER_DEFAULTS.maxTier,
  },
});

export function getQuickSettings() {
  const cfgDir = getConfigDir();
  const cacheCfg = readJsonObjSafe(path.join(cfgDir, 'inbox-and-cache-guard.json'));
  const mediaCfg = readJsonObjSafe(path.join(cfgDir, 'media-slim.json'));
  const routerCfg = readJsonObjSafe(path.join(cfgDir, 'model-router.json'));
  const tk = loadToolkitSettings();

  const numOr = (val, def, min, max) => {
    const n = Number(val);
    return Number.isInteger(n) && n >= min && n <= max ? n : def;
  };

  return {
    language: tk.language,
    resolvedLanguage: resolveLanguage(),
    cacheWarnTokens: numOr(cacheCfg.cacheWarnTokens, CACHE_DEFAULTS.cacheWarnTokens, 40_000, 500_000),
    maxImageEdge: numOr(mediaCfg.maxImageEdge, MEDIA_DEFAULTS.maxImageEdge, 512, 4096),
    maxTier: normalizeRouterTier(routerCfg.maxTier, ROUTER_DEFAULTS.maxTier, {
      role: 'max',
      scaleVersion: routerCfg.tierScaleVersion === 2 ? 2 : 1,
    }),
  };
}

export function setQuickSetting(key, rawValue) {
  if (key === 'language') {
    const norm = normalizeLanguageSetting(rawValue);
    if (!norm) throw new Error(`Invalid language: ${String(rawValue)}`);
    saveToolkitSettings({ language: norm });
    logActivity({
      module: 'toolkit',
      action: 'setting',
      status: 'ok',
      title: `Language · ${norm}`,
      detail: `agy-toolkit.json (language=${norm})`,
    });
    return getQuickSettings();
  }

  if (typeof key !== 'string' || !Object.hasOwn(QUICK_SETTING_SPECS, key)) {
    throw new Error(`Unknown setting: ${String(key)}`);
  }
  const spec = QUICK_SETTING_SPECS[key];
  let cleanVal;
  if (spec.type === 'int') {
    const n = Number(rawValue);
    if (!Number.isInteger(n) || n < spec.min || n > spec.max) {
      throw new Error(`Invalid value for ${key}: expected integer ${spec.min}..${spec.max}.`);
    }
    cleanVal = n;
  } else {
    if (typeof rawValue !== 'boolean') {
      throw new Error(`Invalid value for ${key}: expected boolean.`);
    }
    cleanVal = rawValue;
  }

  const cfgPath = path.join(getConfigDir(), spec.file);
  const current = readJsonObjStrictForWrite(cfgPath);
  const prevVal = current[spec.key];
  current[spec.key] = cleanVal;
  if (key === 'maxTier') {
    current.tierScaleVersion = 2;
  }
  // Keep longCmdMinTokens aligned with cacheWarnTokens when it wasn't customized independently
  if (key === 'cacheWarnTokens') {
    if (current.longCmdMinTokens === undefined || current.longCmdMinTokens === prevVal || current.longCmdMinTokens === CACHE_DEFAULTS.longCmdMinTokens) {
      current.longCmdMinTokens = cleanVal;
    }
  }
  writeJsonAtomic(cfgPath, current);

  logActivity({
    module: 'toolkit',
    action: 'setting',
    status: 'ok',
    title: `${key} · ${cleanVal}`,
    detail: `${spec.file} (${spec.key}=${cleanVal})`,
  });

  return getQuickSettings();
}

export function getPreparoStatePath() {
  const stateDir =
    process.env.MEDIR_STATE_DIR ||
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'medir');
  return path.join(stateDir, 'preparo-estado.json');
}

export async function getPowerAndPerfStatus(force = false) {
  const statePath = getPreparoStatePath();
  let activePerfState = null;
  if (fs.existsSync(statePath)) {
    activePerfState = readJsonObjSafe(statePath);
  }
  const perfActive = Boolean(activePerfState && Object.keys(activePerfState).length > 0);
  const perfState = perfActive
    ? {
        startedAt: activePerfState.timestamp || activePerfState.startedAt || null,
        gpuLocked: Boolean(activePerfState.gpuClockLocked ?? activePerfState.gpuLocked),
        prevPlanGuid: activePerfState.prevPowerGuid || null,
      }
    : null;

  const now = Date.now();
  if (!force && cachedPower && now - cachedPowerAt < POWER_CACHE_MS) {
    return { ...cachedPower, perfActive, perfState };
  }

  let activePlan = '';
  let activeGuid = '';
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync('powercfg.exe', ['/getactivescheme'], {
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true,
      });
      const guidMatch = stdout.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      const nameMatch = stdout.match(/\(([^)]+)\)\s*$/m);
      if (guidMatch) activeGuid = guidMatch[1];
      if (nameMatch) activePlan = nameMatch[1].trim();
    } catch {
      activePlan = '';
    }
  } else {
    activePlan = process.platform;
  }

  cachedPower = { activePlan, activeGuid };
  cachedPowerAt = now;
  return { activePlan, activeGuid, perfActive, perfState };
}

export function getAllPendingInbox(dbPath = getDefaultAiMemoryDbPath()) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { available: false, count: 0, items: [] };
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 250');
    } catch {
      // ignore pragma errors in read-only mode
    }
    const rows = db
      .prepare(
        `SELECT w.name AS workspace, p.name AS project,
                m.subject AS subject, m.from_agent AS fromAgent, m.created_at AS createdAt
         FROM agent_messages m
         JOIN projects p ON p.id = m.to_project_id
         JOIN workspaces w ON w.id = m.to_workspace_id
         WHERE m.state = 'pending'
         ORDER BY m.created_at DESC
         LIMIT 15`,
      )
      .all();

    return {
      available: true,
      count: rows.length,
      items: rows.map((r) => ({
        target: `${r.workspace}/${r.project}`,
        subject: String(r.subject || '(no subject)').slice(0, 120),
        fromAgent: String(r.fromAgent || 'agent'),
        createdAt: Number(r.createdAt || 0),
      })),
    };
  } catch {
    return { available: false, count: 0, items: [] };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

const binPathCache = new Map();

function isNonEmptyWindowsFile(p) {
  try {
    const st = fs.statSync(p);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function findExeOnPathFast(exeNames) {
  const pathEnv = String(process.env.PATH || process.env.Path || '');
  const dirs = pathEnv.split(path.delimiter).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const name of exeNames) {
    for (const dir of dirs) {
      const cand = path.join(dir, name);
      if (/\\Microsoft\\WindowsApps\\python/i.test(cand)) continue;
      if (isNonEmptyWindowsFile(cand)) return cand;
    }
  }
  return '';
}

function findFfmpegFallbackPath() {
  if (process.platform !== 'win32') return '';
  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const wgPkgs = path.join(localApp, 'Microsoft', 'WinGet', 'Packages');
  try {
    if (!fs.existsSync(wgPkgs)) return '';
    for (const d of fs.readdirSync(wgPkgs, { withFileTypes: true })) {
      if (!d.isDirectory() || !/ffmpeg/i.test(d.name)) continue;
      const pkgRoot = path.join(wgPkgs, d.name);
      const stack = [pkgRoot];
      let depth = 0;
      while (stack.length && depth < 4) {
        const next = [];
        for (const cur of stack) {
          for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
            const full = path.join(cur, ent.name);
            if (ent.isFile() && /^ffmpeg\.exe$/i.test(ent.name) && isNonEmptyWindowsFile(full)) return full;
            if (ent.isDirectory()) next.push(full);
          }
        }
        stack.length = 0;
        stack.push(...next);
        depth += 1;
      }
    }
  } catch {
    // ignore scan errors
  }
  return '';
}

async function probeBinAsync(key, exeNames, extraCandidates, versionArgs, force) {
  const now = Date.now();
  const cached = binPathCache.get(key);
  if (!force && cached && now - cached.at < HEALTH_CACHE_MS) return cached.bin;

  let bin = '';
  for (const cand of extraCandidates) {
    if (cand && isNonEmptyWindowsFile(cand)) {
      bin = cand;
      break;
    }
  }
  if (!bin) bin = findExeOnPathFast(exeNames);
  if (!bin && key === 'ffmpeg') bin = findFfmpegFallbackPath();

  // Only spawn a version probe when the binary was not resolved as a real non-empty file on disk
  // (avoids 4 blocking CreateProcessW spawns per cold snapshot/refresh on Windows).
  if (!bin) {
    for (const name of exeNames) {
      try {
        await execFileAsync(name, versionArgs, { timeout: 2500, windowsHide: true, encoding: 'utf8' });
        bin = name;
        break;
      } catch {
        // try next
      }
    }
  }

  binPathCache.set(key, { bin, at: now });
  return bin;
}

function collectPythonCandidatesFast() {
  const out = [];
  const seen = new Set();
  const push = (p) => {
    if (!p) return;
    const key = process.platform === 'win32' ? p.toLowerCase() : p;
    if (seen.has(key) || /\\Microsoft\\WindowsApps\\python/i.test(p)) return;
    seen.add(key);
    out.push(p);
  };
  if (process.platform === 'win32') {
    const pathPy = findExeOnPathFast(['python.exe']);
    if (pathPy) push(pathPy);
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const roots = [path.join(localApp, 'Programs', 'Python'), process.env.ProgramFiles || 'C:\\Program Files', 'C:\\'];
    for (const root of roots) {
      try {
        if (!fs.existsSync(root)) continue;
        const dirs = fs.readdirSync(root, { withFileTypes: true })
          .filter((e) => e.isDirectory() && /^Python/i.test(e.name))
          .map((e) => e.name)
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        for (const d of dirs) {
          const exe = path.join(root, d, 'python.exe');
          if (isNonEmptyWindowsFile(exe)) push(exe);
        }
      } catch {
        // ignore unreadable root
      }
    }
  } else {
    push('python3');
    push('python');
  }
  return out;
}

async function checkPythonPillowAsync(force = false) {
  const now = Date.now();
  const cached = binPathCache.get('python');
  const hasFreshCache = !force && cached && now - cached.at < HEALTH_CACHE_MS;
  if (hasFreshCache && !cached.bin) {
    return { ok: false, detailCode: 'python_missing', detail: 'Python not found' };
  }
  let pyBin = hasFreshCache ? cached.bin : '';
  let alreadyProbedStatus = '';
  if (!pyBin) {
    const cands = collectPythonCandidatesFast();
    for (const cand of cands) {
      try {
        const { stdout } = await execFileAsync(
          cand,
          ['-I', '-c', 'import PIL; print(getattr(PIL, "__version__", "ok"))'],
          { encoding: 'utf8', timeout: 2500, windowsHide: true },
        );
        binPathCache.set('python', { bin: cand, at: now });
        const ver = String(stdout || '').trim();
        return { ok: true, detailCode: 'pillow_ready', detail: ver ? `Pillow ${ver}` : 'Pillow ready' };
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
        if (!pyBin) {
          pyBin = cand;
          const isMissingPil = err?.code === 1 && /ModuleNotFoundError|No module named.*PIL/i.test(String(err?.stderr || ''));
          alreadyProbedStatus = isMissingPil ? 'pillow_missing' : 'python_error';
        }
      }
    }
    if (!pyBin) {
      pyBin = resolvePythonBin({ bypassCache: force });
    }
    binPathCache.set('python', { bin: pyBin || '', at: now });
  }
  if (!pyBin) {
    return { ok: false, detailCode: 'python_missing', detail: 'Python not found' };
  }
  if (alreadyProbedStatus === 'pillow_missing') {
    return { ok: false, detailCode: 'pillow_missing', detail: 'Pillow not installed' };
  }
  if (alreadyProbedStatus === 'python_error') {
    return { ok: false, detailCode: 'python_error', detail: 'Python check failed' };
  }
  try {
    const { stdout } = await execFileAsync(
      pyBin,
      ['-I', '-c', 'import PIL; print(getattr(PIL, "__version__", "ok"))'],
      { encoding: 'utf8', timeout: 2500, windowsHide: true },
    );
    const ver = String(stdout || '').trim();
    return { ok: true, detailCode: 'pillow_ready', detail: ver ? `Pillow ${ver}` : 'Pillow ready' };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: false, detailCode: 'python_missing', detail: 'Python not found' };
    }
    const isMissingPil = err?.code === 1 && /ModuleNotFoundError|No module named.*PIL/i.test(String(err?.stderr || ''));
    return isMissingPil
      ? { ok: false, detailCode: 'pillow_missing', detail: 'Pillow not installed' }
      : { ok: false, detailCode: 'python_error', detail: 'Python check failed' };
  }
}

function checkAiMemoryHooks() {
  const hooksPath = path.join(getConfigDir(), 'hooks.json');
  try {
    if (!fs.existsSync(hooksPath)) return { ok: false, detailCode: 'hooks_missing', detail: 'hooks.json ausente' };
    const raw = JSON.parse(stripBom(fs.readFileSync(hooksPath, 'utf8')));
    const ss = raw?.['ai-memory']?.SessionStart;
    const isFlat = Array.isArray(ss) && ss.some((e) => e && e.type === 'command');
    return {
      ok: isFlat,
      detailCode: isFlat ? 'hooks_valid' : 'hooks_invalid',
      detail: isFlat ? 'Formato plano válido' : 'SessionStart inválido',
    };
  } catch {
    return { ok: false, detailCode: 'hooks_bad_json', detail: 'JSON inválido' };
  }
}

function checkRtkConfig() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const tomlPath = path.join(appData, 'rtk', 'config.toml');
  try {
    if (!fs.existsSync(tomlPath)) return { ok: false, detailCode: 'rtk_missing', detail: 'config.toml ausente' };
    const text = fs.readFileSync(tomlPath, 'utf8');
    const excludesLs = /exclude_commands\s*=\s*\[[^\]]*["']ls["']/i.test(text);
    return {
      ok: excludesLs,
      detailCode: excludesLs ? 'rtk_ok' : 'rtk_ls_missing',
      detail: excludesLs ? 'ls excluído' : 'ls não excluído',
    };
  } catch {
    return { ok: false, detailCode: 'rtk_read_err', detail: 'Erro ao ler' };
  }
}

export async function getSystemHealth(force = false) {
  const now = Date.now();
  if (!force && cachedHealth && now - cachedHealthAt < HEALTH_CACHE_MS) {
    return cachedHealth;
  }

  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const win = process.platform === 'win32';
  const ripwireCands = [
    process.env.RIPWIRE_BIN ? String(process.env.RIPWIRE_BIN).trim() : '',
    ...(win
      ? [
          path.join(localApp, 'Programs', 'ripwire', 'ripwire.exe'),
          path.join(os.homedir(), '.cargo', 'bin', 'ripwire.exe'),
          path.join(localApp, 'Microsoft', 'WinGet', 'Links', 'ripwire.exe'),
        ]
      : [
          path.join(os.homedir(), '.local', 'bin', 'ripwire'),
          path.join(os.homedir(), '.cargo', 'bin', 'ripwire'),
          '/usr/local/bin/ripwire',
        ]),
  ].filter(Boolean);
  const wingetLinks = win ? path.join(localApp, 'Microsoft', 'WinGet', 'Links') : '';

  const [rg, fd, ffmpeg, ripwire, pillow] = await Promise.all([
    probeBinAsync('rg', win ? ['rg.exe', 'rg'] : ['rg'], wingetLinks ? [path.join(wingetLinks, 'rg.exe')] : [], ['--version'], force),
    probeBinAsync('fd', win ? ['fd.exe', 'fd'] : ['fd'], wingetLinks ? [path.join(wingetLinks, 'fd.exe')] : [], ['--version'], force),
    probeBinAsync('ffmpeg', win ? ['ffmpeg.exe', 'ffmpeg'] : ['ffmpeg'], wingetLinks ? [path.join(wingetLinks, 'ffmpeg.exe')] : [], ['-version'], force),
    probeBinAsync('ripwire', win ? ['ripwire.exe', 'ripwire'] : ['ripwire'], ripwireCands, ['--version'], force),
    checkPythonPillowAsync(force),
  ]);
  const agyVision = resolveAgyVisionBin({ bypassCache: force });
  const agyProbe = resolveAgyProbeBin({ bypassCache: force });
  const aiMem = checkAiMemoryHooks();
  const rtk = checkRtkConfig();

  cachedHealth = [
    { id: 'rg', label: 'ripgrep (rg)', ok: Boolean(rg), detailCode: rg ? 'ready' : 'missing', detail: rg ? 'Pronto' : 'Não encontrado' },
    { id: 'fd', label: 'fd-find (fd)', ok: Boolean(fd), detailCode: fd ? 'ready' : 'missing', detail: fd ? 'Pronto' : 'Não encontrado' },
    { id: 'ripwire', label: 'ripwire', ok: Boolean(ripwire), detailCode: ripwire ? 'ripwire_ready' : 'missing', detail: ripwire ? 'MCP enxuto (11 tools)' : 'Ausente' },
    { id: 'agy-vision', label: 'agy-vision', ok: Boolean(agyVision), detailCode: agyVision ? 'ready' : 'missing', detail: agyVision ? 'Pronto' : 'Ausente' },
    { id: 'agy-probe', label: 'agy-probe', ok: Boolean(agyProbe), detailCode: agyProbe ? 'ready' : 'missing', detail: agyProbe ? 'Pronto' : 'Ausente' },
    { id: 'ffmpeg', label: 'ffmpeg', ok: Boolean(ffmpeg), detailCode: ffmpeg ? 'ready' : 'missing', detail: ffmpeg ? 'Pronto' : 'Não encontrado' },
    { id: 'pillow', label: 'Python + Pillow', ok: pillow.ok, detailCode: pillow.detailCode, detail: pillow.detail },
    { id: 'ai-memory', label: 'ai-memory hooks', ok: aiMem.ok, detailCode: aiMem.detailCode, detail: aiMem.detail },
    { id: 'rtk', label: 'rtk config', ok: rtk.ok, detailCode: rtk.detailCode, detail: rtk.detail },
  ];
  cachedHealthAt = now;
  return cachedHealth;
}

export function resolveInstallScriptPath() {
  const cand = path.resolve(PLUGIN_ROOT, 'scripts', 'install.ps1');
  if (fs.existsSync(cand)) return cand;
  return '';
}

export function getOnboardingInfo(health = [], settings = loadToolkitSettings(), resolvedLang = resolveLanguage()) {
  const missing = health.filter((h) => !h.ok);
  const scriptPath = resolveInstallScriptPath();
  const langArg = resolvedLang === 'pt-BR' ? 'pt' : 'en';
  const command = scriptPath
    ? `pwsh -NoProfile -File "${scriptPath}" -InstallDepsOnly -Lang ${langArg}`
    : `pwsh -NoProfile -File scripts/install.ps1 -InstallDepsOnly -Lang ${langArg}`;
  return {
    missingCount: missing.length,
    missingIds: missing.map((m) => m.id),
    missingLabels: missing.map((m) => m.label),
    scriptAvailable: Boolean(scriptPath),
    scriptPath,
    command,
    dismissed: Boolean(settings.dismissedOnboarding),
  };
}

export function resolvePwshBin() {
  return resolveSharedPwshBin();
}

export function launchDepsInstaller(langPref) {
  const scriptPath = resolveInstallScriptPath();
  if (!scriptPath) {
    throw new Error('scripts/install.ps1 not found inside agy-toolkit plugin directory.');
  }
  // Ensure resolved path stays strictly inside PLUGIN_ROOT
  const normRoot = path.resolve(PLUGIN_ROOT).toLowerCase();
  const normScript = path.resolve(scriptPath).toLowerCase();
  if (!normScript.startsWith(normRoot + path.sep)) {
    throw new Error('Invalid installer script path.');
  }
  const lang = resolveLanguage(langPref) === 'pt-BR' ? 'pt' : 'en';
  const command = `pwsh -NoProfile -File "${scriptPath}" -InstallDepsOnly -Lang ${lang}`;
  if (process.platform !== 'win32') {
    return { launched: false, scriptPath, command };
  }

  // scripts/install.ps1 requires PowerShell 7+; verify pwsh exists before claiming success
  const pwshBin = resolvePwshBin();
  if (!pwshBin) {
    return { launched: false, reason: 'pwsh_missing', scriptPath, command };
  }

  const psArgs = ['-NoProfile', '-NoExit', '-File', scriptPath, '-InstallDepsOnly', '-Lang', lang];
  try {
    const child = spawn('cmd.exe', ['/c', 'start', '""', pwshBin, ...psArgs], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    return { launched: false, scriptPath, command };
  }

  logActivity({
    module: 'toolkit',
    action: 'install_deps',
    status: 'ok',
    title: lang === 'en' ? 'Dependency installer launched' : 'Instalador de dependências aberto',
    detail: `install.ps1 -InstallDepsOnly -Lang ${lang}`,
  });

  return { launched: true, scriptPath, lang };
}

export function buildDiagnosticsText(snap) {
  let version = '1.3.0';
  try {
    const pkg = readJsonObjSafe(path.join(PLUGIN_ROOT, 'plugin.json'));
    if (pkg.version) version = String(pkg.version);
  } catch {
    // ignore
  }
  const healthLines = (snap.health || []).map((h) => `  - ${h.label}: ${h.ok ? 'OK' : 'FAIL'} (${h.detail || h.detailCode || ''})`);
  const toggleLines = Object.values(snap.toggles || {}).map((t) => `  - ${t.label}: ${t.enabled ? 'ON' : 'OFF'}`);
  const recentIssues = (snap.events || [])
    .filter((e) => e.status === 'error' || e.status === 'warn')
    .slice(0, 5)
    .map((e) => `  - [${e.ts || ''}] ${e.module}/${e.action}: ${redactSecrets(e.title || '')} — ${redactSecrets(e.detail || '')}`);

  const clSrv = snap.carbonLoop?.server || {};
  const clPublic = clSrv.publicUrl ? redactSecrets(clSrv.publicUrl) : 'none';
  const ramPart = Number.isFinite(snap.queue?.freeRamMb)
    ? `, freeRam=${snap.queue.freeRamMb}${Number.isFinite(snap.queue?.totalRamMb) ? `/${snap.queue.totalRamMb}` : ''} MB`
    : '';
  const lines = [
    `AGY Toolkit Diagnostics`,
    `Version: ${version} | Node: ${process.version} | OS: ${process.platform} ${os.release()} (${os.arch()})`,
    `Language: ${snap.language} (setting: ${snap.languageSetting})`,
    `Quick Settings: cacheWarnTokens=${snap.settings?.cacheWarnTokens}, maxImageEdge=${snap.settings?.maxImageEdge}, maxTier=${snap.settings?.maxTier}`,
    `Queue: ${snap.queue?.usedPoints ?? 0}/${snap.queue?.maxPoints ?? 4} pts, GPU ${snap.queue?.gpuUsed ?? 0}/${snap.queue?.gpuCapacity ?? 1} (paused=${Boolean(snap.queue?.paused)}, running=${snap.queue?.running?.length ?? 0}, waiting=${snap.queue?.waiting?.length ?? 0}${ramPart})`,
    `Power: ${snap.power?.activePlan || 'unknown'} (perfActive=${Boolean(snap.power?.perfActive)})`,
    `Carbon Loop: ${clSrv.online ? 'online' : 'offline'} (backend=${clSrv.execBackend || 'none'}, lsBridgeReady=${Boolean(clSrv.lsBridgeReady)}, allowedRepos=${clSrv.allowedReposCount ?? 0}, publicUrl=${clPublic})`,
    `Session Metrics (${snap.metrics?.sessionsAnalyzed ?? 0} recent): cacheHit=${snap.metrics?.cacheHitPct ?? 'n/a'}%, turns/10ops=${snap.metrics?.turnsPer10Actions ?? 'n/a'}, stalls>60s=${snap.metrics?.stallsOver60s ?? 0} (${snap.metrics?.stallPct ?? 0}%), avgToolOut=${snap.metrics?.avgToolReturnLabel || '0 B'}`,
    `Toggles:`,
    ...toggleLines,
    `Health:`,
    ...healthLines,
    `Recent warnings/errors (${recentIssues.length}):`,
    ...(recentIssues.length ? recentIssues : ['  - none']),
  ];
  return redactSecrets(lines.join('\n'));
}

export function summarizeEvents(allEvents = []) {
  let savedBytes = 0;
  let mediaCount = 0;
  let routedCount = 0;
  let overriddenCount = 0;
  let alertsCount = 0;
  let inboxAlerts = 0;
  let cacheAlerts = 0;
  let mcpCallsCount = 0;
  const byModule = {
    'media-slim': 0,
    'model-router': 0,
    'cache-guard': 0,
    inbox: 0,
    tools: 0,
    lab: 0,
    windows: 0,
    toolkit: 0,
  };

  for (const e of allEvents) {
    const mod = String(e.module || 'toolkit');
    byModule[mod] = (byModule[mod] || 0) + 1;

    if (mod === 'media-slim') {
      mediaCount += 1;
      savedBytes += Math.max(0, Number(e.savedBytes || 0));
    } else if (mod === 'model-router') {
      routedCount += 1;
      if (e.action === 'route_override' || e.meta?.overwritten) overriddenCount += 1;
    } else if (mod === 'cache-guard') {
      alertsCount += 1;
      cacheAlerts += 1;
    } else if (mod === 'inbox') {
      alertsCount += 1;
      inboxAlerts += 1;
    } else if (mod === 'tools' || mod === 'lab' || mod === 'windows') {
      mcpCallsCount += 1;
    }
  }

  return {
    totalEvents: allEvents.length,
    savedBytes,
    savedLabel: formatBytes(savedBytes),
    mediaCount,
    routedCount,
    overriddenCount,
    alertsCount,
    inboxAlerts,
    cacheAlerts,
    mcpCallsCount,
    byModule,
  };
}

export async function getDashboardSnapshot({ moduleFilter = 'all', limit = 120, forceHealth = false, togglesOverride = null } = {}) {
  const normFilter = String(moduleFilter || 'all').trim().toLowerCase() || 'all';
  // Launch subprocess & HTTP probes first so they overlap with synchronous disk/SQLite reads below
  const powerPromise = getPowerAndPerfStatus(forceHealth);
  const healthPromise = getSystemHealth(forceHealth);
  const carbonPromise = getCarbonLoopSnapshot();

  const { events, allEvents, total, filteredTotal, fromLegacy } = readActivityEvents({
    limit,
    moduleFilter: normFilter,
    includeLegacyIfMissing: true,
  });

  let queue;
  try {
    queue = queueStatus({ recentHistory: 0 });
  } catch {
    queue = { usedPoints: 0, capacity: 4, paused: false, running: [], waiting: [] };
  }

  const sanitizeProc = (p) => ({
    id: p?.id || '',
    nome: String(p?.nome || p?.name || 'process').slice(0, 80),
    tipo: String(p?.tipo || '').slice(0, 24),
    peso: Number(p?.peso) || 1,
    gpu: Boolean(p?.gpu),
    pid: Number(p?.pid) || null,
    prioridade: Boolean(p?.prioridade),
    cmd: redactSecrets(String(p?.cmd || '')).slice(0, 140),
    inicio: p?.inicio || null,
  });

  const sanitizedRunning = Array.isArray(queue.running) ? queue.running.map(sanitizeProc) : [];
  const sanitizedWaiting = Array.isArray(queue.waiting) ? queue.waiting.map(sanitizeProc) : [];
  const runtime = getRuntimeActivity({ queueItems: [...sanitizedRunning, ...sanitizedWaiting] });
  const inbox = getAllPendingInbox();
  const metrics = getTranscriptMetrics({ force: forceHealth });
  const toolkitSettings = loadToolkitSettings();
  const resolvedLang = resolveLanguage();

  const [power, health, carbonLoop] = await Promise.all([powerPromise, healthPromise, carbonPromise]);

  return {
    updatedAt: new Date().toISOString(),
    fromLegacy,
    language: resolvedLang,
    languageSetting: toolkitSettings.language,
    moduleFilter: normFilter,
    total,
    filteredTotal,
    summary: summarizeEvents(allEvents),
    events,
    toggles: togglesOverride || getToggleStates(),
    settings: getQuickSettings(),
    onboarding: getOnboardingInfo(health, toolkitSettings, resolvedLang),
    queue: {
      usedPoints: queue.usedPoints ?? 0,
      maxPoints: queue.capacity ?? 4,
      gpuUsed: queue.gpuUsed ?? 0,
      gpuCapacity: queue.gpuCapacity ?? 1,
      freeRamMb: queue.freeRamMb ?? null,
      totalRamMb: queue.totalRamMb ?? null,
      paused: Boolean(queue.paused),
      running: sanitizedRunning,
      waiting: sanitizedWaiting,
    },
    subagents: runtime.subagents,
    backgroundTasks: runtime.backgroundTasks,
    power,
    inbox,
    metrics,
    carbonLoop,
    health,
  };
}

function openDirInExplorer(dirPath) {
  const full = path.resolve(dirPath);
  if (full.includes('"') || full.includes('\0')) {
    throw new Error('Invalid path for Explorer.');
  }
  fs.mkdirSync(full, { recursive: true });
  if (process.platform === 'win32') {
    const child = spawn('explorer.exe', [`"${full}"`], {
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true,
    });
    child.on('error', () => {
      // never crash MCP server on explorer spawn error
    });
    child.unref();
  }
  return full;
}

export async function runDashboardAction(action, opts = {}) {
  const moduleFilter = opts.moduleFilter || 'all';
  if (action === 'clear_log') {
    const ok = clearActivityLog();
    return { ok, action, snapshot: await getDashboardSnapshot({ moduleFilter, forceHealth: false }) };
  }
  if (action === 'refresh_health') {
    return { ok: true, action, snapshot: await getDashboardSnapshot({ moduleFilter, forceHealth: true }) };
  }
  if (action === 'open_config_dir') {
    const opened = openDirInExplorer(getConfigDir());
    return { ok: true, action, path: opened };
  }
  if (action === 'open_data_dir') {
    const opened = openDirInExplorer(getToolkitDataDir());
    return { ok: true, action, path: opened };
  }
  if (action === 'set_language') {
    const settings = setQuickSetting('language', opts.language ?? opts.value);
    return {
      ok: true,
      action,
      settings,
      snapshot: await getDashboardSnapshot({ moduleFilter, forceHealth: false }),
    };
  }
  if (action === 'set_setting') {
    const settings = setQuickSetting(opts.key, opts.value);
    return {
      ok: true,
      action,
      settings,
      snapshot: await getDashboardSnapshot({ moduleFilter, forceHealth: false }),
    };
  }
  if (action === 'dismiss_onboarding') {
    const dismissed = opts.dismissed === undefined ? true : Boolean(opts.dismissed);
    saveToolkitSettings({ dismissedOnboarding: dismissed });
    return {
      ok: true,
      action,
      dismissed,
      snapshot: await getDashboardSnapshot({ moduleFilter, forceHealth: false }),
    };
  }
  if (action === 'install_deps') {
    const launch = launchDepsInstaller(opts.language);
    return { ok: true, action, ...launch };
  }
  if (action === 'diagnostics') {
    const snap = await getDashboardSnapshot({ moduleFilter: 'all', limit: 120, forceHealth: true });
    return { ok: true, action, text: buildDiagnosticsText(snap), snapshot: snap };
  }
  if (action === 'carbon_loop_control') {
    const res = await controlCarbonLoop(opts.control, opts.cycleId);
    return {
      ...res,
      action,
      snapshot: await getDashboardSnapshot({ moduleFilter, forceHealth: false }),
    };
  }
  if (action === 'save_carbon_config') {
    const patch =
      opts.carbonConfig && typeof opts.carbonConfig === 'object' && !Array.isArray(opts.carbonConfig)
        ? opts.carbonConfig
        : opts.key
          ? { [opts.key]: opts.value }
          : {};
    const prevCfg = loadCarbonLoopConfig();
    const config = saveCarbonLoopConfig(patch);
    let restarted = false;
    let restartDeferred = false;
    if (opts.restartIfOnline === true && Object.hasOwn(patch, 'publicUrl') && config.publicUrl !== prevCfg.publicUrl) {
      const before = await getCarbonLoopSnapshot();
      const hasExecuting = (before.cycles || []).some((c) => c.status === 'executing');
      if (before.server.online && hasExecuting) {
        restartDeferred = true;
      } else if (before.server.online && !hasExecuting) {
        await controlCarbonLoop('stop_server');
        await controlCarbonLoop('start_server');
        restarted = true;
      }
    }
    logActivity({
      module: 'carbon-loop',
      action: 'save_config',
      status: 'ok',
      title: resolveLanguage() === 'en' ? 'Carbon Loop config saved' : 'Configuração do Carbon Loop salva',
      detail: `executor=${config.defaultExecutor}${config.publicUrl ? ` · ${redactSecrets(config.publicUrl)}` : ''}${restarted ? ' · restarted' : restartDeferred ? ' · restart deferred' : ''}`,
    });
    return {
      ok: true,
      action,
      config,
      restarted,
      restartDeferred,
      snapshot: await getDashboardSnapshot({ moduleFilter, forceHealth: false }),
    };
  }
  throw new Error(`Ação desconhecida / Unknown action: ${action}`);
}
