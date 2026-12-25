import fs from 'node:fs';
import path from 'node:path';
import { formatBytes } from '../../shared/activity.mjs';
import { getBrainDir } from './runtime.mjs';

const MAX_FILE_READ_BYTES = 4 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;
const SCAN_CACHE_MS = 10_000;
const STALL_THRESHOLD_MS = 60_000;
const MAX_CONTINUOUS_GAP_MS = 10 * 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const META_TOOLS = new Set(['update_focus', 'update_steps']);

const parsedCache = new Map();
let lastScanKey = '';
let lastScanAt = 0;
let lastScanResult = null;
let lastScanComplete = false;
let bgScanGeneration = 0;

function round1(n) {
  return Math.round(n * 10) / 10;
}

function readTranscriptSlice(filePath, st) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = Math.min(st.size, MAX_FILE_READ_BYTES);
    const offset = st.size > MAX_FILE_READ_BYTES ? st.size - size : 0;
    const buf = Buffer.allocUnsafe(size);
    fs.readSync(fd, buf, 0, size, offset);
    let text = buf.toString('utf8');
    if (offset > 0) {
      const nl = text.indexOf('\n');
      if (nl !== -1) text = text.slice(nl + 1);
    }
    return text;
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function parseTranscriptText(text, sessionId = '', updatedAt = '') {
  let turns = 0;
  let actions = 0;
  let cacheReadSum = 0;
  let uncachedInputSum = 0;
  let continuousTurns = 0;
  let stallsOver60s = 0;
  let toolReturnBytes = 0;
  let toolReturnCount = 0;
  let maxContextTokens = 0;

  let turnInUserReq = 0;
  let prevStepMs = 0;

  const src = String(text || '');
  const len = src.length;
  let start = 0;
  while (start < len) {
    let end = src.indexOf('\n', start);
    if (end === -1) end = len;
    const rawEnd = end > start && src.charCodeAt(end - 1) === 13 ? end - 1 : end;
    const line = src.slice(start, rawEnd).trim();
    start = end + 1;
    if (!line || line[0] !== '{') continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    const type = obj.type;
    const tsMs = Date.parse(obj.created_at || '');

    if (type === 'USER_INPUT' || type === 'CHECKPOINT' || type === 'SYSTEM_MESSAGE') {
      turnInUserReq = 0;
      prevStepMs = Number.isFinite(tsMs) ? tsMs : 0;
      continue;
    }

    if (type === 'GENERIC') {
      const content = typeof obj.content === 'string' ? obj.content : '';
      if (content) {
        toolReturnBytes += Buffer.byteLength(content, 'utf8');
        toolReturnCount += 1;
      }
      if (Number.isFinite(tsMs)) prevStepMs = tsMs;
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      turns += 1;
      turnInUserReq += 1;

      const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      for (const c of calls) {
        if (c && !META_TOOLS.has(String(c.name || ''))) actions += 1;
      }

      const inp = Math.max(0, Number(obj.input_tokens) || 0);
      const cacheRead = Math.max(0, Number(obj.cache_read_tokens) || 0);
      const totalCtx = inp + cacheRead;
      if (totalCtx > maxContextTokens) maxContextTokens = totalCtx;

      // Measure cache hit on turns that have prior context (skip cold turn 1 with 0 cache_read)
      if (totalCtx > 0 && (turns > 1 || cacheRead > 0)) {
        cacheReadSum += cacheRead;
        uncachedInputSum += inp;
      }

      if (turnInUserReq > 1 && prevStepMs > 0 && Number.isFinite(tsMs)) {
        const gap = tsMs - prevStepMs;
        if (gap >= 0 && gap < MAX_CONTINUOUS_GAP_MS) {
          continuousTurns += 1;
          if (gap > STALL_THRESHOLD_MS) stallsOver60s += 1;
        }
      }
      if (Number.isFinite(tsMs)) prevStepMs = tsMs;
      // End of assistant turn (no tool calls -> awaiting next user input or wakeup)
      if (calls.length === 0) turnInUserReq = 0;
    }
  }

  const totalPrompt = cacheReadSum + uncachedInputSum;
  return {
    id: sessionId,
    shortId: sessionId.slice(0, 8),
    updatedAt,
    turns,
    actions,
    cacheReadSum,
    uncachedInputSum,
    cacheHitPct: totalPrompt > 0 ? round1((cacheReadSum / totalPrompt) * 100) : null,
    continuousTurns,
    stallsOver60s,
    toolReturnBytes,
    toolReturnCount,
    maxContextK: Math.round(maxContextTokens / 1000),
  };
}

function parseTranscriptFileCached(filePath, sessionId, st) {
  const sig = `${Math.trunc(st.mtimeMs)}|${st.size}`;
  const hit = parsedCache.get(filePath);
  if (hit && hit.sig === sig) {
    // Refresh LRU order on hit without creating duplicate keys per active-session edit
    parsedCache.delete(filePath);
    parsedCache.set(filePath, hit);
    return hit.data;
  }
  const text = readTranscriptSlice(filePath, st);
  const parsed = parseTranscriptText(text, sessionId, new Date(st.mtimeMs).toISOString());
  parsedCache.delete(filePath);
  if (parsedCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = parsedCache.keys().next().value;
    parsedCache.delete(oldest);
  }
  parsedCache.set(filePath, { sig, data: parsed });
  return parsed;
}

function createMetricsAcc() {
  return {
    sessionsAnalyzed: 0,
    totalTurns: 0,
    totalActions: 0,
    cacheReadSum: 0,
    uncachedInputSum: 0,
    continuousTurns: 0,
    stallsOver60s: 0,
    toolReturnBytes: 0,
    toolReturnCount: 0,
    recentSessions: [],
  };
}

