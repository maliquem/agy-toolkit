import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_LOG_BYTES = 512 * 1024;
const KEEP_LINES_ON_ROTATE = 400;
const ROTATE_LOCK_STALE_MS = 10_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export function getToolkitDataDir() {
  if (process.env.AGY_TOOLKIT_DATA_DIR) return process.env.AGY_TOOLKIT_DATA_DIR;
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-toolkit');
}

export function getActivityLogPath() {
  if (process.env.AGY_TOOLKIT_ACTIVITY_LOG) return process.env.AGY_TOOLKIT_ACTIVITY_LOG;
  return path.join(getToolkitDataDir(), 'activity.jsonl');
}

export function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.round(n)} B`;
}

export function redactSecrets(raw) {
  let s = String(raw ?? '');
  if (!s) return '';
  // Redact Authorization Bearer tokens, common API key prefixes, URL creds and key=value flags
  s = s.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  s = s.replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[REDACTED]');
  s = s.replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, '$1[REDACTED]$3');
  s = s.replace(
    /((?:api[_-]?key|secret(?:[_-]?[a-z0-9_]+)?|(?:access|auth|csrf|github|gh|bearer|oauth|refresh|session|private)[_-]?token|--token|password|passwd)\b\s*[:=]\s*["']?)([^\s"'&;,]+)/gi,
    '$1[REDACTED]',
  );
  return s;
}

function clip(val, maxLen) {
  const s = redactSecrets(val).replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function acquireRotateLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') return false;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > ROTATE_LOCK_STALE_MS) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      return false;
    }
  }
  return false;
}

function renameWithBackoff(tmpPath, targetPath) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return true;
    } catch (err) {
      if (attempt === 4 || (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES')) {
        break;
      }
      Atomics.wait(SLEEP_BUF, 0, 0, 15 * (attempt + 1));
    }
  }
  try {
    fs.rmSync(tmpPath, { force: true });
  } catch {
    // ignore
  }
  return false;
}

function rotateLogIfNeeded(logPath) {
  let st;
  try {
    st = fs.statSync(logPath);
  } catch {
    return;
  }
  if (st.size <= MAX_LOG_BYTES) return;

  const lockPath = `${logPath}.rot.lock`;
  if (!acquireRotateLock(lockPath)) return;
  try {
    const freshSt = fs.statSync(logPath);
    if (freshSt.size <= MAX_LOG_BYTES) return;
    const lines = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
    const tmp = `${logPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, lines.slice(-KEEP_LINES_ON_ROTATE).join('\n') + '\n', 'utf8');
    renameWithBackoff(tmp, logPath);
  } catch {
    // non-fatal
  } finally {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * Appends one lightweight telemetry event to the unified agy-toolkit activity feed.
 * Best-effort: never throws and never blocks hooks/MCP tools.
 */
export function logActivity(entry = {}) {
  if (process.env.AGY_TOOLKIT_DISABLE_ACTIVITY === '1') return false;
  try {
    const logPath = getActivityLogPath();
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    rotateLogIfNeeded(logPath);

    const record = {
      ts: entry.ts || new Date().toISOString(),
      module: clip(entry.module || 'toolkit', 32),
      action: clip(entry.action || 'event', 32),
      status: clip(entry.status || 'ok', 16),
      title: clip(entry.title || entry.action || 'Evento', 100),
      detail: clip(entry.detail || '', 240),
    };
    if (Number.isFinite(entry.savedBytes) && entry.savedBytes > 0) {
      record.savedBytes = Math.round(entry.savedBytes);
    }
    if (Number.isFinite(entry.durationMs) && entry.durationMs >= 0) {
      record.durationMs = Math.round(entry.durationMs);
    }
    if (entry.meta && typeof entry.meta === 'object' && Object.keys(entry.meta).length > 0) {
      record.meta = entry.meta;
    }

    fs.appendFileSync(logPath, JSON.stringify(record) + '\n', 'utf8');
    jsonlCache.delete(logPath);
    return true;
  } catch {
    return false;
  }
}

const jsonlCache = new Map();
const MAX_JSONL_CACHE = 8;

function setJsonlCache(filePath, sig, rows) {
  jsonlCache.delete(filePath);
  if (jsonlCache.size >= MAX_JSONL_CACHE) {
    const oldest = jsonlCache.keys().next().value;
    if (oldest !== undefined) jsonlCache.delete(oldest);
  }
  jsonlCache.set(filePath, { sig, rows });
}

function parseJsonlFile(filePath) {
  if (!filePath) return [];
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) {
      jsonlCache.delete(filePath);
      return [];
    }
    const sig = `${st.mtimeMs}|${st.size}|${st.ino || 0}`;
    const hit = jsonlCache.get(filePath);
    if (hit && hit.sig === sig) {
      return hit.rows;
    }
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) {
      setJsonlCache(filePath, sig, []);
      return [];
    }
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const obj = JSON.parse(t);
        if (obj && typeof obj === 'object') out.push(obj);
      } catch {
        // skip corrupted line
      }
    }
    setJsonlCache(filePath, sig, out);
    return out;
  } catch {
    jsonlCache.delete(filePath);
    return [];
  }
}

