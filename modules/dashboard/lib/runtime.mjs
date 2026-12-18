import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redactSecrets } from '../../shared/activity.mjs';

const TRANSCRIPT_TAIL_BYTES = 192 * 1024;
const SUBAGENT_MODEL_TAIL_BYTES = 64 * 1024;
const TASK_LOG_TAIL_BYTES = 2048;
const MAX_CACHE_ENTRIES = 128;

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const QUEUE_TASK_RE = /\b(fila-build\.ps1|fila-exec\.mjs|build_and_test|game_smoke|perf_run|perf_profile|perf_compare|perf_sweep)\b/i;
const START_TASK_RE = /^Created At:[^\r\n]+\r?\nTool is running as a background task with task id:\s*([^\s"'<>]+)/i;
const RESTART_RE = /All your (?:subagents and )?background tasks have been stopped due to server restart/i;

const fileCache = new Map();

function cachedByStat(namespace, filePath, compute) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const key = `${namespace}|${filePath}|${Math.trunc(st.mtimeMs)}|${st.size}`;
    if (fileCache.has(key)) return fileCache.get(key);
    const val = compute(fd, st);
    if (fileCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = fileCache.keys().next().value;
      fileCache.delete(oldest);
    }
    fileCache.set(key, val);
    return val;
  } catch {
    return null;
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

export function getAntigravityRootDir() {
  if (process.env.AGY_TOOLKIT_AGY_DIR) return process.env.AGY_TOOLKIT_AGY_DIR;
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

export function getSummariesDbPath() {
  if (process.env.AGY_SUMMARIES_DB_PATH) return process.env.AGY_SUMMARIES_DB_PATH;
  return path.join(getAntigravityRootDir(), 'conversation_summaries.db');
}

export function getBrainDir() {
  if (process.env.AGY_BRAIN_DIR) return process.env.AGY_BRAIN_DIR;
  return path.join(getAntigravityRootDir(), 'brain');
}

function isSafeSegment(seg) {
  return typeof seg === 'string' && SAFE_ID_RE.test(seg);
}

function safeJoinInside(rootDir, ...segments) {
  const root = path.resolve(rootDir);
  const full = path.resolve(root, ...segments);
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const normFull = process.platform === 'win32' ? full.toLowerCase() : full;
  if (normFull !== normRoot && !normFull.startsWith(normRoot + path.sep)) {
    return '';
  }
  return full;
}

function normalizeSqlDate(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let iso = s.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso)) {
    iso += 'Z';
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function formatModelShort(rawModel) {
  const m = String(rawModel || '').trim();
  if (!m) return '';
  const low = m.toLowerCase();
  if (low.includes('helium')) {
    if (low.includes('xhigh')) return 'Helium XHigh';
    if (low.includes('high')) return 'Helium High';
    if (low.includes('low')) return 'Helium Low';
    return 'Helium Med';
  }
  if (low.includes('hydrogen')) {
    if (low.includes('xhigh')) return 'Hydrogen XHigh';
    if (low.includes('high')) return 'Hydrogen High';
    if (low.includes('low')) return 'Hydrogen Low';
    return 'Hydrogen Med';
  }
  if (low.includes('neon')) {
    if (low.includes('xhigh')) return 'Neon XHigh';
    if (low.includes('high')) return 'Neon High';
    if (low.includes('low')) return 'Neon Low';
    return 'Neon Med';
  }
  if (low.includes('carbon')) return 'Carbon';
  if (low.includes('opus')) return 'Opus';
  if (low.includes('sonnet')) return 'Sonnet';
  return m.slice(0, 28);
}

function extractWorkspaceName(rawUris) {
  const s = String(rawUris || '').trim();
  if (!s) return '';
  let uri = '';
  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed) && parsed.length > 0) uri = String(parsed[0] || '');
  } catch {
    uri = s.split(/[\s,;]+/)[0] || '';
  }
  if (!uri) return '';
  try {
    uri = decodeURIComponent(uri);
  } catch {
    // keep raw
  }
  const clean = uri.replace(/^file:\/\/\/?/i, '').replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

function readTailFromFd(fd, st, maxBytes) {
  if (st.size <= 0) return '';
  const size = Math.min(st.size, maxBytes);
  const buf = Buffer.allocUnsafe(size);
  fs.readSync(fd, buf, 0, size, st.size - size);
  return buf.toString('utf8');
}

function readSubagentDescriptor(brainDir, parentId, subId) {
  if (!isSafeSegment(parentId) || !isSafeSegment(subId)) return null;
  const p = safeJoinInside(brainDir, parentId, '.system_generated', 'subagents', `${subId}.json`);
  if (!p) return null;
  return cachedByStat('subdesc', p, (fd, st) => {
    try {
      const raw = readTailFromFd(fd, st, 16 * 1024);
      const obj = JSON.parse(raw);
      return obj && typeof obj === 'object' ? obj : null;
    } catch {
      return null;
    }
  });
}

function readLatestSubagentModel(brainDir, subId) {
  if (!isSafeSegment(subId)) return '';
  const tr = safeJoinInside(brainDir, subId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!tr) return '';
  return (
    cachedByStat('submodel', tr, (fd, st) => {
      const tail = readTailFromFd(fd, st, SUBAGENT_MODEL_TAIL_BYTES);
      if (!tail) return '';
      const lines = tail.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line || !line.includes('"model"')) continue;
        try {
          const o = JSON.parse(line);
          if (o?.model) return formatModelShort(o.model);
        } catch {
          // skip truncated line
        }
      }
      return '';
    }) || ''
  );
}

