import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import {
  clearActivityLog,
  formatBytes,
  getToolkitDataDir,
  logActivity,
  readActivityEvents,
  redactSecrets,
} from '../../shared/activity.mjs';
import { resolveNativeBin } from '../../dev-toolbox/lib/search.mjs';
import { resolveFfmpegBin } from '../../media-slim/lib/media.mjs';
import { getDefaultAiMemoryDbPath } from '../../inbox-and-cache-guard/lib/inbox.mjs';
import { queueStatus } from '../../recomp-lab/lib/runners.mjs';
import { getRuntimeActivity } from './runtime.mjs';

const execFileAsync = promisify(execFile);

const HEALTH_CACHE_MS = 30_000;
const POWER_CACHE_MS = 15_000;

let cachedHealth = null;
let cachedHealthAt = 0;
let cachedPower = null;
let cachedPowerAt = 0;

export function getConfigDir() {
  if (process.env.AGY_TOOLKIT_CONFIG_DIR) return process.env.AGY_TOOLKIT_CONFIG_DIR;
  return path.join(os.homedir(), '.gemini', 'config');
}

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

function readJsonObjSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(stripBom(fs.readFileSync(filePath, 'utf8')));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readJsonObjStrictForWrite(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = stripBom(fs.readFileSync(filePath, 'utf8'));
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Configuração inválida em ${path.basename(filePath)} (esperado objeto JSON).`);
  }
  return parsed;
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    fs.rmSync(tmp, { force: true });
  }
}

export const TOGGLE_SPECS = Object.freeze({
  'model-router': {
    file: 'model-router.json',
    key: 'enabled',
    defaultVal: true,
    label: 'Model Router',
    desc: 'Ajusta automaticamente o modelo/esforço de subagentes, swarm e sessões.',
  },
  'media-slim': {
    file: 'media-slim.json',
    key: 'enabled',
    defaultVal: true,
    label: 'Media Slim',
    desc: 'Comprime uploads pesados e gera previews <=1280px preservando originais.',
  },
  'cache-guard': {
    file: 'inbox-and-cache-guard.json',
    key: 'enabled',
    defaultVal: true,
    label: 'Cache Guard',
    desc: 'Avisa antes de perder o KV cache (>120K tokens / comandos >5 min).',
  },
  inbox: {
    file: 'inbox-and-cache-guard.json',
    key: 'checkInbox',
    defaultVal: true,
    label: 'Inbox ai-memory',
    desc: 'Notifica automaticamente mensagens pendentes entre projetos.',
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
      file: spec.file,
    };
  }
  // Inbox check only runs when the inbox-and-cache-guard hook itself is enabled
  out.inbox.effectiveEnabled = Boolean(out['cache-guard'].enabled && out.inbox.enabled);
  return out;
}

export function setToggleState(target, enabled) {
  if (typeof target !== 'string' || !Object.hasOwn(TOGGLE_SPECS, target)) {
    throw new Error(`Controle desconhecido: ${String(target)}`);
  }
  if (typeof enabled !== 'boolean') {
    throw new Error(`Valor inválido para ${target}: esperado boolean.`);
  }
  const spec = TOGGLE_SPECS[target];
  const cfgPath = path.join(getConfigDir(), spec.file);
  const current = readJsonObjStrictForWrite(cfgPath);
  current[spec.key] = enabled;
  writeJsonAtomic(cfgPath, current);

  logActivity({
    module: 'toolkit',
    action: 'toggle',
    status: enabled ? 'ok' : 'warn',
    title: `${spec.label} · ${enabled ? 'ativado' : 'pausado'}`,
    detail: `Atualizado em ${spec.file} (${spec.key}=${enabled})`,
  });

  return getToggleStates();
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

  let activePlan = 'Desconhecido';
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
      activePlan = 'Indisponível';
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
        subject: String(r.subject || '(sem assunto)').slice(0, 120),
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

async function checkRipwireBinAsync() {
  const known = 'K:\\src\\ripwire-0.6.10-windows-x64\\ripwire.exe';
  if (fs.existsSync(known)) return known;
  try {
    await execFileAsync('ripwire', ['--version'], { timeout: 2000, windowsHide: true });
    return 'ripwire';
  } catch {
    return '';
  }
}

function checkAiMemoryHooks() {
  const hooksPath = path.join(getConfigDir(), 'hooks.json');
  try {
    if (!fs.existsSync(hooksPath)) return { ok: false, detail: 'hooks.json ausente' };
    const raw = JSON.parse(stripBom(fs.readFileSync(hooksPath, 'utf8')));
    const ss = raw?.['ai-memory']?.SessionStart;
    const isFlat = Array.isArray(ss) && ss.some((e) => e && e.type === 'command');
    return { ok: isFlat, detail: isFlat ? 'Formato plano válido' : 'SessionStart inválido' };
  } catch {
    return { ok: false, detail: 'JSON inválido' };
  }
}

function checkRtkConfig() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const tomlPath = path.join(appData, 'rtk', 'config.toml');
  try {
    if (!fs.existsSync(tomlPath)) return { ok: false, detail: 'config.toml ausente' };
    const text = fs.readFileSync(tomlPath, 'utf8');
    const excludesLs = /exclude_commands\s*=\s*\[[^\]]*["']ls["']/i.test(text);
    return { ok: excludesLs, detail: excludesLs ? 'ls excluído' : 'ls não excluído' };
  } catch {
    return { ok: false, detail: 'Erro ao ler' };
  }
}

export async function getSystemHealth(force = false) {
  const now = Date.now();
  if (!force && cachedHealth && now - cachedHealthAt < HEALTH_CACHE_MS) {
    return cachedHealth;
  }

  const rg = resolveNativeBin('rg', { bypassCache: force });
  const fd = resolveNativeBin('fd', { bypassCache: force });
  const ffmpeg = resolveFfmpegBin({ bypassCache: force });
  const ripwire = await checkRipwireBinAsync();
  const aiMem = checkAiMemoryHooks();
  const rtk = checkRtkConfig();

  cachedHealth = [
    { id: 'rg', label: 'ripgrep (rg)', ok: Boolean(rg), detail: rg ? 'Pronto' : 'Não encontrado' },
    { id: 'fd', label: 'fd-find (fd)', ok: Boolean(fd), detail: fd ? 'Pronto' : 'Não encontrado' },
    { id: 'ripwire', label: 'ripwire', ok: Boolean(ripwire), detail: ripwire ? 'MCP enxuto (11 tools)' : 'Ausente' },
    { id: 'ffmpeg', label: 'ffmpeg', ok: Boolean(ffmpeg), detail: ffmpeg ? 'Pronto' : 'Não encontrado' },
    { id: 'ai-memory', label: 'ai-memory hooks', ok: aiMem.ok, detail: aiMem.detail },
    { id: 'rtk', label: 'rtk config', ok: rtk.ok, detail: rtk.detail },
  ];
  cachedHealthAt = now;
  return cachedHealth;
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

  const [power, health] = await Promise.all([
    getPowerAndPerfStatus(forceHealth),
    getSystemHealth(forceHealth),
  ]);

  const sanitizeProc = (p) => ({
    id: p?.id || '',
    nome: String(p?.nome || p?.name || 'processo').slice(0, 80),
    tipo: String(p?.tipo || '').slice(0, 24),
    peso: Number(p?.peso) || 1,
    pid: Number(p?.pid) || null,
    prioridade: Boolean(p?.prioridade),
    cmd: redactSecrets(String(p?.cmd || '')).slice(0, 140),
    inicio: p?.inicio || null,
  });

  const sanitizedRunning = Array.isArray(queue.running) ? queue.running.map(sanitizeProc) : [];
  const sanitizedWaiting = Array.isArray(queue.waiting) ? queue.waiting.map(sanitizeProc) : [];
  const runtime = getRuntimeActivity({ queueItems: [...sanitizedRunning, ...sanitizedWaiting] });

  return {
    updatedAt: new Date().toISOString(),
    fromLegacy,
    moduleFilter: normFilter,
    total,
    filteredTotal,
    summary: summarizeEvents(allEvents),
    events,
    toggles: togglesOverride || getToggleStates(),
    queue: {
      usedPoints: queue.usedPoints ?? 0,
      maxPoints: queue.capacity ?? 4,
      paused: Boolean(queue.paused),
      running: sanitizedRunning,
      waiting: sanitizedWaiting,
    },
    subagents: runtime.subagents,
    backgroundTasks: runtime.backgroundTasks,
    power,
    inbox: getAllPendingInbox(),
    health,
  };
}

function openDirInExplorer(dirPath) {
  const full = path.resolve(dirPath);
  if (full.includes('"') || full.includes('\0')) {
    throw new Error('Caminho inválido para abrir no Explorer.');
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

export async function runDashboardAction(action, { moduleFilter = 'all' } = {}) {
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
  throw new Error(`Ação desconhecida: ${action}`);
}
