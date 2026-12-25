import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isAgyEngineAvailable, tryCallEngineSync } from '../../shared/agy-engine-client.mjs';

const PROCEDURAL_LOCK_STALE_MS = 30_000;
const MAX_PROCEDURAL_CACHE_ENTRIES = 16;
const proceduralStoreCache = new Map();

export function normalizeRepoPath(p) {
  return String(p || '')
    .trim()
    .replace(/^\\\\\?\\/, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function resolveAgyMemoryDir(explicitDir) {
  const explicit = String(explicitDir || '').trim();
  if (explicit) return explicit;
  const envDir = String(process.env.AGY_MEMORY_DIR || '').trim();
  if (envDir) return envDir;
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'agy-toolkit', 'memory');
  }
  return path.join(os.homedir(), '.local', 'share', 'agy-toolkit', 'memory');
}

export function invalidateProceduralStoreCache(memoryDir) {
  if (memoryDir) {
    proceduralStoreCache.delete(normalizeCacheKey(memoryDir));
  } else {
    proceduralStoreCache.clear();
  }
}

function normalizeCacheKey(memDir) {
  const resolved = path.resolve(String(memDir));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isProceduralLockActive(lockPath) {
  try {
    const lockSt = fs.statSync(lockPath);
    return Date.now() - lockSt.mtimeMs < PROCEDURAL_LOCK_STALE_MS;
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
}

function statOptionalFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { exists: false, mtimeMs: -1, size: -1 };
    }
    return null;
  }
}

/**
 * Stat-cached pure-JS reader for `procedural.json` + `procedural.wal.jsonl`.
 * Returns `null` if an active (<30s) `procedural.lock` exists or files are unreadable,
 * allowing callers to fall back to native IPC without risking partial reads.
 */
export function readProceduralStoreFast(memoryDir = resolveAgyMemoryDir()) {
  const memDir = resolveAgyMemoryDir(memoryDir);
  if (!memDir) return null;

  const lockPath = path.join(memDir, 'procedural.lock');
  if (isProceduralLockActive(lockPath)) return null;

  const procPath = path.join(memDir, 'procedural.json');
  const walPath = path.join(memDir, 'procedural.wal.jsonl');
  const procStat = statOptionalFile(procPath);
  const walStat = statOptionalFile(walPath);
  if (!procStat || !walStat) return null;

  const cacheKey = normalizeCacheKey(memDir);
  const sig = `${procStat.mtimeMs}|${procStat.size}|${walStat.mtimeMs}|${walStat.size}`;
  const hit = proceduralStoreCache.get(cacheKey);
  if (hit && hit.sig === sig) {
    proceduralStoreCache.delete(cacheKey);
    proceduralStoreCache.set(cacheKey, hit);
    return hit.store;
  }

  let version = 1;
  const messages = [];
  const legacyImports = Object.create(null);
  const seenIds = new Set();
  const seenLegacyIds = new Set();

  if (procStat.exists) {
    try {
      let raw = fs.readFileSync(procPath, 'utf8');
      if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      if (Number.isFinite(Number(parsed.version))) version = Number(parsed.version);
      if (Array.isArray(parsed.messages)) {
        for (const m of parsed.messages) {
          if (!m || typeof m !== 'object') continue;
          const copy = { ...m };
          messages.push(copy);
          if (copy.id) seenIds.add(copy.id);
          if (copy.legacyId) seenLegacyIds.add(copy.legacyId);
        }
      }
      if (parsed.legacyImports && typeof parsed.legacyImports === 'object') {
        Object.assign(legacyImports, parsed.legacyImports);
      }
    } catch {
      return null;
    }
  }

  if (walStat.exists && walStat.size > 0) {
    try {
      const walRaw = fs.readFileSync(walPath, 'utf8');
      const len = walRaw.length;
      let start = 0;
      while (start < len) {
        let end = walRaw.indexOf('\n', start);
        if (end === -1) end = len;
        const rawEnd = end > start && walRaw.charCodeAt(end - 1) === 13 ? end - 1 : end;
        const line = walRaw.slice(start, rawEnd).trim();
        start = end + 1;
        if (!line || line[0] !== '{') continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (!entry || typeof entry !== 'object') continue;
        if (entry.op === 'add_message') {
          const m = entry.message;
          if (!m || typeof m !== 'object') continue;
          const dup =
            (m.id && seenIds.has(m.id)) ||
            (typeof m.legacyId === 'string' && m.legacyId.length > 0 && seenLegacyIds.has(m.legacyId));
          if (!dup) {
            const copy = { ...m };
            messages.push(copy);
            if (copy.id) seenIds.add(copy.id);
            if (copy.legacyId) seenLegacyIds.add(copy.legacyId);
          }
        } else if (entry.op === 'mark_read') {
          const idSet = new Set(Array.isArray(entry.ids) ? entry.ids : []);
          const readAt = entry.read_at ?? entry.readAt ?? null;
          if (idSet.size > 0) {
            for (const m of messages) {
              if (idSet.has(m.id)) {
                m.state = 'read';
                m.readAt = readAt;
              }
            }
          }
        } else if (entry.op === 'set_legacy_watermark') {
          if (typeof entry.key === 'string' && entry.watermark && typeof entry.watermark === 'object') {
            legacyImports[entry.key] = entry.watermark;
          }
        }
      }
    } catch {
      return null;
    }
  }

  if (isProceduralLockActive(lockPath)) return null;
  const procAfter = statOptionalFile(procPath);
  const walAfter = statOptionalFile(walPath);
  if (!procAfter || !walAfter) return null;
  const sigAfter = `${procAfter.mtimeMs}|${procAfter.size}|${walAfter.mtimeMs}|${walAfter.size}`;
  if (sigAfter !== sig) return null;

  const store = { version, messages, legacyImports };
  proceduralStoreCache.delete(cacheKey);
  if (proceduralStoreCache.size >= MAX_PROCEDURAL_CACHE_ENTRIES) {
    const oldest = proceduralStoreCache.keys().next().value;
    proceduralStoreCache.delete(oldest);
  }
  proceduralStoreCache.set(cacheKey, { sig, store });
  return store;
}

