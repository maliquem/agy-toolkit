import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadToolkitSettings, readJsonObjSafe, writeJsonAtomic } from '../../shared/settings.mjs';
import { recommendedProfileForCategories } from './classifier.mjs';

export const SCHEMA_VERSION = 1;
export const DEFAULT_MAX_ITERATIONS = 4;
const MAX_DIRTY_FILES = 64;
const MAX_STATE_FILES = 64;
const MAX_EVENTS_BYTES = 64 * 1024;
const KEEP_EVENT_LINES = 64;
const DEFAULT_TOKENS_SAVED_PER_CHECK = 1800;

export function getVisionAutoQaDir(stateDirOverride) {
  if (stateDirOverride) return path.resolve(String(stateDirOverride));
  if (process.env.AGY_VISION_AUTOQA_DIR) return path.resolve(process.env.AGY_VISION_AUTOQA_DIR);
  return path.join(os.homedir(), '.gemini', 'cache', 'agy-toolkit', 'vision-autoqa');
}

export function canonicalizePath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  let resolved;
  try {
    resolved = path.resolve(s);
  } catch {
    resolved = s;
  }
  let norm = resolved.replace(/\\/g, '/');
  if (norm.length > 1 && !/^[a-zA-Z]:\/$/.test(norm)) {
    norm = norm.replace(/\/+$/, '');
  }
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

export function computeWorkspaceHash(workspaceDir) {
  const canon = canonicalizePath(workspaceDir);
  return crypto.createHash('sha256').update(canon || 'default').digest('hex').slice(0, 16);
}

export function getWorkspaceStatePath(workspaceDir, opts = {}) {
  return path.join(getVisionAutoQaDir(opts.stateDir), `${computeWorkspaceHash(workspaceDir)}.json`);
}

export function getSidecarPath(opts = {}) {
  return path.join(getVisionAutoQaDir(opts.stateDir), 'last-verify.json');
}

export function getVerifyEventsPath(opts = {}) {
  return path.join(getVisionAutoQaDir(opts.stateDir), 'verify-events.jsonl');
}

function clipSummary(text, maxLen = 120) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function normalizeStats(raw = {}) {
  return {
    totalChecks: Math.max(0, Math.trunc(Number(raw.totalChecks) || 0)),
    totalDefectsCaught: Math.max(0, Math.trunc(Number(raw.totalDefectsCaught) || 0)),
    totalAutoFixes: Math.max(0, Math.trunc(Number(raw.totalAutoFixes) || 0)),
    estimatedTokensSaved: Math.max(0, Math.trunc(Number(raw.estimatedTokensSaved) || 0)),
  };
}

export function createDefaultWorkspaceState(workspaceDir) {
  const normDir = workspaceDir ? path.resolve(workspaceDir).replace(/\\/g, '/') : '';
  return {
    schemaVersion: SCHEMA_VERSION,
    workspaceDir: normDir,
    workspaceHash: computeWorkspaceHash(workspaceDir),
    status: 'clean',
    dirtyFiles: [],
    categories: [],
    changeFingerprint: '',
    editSeq: 0,
    iteration: 0,
    maxIterations: DEFAULT_MAX_ITERATIONS,
    hadFailureInCycle: false,
    lastVerdict: null,
    lastDefectCount: 0,
    lastDefectSummary: '',
    lastDiagSheet: null,
    lastInjectedKey: '',
    lastDirtyAt: 0,
    lastVerifyAttemptAt: 0,
    lastVerifyTool: '',
    lastVerifiedAt: 0,
    lastSidecarTsMs: 0,
    stats: normalizeStats(),
    updatedAt: 0,
  };
}

