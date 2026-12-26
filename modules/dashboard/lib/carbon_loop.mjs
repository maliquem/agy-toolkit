import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from '../../shared/activity.mjs';
import {
  getCarbonLoopDataDir,
  isPidAlive,
  probeLsAddressHealthDetailed,
  publishLsBridgeFromEnv,
  readLsBridge,
} from '../../shared/ls_bridge.mjs';
import {
  normalizeGoldQualityMode,
  readJsonObjStrictForWrite,
  stripBom,
  withJsonFileLock,
  writeJsonAtomic,
} from '../../shared/settings.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..', '..');

const VALID_CONTROLS = new Set(['pause', 'resume', 'stop', 'clear', 'start_server', 'stop_server', 'enable_funnel']);
const ACTIVE_STATUSES = new Set(['executing', 'awaiting_review', 'changes_requested', 'paused', 'planned']);
const TERMINAL_STATUSES = new Set(['approved', 'stopped', 'failed']);
export const VALID_CARBON_EXECUTORS = Object.freeze([
  'auto',
  'hydrogen-high',
  'helium-xhigh',
  'neon-high',
  'neon-xhigh',
  'helium-high',
  'carbon-high',
  'helium-medium',
]);
const EXECUTOR_ALIASES = Object.freeze({
  auto: 'auto',
  'model-router': 'auto',
  router: 'auto',
  'hydrogen-high': 'hydrogen-high',
  hydrogen: 'hydrogen-high',
  'hydrogen-xhigh': 'hydrogen-high',
  'neon-medium': 'hydrogen-high',
  'neon-mid': 'hydrogen-high',
  'helium-xhigh': 'helium-xhigh',
  'helium-x-high': 'helium-xhigh',
  'neon-xhigh': 'neon-xhigh',
  'neon-x-high': 'neon-xhigh',
  neon: 'neon-xhigh',
  'neon-high': 'neon-high',
  'helium-high': 'helium-high',
  helium: 'helium-high',
  'carbon-high': 'carbon-high',
  carbon: 'carbon-high',
  'helium-medium': 'helium-medium',
  'helium-mid': 'helium-medium',
  'helium-low': 'helium-medium',
  'neon-low': 'helium-medium',
  'hydrogen-medium': 'helium-medium',
  'hydrogen-mid': 'helium-medium',
  'hydrogen-low': 'helium-medium',
});

export function normalizeCarbonExecutor(raw, { strict = false } = {}) {
  const rawStr = String(raw || '').trim();
  const key = rawStr.toLowerCase().replace(/^gemini-(?:4-)?/, '');
  if (Object.hasOwn(EXECUTOR_ALIASES, key)) {
    return EXECUTOR_ALIASES[key];
  }
  if (strict) {
    throw new Error(`Invalid defaultExecutor: ${rawStr}`);
  }
  return 'auto';
}
const TAILSCALE_CACHE_MS = 30_000;
const HEALTH_GRACE_MS = 15_000;
const HEALTH_MAX_TRANSIENT_MISSES = 1;
const BRIDGE_GRACE_MS = 12_000;
const MAX_GRACE_ENTRIES = 8;

let startInFlight = null;
let cachedTailscale = null;
let cachedTailscalePort = null;
let cachedTailscaleAt = 0;
let inFlightTailscale = null;
let inFlightTailscalePort = 0;
let tailscaleEpoch = 0;
const jsonFileCache = new Map();
const healthGraceCache = new Map(); // dir -> { pid, port, lastOkAt, latencyMs, misses }
const bridgeGraceCache = new Map(); // lsAddress -> { lastOkAt, misses }

export function resetCarbonLoopHealthCache() {
  healthGraceCache.clear();
  bridgeGraceCache.clear();
}

export function getCarbonLoopDir() {
  return getCarbonLoopDataDir();
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(stripBom(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return fallback;
  }
}

function readJsonCached(filePath, fallback) {
  try {
    const st = fs.statSync(filePath);
    const prev = jsonFileCache.get(filePath);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && prev.ino === st.ino) {
      return prev.data;
    }
    const data = JSON.parse(stripBom(fs.readFileSync(filePath, 'utf8')));
    jsonFileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, data });
    return data;
  } catch {
    jsonFileCache.delete(filePath);
    return fallback;
  }
}

function readStateStrictForWrite(statePath) {
  if (!fs.existsSync(statePath)) {
    return { version: 1, updatedAt: new Date().toISOString(), cycles: [] };
  }
  const parsed = JSON.parse(stripBom(fs.readFileSync(statePath, 'utf8')));
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cycles)) {
    throw new Error('Corrupted Carbon Loop state.json (expected object with cycles array).');
  }
  return parsed;
}

export function resolveOrchestratorDir(dir, serverInfo) {
  const cfg = readJsonSafe(path.join(dir, 'config.json'), {});
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    process.env.AGY_ORCHESTRATOR_DIR,
    cfg?.orchestratorDir,
    serverInfo?.orchestratorDir,
    path.resolve(PLUGIN_ROOT, '..', 'Agy-gemini-orchestrator'),
    path.join(localAppData, 'Programs', 'agy-gemini-orchestrator'),
    path.join(os.homedir(), 'src', 'Agy-gemini-orchestrator'),
    'C:\\src\\Agy-gemini-orchestrator',
  ].filter(Boolean);
  for (const c of candidates) {
    const resolved = path.resolve(String(c));
    if (fs.existsSync(path.join(resolved, 'src', 'cli.mjs'))) {
      return resolved;
    }
  }
  return null;
}

