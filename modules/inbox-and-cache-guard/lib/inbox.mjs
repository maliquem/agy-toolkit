import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tryCallEngineSync } from '../../shared/agy-engine-client.mjs';

export function normalizeRepoPath(p) {
  return String(p || '')
    .trim()
    .replace(/^\\\\\?\\/, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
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
  if (!dbPath || !fs.existsSync(dbPath)) {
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
