import path from 'node:path';
import { getToolkitDataDir } from './activity.mjs';
import { readJsonObjSafe, writeJsonAtomic } from './settings.mjs';

const FRESH_BRIDGE_WINDOW_MS = 30_000;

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