export function isFunnelActiveForPort(funnelOutput, port = 4877) {
  const text = String(funnelOutput || '');
  if (!text.trim() || /no serve config/i.test(text)) return false;
  const p = Number(port) || 4877;
  const portRe = new RegExp(`(?:\\bproxy\\b.*|127\\.0\\.0\\.1|localhost|\\[::1\\]):${p}(?:\\D|$)`, 'i');
  let inFunnelBlock = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(?:https?|tcp|tls-terminated-tcp):\/\//i.test(line)) {
      inFunnelBlock = /\(funnel on\)/i.test(line);
      continue;
    }
    if (inFunnelBlock && portRe.test(line)) {
      return true;
    }
  }
  return false;
}

function getTailscaleCandidates() {
  return process.platform === 'win32'
    ? ['tailscale', 'C:\\Program Files\\Tailscale\\tailscale.exe']
    : ['tailscale'];
}

export async function inspectTailscaleStatus(port = 4877, { force = false, execFn = null } = {}) {
  const p = Number(port) || 4877;
  if (!execFn && process.env.AGY_DISABLE_TAILSCALE_PROBE === '1') {
    return { installed: false, bin: '', dnsName: '', funnelActive: false };
  }
  const now = Date.now();
  if (!execFn && !force && cachedTailscale && cachedTailscalePort === p && now - cachedTailscaleAt < TAILSCALE_CACHE_MS) {
    return cachedTailscale;
  }
  if (!execFn && !force && inFlightTailscale && inFlightTailscalePort === p) {
    return inFlightTailscale;
  }

  const epoch = force ? ++tailscaleEpoch : tailscaleEpoch;
  const runProbe = async () => {
    const runner = execFn || execFileAsync;
    const candidates = execFn ? ['tailscale'] : getTailscaleCandidates();
    let result = { installed: false, bin: '', dnsName: '', funnelActive: false };

    for (const bin of candidates) {
      try {
        if (!execFn && bin.includes('\\') && !fs.existsSync(bin)) continue;
        const [statusRes, funnelRes] = await Promise.all([
          runner(bin, ['status', '--json'], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 2500,
          }),
          runner(bin, ['funnel', 'status'], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 2500,
          }).catch(() => ({ stdout: '' })),
        ]);
        const parsed = JSON.parse(statusRes?.stdout || '{}');
        const dns = String(parsed?.Self?.DNSName || '').replace(/\.+$/, '').trim();
        const dnsName = dns ? `https://${dns}` : '';
        const funnelActive = isFunnelActiveForPort(funnelRes?.stdout || '', p);
        result = { installed: true, bin, dnsName, funnelActive };
        break;
      } catch {
        // try next candidate
      }
    }

    if (!execFn && epoch === tailscaleEpoch) {
      cachedTailscale = result;
      cachedTailscalePort = p;
      cachedTailscaleAt = Date.now();
    }
    return result;
  };

  if (execFn) return runProbe();

  const promise = runProbe().finally(() => {
    if (inFlightTailscale === promise) {
      inFlightTailscale = null;
      inFlightTailscalePort = 0;
    }
  });
  inFlightTailscale = promise;
  inFlightTailscalePort = p;
  return promise;
}

export async function resolvePublicUrl(dir, serverInfo, { tailscaleStatus = null } = {}) {
  const cfg = readJsonSafe(path.join(dir, 'config.json'), {});
  const envUrl = process.env.AGY_ORCHESTRATOR_PUBLIC_URL;
  const hasCfgPublicUrl = cfg && typeof cfg === 'object' && Object.hasOwn(cfg, 'publicUrl') && typeof cfg.publicUrl === 'string';
  const explicit = envUrl ? envUrl : hasCfgPublicUrl ? cfg.publicUrl : serverInfo?.publicUrl || '';
  if (explicit && String(explicit).trim()) return String(explicit).trim().replace(/\/+$/, '');
  const ts = tailscaleStatus || (await inspectTailscaleStatus(serverInfo?.port || 4877));
  return ts.funnelActive && ts.dnsName ? ts.dnsName : '';
}

export function normalizeAutoCleanPolicy(raw, { strict = false } = {}) {
  const s = String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
  if (s === 'immediate' || s === 'imediato' || s === 'on_approve') return 'immediate';
  if (s === '15m' || s === '15min' || s === 'delayed') return '15m';
  if (s === 'keep3' || s === 'manter3' || s === 'last3') return 'keep3';
  if (s === 'manual' || s === 'off') return 'manual';
  if (strict) {
    throw new Error(`Invalid autoCleanPolicy: ${String(raw)}`);
  }
  return 'immediate';
}