function normalizeState(raw, workspaceDir) {
  const base = createDefaultWorkspaceState(workspaceDir || raw?.workspaceDir || '');
  if (!raw || typeof raw !== 'object') return base;
  const validStatuses = new Set(['clean', 'dirty', 'verifying', 'failed', 'passed']);
  const dirtyFiles = Array.isArray(raw.dirtyFiles)
    ? raw.dirtyFiles
        .filter((f) => f && typeof f === 'object' && typeof f.path === 'string' && f.path.trim())
        .slice(-MAX_DIRTY_FILES)
        .map((f) => ({
          path: String(f.path),
          absPath: String(f.absPath || f.path),
          category: String(f.category || 'html_ui'),
          mtimeMs: Number.isFinite(Number(f.mtimeMs)) ? Math.trunc(Number(f.mtimeMs)) : 0,
          size: Number.isFinite(Number(f.size)) ? Math.trunc(Number(f.size)) : 0,
          updatedAt: Number.isFinite(Number(f.updatedAt)) ? Math.trunc(Number(f.updatedAt)) : 0,
        }))
    : [];
  const categories = [...new Set(dirtyFiles.map((f) => f.category).filter(Boolean))];
  const maxIter = Math.max(1, Math.min(10, Math.trunc(Number(raw.maxIterations) || DEFAULT_MAX_ITERATIONS)));
  return {
    ...base,
    workspaceDir: raw.workspaceDir ? String(raw.workspaceDir) : base.workspaceDir,
    workspaceHash: raw.workspaceHash ? String(raw.workspaceHash) : base.workspaceHash,
    status: validStatuses.has(raw.status) ? raw.status : base.status,
    dirtyFiles,
    categories,
    changeFingerprint: typeof raw.changeFingerprint === 'string' ? raw.changeFingerprint : '',
    editSeq: Math.max(0, Math.trunc(Number(raw.editSeq) || 0)),
    iteration: Math.max(0, Math.min(maxIter, Math.trunc(Number(raw.iteration) || 0))),
    maxIterations: maxIter,
    hadFailureInCycle: Boolean(raw.hadFailureInCycle),
    lastVerdict: typeof raw.lastVerdict === 'string' ? raw.lastVerdict : null,
    lastDefectCount: Math.max(0, Math.trunc(Number(raw.lastDefectCount) || 0)),
    lastDefectSummary: clipSummary(raw.lastDefectSummary || '', 120),
    lastDiagSheet: typeof raw.lastDiagSheet === 'string' && raw.lastDiagSheet.trim() ? raw.lastDiagSheet.trim() : null,
    lastInjectedKey: typeof raw.lastInjectedKey === 'string' ? raw.lastInjectedKey : '',
    lastDirtyAt: Math.max(0, Math.trunc(Number(raw.lastDirtyAt) || 0)),
    lastVerifyAttemptAt: Math.max(0, Math.trunc(Number(raw.lastVerifyAttemptAt) || 0)),
    lastVerifyTool: typeof raw.lastVerifyTool === 'string' ? raw.lastVerifyTool : '',
    lastVerifiedAt: Math.max(0, Math.trunc(Number(raw.lastVerifiedAt) || 0)),
    lastSidecarTsMs: Math.max(0, Math.trunc(Number(raw.lastSidecarTsMs) || 0)),
    stats: normalizeStats(raw.stats),
    updatedAt: Math.max(0, Math.trunc(Number(raw.updatedAt) || 0)),
  };
}

function statFileFast(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (st.isFile()) {
      return { exists: true, mtimeMs: Math.trunc(st.mtimeMs), size: st.size };
    }
  } catch {
    // file may not exist yet during PreToolUse write_file
  }
  return { exists: false, mtimeMs: 0, size: -1 };
}

/**
 * Computes a fast deterministic fingerprint over dirty visual files' (path, category, mtimeMs, size)
 * plus editSeq fallback when a file is pending creation or edited within the same mtime tick.
 */
export function computeChangeFingerprint(dirtyFiles = [], editSeq = 0) {
  if (!Array.isArray(dirtyFiles) || dirtyFiles.length === 0) return '';
  const parts = dirtyFiles
    .map((f) => `${canonicalizePath(f.absPath || f.path)}|${f.category || ''}|${Math.trunc(Number(f.mtimeMs) || 0)}|${Math.trunc(Number(f.size) || 0)}`)
    .sort();
  parts.push(`seq:${Math.trunc(Number(editSeq) || 0)}`);
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}

/**
 * Re-stats tracked dirty files on disk so post-edit mtime/size changes update changeFingerprint.
 */
export function refreshDirtyFilesFingerprint(state) {
  if (!state || !Array.isArray(state.dirtyFiles) || state.dirtyFiles.length === 0) {
    return false;
  }
  let changed = false;
  for (const item of state.dirtyFiles) {
    const st = statFileFast(item.absPath || item.path);
    if (st.exists && (item.mtimeMs !== st.mtimeMs || item.size !== st.size)) {
      item.mtimeMs = st.mtimeMs;
      item.size = st.size;
      changed = true;
    }
  }
  const nextFp = computeChangeFingerprint(state.dirtyFiles, state.editSeq);
  if (nextFp !== state.changeFingerprint) {
    state.changeFingerprint = nextFp;
    changed = true;
  }
  return changed;
}