function readLastLogLine(brainDir, convId, taskId) {
  if (!isSafeSegment(convId) || !isSafeSegment(taskId)) return '';
  const logPath = safeJoinInside(brainDir, convId, '.system_generated', 'tasks', `${taskId}.log`);
  if (!logPath) return '';
  return (
    cachedByStat('tasklog', logPath, (fd, st) => {
      const tail = readTailFromFd(fd, st, TASK_LOG_TAIL_BYTES);
      if (!tail) return '';
      const lines = tail
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (!lines.length) return '';
      return redactSecrets(lines[lines.length - 1]).slice(0, 140);
    }) || ''
  );
}

function parseTaskIdParts(rawFullId, fallbackConvId) {
  const s = String(rawFullId || '').trim();
  if (!s) return null;
  const parts = s.split('/');
  if (parts.length === 2) {
    const [cid, tid] = parts;
    if (!isSafeSegment(cid) || !isSafeSegment(tid)) return null;
    return { fullId: `${cid}/${tid}`, taskId: tid };
  }
  if (parts.length === 1 && isSafeSegment(parts[0]) && isSafeSegment(fallbackConvId)) {
    return { fullId: `${fallbackConvId}/${parts[0]}`, taskId: parts[0] };
  }
  return null;
}

function extractFullTaskDescription(content) {
  const m = content.match(
    /Task Description:\s*([\s\S]*?)(?:\r?\n(?:Task logs are available at:|Log output:|YOU MUST TAKE\b)|$)/i,
  );
  return m ? m[1].trim() : '';
}

function classifyTaskKind(rawDesc) {
  if (/^(?:Timer|Cron):/i.test(rawDesc)) return 'schedule';
  if (/^(?:Workflow\b|run_workflow\b)/i.test(rawDesc)) return 'workflow';
  return 'cmd';
}