export function loadCarbonLoopConfig(dir = getCarbonLoopDir()) {
  const raw = readJsonSafe(path.join(dir, 'config.json'), {});
  const maxIterNum = Number(raw?.maxIterations);
  const goldQuality = raw?.goldQuality === undefined ? true : Boolean(raw.goldQuality);
  const normGoldMode = normalizeGoldQualityMode(raw?.goldQualityMode);
  const goldQualityMode = !goldQuality ? 'prototype' : (normGoldMode || 'gold');
  const autoCleanCompleted = raw?.autoCleanCompleted === undefined ? true : Boolean(raw.autoCleanCompleted);
  const autoCleanPolicy = raw?.autoCleanPolicy !== undefined
    ? normalizeAutoCleanPolicy(raw.autoCleanPolicy, { strict: false })
    : (autoCleanCompleted ? 'immediate' : 'manual');
  return {
    publicUrl: typeof raw?.publicUrl === 'string' ? raw.publicUrl.trim().replace(/\/+$/, '') : '',
    defaultExecutor:
      typeof raw?.defaultExecutor === 'string' && raw.defaultExecutor.trim()
        ? normalizeCarbonExecutor(raw.defaultExecutor, { strict: false })
        : 'auto',
    orchestratorDir: typeof raw?.orchestratorDir === 'string' ? raw.orchestratorDir.trim() : '',
    maxIterations: Number.isInteger(maxIterNum) && maxIterNum >= 1 && maxIterNum <= 10 ? maxIterNum : 3,
    autoStartServer: Boolean(raw?.autoStartServer),
    autoAnalise: raw?.autoAnalise === undefined ? true : Boolean(raw.autoAnalise),
    autoEvidenceGate: raw?.autoEvidenceGate === undefined ? true : Boolean(raw.autoEvidenceGate),
    goldQuality,
    goldQualityMode,
    enableVisualQaLoop: raw?.enableVisualQaLoop === undefined ? true : Boolean(raw.enableVisualQaLoop),
    enableRepoBrain: raw?.enableRepoBrain === undefined ? true : Boolean(raw.enableRepoBrain),
    enablePreFlightPack: raw?.enablePreFlightPack === undefined ? true : Boolean(raw.enablePreFlightPack),
    autoCleanCompleted,
    autoCleanPolicy,
    deleteCompletedConversations:
      raw?.deleteCompletedConversations === undefined ? true : Boolean(raw.deleteCompletedConversations),
  };
}

export function saveCarbonLoopConfig(patch = {}, dir = getCarbonLoopDir()) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Carbon Loop config patch must be an object.');
  }
  const cfgPath = path.join(dir, 'config.json');
  return withJsonFileLock(cfgPath, () => {
    const current = readJsonObjStrictForWrite(cfgPath);

    if (Object.hasOwn(patch, 'publicUrl')) {
      if (typeof patch.publicUrl !== 'string') {
        throw new Error('publicUrl must be a string.');
      }
      const clean = patch.publicUrl.trim().replace(/\/+$/, '');
      if (clean) {
        let parsed;
        try {
          parsed = new URL(clean);
        } catch {
          throw new Error('Invalid publicUrl (expected valid http:// or https:// URL).');
        }
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          throw new Error('Invalid publicUrl protocol (expected http:// or https://).');
        }
      }
      current.publicUrl = clean;
    }

    if (Object.hasOwn(patch, 'defaultExecutor')) {
      current.defaultExecutor = normalizeCarbonExecutor(patch.defaultExecutor, { strict: true });
    }

    if (Object.hasOwn(patch, 'orchestratorDir')) {
      if (typeof patch.orchestratorDir !== 'string') {
        throw new Error('orchestratorDir must be a string.');
      }
      const clean = patch.orchestratorDir.trim();
      if (clean) {
        if (clean.includes('\0') || !path.isAbsolute(clean)) {
          throw new Error('orchestratorDir must be an absolute path.');
        }
        current.orchestratorDir = path.resolve(clean);
      } else {
        current.orchestratorDir = '';
      }
    }

    if (Object.hasOwn(patch, 'maxIterations')) {
      const n = Number(patch.maxIterations);
      if (!Number.isInteger(n) || n < 1 || n > 10) {
        throw new Error('maxIterations must be an integer between 1 and 10.');
      }
      current.maxIterations = n;
    }

    if (Object.hasOwn(patch, 'autoStartServer')) {
      if (typeof patch.autoStartServer !== 'boolean') {
        throw new Error('autoStartServer must be a boolean.');
      }
      current.autoStartServer = patch.autoStartServer;
    }

    if (Object.hasOwn(patch, 'autoAnalise')) {
      if (typeof patch.autoAnalise !== 'boolean') {
        throw new Error('autoAnalise must be a boolean.');
      }
      current.autoAnalise = patch.autoAnalise;
    }

    if (Object.hasOwn(patch, 'autoEvidenceGate')) {
      if (typeof patch.autoEvidenceGate !== 'boolean') {
        throw new Error('autoEvidenceGate must be a boolean.');
      }
      current.autoEvidenceGate = patch.autoEvidenceGate;
    }

    for (const boolKey of [
      'goldQuality',
      'enableVisualQaLoop',
      'enableRepoBrain',
      'enablePreFlightPack',
      'autoCleanCompleted',
      'deleteCompletedConversations',
    ]) {
      if (Object.hasOwn(patch, boolKey)) {
        if (typeof patch[boolKey] !== 'boolean') {
          throw new Error(`${boolKey} must be a boolean.`);
        }
        current[boolKey] = patch[boolKey];
      }
    }

    if (Object.hasOwn(patch, 'goldQuality') && !Object.hasOwn(patch, 'goldQualityMode')) {
      if (!patch.goldQuality) {
        current.goldQualityMode = 'prototype';
      } else if (normalizeGoldQualityMode(current.goldQualityMode) === 'prototype' || !current.goldQualityMode) {
        current.goldQualityMode = 'gold';
      }
    }

    if (Object.hasOwn(patch, 'goldQualityMode')) {
      const normGold = normalizeGoldQualityMode(patch.goldQualityMode);
      if (!normGold) {
        throw new Error(`Invalid goldQualityMode: ${String(patch.goldQualityMode)}`);
      }
      current.goldQualityMode = normGold;
      if (!Object.hasOwn(patch, 'goldQuality')) {
        current.goldQuality = normGold !== 'prototype';
      }
    }

    if (Object.hasOwn(patch, 'autoCleanCompleted') && !Object.hasOwn(patch, 'autoCleanPolicy')) {
      if (!patch.autoCleanCompleted) {
        current.autoCleanPolicy = 'manual';
      } else if (normalizeAutoCleanPolicy(current.autoCleanPolicy, { strict: false }) === 'manual' || !current.autoCleanPolicy) {
        current.autoCleanPolicy = 'immediate';
      }
    }

    if (Object.hasOwn(patch, 'autoCleanPolicy')) {
      const normClean = normalizeAutoCleanPolicy(patch.autoCleanPolicy, { strict: true });
      current.autoCleanPolicy = normClean;
      if (!Object.hasOwn(patch, 'autoCleanCompleted')) {
        current.autoCleanCompleted = normClean !== 'manual';
      }
    }

    writeJsonAtomic(cfgPath, current);
    return loadCarbonLoopConfig(dir);
  });
}