function pruneOldStateFiles(dir) {
  try {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && /^[a-f0-9]{16}\.json$/i.test(e.name))
      .map((e) => {
        const full = path.join(dir, e.name);
        try {
          return { full, mtimeMs: fs.statSync(full).mtimeMs };
        } catch {
          return { full, mtimeMs: 0 };
        }
      });
    if (entries.length <= MAX_STATE_FILES) return;
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = MAX_STATE_FILES; i < entries.length; i++) {
      try {
        fs.rmSync(entries[i].full, { force: true });
      } catch {
        // ignore prune error
      }
    }
  } catch {
    // ignore
  }
}

export function saveWorkspaceState(workspaceDir, state, opts = {}) {
  const filePath = getWorkspaceStatePath(workspaceDir, opts);
  const existed = fs.existsSync(filePath);
  const next = {
    ...state,
    schemaVersion: SCHEMA_VERSION,
    workspaceHash: computeWorkspaceHash(workspaceDir),
    updatedAt: opts.now || Date.now(),
  };
  writeJsonAtomic(filePath, next);
  if (!existed) {
    pruneOldStateFiles(path.dirname(filePath));
  }
  return next;
}

function normalizeVerifyRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tsMs = Number.isFinite(Number(raw.tsMs ?? raw.ts_ms))
    ? Math.trunc(Number(raw.tsMs ?? raw.ts_ms))
    : (raw.ts ? Date.parse(String(raw.ts)) : 0);
  if (!Number.isFinite(tsMs) || tsMs <= 0) return null;

  const defectCount = Math.max(0, Math.trunc(Number(raw.defectCount ?? raw.defect_count ?? 0) || 0));
  const rawVerdict = String(raw.verdict || '').trim().toUpperCase();
  const passed =
    typeof raw.passed === 'boolean'
      ? raw.passed
      : (rawVerdict === 'PASS' && defectCount === 0);
  const verdict = rawVerdict || (passed ? 'PASS' : 'FIX_AND_RETRY');

  const targets = Array.isArray(raw.targets)
    ? raw.targets.map((t) => String(t || '').trim()).filter(Boolean)
    : [];
  const rawWorkspaceDir = String(raw.workspaceDir ?? raw.workspace_dir ?? '').trim();

  return {
    schemaVersion: Number(raw.schemaVersion || 1),
    tsMs,
    tool: String(raw.tool || 'av_verify_visual'),
    profile: String(raw.profile || 'auto'),
    workspaceDir: rawWorkspaceDir,
    targets,
    verdict,
    passed,
    defectCount,
    defectSummary: clipSummary(raw.defectSummary ?? raw.defect_summary ?? '', 120),
    diagSheet:
      typeof (raw.diagSheet ?? raw.diag_sheet ?? raw.diag_sheet_png) === 'string' &&
      String(raw.diagSheet ?? raw.diag_sheet ?? raw.diag_sheet_png).trim()
        ? String(raw.diagSheet ?? raw.diag_sheet ?? raw.diag_sheet_png).trim()
        : null,
    iteration: Math.max(0, Math.trunc(Number(raw.iteration) || 0)),
    maxIterations: Math.max(1, Math.min(10, Math.trunc(Number(raw.maxIterations ?? raw.max_iterations) || DEFAULT_MAX_ITERATIONS))),
    elapsedMs: Math.max(0, Number(raw.elapsedMs ?? raw.elapsed_ms ?? 0) || 0),
    cacheHit: Boolean(raw.cacheHit ?? raw.cache_hit),
    estimatedTokensSaved: Math.max(
      0,
      Math.trunc(Number(raw.estimatedTokensSaved ?? raw.estimated_tokens_saved ?? DEFAULT_TOKENS_SAVED_PER_CHECK) || 0),
    ),
  };
}

export function isPathInsideWorkspace(candidatePath, workspaceDir) {
  const canonCand = canonicalizePath(candidatePath);
  const canonWs = canonicalizePath(workspaceDir);
  if (!canonCand || !canonWs) return false;
  if (canonCand === canonWs) return true;
  const prefix = canonWs.endsWith('/') ? canonWs : `${canonWs}/`;
  return canonCand.startsWith(prefix);
}

