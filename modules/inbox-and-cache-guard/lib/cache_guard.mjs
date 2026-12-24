import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  checkInbox: true,
  cacheWarnTokens: 120_000,
  cacheWarnStepTokens: 40_000,
  longCmdMinTokens: 120_000,
});

export function loadConfig() {
  const cfgDir = process.env.AGY_TOOLKIT_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config');
  const cfgPath = path.join(cfgDir, 'inbox-and-cache-guard.json');
  try {
    if (!fs.existsSync(cfgPath)) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return { ...DEFAULT_CONFIG, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function getStatePath(convId) {
  const base =
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'inbox-and-cache-guard');
  const safe = String(convId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
  return path.join(base, `state_${safe}.json`);
}

export function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function writeJsonSafe(filePath, obj) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    try {
      fs.renameSync(tmp, filePath);
    } catch {
      fs.copyFileSync(tmp, filePath);
      fs.rmSync(tmp, { force: true });
    }
  } catch {
    // non-fatal
  }
}

/**
 * Reads up to the last 512 KB of transcript.jsonl to get total active context tokens
 * (`input_tokens + cache_read_tokens`) and idle gap since the previous planner turn.
 */
export function readLatestContextMetrics(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, lastTurnTsMs: 0, idleMinutes: 0 };
  }
  let fd = null;
  try {
    const st = fs.statSync(transcriptPath);
    const tailBytes = Math.min(st.size, 512 * 1024);
    if (tailBytes <= 0) return { totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, lastTurnTsMs: 0, idleMinutes: 0 };
    fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.allocUnsafe(tailBytes);
    fs.readSync(fd, buf, 0, tailBytes, st.size - tailBytes);
    const lines = buf.toString('utf8').split(/\r?\n/);

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      if (!line.includes('"PLANNER_RESPONSE"') && !line.includes('"CHECKPOINT"')) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      // After /compact, Antigravity writes a CHECKPOINT step; ignore pre-compaction turns behind it.
      if (o.type === 'CHECKPOINT') {
        return { totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, lastTurnTsMs: 0, idleMinutes: 0 };
      }
      if (o.type === 'PLANNER_RESPONSE' && (typeof o.input_tokens === 'number' || typeof o.cache_read_tokens === 'number')) {
        const uncached = Number(o.input_tokens || 0);
        const cached = Number(o.cache_read_tokens || 0);
        const totalTokens = uncached + cached;
        const tsMs = o.created_at ? Date.parse(o.created_at) : 0;
        const idleMinutes = tsMs > 0 ? Math.max(0, (Date.now() - tsMs) / 60_000) : 0;
        return {
          totalTokens,
          inputTokens: uncached,
          cacheReadTokens: cached,
          lastTurnTsMs: tsMs,
          idleMinutes: Number(idleMinutes.toFixed(1)),
        };
      }
    }
    return { totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, lastTurnTsMs: 0, idleMinutes: 0 };
  } catch {
    return { totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, lastTurnTsMs: 0, idleMinutes: 0 };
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

const FAST_HELP_OR_SELFTEST_RE =
  /(?:^|\s)(-Acao\s+(?:selftest|restaurar)|--selftest|--help|-h|--version)(?:\s|$)/i;

export const LONG_WAIT_CMD_RE =
  /\b(preparo-medicao\.ps1|medir\.py|agy-engine(?:\.exe)?\s+lab-(?:measure|smoke)\b|(?:fila-build\.ps1|fila-exec\.mjs)\b.*(?:-Sozinho|--sozinho|\b(?:cargo|cmake|ctest|ninja|msbuild|medir\.py|agy-engine(?:\.exe)?\s+lab-(?:measure|smoke)|preparo-medicao\.ps1)\b)|cargo(?:\.exe)?\s+(?:[-+]\S+\s+)*(?:build|b|test|t|bench|check|clippy)\b|cmake(?:\.exe)?\s+--build\b|ctest(?:\.exe)?\b|ninja(?:\.exe)?\b|msbuild(?:\.exe)?\b)/i;

/**
 * Decodes the inner shell command when `recomp-lab` wraps `run_command` via `fila-exec.mjs --cmd-b64 <base64>`.
 */
export function decodeFilaCmdB64(commandLine) {
  const s = String(commandLine || '');
  const m = s.match(/fila-exec\.mjs["']?\s+[^\r\n]*?--cmd-b64\s+([A-Za-z0-9+/=]+)(?:\s|$)/i);
  if (!m) return '';
  try {
    const rawB64 = m[1];
    if (rawB64.length % 4 !== 0) return '';
    const buf = Buffer.from(rawB64, 'base64');
    if (buf.length === 0) return '';
    return buf.toString('utf8').trim();
  } catch {
    return '';
  }
}

export function isLongBlockingCommand(commandLine) {
  const s = String(commandLine || '').trim();
  if (!s) return false;
  // Ignore fast selftest/help/version/status checks
  if (FAST_HELP_OR_SELFTEST_RE.test(s)) return false;

  const decoded = decodeFilaCmdB64(s);
  if (decoded) {
    if (FAST_HELP_OR_SELFTEST_RE.test(decoded)) return false;
    if (LONG_WAIT_CMD_RE.test(decoded)) return true;
    return /\bfila-exec\.mjs\b.*--sozinho\b/i.test(s);
  }

  return LONG_WAIT_CMD_RE.test(s);
}
