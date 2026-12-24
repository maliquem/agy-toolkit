import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getToolkitDataDir } from './activity.mjs';
import { readJsonObjSafe, writeJsonAtomic } from './settings.mjs';

const FRESH_BRIDGE_WINDOW_MS = 30_000;
const SERVER_STALE_THRESHOLD_MS = 45_000;
const ALLOWED_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const THIS_FILE = fileURLToPath(import.meta.url);

export function getCarbonLoopDataDir() {
  return process.env.AGY_ORCHESTRATOR_DATA_DIR
    ? path.resolve(process.env.AGY_ORCHESTRATOR_DATA_DIR)
    : path.join(getToolkitDataDir(), 'carbon-loop');
}

export function getLsBridgePath() {
  return path.join(getCarbonLoopDataDir(), 'ls-bridge.json');
}

export function readLsBridge() {
  try {
    const raw = readJsonObjSafe(getLsBridgePath());
    const lsAddress = String(raw.lsAddress || '').trim();
    const csrfToken = String(raw.csrfToken || '').trim();
    if (!lsAddress || !csrfToken) return null;
    return {
      lsAddress,
      csrfToken,
      projectId: String(raw.projectId || '').trim(),
      pid: Number.isInteger(Number(raw.pid)) && Number(raw.pid) > 0 ? Number(raw.pid) : null,
      updatedAt: raw.updatedAt ? String(raw.updatedAt) : null,
    };
  } catch {
    return null;
  }
}

export function publishLsBridgeFromEnv(env = process.env) {
  try {
    const lsAddress = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
    const csrfToken = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
    if (!lsAddress || !csrfToken) return false;

    const existing = readLsBridge();
    if (existing && existing.lsAddress === lsAddress && existing.csrfToken === csrfToken) {
      const updatedMs = Date.parse(existing.updatedAt || '');
      if (Number.isFinite(updatedMs) && Date.now() - updatedMs < FRESH_BRIDGE_WINDOW_MS) {
        return false;
      }
    }

    const payload = {
      lsAddress,
      csrfToken,
      projectId: String(env?.ANTIGRAVITY_PROJECT_ID || '').trim(),
      pid: process.pid,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(getLsBridgePath(), payload, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export async function probeLsAddressHealthDetailed(lsAddress, timeoutMs = 200) {
  const raw = String(lsAddress || '').trim();
  if (!raw || /[\s/@?\\]/.test(raw)) return { ok: false, timedOut: false };
  let parsed;
  try {
    parsed = new URL(`http://${raw}`);
  } catch {
    return { ok: false, timedOut: false };
  }
  const host = parsed.hostname.toLowerCase();
  const port = Number(parsed.port);
  if (!ALLOWED_LOOPBACK_HOSTS.has(host) || !Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ok: false, timedOut: false };
  }
  try {
    const res = await fetch(`http://${parsed.host}/healthz`, {
      signal: AbortSignal.timeout(Math.max(50, Number(timeoutMs) || 200)),
    });
    if (!res.ok) return { ok: false, timedOut: false };
    const data = await res.json();
    return { ok: Boolean(data && (data.status === 'ok' || data.ok === true)), timedOut: false };
  } catch (err) {
    const code = err?.cause?.code || err?.code || '';
    const timedOut =
      err?.name === 'TimeoutError' ||
      err?.name === 'AbortError' ||
      code === 'ABORT_ERR' ||
      code === 'UND_ERR_HEADERS_TIMEOUT' ||
      code === 'UND_ERR_BODY_TIMEOUT';
    return { ok: false, timedOut };
  }
}

export async function probeLsAddressHealth(lsAddress, timeoutMs = 200) {
  const res = await probeLsAddressHealthDetailed(lsAddress, timeoutMs);
  return res.ok;
}

export async function isLsBridgeAlive(options = {}) {
  const bridge = readLsBridge();
  if (!bridge?.lsAddress) return false;
  const probe = options.probeFn || probeLsAddressHealth;
  return Boolean(await probe(bridge.lsAddress, options.timeoutMs ?? 200));
}

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function isCarbonServerLikelyOnline(dataDir = getCarbonLoopDataDir()) {
  try {
    const serverPath = path.join(path.resolve(dataDir), 'server.json');
    if (!fs.existsSync(serverPath)) return false;
    const info = readJsonObjSafe(serverPath);
    const updatedMs = Date.parse(info?.updatedAt || '');
    if (!Number.isFinite(updatedMs) || Date.now() - updatedMs >= SERVER_STALE_THRESHOLD_MS) {
      return false;
    }
    return isPidAlive(info?.pid);
  } catch {
    return false;
  }
}

export function hasCarbonLoopSetup(dataDir = getCarbonLoopDataDir()) {
  try {
    const dir = path.resolve(dataDir);
    return (
      fs.existsSync(path.join(dir, 'ls-bridge.json')) ||
      fs.existsSync(path.join(dir, 'server.json')) ||
      fs.existsSync(path.join(dir, 'config.json'))
    );
  } catch {
    return false;
  }
}

export function canPrependBridgeRefresh(cmdLine) {
  const cmd = String(cmdLine || '');
  if (!cmd.trim()) return false;
  if (/[\r\n]/.test(cmd)) return false;
  if (/(?:ls_bridge\.mjs|publishLsBridgeFromEnv|fila-exec\.mjs)/i.test(cmd)) return false;
  if (/^\s*(?:#|param\b|function\b|::|rem\b)/i.test(cmd)) return false;
  if (/@['"]|<</.test(cmd)) return false;
  return true;
}

export function getLsBridgeScriptPath() {
  return THIS_FILE.replace(/\\/g, '/');
}

export function wrapCommandWithLsBridgeRefresh(cmdLine, scriptPath = THIS_FILE) {
  const safePath = String(scriptPath || THIS_FILE).replace(/\\/g, '/');
  if (!safePath || /["`$\r\n]/.test(safePath)) return String(cmdLine || '');
  return `node --no-warnings "${safePath}"; ${cmdLine}`;
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(THIS_FILE).toLowerCase();
if (isMain) {
  const ok = publishLsBridgeFromEnv();
  if (process.argv.includes('--verbose')) {
    process.stdout.write(`ls-bridge: ${ok}\n`);
  }
}