export async function enableTailscaleFunnel(dir, port = 4877, { execFn = null, restartIfOnline = true } = {}) {
  const p = Number(port) || 4877;
  const before = await inspectTailscaleStatus(p, { force: true, execFn });
  if (!before.installed || !before.bin) {
    throw new Error('Tailscale CLI not found. Install and sign in to Tailscale first.');
  }
  const runner = execFn || execFileAsync;
  await runner(before.bin, ['funnel', '--bg', String(p)], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 6000,
  });
  cachedTailscale = null;
  const after = await inspectTailscaleStatus(p, { force: true, execFn });
  if (!after.funnelActive) {
    throw new Error(
      `Tailscale Funnel did not activate for port ${p}. Ensure Funnel is enabled in your tailnet ACLs and HTTPS is active.`,
    );
  }
  const publicUrl = after.dnsName || before.dnsName || '';
  if (publicUrl) {
    saveCarbonLoopConfig({ publicUrl }, dir);
  }
  let restarted = false;
  if (restartIfOnline) {
    const snap = await getCarbonLoopSnapshot();
    if (snap.server.online) {
      await stopCarbonServer(dir);
      await startCarbonServer(dir);
      restarted = true;
    }
  }
  return {
    ok: true,
    control: 'enable_funnel',
    publicUrl,
    funnelActive: true,
    restarted,
  };
}

function setBoundedMap(map, key, val) {
  map.delete(key);
  if (map.size >= MAX_GRACE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

async function readServerInfoResilient(serverPath) {
  if (!fs.existsSync(serverPath)) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = stripBom(fs.readFileSync(serverPath, 'utf8')).trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      }
    } catch {
      // retry after brief backoff in case Windows copyFileSync heartbeat is mid-flush
    }
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  return null;
}