/**
 * Reads historical events from legacy/per-module logs (routing.jsonl / savings.jsonl)
 * purely for initial display before activity.jsonl exists.
 */
export function readLegacyBackfill(maxItems = 60, pluginDataBase = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data')) {
  const events = [];
  const seen = new Set();

  const pushUnique = (ev) => {
    const key = `${ev.ts}|${ev.module}|${ev.title}|${ev.detail}`;
    if (seen.has(key)) return;
    seen.add(key);
    events.push(ev);
  };

  const routingFiles = [
    path.join(pluginDataBase, 'agy-toolkit', 'routing.jsonl'),
    path.join(pluginDataBase, 'model-router', 'routing.jsonl'),
  ];
  for (const rf of routingFiles) {
    for (const r of parseJsonlFile(rf).slice(-maxItems)) {
      const req = r.requestedModel ? `${r.requestedModel} → ` : '';
      pushUnique({
        ts: r.ts || new Date(0).toISOString(),
        module: 'model-router',
        action: r.overwritten ? 'route_override' : 'route_keep',
        status: 'ok',
        title: `${r.kind || 'route'} · ${r.role || r.name || r.title || 'tarefa'}`,
        detail: `${req}${r.chosenModel || ''}${Array.isArray(r.reasons) && r.reasons.length ? ` (${r.reasons[0]})` : ''}`,
        meta: { legacy: true, chosenModel: r.chosenModel, overwritten: Boolean(r.overwritten) },
      });
    }
  }

  const savingsFiles = [
    path.join(pluginDataBase, 'agy-toolkit', 'savings.jsonl'),
    path.join(pluginDataBase, 'media-slim', 'savings.jsonl'),
  ];
  for (const sf of savingsFiles) {
    for (const s of parseJsonlFile(sf).slice(-maxItems)) {
      const saved = Math.max(0, Number(s.beforeBytes || 0) - Number(s.afterBytes || 0));
      pushUnique({
        ts: s.ts || new Date(0).toISOString(),
        module: 'media-slim',
        action: s.kind || 'compress',
        status: 'ok',
        title: `${s.kind || 'mídia'} · ${s.file || 'arquivo'}`,
        detail: `${formatBytes(s.beforeBytes)} → ${formatBytes(s.afterBytes)} (-${s.savedPct || 0}%)`,
        savedBytes: saved,
        meta: { legacy: true },
      });
    }
  }

  events.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  return events.slice(0, maxItems);
}

export function readActivityEvents({ limit = 120, moduleFilter = '', includeLegacyIfMissing = true, legacyBaseDir } = {}) {
  const logPath = getActivityLogPath();
  const exists = fs.existsSync(logPath);
  let rows = exists ? parseJsonlFile(logPath).slice() : [];
  let fromLegacy = false;

  // Only backfill legacy logs when activity.jsonl does not exist yet (never undo clear_log!)
  if (!exists && includeLegacyIfMissing && (!process.env.AGY_TOOLKIT_ACTIVITY_LOG || legacyBaseDir)) {
    rows = readLegacyBackfill(80, legacyBaseDir);
    fromLegacy = rows.length > 0;
  } else {
    rows.reverse();
  }

  const filter = String(moduleFilter || '').trim().toLowerCase();
  const filtered = filter && filter !== 'all' ? rows.filter((e) => String(e.module || '').toLowerCase() === filter) : rows;
  const cap = Math.max(1, Math.min(300, Number(limit) || 120));

  return {
    total: rows.length,
    filteredTotal: filtered.length,
    fromLegacy,
    allEvents: rows,
    events: filtered.slice(0, cap),
  };
}

export function clearActivityLog() {
  const logPath = getActivityLogPath();
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, '', 'utf8');
    jsonlCache.delete(logPath);
    return true;
  } catch {
    return false;
  }
}