function repoPathMatchesCandidates(msgRepoPath, normCandidates) {
  const rp = normalizeRepoPath(msgRepoPath);
  if (!rp) return false;
  return normCandidates.some((cp) => cp === rp || cp.startsWith(`${rp}/`));
}

/**
 * Fast stat-cached inbox listing directly from `procedural.json` + `procedural.wal.jsonl`.
 * Returns `null` when agy-engine is unavailable or an active `procedural.lock` is present.
 */
export function listPendingInboxFast({ candidatePaths = [], state = 'pending', limit = 15, memoryDir } = {}) {
  if (!isAgyEngineAvailable()) return null;
  const store = readProceduralStoreFast(resolveAgyMemoryDir(memoryDir));
  if (!store) return null;

  const normCands = (Array.isArray(candidatePaths) ? candidatePaths : [])
    .map(normalizeRepoPath)
    .filter(Boolean);
  const stFilter = String(state || 'pending').trim().toLowerCase();
  const clampedLimit = Math.max(1, Math.min(200, Number(limit) || 15));

  const matched = store.messages.filter((m) => {
    if (stFilter !== 'all' && m.state !== stFilter) return false;
    if (normCands.length > 0 && !repoPathMatchesCandidates(m.repoPath, normCands)) return false;
    return true;
  });

  matched.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  const sliced = matched.slice(0, clampedLimit);

  const projects = [];
  const seenProj = new Set();
  const pendingMessages = [];
  const items = [];

  for (const m of sliced) {
    const target = `${m.workspace}/${m.project}`;
    if (!seenProj.has(target)) {
      seenProj.add(target);
      projects.push(target);
    }
    const subject = String(m.subject || '').slice(0, 120);
    const createdAt = Number(m.createdAt || 0);
    pendingMessages.push({
      id: m.id,
      workspace: m.workspace,
      project: m.project,
      repoPath: m.repoPath,
      kind: m.kind,
      subject,
      fromAgent: m.fromAgent,
      createdAt,
      state: m.state,
    });
    items.push({
      id: m.id,
      target,
      workspace: m.workspace,
      project: m.project,
      kind: m.kind,
      subject,
      fromAgent: m.fromAgent,
      createdAt,
    });
  }

  return {
    available: true,
    count: pendingMessages.length,
    projects,
    pendingMessages,
    items,
  };
}