async function probeOrchestratorHealthDetailed(host, port, timeoutMs = 1500) {
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) {
    return { ok: false, timedOut: false, latencyMs: null };
  }
  const h = host === 'localhost' || host === '127.0.0.1' ? host : '127.0.0.1';
  const startedAt = Date.now();
  try {
    const res = await fetch(`http://${h}:${p}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (!res.ok) return { ok: false, timedOut: false, latencyMs };
    const data = await res.json();
    const ok = Boolean(data?.ok && data?.service === 'agy-gemini-orchestrator');
    return { ok, timedOut: false, latencyMs };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const code = err?.cause?.code || err?.code || '';
    const timedOut =
      err?.name === 'TimeoutError' ||
      err?.name === 'AbortError' ||
      code === 'ABORT_ERR' ||
      code === 'UND_ERR_HEADERS_TIMEOUT' ||
      code === 'UND_ERR_BODY_TIMEOUT';
    return { ok: false, timedOut, latencyMs };
  }
}

async function probeOrchestratorHealth(host, port, timeoutMs = 1500) {
  const res = await probeOrchestratorHealthDetailed(host, port, timeoutMs);
  return res.ok;
}

async function waitForServerOnline(timeoutMs = 9000, earlyAbort = () => null, dir = getCarbonLoopDir()) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const abortReason = earlyAbort();
    if (abortReason) return { aborted: abortReason, snap: null };
    const serverInfo = readJsonSafe(path.join(dir, 'server.json'), null);
    const pidNum = Number(serverInfo?.pid);
    if (serverInfo && Number.isInteger(pidNum) && pidNum > 0 && isPidAlive(pidNum)) {
      const ok = await probeOrchestratorHealth(serverInfo.host || '127.0.0.1', serverInfo.port || 4877, 350);
      if (ok) return { aborted: null, snap: await getCarbonLoopSnapshot() };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return { aborted: null, snap: await getCarbonLoopSnapshot() };
}

async function startCarbonServerImpl(dir) {
  try {
    fs.rmSync(path.join(dir, 'user-stopped.json'), { force: true });
  } catch {
    // ignore sentinel cleanup failure
  }
  const before = await getCarbonLoopSnapshot();
  if (before.server.online) {
    return { ok: true, control: 'start_server', alreadyOnline: true, serverOnline: true };
  }
  const serverInfo = readJsonSafe(path.join(dir, 'server.json'), null);
  const orchDir = resolveOrchestratorDir(dir, serverInfo);
  if (!orchDir) {
    throw new Error('Agy-gemini-orchestrator not found (configure orchestratorDir in carbon-loop/config.json).');
  }

  const cliPath = path.join(orchDir, 'src', 'cli.mjs');
  const publicUrl = await resolvePublicUrl(dir, serverInfo);
  const args = [cliPath, 'serve'];
  if (publicUrl) args.push('--public-url', publicUrl);

  let bridge = readLsBridge();
  if (!bridge) {
    publishLsBridgeFromEnv();
    bridge = readLsBridge();
  }
  const childEnv = { ...process.env };
  if (bridge?.lsAddress && bridge?.csrfToken) {
    childEnv.ANTIGRAVITY_LS_ADDRESS = bridge.lsAddress;
    childEnv.ANTIGRAVITY_CSRF_TOKEN = bridge.csrfToken;
    if (bridge.projectId) {
      childEnv.ANTIGRAVITY_PROJECT_ID = bridge.projectId;
    }
  }
  childEnv.NODE_USE_SYSTEM_CA = process.env.NODE_USE_SYSTEM_CA || '1';

  fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(dir, 'server.log');
  const logFd = fs.openSync(logPath, 'w');
  let childExited = null;
  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd: orchDir,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
      env: childEnv,
    });
    child.on('error', (err) => {
      childExited = `spawn error: ${err?.message || err}`;
    });
    child.on('exit', (code, sig) => {
      childExited = `exited (${sig || `code ${code}`})`;
    });
    child.unref();
  } finally {
    fs.closeSync(logFd);
  }

  const { aborted, snap: after } = await waitForServerOnline(9000, () => childExited, dir);
  if (aborted || !after?.server?.online) {
    let tail = '';
    try {
      tail = fs.readFileSync(logPath, 'utf8').trim().slice(-300);
    } catch {
      // ignore
    }
    const reason = [aborted, tail].filter(Boolean).join(' — ');
    throw new Error(`Carbon server failed to start${reason ? `: ${reason}` : '.'}`);
  }
  return {
    ok: true,
    control: 'start_server',
    serverOnline: true,
    pid: after.server.pid,
    pairingCode: after.server.pairingCode,
    execBackend: after.server.execBackend,
  };
}

function startCarbonServer(dir) {
  if (!startInFlight) {
    startInFlight = startCarbonServerImpl(dir).finally(() => {
      startInFlight = null;
    });
  }
  return startInFlight;
}

async function stopCarbonServer(dir) {
  const snap = await getCarbonLoopSnapshot();
  const serverPath = path.join(dir, 'server.json');
  const sentinelPath = path.join(dir, 'user-stopped.json');
  const writeStopSentinel = () => {
    writeJsonAtomic(sentinelPath, {
      stoppedAt: new Date().toISOString(),
      by: 'toolkit',
    });
  };
  if (!snap.server.online || !snap.server.pid) {
    writeStopSentinel();
    try {
      fs.rmSync(serverPath, { force: true });
    } catch {
      // ignore
    }
    return { ok: true, control: 'stop_server', alreadyOffline: true, serverOnline: false };
  }

  const pid = snap.server.pid;
  const verified = await probeOrchestratorHealth(snap.server.host, snap.server.port, 1500);
  if (!verified) {
    throw new Error(`Refusing to stop PID ${pid}: /healthz did not confirm agy-gemini-orchestrator.`);
  }

  // Persist stop sentinel BEFORE killing the process so Desktop's SSE reconnect loop cannot race a respawn
  writeStopSentinel();

  try {
    if (process.platform === 'win32') {
      try {
        await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 4000,
        });
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (err) {
          if (err?.code !== 'ESRCH') throw err;
        }
      }
    } else {
      try {
        process.kill(pid, 'SIGTERM');
      } catch (err) {
        if (err?.code !== 'ESRCH') throw err;
      }
      const deadline = Date.now() + 3800;
      while (Date.now() < deadline && isPidAlive(pid)) {
        await new Promise((r) => setTimeout(r, 120));
      }
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (err) {
          if (err?.code !== 'ESRCH') throw err;
        }
      }
    }
  } catch (err) {
    if (isPidAlive(pid)) {
      try {
        fs.rmSync(sentinelPath, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  }

  try {
    fs.rmSync(serverPath, { force: true });
  } catch {
    // ignore
  }
  return { ok: true, control: 'stop_server', stoppedPid: pid, serverOnline: false };
}

function sanitizeRound(r) {
  return {
    iteration: Number(r?.iteration) || 0,
    kind: String(r?.kind || 'implement'),
    model: String(r?.model || ''),
    status: String(r?.status || 'running'),
    startedAt: r?.startedAt || null,
    finishedAt: r?.finishedAt || null,
    durationMs: Number.isFinite(r?.durationMs) ? r.durationMs : null,
    liveSteps: Array.isArray(r?.liveSteps)
      ? r.liveSteps.slice(-8).map((s) => redactSecrets(String(s)).slice(0, 160))
      : [],
    response: redactSecrets(String(r?.response || '')).slice(0, 1600),
    diffStat: redactSecrets(String(r?.diffStat || '')).slice(0, 800),
    diffPreview: redactSecrets(String(r?.diffPreview || '')).slice(0, 3200),
    error: r?.error ? redactSecrets(String(r.error)).slice(0, 400) : null,
    analise:
      r?.analise && typeof r.analise === 'object'
        ? {
            ran: Boolean(r.analise.ran),
            status: String(r.analise.status || ''),
            passed: Boolean(r.analise.passed),
            verdict: String(r.analise.verdict || ''),
            report: redactSecrets(String(r.analise.report || '')).slice(0, 2400),
            fixApplied: Boolean(r.analise.fixApplied),
            fixSummary: redactSecrets(String(r.analise.fixSummary || '')).slice(0, 1200),
            durationMs: Number.isFinite(r.analise.durationMs) ? r.analise.durationMs : null,
          }
        : null,
    review: r?.review
      ? {
          verdict: String(r.review.verdict || ''),
          summary: redactSecrets(String(r.review.summary || '')).slice(0, 800),
          feedback: redactSecrets(String(r.review.feedback || '')).slice(0, 1600),
          reviewedAt: r.review.reviewedAt || null,
        }
      : null,
    verification:
      r?.verification && typeof r.verification === 'object' && !Array.isArray(r.verification)
        ? {
            profile: String(r.verification.profile || '').slice(0, 40),
            promptProfile: String(r.verification.promptProfile || '').slice(0, 40),
            enforced: Boolean(r.verification.enforced),
            passed: Boolean(r.verification.passed),
            filesTouched: Boolean(r.verification.filesTouched),
            testsRan: Boolean(r.verification.testsRan),
            testsAfterLastEdit: Boolean(r.verification.testsAfterLastEdit),
            agyVisionRan: Boolean(r.verification.agyVisionRan),
            multimodalVisualInspected: Boolean(r.verification.multimodalVisualInspected),
            visualSubagentId: r.verification.visualSubagentId
              ? redactSecrets(String(r.verification.visualSubagentId)).slice(0, 120)
              : null,
            autoGateTriggered: Boolean(r.verification.autoGateTriggered),
            immutableViolations: Array.isArray(r.verification.immutableViolations)
              ? r.verification.immutableViolations
                  .map((s) => redactSecrets(String(s ?? '')).slice(0, 240))
                  .filter(Boolean)
                  .slice(0, 15)
              : [],
            missingEvidence: Array.isArray(r.verification.missingEvidence)
              ? r.verification.missingEvidence
                  .map((s) => redactSecrets(String(s ?? '')).slice(0, 240))
                  .filter(Boolean)
                  .slice(0, 10)
              : [],
            summary: redactSecrets(String(r.verification.summary || '')).slice(0, 600),
          }
        : null,
  };
}

function sanitizeCycle(c) {
  const rounds = Array.isArray(c?.rounds) ? c.rounds.map(sanitizeRound) : [];
  return {
    id: String(c?.id || ''),
    title: redactSecrets(String(c?.title || 'Carbon Task')).slice(0, 120),
    repo: String(c?.repo || ''),
    repoName: String(c?.repoName || (c?.repo ? path.basename(c.repo) : '')),
    executorModel: String(c?.executorModel || ''),
    verificationProfile: String(c?.verificationProfile || ''),
    promptProfile: String(c?.promptProfile || ''),
    status: String(c?.status || 'planned'),
    iteration: Number(c?.iteration) || 0,
    maxIterations: Number(c?.maxIterations) || 3,
    conversationId: c?.conversationId ? String(c.conversationId) : null,
    plan: redactSecrets(String(c?.plan || '')).slice(0, 2400),
    acceptanceCriteria: Array.isArray(c?.acceptanceCriteria)
      ? c.acceptanceCriteria.slice(0, 10).map((x) => redactSecrets(String(x)).slice(0, 200))
      : [],
    carbonNotes: redactSecrets(String(c?.carbonNotes || '')).slice(0, 800),
    rounds,
    createdAt: c?.createdAt || null,
    updatedAt: c?.updatedAt || null,
  };
}

function sanitizeCleanedEntry(e) {
  return {
    id: String(e?.id || ''),
    title: redactSecrets(String(e?.title || 'Carbon Task')).slice(0, 120),
    repoName: String(e?.repoName || ''),
    executorModel: String(e?.executorModel || ''),
    status: String(e?.status || 'approved'),
    iteration: Number(e?.iteration) || 0,
    maxIterations: Number(e?.maxIterations) || 3,
    completedAt: e?.completedAt || null,
    cleanedAt: e?.cleanedAt || null,
    reason: String(e?.reason || 'auto').slice(0, 40),
    ideConversationsDeleted: Boolean(e?.ideConversationsDeleted),
    summary: redactSecrets(String(e?.summary || '')).slice(0, 220),
  };
}

function buildCleanedHistoryEntry(cycle, { nowIso = new Date().toISOString(), reason = 'manual' } = {}) {
  const rounds = Array.isArray(cycle?.rounds) ? cycle.rounds : [];
  const latestRound = rounds.length > 0 ? rounds[rounds.length - 1] : null;
  const repoName = String(cycle?.repoName || (cycle?.repo ? path.basename(cycle.repo) : ''));
  return {
    id: String(cycle?.id || ''),
    title: redactSecrets(String(cycle?.title || 'Carbon Task')).slice(0, 120),
    repoName,
    executorModel: String(cycle?.executorModel || ''),
    status: String(cycle?.status || 'approved'),
    iteration: Number(cycle?.iteration) || 0,
    maxIterations: Number(cycle?.maxIterations) || 3,
    completedAt: cycle?.updatedAt || nowIso,
    cleanedAt: nowIso,
    reason: String(reason || 'manual'),
    ideConversationsDeleted: false,
    summary: redactSecrets(
      String(latestRound?.review?.summary || cycle?.carbonNotes || latestRound?.diffStat || ''),
    ).slice(0, 220),
  };
}

export async function getCarbonLoopSnapshot({
  forceTailscale = false,
  nonBlockingTailscale = false,
  allowBackground = true,
  probeTimeoutMs = 1500,
  lsProbeTimeoutMs = 800,
} = {}) {
  const dir = getCarbonLoopDir();
  const serverInfo = await readServerInfoResilient(path.join(dir, 'server.json'));
  const state = readJsonCached(path.join(dir, 'state.json'), null);
  const config = loadCarbonLoopConfig(dir);

  const staleThresholdMs = 45_000;
  const updatedMs = Date.parse(serverInfo?.updatedAt || '');
  const freshHeartbeat = Number.isFinite(updatedMs) && Date.now() - updatedMs < staleThresholdMs;
  const pidNum = Number(serverInfo?.pid);
  const pidOk = Number.isInteger(pidNum) && pidNum > 0 ? isPidAlive(pidNum) : false;
  const mightBeOnline = Boolean(serverInfo && freshHeartbeat && pidOk);
  const port = serverInfo?.port || 4877;

  const envLsAddr =
    process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN
      ? process.env.ANTIGRAVITY_LS_ADDRESS
      : '';
  const skipTsProbe =
    !forceTailscale &&
    (process.env.AGY_DISABLE_TAILSCALE_PROBE === '1' || (!mightBeOnline && Boolean(config.publicUrl)));

  const portNum = Number(port) || 4877;
  const fallbackTs =
    cachedTailscale && cachedTailscalePort === portNum
      ? cachedTailscale
      : { installed: false, bin: '', dnsName: '', funnelActive: false };

  let tsPromise;
  if (skipTsProbe) {
    tsPromise = Promise.resolve(fallbackTs);
  } else if (nonBlockingTailscale && !forceTailscale) {
    const hasCachedForPort = Boolean(cachedTailscale && cachedTailscalePort === portNum);
    if (hasCachedForPort && Date.now() - cachedTailscaleAt < TAILSCALE_CACHE_MS) {
      tsPromise = Promise.resolve(cachedTailscale);
    } else if (hasCachedForPort) {
      if (allowBackground) {
        inspectTailscaleStatus(port, { force: false }).catch(() => {});
      }
      tsPromise = Promise.resolve(cachedTailscale);
    } else if (!allowBackground) {
      if (inFlightTailscale && inFlightTailscalePort === portNum) {
        let timer;
        tsPromise = Promise.race([
          inFlightTailscale.catch(() => fallbackTs),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(fallbackTs), 30);
            timer.unref();
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
      } else {
        tsPromise = Promise.resolve(fallbackTs);
      }
    } else {
      const p = inspectTailscaleStatus(port, { force: false }).catch(() => fallbackTs);
      let timer;
      tsPromise = Promise.race([
        p,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(fallbackTs), 30);
          timer.unref();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    }
  } else {
    tsPromise = inspectTailscaleStatus(port, { force: forceTailscale });
  }

  const bridgeInfo = readLsBridge();
  const [healthProbe, ts, lsProbe] = await Promise.all([
    mightBeOnline
      ? probeOrchestratorHealthDetailed(serverInfo?.host || '127.0.0.1', port, probeTimeoutMs)
      : Promise.resolve({ ok: false, timedOut: false, latencyMs: null }),
    tsPromise,
    (async () => {
      if (bridgeInfo?.lsAddress) {
        const r1 = await probeLsAddressHealthDetailed(bridgeInfo.lsAddress, lsProbeTimeoutMs);
        if (r1.ok) return r1;
        if (envLsAddr && envLsAddr !== bridgeInfo.lsAddress) {
          const r2 = await probeLsAddressHealthDetailed(envLsAddr, lsProbeTimeoutMs);
          if (r2.ok) return r2;
          return { ok: false, timedOut: Boolean(r1.timedOut || r2.timedOut) };
        }
        return r1;
      }
      if (envLsAddr) return probeLsAddressHealthDetailed(envLsAddr, lsProbeTimeoutMs);
      return { ok: false, timedOut: false };
    })(),
  ]);

  const now = Date.now();
  const prevGrace = healthGraceCache.get(dir);
  const sameLiveServer = Boolean(
    mightBeOnline &&
      prevGrace &&
      prevGrace.pid === pidNum &&
      prevGrace.port === port &&
      now - prevGrace.lastOkAt < HEALTH_GRACE_MS,
  );

  let online = false;
  let healthState = 'offline';
  let latencyMs = healthProbe.latencyMs;

  if (mightBeOnline && healthProbe.ok) {
    online = true;
    healthState = latencyMs != null && latencyMs > 600 ? 'slow' : 'online';
    setBoundedMap(healthGraceCache, dir, { pid: pidNum, port, lastOkAt: now, latencyMs, misses: 0 });
  } else if (sameLiveServer && healthProbe.timedOut && prevGrace.misses < HEALTH_MAX_TRANSIENT_MISSES) {
    // Keep server online across a single transient loopback timeout while PID & heartbeat are still healthy
    online = true;
    healthState = 'slow';
    latencyMs = prevGrace.latencyMs;
    setBoundedMap(healthGraceCache, dir, { ...prevGrace, misses: prevGrace.misses + 1 });
  } else {
    healthGraceCache.delete(dir);
  }

  const bridgeKey = bridgeInfo?.lsAddress || envLsAddr || '';
  let lsBridgeReady = Boolean(lsProbe.ok);
  if (bridgeKey) {
    const prevBridge = bridgeGraceCache.get(bridgeKey);
    if (lsProbe.ok) {
      setBoundedMap(bridgeGraceCache, bridgeKey, { lastOkAt: now, misses: 0 });
    } else if (lsProbe.timedOut && prevBridge && now - prevBridge.lastOkAt < BRIDGE_GRACE_MS && prevBridge.misses < 1) {
      lsBridgeReady = true;
      setBoundedMap(bridgeGraceCache, bridgeKey, { ...prevBridge, misses: prevBridge.misses + 1 });
    } else {
      bridgeGraceCache.delete(bridgeKey);
    }
  }

  const localUrl = serverInfo?.port
    ? `http://${serverInfo.host || '127.0.0.1'}:${serverInfo.port}`
    : '';
  const mcpUrl = serverInfo?.publicUrl
    ? `${String(serverInfo.publicUrl).replace(/\/+$/, '')}/mcp`
    : localUrl
      ? `${localUrl}/mcp`
      : '';

  const cycles = Array.isArray(state?.cycles) ? state.cycles.slice(0, 12).map(sanitizeCycle) : [];
  const activeCycle = cycles.find((c) => ACTIVE_STATUSES.has(c.status)) || cycles[0] || null;
  const canStart = Boolean(resolveOrchestratorDir(dir, serverInfo));
  const cleanedTotal = Math.max(0, Number(state?.cleanedTotal) || 0);
  const cleanedHistory = Array.isArray(state?.cleanedHistory)
    ? state.cleanedHistory.filter((e) => e && typeof e === 'object').slice(0, 15).map(sanitizeCleanedEntry)
    : [];

  return {
    dataDir: dir,
    config,
    server: {
      online,
      healthState,
      latencyMs: online ? latencyMs : null,
      canStart,
      execBackend: online ? String(serverInfo?.execBackend || '') : '',
      pid: online ? pidNum || null : null,
      host: serverInfo?.host || '127.0.0.1',
      port,
      publicUrl: serverInfo?.publicUrl || '',
      mcpUrl,
      pairingCode: online ? String(serverInfo?.pairingCode || '') : '',
      allowedReposCount: Array.isArray(serverInfo?.allowedRepos) ? serverInfo.allowedRepos.length : 0,
      noAuth: Boolean(serverInfo?.noAuth),
      lsBridgeReady,
      tailscaleDns: ts.dnsName,
      funnelActive: ts.funnelActive,
    },
    activeCycle,
    cycles,
    activeCount: cycles.filter((c) => ACTIVE_STATUSES.has(c.status)).length,
    cleanedTotal,
    cleanedHistory,
  };
}

export async function controlCarbonLoop(control, cycleId = '') {
  const action = String(control || '').trim().toLowerCase();
  if (!VALID_CONTROLS.has(action)) {
    throw new Error(`Invalid Carbon Loop control: ${control}`);
  }

  const dir = getCarbonLoopDir();
  if (action === 'start_server') return startCarbonServer(dir);
  if (action === 'stop_server') return stopCarbonServer(dir);
  if (action === 'enable_funnel') {
    const serverInfo = readJsonSafe(path.join(dir, 'server.json'), null);
    return enableTailscaleFunnel(dir, serverInfo?.port || 4877);
  }

  const targetId = String(cycleId || '').trim();
  if (action !== 'clear' && !targetId) {
    throw new Error('cycleId is required for pause/resume/stop.');
  }

  fs.mkdirSync(dir, { recursive: true });
  const statePath = path.join(dir, 'state.json');
  const controlsDir = path.join(dir, 'controls');
  const snap = await getCarbonLoopSnapshot();

  // When server is online, enqueue an atomic per-command file so the server applies it without TOCTOU races
  if (snap.server.online) {
    fs.mkdirSync(controlsDir, { recursive: true });
    const fname = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`;
    writeJsonAtomic(path.join(controlsDir, fname), {
      cycleId: action === 'clear' ? '' : targetId,
      action,
      ts: new Date().toISOString(),
    });
    return { ok: true, control: action, cycleId: targetId || undefined, serverOnline: true, queued: true };
  }

  // Offline fallback: strict parse + locked atomic update of state.json without leaving stale queue commands
  return withJsonFileLock(statePath, () => {
    const state = readStateStrictForWrite(statePath);
    if (action === 'clear') {
      const kept = [];
      const removed = [];
      for (const c of state.cycles) {
        if (TERMINAL_STATUSES.has(c.status)) removed.push(c);
        else kept.push(c);
      }
      const nowIso = new Date().toISOString();
      const prevHistory = Array.isArray(state.cleanedHistory) ? state.cleanedHistory : [];
      const newEntries = removed.map((c) => buildCleanedHistoryEntry(c, { nowIso, reason: 'manual' }));
      const cleanedHistory = [...newEntries, ...prevHistory].slice(0, 25);
      const cleanedTotal = Math.max(0, Number(state.cleanedTotal) || 0) + removed.length;
      writeJsonAtomic(statePath, {
        ...state,
        updatedAt: nowIso,
        cycles: kept,
        cleanedTotal,
        cleanedHistory,
      });
      return {
        ok: true,
        control: 'clear',
        serverOnline: false,
        removed: removed.length,
        remaining: kept.length,
        cleanedTotal,
      };
    }

    const c = state.cycles.find((x) => x.id === targetId);
    if (!c) {
      throw new Error(`Cycle not found: ${targetId}`);
    }
    if (action === 'pause') {
      if (!TERMINAL_STATUSES.has(c.status)) c.status = 'paused';
    } else if (action === 'stop') {
      c.status = 'stopped';
    } else if (action === 'resume' && c.status === 'paused') {
      const latest = Array.isArray(c.rounds) && c.rounds.length ? c.rounds[c.rounds.length - 1] : null;
      if (latest?.review?.verdict === 'changes_requested') {
        if ((Number(c.iteration) || 0) >= (Number(c.maxIterations) || 3)) {
          throw new Error(`Reached maxIterations (${c.maxIterations || 3}); start a new cycle to continue.`);
        }
        c.status = 'changes_requested';
      } else if (latest?.status === 'failed') {
        c.status = 'failed';
      } else {
        c.status = latest ? 'awaiting_review' : 'planned';
      }
    }
    c.updatedAt = new Date().toISOString();
    state.updatedAt = c.updatedAt;
    writeJsonAtomic(statePath, state);
    return { ok: true, control: action, cycleId: targetId, serverOnline: false, status: c.status };
  });
}