function compactSingleLine(text, maxLen = 140) {
  const s = redactSecrets(text).replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function deleteTaskId(open, rawId, conversationId) {
  const id = String(rawId || '').trim();
  if (!id) return;
  open.delete(id);
  if (!id.includes('/') && conversationId) {
    open.delete(`${conversationId}/${id}`);
  }
}

/**
 * Parses a conversation transcript tail to identify background tasks that started
 * (or were reported still running) and have not yet finished, been cancelled/killed,
 * or been cleared by a server restart.
 */
export function extractOpenBackgroundTasks(transcriptText, conversationId) {
  if (!transcriptText) return [];
  const open = new Map();
  const lines = transcriptText.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line[0] !== '{') continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const content = typeof o?.content === 'string' ? o.content : '';
    if (!content) continue;

    // 1. Server restart terminates all running background tasks
    if (o.type === 'SYSTEM_MESSAGE' && RESTART_RE.test(content)) {
      open.clear();
      continue;
    }

    // 2. Background task start: strictly GENERIC + RUNNING with anchored header
    if (o.type === 'GENERIC' && o.status === 'RUNNING') {
      const headerOnly = content.split(/\r?\nLog output:/i)[0];
      const startMatch = headerOnly.match(START_TASK_RE);
      if (startMatch) {
        const parsedId = parseTaskIdParts(startMatch[1], conversationId);
        if (parsedId) {
          const rawFullDesc = extractFullTaskDescription(headerOnly);
          const kind = classifyTaskKind(rawFullDesc);
          const isOneShotTimer = /^Timer:/i.test(rawFullDesc);
          open.set(parsedId.fullId, {
            fullId: parsedId.fullId,
            taskId: parsedId.taskId,
            kind,
            isOneShotTimer,
            rawFullDesc,
            description: compactSingleLine(rawFullDesc, 140),
            startedAt: o.created_at || '',
            conversationId,
          });
        }
        continue;
      }
    }

    // 3. Recovery of long-running tasks started before the 192KB transcript tail
    if (o.type === 'SYSTEM_MESSAGE') {
      const stillMatch = content.match(
        /sender=([^\s]+)\b[\s\S]*?Background command is still running after\s+[^\r\n:]+:\s*([^\r\n]+)/i,
      );
      if (stillMatch) {
        const parsedId = parseTaskIdParts(stillMatch[1], conversationId);
        if (parsedId && !open.has(parsedId.fullId)) {
          const rawFullDesc = stillMatch[2].trim();
          open.set(parsedId.fullId, {
            fullId: parsedId.fullId,
            taskId: parsedId.taskId,
            kind: classifyTaskKind(rawFullDesc),
            isOneShotTimer: false,
            rawFullDesc,
            description: compactSingleLine(rawFullDesc, 140),
            startedAt: o.created_at || '',
            conversationId,
          });
        }
      }

      // Close one-shot timers when their wakeup message arrives (crons keep firing until cancelled)
      const senderMatch = content.match(/\bsender=([^\s]+)/i);
      if (senderMatch && !content.includes('Background command is still running')) {
        const existing = open.get(senderMatch[1].trim());
        if (existing?.isOneShotTimer) {
          open.delete(existing.fullId);
        }
      }
    }

    // Recovery from manage_task(list) output if task started before 192KB window
    if (o.type === 'GENERIC' && o.status === 'DONE' && content.includes('background task(s) currently running:')) {
      const jsonMatch = content.match(/currently running:\s*(\[[\s\S]*?\])/i);
      if (jsonMatch) {
        try {
          const arr = JSON.parse(jsonMatch[1]);
          if (Array.isArray(arr)) {
            for (const item of arr) {
              const parsedId = parseTaskIdParts(item?.taskId || item?.id, conversationId);
              if (parsedId && !open.has(parsedId.fullId)) {
                const rawFullDesc = String(item?.description || item?.command || '').trim();
                open.set(parsedId.fullId, {
                  fullId: parsedId.fullId,
                  taskId: parsedId.taskId,
                  kind: classifyTaskKind(rawFullDesc),
                  isOneShotTimer: /^Timer:/i.test(rawFullDesc),
                  rawFullDesc,
                  description: compactSingleLine(rawFullDesc, 140),
                  startedAt: o.created_at || '',
                  conversationId,
                });
              }
            }
          }
        } catch {
          // ignore unparseable snippet
        }
      }
    }

    // 4. Task completion, cancellation, kill, or terminal manage_task status
    if (o.type === 'SYSTEM_MESSAGE' || o.type === 'GENERIC') {
      const doneMatches = content.matchAll(
        /Task(?:\s+id)?\s+"([^"]+)"\s+(?:was\s+)?(?:finished|stopped|killed|cancel+ed|completed|failed|exited)\b/gi,
      );
      for (const m of doneMatches) {
        deleteTaskId(open, m[1], conversationId);
      }

      const verbFirstMatches = content.matchAll(
        /(?:Killed|Cancel+ed|Stopped)\s+task\s+["']?([^\s"']+)["']?/gi,
      );
      for (const m of verbFirstMatches) {
        deleteTaskId(open, m[1], conversationId);
      }

      const statusMatches = content.matchAll(
        /Task:\s*([^\s\r\n]+)\r?\nStatus:\s*(?:DONE|FAILED|CANCEL+ED|KILLED|STOPPED|COMPLETED|ERROR)\b/gi,
      );
      for (const m of statusMatches) {
        deleteTaskId(open, m[1], conversationId);
      }

      const notRunningMatches = content.matchAll(/task\s+"([^"]+)":\s*task is not running/gi);
      for (const m of notRunningMatches) {
        deleteTaskId(open, m[1], conversationId);
      }
    }
  }

  return [...open.values()];
}

function isQueuedTask(task, queueItems = []) {
  // Timers/crons monitoring a build or fila-build are NOT themselves inside fila-build
  if (task.kind === 'schedule') return false;
  const fullDesc = String(task.rawFullDesc || task.description || '');
  if (QUEUE_TASK_RE.test(fullDesc)) return true;

  if (Array.isArray(queueItems) && queueItems.length > 0 && fullDesc) {
    const lowDesc = fullDesc.toLowerCase();
    for (const q of queueItems) {
      const qCmd = String(q?.cmd || '').trim().toLowerCase();
      if ((qCmd.length >= 6 && lowDesc.includes(qCmd.slice(0, 48))) || (qCmd.length > 0 && lowDesc === qCmd)) {
        return true;
      }
    }
  }
  return false;
}

