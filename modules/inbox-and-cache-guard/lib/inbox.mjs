import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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
 * Finds pending ai-memory agent_messages matching any active workspace/cwd path.
 */
export function checkProjectInbox(candidatePaths = [], dbPath = getDefaultAiMemoryDbPath()) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { projects: [], pendingMessages: [] };
  }

  const normPaths = candidatePaths.map(normalizeRepoPath).filter(Boolean);
  if (normPaths.length === 0) {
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