export function sidecarMatchesWorkspace(record, workspaceDir) {
  if (!record || !workspaceDir) return false;
  const canonWs = canonicalizePath(workspaceDir);
  if (!canonWs) return false;
  if (record.workspaceDir) {
    const canonRecWs = canonicalizePath(record.workspaceDir);
    if (canonRecWs === canonWs || isPathInsideWorkspace(canonRecWs, canonWs)) {
      return true;
    }
  }
  if (Array.isArray(record.targets) && record.targets.length > 0) {
    for (const t of record.targets) {
      if (isPathInsideWorkspace(t, canonWs)) return true;
    }
  }
  return false;
}

export function readSidecarRecords(opts = {}) {
  const records = [];
  const seen = new Set();

  const pushRec = (raw) => {
    const norm = normalizeVerifyRecord(raw);
    if (!norm) return;
    const key = `${norm.tsMs}|${norm.tool}|${norm.verdict}|${norm.defectCount}|${norm.workspaceDir}|${norm.targets[0] || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    records.push(norm);
  };

  const eventsPath = getVerifyEventsPath(opts);
  try {
    const st = fs.statSync(eventsPath);
    if (st.isFile() && st.size > 0) {
      const text = fs.readFileSync(eventsPath, 'utf8');
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      for (const line of lines.slice(-KEEP_EVENT_LINES)) {
        try {
          pushRec(JSON.parse(line));
        } catch {
          // skip malformed line
        }
      }
      // Lightweight rotation when event log exceeds 64 KB
      if (st.size > MAX_EVENTS_BYTES && lines.length > KEEP_EVENT_LINES) {
        try {
          fs.writeFileSync(eventsPath, lines.slice(-KEEP_EVENT_LINES).join('\n') + '\n', 'utf8');
        } catch {
          // best-effort rotation
        }
      }
    }
  } catch {
    // file absent
  }

  const sidecarPath = getSidecarPath(opts);
  const single = readJsonObjSafe(sidecarPath);
  if (single && Object.keys(single).length > 0) {
    pushRec(single);
  }

  records.sort((a, b) => a.tsMs - b.tsMs);
  return records;
}

/**
 * Applies a verification outcome directly onto a workspace state object (in memory).
 */
export function applyVerificationResultToState(state, rawResult, opts = {}) {
  const now = opts.now || Date.now();
  const norm = normalizeVerifyRecord({
    ...rawResult,
    tsMs: rawResult?.tsMs ?? rawResult?.ts_ms ?? now,
  });
  if (!norm) return { state, applied: false };

  const maxIter = Math.max(1, state.maxIterations || norm.maxIterations || DEFAULT_MAX_ITERATIONS);
  state.maxIterations = maxIter;
  state.lastVerdict = norm.verdict;
  state.lastDefectCount = norm.defectCount;
  state.lastDefectSummary = norm.defectSummary;
  state.lastDiagSheet = norm.diagSheet;
  state.lastVerifiedAt = norm.tsMs;
  if (norm.tsMs > (state.lastSidecarTsMs || 0)) {
    state.lastSidecarTsMs = norm.tsMs;
  }
  state.lastVerifyTool = norm.tool || state.lastVerifyTool;

  state.stats = normalizeStats(state.stats);
  state.stats.totalChecks += 1;
  state.stats.estimatedTokensSaved += norm.estimatedTokensSaved;

  if (norm.passed) {
    if (state.hadFailureInCycle || state.status === 'failed') {
      state.stats.totalAutoFixes += 1;
    }
    state.hadFailureInCycle = false;
    state.status = 'passed';
    state.iteration = 0;
    state.dirtyFiles = [];
    state.categories = [];
    state.changeFingerprint = '';
    state.lastDefectCount = 0;
    state.lastDefectSummary = '';
    state.lastDiagSheet = null;
    state.lastInjectedKey = '';
  } else {
    state.hadFailureInCycle = true;
    state.status = 'failed';
    const nextIter = Math.max(norm.iteration || 0, (state.iteration || 0) + 1);
    state.iteration = Math.min(maxIter, nextIter);
    state.stats.totalDefectsCaught += norm.defectCount;
  }

  state.updatedAt = now;
  return { state, applied: true };
}

export function reconcileSidecarIntoState(state, opts = {}) {
  if (!state || !state.workspaceDir) return { state, changed: false };
  const records = readSidecarRecords(opts);
  if (records.length === 0) return { state, changed: false };

  const minTs = Math.max(state.lastDirtyAt || 0, (state.lastSidecarTsMs || 0) + 1);
  let changed = false;
  for (const rec of records) {
    if (rec.tsMs < minTs) continue;
    if (!sidecarMatchesWorkspace(rec, state.workspaceDir)) continue;
    const { applied } = applyVerificationResultToState(state, rec, opts);
    if (applied) changed = true;
  }

  if (changed && opts.persist !== false) {
    saveWorkspaceState(state.workspaceDir, state, opts);
  }
  return { state, changed };
}

export function loadWorkspaceState(workspaceDir, opts = {}) {
  const filePath = getWorkspaceStatePath(workspaceDir, opts);
  const raw = readJsonObjSafe(filePath);
  const state = normalizeState(raw, workspaceDir);
  if (opts.reconcile !== false) {
    reconcileSidecarIntoState(state, opts);
  }
  return state;
}

/**
 * Marks a modified visual file in workspace state (<3ms hot-path, never blocks edits).
 */
export function markVisualDirty(workspaceDir, filePath, classification, opts = {}) {
  const now = opts.now || Date.now();
  const state = loadWorkspaceState(workspaceDir, { ...opts, reconcile: false });
  const absPath = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(workspaceDir, filePath);
  const relRaw = path.relative(workspaceDir, absPath);
  const displayPath =
    relRaw && !relRaw.startsWith('..') && !path.isAbsolute(relRaw)
      ? relRaw.replace(/\\/g, '/')
      : absPath.replace(/\\/g, '/');

  const st = statFileFast(absPath);
  const canonAbs = canonicalizePath(absPath);
  const entry = {
    path: displayPath,
    absPath: absPath.replace(/\\/g, '/'),
    category: classification?.category || 'html_ui',
    mtimeMs: st.mtimeMs,
    size: st.size,
    updatedAt: now,
  };

  // Start a fresh cycle if we were previously clean or passed
  if (state.status === 'clean' || state.status === 'passed') {
    state.iteration = 0;
    state.hadFailureInCycle = false;
    state.lastVerdict = null;
    state.lastDefectCount = 0;
    state.lastDefectSummary = '';
    state.lastDiagSheet = null;
    state.lastInjectedKey = '';
  }

  const existingIdx = state.dirtyFiles.findIndex((f) => canonicalizePath(f.absPath || f.path) === canonAbs);
  if (existingIdx >= 0) {
    state.dirtyFiles[existingIdx] = entry;
  } else {
    state.dirtyFiles.push(entry);
    if (state.dirtyFiles.length > MAX_DIRTY_FILES) {
      state.dirtyFiles = state.dirtyFiles.slice(-MAX_DIRTY_FILES);
    }
  }

  state.categories = [...new Set(state.dirtyFiles.map((f) => f.category).filter(Boolean))];
  state.editSeq = (state.editSeq || 0) + 1;
  state.changeFingerprint = computeChangeFingerprint(state.dirtyFiles, state.editSeq);
  state.status = 'dirty';
  state.lastDirtyAt = now;

  return saveWorkspaceState(workspaceDir, state, { ...opts, now });
}

/**
 * Records that a verification tool (`av_verify_visual`, etc.) is running on this workspace.
 */
export function recordVerificationAttempt(workspaceDir, { toolName = 'av_verify_visual', targets = [] } = {}, opts = {}) {
  const now = opts.now || Date.now();
  const state = loadWorkspaceState(workspaceDir, { ...opts, reconcile: true });

  // If explicit targets were provided and none belong to this workspace, do not clear this workspace's dirty state
  if (Array.isArray(targets) && targets.length > 0) {
    const anyMatches = targets.some((t) => isPathInsideWorkspace(t, workspaceDir));
    if (!anyMatches) {
      return { state, updated: false };
    }
  }

  if (state.status === 'dirty' || state.status === 'failed') {
    state.status = 'verifying';
  }
  state.lastVerifyAttemptAt = now;
  state.lastVerifyTool = String(toolName || 'av_verify_visual');

  const saved = saveWorkspaceState(workspaceDir, state, { ...opts, now });
  return { state: saved, updated: true };
}

/**
 * Directly records a verification result (used by runner.mjs and tests).
 */
export function recordVerificationResult(workspaceDir, result, opts = {}) {
  const state = loadWorkspaceState(workspaceDir, { ...opts, reconcile: false });
  const { applied } = applyVerificationResultToState(state, result, opts);
  if (!applied) return state;
  return saveWorkspaceState(workspaceDir, state, opts);
}

/**
 * Writes the sidecar files (`last-verify.json` + `verify-events.jsonl`) using the exact contract
 * shared with `agy-vision` (`@vision-cli`).
 */
export function writeVerifySidecar(record, opts = {}) {
  const norm = normalizeVerifyRecord({
    ...record,
    tsMs: record?.tsMs ?? record?.ts_ms ?? Date.now(),
  });
  if (!norm) return null;

  const payload = {
    schemaVersion: SCHEMA_VERSION,
    ts: new Date(norm.tsMs).toISOString(),
    ...norm,
  };

  const dir = getVisionAutoQaDir(opts.stateDir);
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(getSidecarPath(opts), payload);
  try {
    fs.appendFileSync(getVerifyEventsPath(opts), JSON.stringify(payload) + '\n', 'utf8');
  } catch {
    // best-effort append
  }
  return payload;
}

/**
 * Aggregates Vision Auto-QA status and cumulative metrics across all tracked workspaces
 * for the Live Monitor dashboard (`modules/dashboard/lib/monitor.mjs`).
 */
export function getVisionAutoQaDashboardSummary(workspaceDir = '', opts = {}) {
  const settings = opts.settings || loadToolkitSettings();
  const envDisabled = (opts.env || process.env).AGY_VISION_AUTOQA === '0';
  const enabled = !envDisabled && settings.visualAutoQa !== false;
  const gateCommit = enabled && settings.visualAutoQaGateCommit !== false;
  const dir = getVisionAutoQaDir(opts.stateDir);

  const workspaces = [];
  try {
    if (fs.existsSync(dir)) {
      const files = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && /^[a-f0-9]{16}\.json$/i.test(e.name));
      for (const f of files) {
        const raw = readJsonObjSafe(path.join(dir, f.name));
        if (!raw || !raw.workspaceDir) continue;
        const st = normalizeState(raw, raw.workspaceDir);
        reconcileSidecarIntoState(st, { ...opts, persist: false });
        workspaces.push(st);
      }
    }
  } catch {
    // non-fatal
  }

  workspaces.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  const totals = {
    totalChecks: 0,
    totalDefectsCaught: 0,
    totalAutoFixes: 0,
    estimatedTokensSaved: 0,
  };
  let dirtyWorkspaces = 0;
  for (const ws of workspaces) {
    totals.totalChecks += ws.stats.totalChecks;
    totals.totalDefectsCaught += ws.stats.totalDefectsCaught;
    totals.totalAutoFixes += ws.stats.totalAutoFixes;
    totals.estimatedTokensSaved += ws.stats.estimatedTokensSaved;
    if (ws.status === 'dirty' || ws.status === 'failed') {
      dirtyWorkspaces += 1;
    }
  }

  let active = null;
  if (workspaceDir) {
    const canon = canonicalizePath(workspaceDir);
    active = workspaces.find((w) => canonicalizePath(w.workspaceDir) === canon) || null;
  }
  if (!active) {
    active = workspaces.find((w) => w.status === 'failed' || w.status === 'dirty') || workspaces[0] || null;
  }

  const formatWs = (w) => ({
    workspaceDir: w.workspaceDir,
    workspaceName: path.basename(w.workspaceDir || '') || 'workspace',
    workspaceHash: w.workspaceHash,
    status: w.status,
    dirtyCount: w.dirtyFiles.length,
    categories: w.categories,
    recommendedProfile: recommendedProfileForCategories(w.categories),
    iteration: w.iteration,
    maxIterations: w.maxIterations,
    lastVerdict: w.lastVerdict,
    lastDefectCount: w.lastDefectCount,
    lastDefectSummary: w.lastDefectSummary,
    lastDiagSheet: w.lastDiagSheet,
    stats: w.stats,
    updatedAt: w.updatedAt,
  });

  return {
    enabled,
    gateCommit,
    status: enabled ? 'active' : 'paused',
    stateDir: dir,
    dirtyWorkspaces,
    activeWorkspace: active ? formatWs(active) : null,
    stats: totals,
    workspaces: workspaces.slice(0, 8).map(formatWs),
  };
}