function accumulateSession(acc, m) {
  if (!m || m.turns === 0) return;
  acc.sessionsAnalyzed += 1;
  acc.totalTurns += m.turns;
  acc.totalActions += m.actions;
  acc.cacheReadSum += m.cacheReadSum;
  acc.uncachedInputSum += m.uncachedInputSum;
  acc.continuousTurns += m.continuousTurns;
  acc.stallsOver60s += m.stallsOver60s;
  acc.toolReturnBytes += m.toolReturnBytes;
  acc.toolReturnCount += m.toolReturnCount;
  if (acc.recentSessions.length < 4) {
    acc.recentSessions.push({
      id: m.id,
      shortId: m.shortId,
      updatedAt: m.updatedAt,
      turns: m.turns,
      actions: m.actions,
      cacheHitPct: m.cacheHitPct,
      stallsOver60s: m.stallsOver60s,
      maxContextK: m.maxContextK,
    });
  }
}

function finalizeMetricsResult(acc) {
  const totalPrompt = acc.cacheReadSum + acc.uncachedInputSum;
  const avgToolReturnBytes = acc.toolReturnCount > 0 ? Math.round(acc.toolReturnBytes / acc.toolReturnCount) : 0;
  return {
    available: true,
    sessionsAnalyzed: acc.sessionsAnalyzed,
    totalTurns: acc.totalTurns,
    totalActions: acc.totalActions,
    cacheHitPct: totalPrompt > 0 ? round1((acc.cacheReadSum / totalPrompt) * 100) : null,
    turnsPer10Actions: acc.totalActions > 0 ? round1((acc.totalTurns / acc.totalActions) * 10) : null,
    actionsPerTurn: acc.totalTurns > 0 ? round1(acc.totalActions / acc.totalTurns) : null,
    continuousTurns: acc.continuousTurns,
    stallsOver60s: acc.stallsOver60s,
    stallPct: acc.continuousTurns > 0 ? round1((acc.stallsOver60s / acc.continuousTurns) * 100) : 0,
    avgToolReturnBytes,
    avgToolReturnLabel: formatBytes(avgToolReturnBytes),
    recentSessions: acc.recentSessions.slice(),
  };
}

export function getTranscriptMetrics({
  brainDir = getBrainDir(),
  maxSessions = 15,
  force = false,
  coldBudgetMs = 0,
  allowBackground = true,
} = {}) {
  const now = Date.now();
  const scanKey = `${brainDir}|${maxSessions}`;
  if (
    !force &&
    lastScanResult &&
    lastScanKey === scanKey &&
    now - lastScanAt < SCAN_CACHE_MS &&
    (lastScanComplete || coldBudgetMs > 0)
  ) {
    return lastScanResult;
  }

  const empty = {
    available: false,
    sessionsAnalyzed: 0,
    totalTurns: 0,
    totalActions: 0,
    cacheHitPct: null,
    turnsPer10Actions: null,
    actionsPerTurn: null,
    continuousTurns: 0,
    stallsOver60s: 0,
    stallPct: 0,
    avgToolReturnBytes: 0,
    avgToolReturnLabel: '0 B',
    recentSessions: [],
  };

  if (!brainDir || !fs.existsSync(brainDir)) {
    return empty;
  }

  let entries;
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return empty;
  }

  const candidates = [];
  for (const e of entries) {
    if (!e.isDirectory() || !UUID_RE.test(e.name)) continue;
    const tr = path.join(brainDir, e.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = fs.statSync(tr);
      if (st.isFile() && st.size > 0) {
        candidates.push({ id: e.name, path: tr, st });
      }
    } catch {
      // missing transcript
    }
  }

  candidates.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
  const selected = candidates.slice(0, Math.max(1, Math.min(40, maxSessions)));

  const acc = createMetricsAcc();
  const tStart = !force && coldBudgetMs > 0 && selected.length > 3 ? performance.now() : 0;
  let idx = 0;

  while (idx < selected.length) {
    const cand = selected[idx];
    accumulateSession(acc, parseTranscriptFileCached(cand.path, cand.id, cand.st));
    idx += 1;
    if (!force && coldBudgetMs > 0 && selected.length > 3 && idx >= 3 && idx < selected.length) {
      if (performance.now() - tStart >= coldBudgetMs) {
        break;
      }
    }
  }

  const result = finalizeMetricsResult(acc);
  const isComplete = idx >= selected.length;
  const gen = ++bgScanGeneration;
  if (isComplete || allowBackground) {
    lastScanKey = scanKey;
    lastScanAt = Date.now();
    lastScanResult = result;
    lastScanComplete = isComplete;
  }

  if (!isComplete && allowBackground) {
    const step = () => {
      if (gen !== bgScanGeneration) return;
      const tickStart = performance.now();
      while (idx < selected.length) {
        const cand = selected[idx];
        accumulateSession(acc, parseTranscriptFileCached(cand.path, cand.id, cand.st));
        idx += 1;
        if (idx < selected.length && performance.now() - tickStart >= 8) break;
      }
      if (gen !== bgScanGeneration) return;
      const done = idx >= selected.length;
      lastScanKey = scanKey;
      lastScanAt = Date.now();
      lastScanResult = finalizeMetricsResult(acc);
      lastScanComplete = done;
      if (!done) {
        setImmediate(step).unref();
      }
    };
    setImmediate(step).unref();
  }

  return result;
}