function readCachedOpenTasks(brainDir, convId) {
  if (!isSafeSegment(convId)) return [];
  const trPath = safeJoinInside(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!trPath) return [];
  return (
    cachedByStat('opentasks', trPath, (fd, st) => {
      const tail = readTailFromFd(fd, st, TRANSCRIPT_TAIL_BYTES);
      if (!tail) return [];
      if (
        !tail.includes('background task') &&
        !tail.includes('Background command is still running') &&
        !tail.includes('currently running:')
      ) {
        return [];
      }
      return extractOpenBackgroundTasks(tail, convId);
    }) || []
  );
}

/**
 * Reads active subagents and non-queued background tasks directly from Antigravity's
 * local conversation_summaries.db + .system_generated files (<5ms cached, zero HTTP overhead).
 */
export function getRuntimeActivity({
  dbPath = getSummariesDbPath(),
  brainDir = getBrainDir(),
  queueItems = [],
  queueRunning = [],
} = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return {
      subagents: { available: false, count: 0, items: [] },
      backgroundTasks: { available: false, count: 0, items: [] },
    };
  }

  const allQueueItems = queueItems.length > 0 ? queueItems : queueRunning;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 100');
    } catch {
      // ignore pragma errors in read-only mode
    }

    // Single scan for all active/not-fully-idle conversations (both roots and subagents)
    const activeRows = db
      .prepare(
        `SELECT c.conversation_id AS id,
                c.title AS title,
                c.parent_conversation_id AS parentId,
                c.agent_name AS agentName,
                c.status AS status,
                c.not_fully_idle AS notFullyIdle,
                c.last_modified_time AS updatedAt,
                c.workspace_uris AS workspaceUris,
                p.title AS parentTitle
         FROM conversation_summaries c
         LEFT JOIN conversation_summaries p ON p.conversation_id = c.parent_conversation_id
         WHERE c.killed = 0
           AND (c.status = 'CASCADE_RUN_STATUS_RUNNING' OR c.not_fully_idle = 1)
         ORDER BY (c.status = 'CASCADE_RUN_STATUS_RUNNING') DESC, c.last_modified_time DESC
         LIMIT 30`,
      )
      .all();

    const subagents = [];
    const backgroundTasks = [];
    const seenTaskIds = new Set();

    for (const row of activeRows) {
      // 1. Subagents (conversations with a parent)
      if (row.parentId) {
        const desc = readSubagentDescriptor(brainDir, row.parentId, row.id);
        if (desc?.state !== 'SUBAGENT_STATE_KILLED') {
          const role = String(desc?.subagentDescriptor?.role || row.agentName || 'Subagente').slice(0, 80);
          const typeName = String(desc?.subagentDescriptor?.typeName || row.agentName || 'self').slice(0, 24);
          const model = readLatestSubagentModel(brainDir, row.id);
          const parentTitle =
            String(row.parentTitle || '').trim() ||
            extractWorkspaceName(row.workspaceUris) ||
            String(row.parentId || '').slice(0, 8);

          subagents.push({
            id: row.id,
            shortId: String(row.id || '').slice(0, 8),
            role,
            typeName,
            model,
            parentTitle: parentTitle.slice(0, 60),
            running: row.status === 'CASCADE_RUN_STATUS_RUNNING',
            updatedAt: normalizeSqlDate(row.updatedAt),
          });
        }
      }

      // 2. Non-queued background tasks on any active conversation (root or subagent)
      const openTasks = readCachedOpenTasks(brainDir, row.id);
      if (openTasks.length === 0) continue;

      const sessionTitle =
        String(row.title || '').trim() ||
        String(row.parentTitle || '').trim() ||
        extractWorkspaceName(row.workspaceUris) ||
        String(row.id || '').slice(0, 8);

      for (const t of openTasks) {
        if (seenTaskIds.has(t.fullId)) continue;
        if (isQueuedTask(t, allQueueItems)) continue;
        const lastLine = readLastLogLine(brainDir, row.id, t.taskId);
        seenTaskIds.add(t.fullId);
        backgroundTasks.push({
          taskId: t.taskId,
          fullId: t.fullId,
          kind: t.kind,
          sessionTitle: sessionTitle.slice(0, 60),
          description: t.description || lastLine || 'Tarefa em background',
          lastLine,
          startedAt: t.startedAt || normalizeSqlDate(row.updatedAt),
        });
      }
    }

    backgroundTasks.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));

    return {
      subagents: { available: true, count: subagents.length, items: subagents.slice(0, 12) },
      backgroundTasks: { available: true, count: backgroundTasks.length, items: backgroundTasks.slice(0, 12) },
    };
  } catch {
    return {
      subagents: { available: false, count: 0, items: [] },
      backgroundTasks: { available: false, count: 0, items: [] },
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