export function getDefaultAiMemoryDbPath() {
  if (process.env.AI_MEMORY_DB_PATH) return process.env.AI_MEMORY_DB_PATH;
  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localApp, 'ai-memory', 'db', 'memory.sqlite');
}

/**
 * Checks whether a transcript belongs to an interactive user session rather than a
 * delegated subagent (subagent prompts omit <USER_REQUEST> wrapper).
 */
export function isSubagentTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return false;
  let fd = null;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.allocUnsafe(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n <= 0) return false;
    const head = buf.subarray(0, n).toString('utf8');
    if (head.includes('"USER_INPUT"') && !head.includes('<USER_REQUEST>')) {
      return true;
    }
    return false;
  } catch {
    return false;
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

/**
 * One-time non-destructive read-only migration of legacy ai-memory SQLite inbox rows
 * into native `agy-memory` (watermarked by file mtime+size so subsequent calls skip SQLite).
 */
export function syncLegacyAiMemoryInbox(dbPath = getDefaultAiMemoryDbPath(), options = {}) {
  if (!dbPath || !isAgyEngineAvailable() || !fs.existsSync(dbPath)) {
    return { ran: false, imported: 0, skipped: 0 };
  }
  let st;
  try {
    st = fs.statSync(dbPath);
    if (!st.isFile() || st.size === 0) return { ran: false, imported: 0, skipped: 0 };
  } catch {
    return { ran: false, imported: 0, skipped: 0 };
  }

  const mtimeMs = Math.trunc(st.mtimeMs);
  const memDir = resolveAgyMemoryDir(options.memoryDir);
  const wm = readProceduralStoreFast(memDir)?.legacyImports?.[normalizeRepoPath(dbPath)];
  if (wm && Number(wm.mtimeMs) === mtimeMs && Number(wm.sizeBytes) === st.size) {
    return { ran: false, imported: 0, skipped: 0 };
  }

  const memDirArg = options.memoryDir ? { memoryDir: options.memoryDir } : {};
  const check = tryCallEngineSync(
    'memory_op',
    {
      tool: 'memory_inbox',
      arguments: {
        action: 'needs_legacy_import',
        sourcePath: dbPath,
        sourceMtimeMs: mtimeMs,
        sourceSize: st.size,
        ...memDirArg,
      },
    },
    1500,
  );
  if (!check.used || !check.ok || !check.result?.needed) {
    return { ran: false, imported: 0, skipped: 0 };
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
        `SELECT hex(m.id) AS legacyId, w.name AS workspace, p.name AS project,
                COALESCE(p.repo_path, '') AS repoPath,
                COALESCE(m.subject, '') AS subject,
                COALESCE(m.body, '') AS body,
                COALESCE(m.from_agent, 'legacy-ai-memory') AS fromAgent,
                COALESCE(m.state, 'pending') AS state,
                COALESCE(m.created_at, 0) AS createdAt
         FROM agent_messages m
         JOIN projects p ON p.id = m.to_project_id
         JOIN workspaces w ON w.id = m.to_workspace_id
         ORDER BY m.created_at DESC
         LIMIT 500`,
      )
      .all();

    const messages = rows.map((r) => ({
      legacyId: String(r.legacyId || ''),
      workspace: String(r.workspace || 'default'),
      project: String(r.project || 'default'),
      repoPath: String(r.repoPath || ''),
      subject: String(r.subject || '(sem assunto)'),
      body: String(r.body || ''),
      fromAgent: String(r.fromAgent || 'legacy-ai-memory'),
      state: String(r.state || 'pending'),
      createdAt: Number(r.createdAt || 0),
    }));

    const imp = tryCallEngineSync(
      'memory_op',
      {
        tool: 'memory_inbox',
        arguments: {
          action: 'import_legacy_batch',
          sourcePath: dbPath,
          sourceMtimeMs: mtimeMs,
          sourceSize: st.size,
          messages,
          ...memDirArg,
        },
      },
      3000,
    );
    if (imp.used && imp.ok) {
      invalidateProceduralStoreCache(memDir);
      return {
        ran: true,
        imported: Number(imp.result?.imported || 0),
        skipped: Number(imp.result?.skipped || 0),
      };
    }
    return { ran: false, imported: 0, skipped: 0 };
  } catch {
    return { ran: false, imported: 0, skipped: 0 };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function checkProjectInboxLegacySqlite(normPaths, dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { projects: [], pendingMessages: [] };
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT w.name AS workspace, p.name AS project, p.repo_path AS repoPath,
                m.subject AS subject, m.from_agent AS fromAgent, m.created_at AS createdAt
         FROM agent_messages m
         JOIN projects p ON p.id = m.to_project_id
         JOIN workspaces w ON w.id = m.to_workspace_id
         WHERE m.state = 'pending' AND p.repo_path IS NOT NULL
         ORDER BY m.created_at DESC
         LIMIT 200`,
      )
      .all();

    const matchedMsgs = [];
    const matchedProjects = new Set();

    for (const r of rows) {
      const rp = normalizeRepoPath(r.repoPath);
      if (!rp) continue;
      if (normPaths.some((cp) => cp === rp || cp.startsWith(`${rp}/`))) {
        matchedProjects.add(`${r.workspace}/${r.project}`);
        matchedMsgs.push({
          workspace: r.workspace,
          project: r.project,
          subject: String(r.subject || '(sem assunto)').slice(0, 120),
          fromAgent: String(r.fromAgent || 'unknown'),
          createdAt: Number(r.createdAt || 0),
        });
      }
    }

    return {
      projects: [...matchedProjects],
      pendingMessages: matchedMsgs,
    };
  } catch {
    return { projects: [], pendingMessages: [] };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Finds pending cross-project agent inbox messages matching any active workspace/cwd path.
 * Routes through native `agy-engine` (`agy-memory`) by default with one-time non-destructive
 * migration from legacy `memory.sqlite`, falling back to direct `DatabaseSync` when an
 * explicit custom `dbPath` is supplied or `AGY_ENGINE_DISABLE=1`.
 */
export function checkProjectInbox(candidatePaths = [], dbPath = undefined) {
  const normPaths = candidatePaths.map(normalizeRepoPath).filter(Boolean);
  if (normPaths.length === 0) {
    return { projects: [], pendingMessages: [] };
  }

  const defaultDb = getDefaultAiMemoryDbPath();
  const hasExplicitCustomDb =
    dbPath !== undefined &&
    dbPath !== null &&
    String(dbPath).trim() !== '' &&
    normalizeRepoPath(dbPath) !== normalizeRepoPath(defaultDb);

  if (!hasExplicitCustomDb) {
    syncLegacyAiMemoryInbox(defaultDb);
    const fastRes = listPendingInboxFast({ candidatePaths, state: 'pending', limit: 50 });
    if (fastRes) {
      return {
        projects: fastRes.projects,
        pendingMessages: fastRes.pendingMessages,
      };
    }
    const nativeRes = tryCallEngineSync(
      'memory_op',
      {
        tool: 'memory_inbox',
        arguments: {
          action: 'check_for_paths',
          candidatePaths,
        },
      },
      1500,
    );
    if (nativeRes.used && nativeRes.ok && nativeRes.result) {
      return {
        projects: Array.isArray(nativeRes.result.projects) ? nativeRes.result.projects : [],
        pendingMessages: Array.isArray(nativeRes.result.pendingMessages)
          ? nativeRes.result.pendingMessages
          : [],
      };
    }
  }

  return checkProjectInboxLegacySqlite(normPaths, hasExplicitCustomDb ? dbPath : defaultDb);
}
