import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractUserText(raw) {
  const s = String(raw || '');
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  return (m ? m[1] : s).replace(/\s+/g, ' ').trim();
}

function stripCompactionBoilerplate(raw) {
  return String(raw || '')
    .replace(/^#\s*Resuming from a compaction[\s\S]*?(?=\n(?:#|\*\*|1\.|##))/i, '')
    .replace(/^RESUMING MY OWN TASK IN PROGRESS\.[^\n]*\n*/i, '')
    .trim();
}

function cleanSnippet(raw, maxLen = 280) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? s.slice(0, maxLen - 3) + '...' : s;
}

function makeQueryExcerpt(fullText, queryLower, maxLen = 280) {
  const s = String(fullText || '').replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  const idx = s.toLowerCase().indexOf(queryLower);
  if (idx === -1) return s.slice(0, maxLen - 3) + '...';
  const start = Math.max(0, idx - Math.floor(maxLen / 3));
  const slice = s.slice(start, start + maxLen);
  return (start > 0 ? '...' : '') + slice + (start + maxLen < s.length ? '...' : '');
}

export function resolveTranscriptPath(conversationId, appDataDir) {
  const id = String(conversationId || '').replace(/^conversation:\/\//i, '').trim();
  if (!UUID_RE.test(id)) {
    throw new Error(`conversationId inválido (esperado UUID): "${conversationId}"`);
  }
  const base = appDataDir || path.join(os.homedir(), '.gemini', 'antigravity');
  const compactPath = path.join(base, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  if (fs.existsSync(compactPath)) return { id, filePath: compactPath };
  const fullPath = path.join(base, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
  if (fs.existsSync(fullPath)) return { id, filePath: fullPath };
  throw new Error(`Transcript não encontrado para a sessão ${id}.`);
}

export async function readSessionClean(args = {}) {
  const { id, filePath } = resolveTranscriptPath(args.conversationId, args.appDataDir);
  const mode = String(args.mode || 'summary').toLowerCase();
  const limit = Math.max(1, Math.min(60, Number(args.limit) || 20));
  const query = String(args.query || '').trim().toLowerCase();
  if (mode === 'search' && !query) {
    throw new Error('Informe `query` quando `mode` for `"search"`.');
  }

  const models = new Set();
  const filesEdited = new Set();
  const userPrompts = [];
  const checkpoints = [];
  const qaPairs = [];
  const events = [];
  const searchHits = [];

  let totalSteps = 0;
  let currentUser = null;
  let lastReply = '';

  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line) continue;
    totalSteps++;
    // Skip heavy GENERIC/SYSTEM_MESSAGE lines before JSON.parse unless needed
    if (line.includes('"type":"GENERIC"') || line.includes('"type":"SYSTEM_MESSAGE"')) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }

    if (o.type === 'USER_INPUT') {
      if (currentUser) {
        qaPairs.push({ step: currentUser.step, user: currentUser.text, reply: lastReply || '(sem resposta final)' });
      }
      const fullTxt = extractUserText(o.content);
      const txt = cleanSnippet(fullTxt, 240);
      if (fullTxt) {
        currentUser = { step: o.step_index, text: txt, at: o.created_at };
        userPrompts.push({ step: o.step_index, text: txt });
        events.push({ step: o.step_index, kind: 'user', text: txt });
        if (mode === 'search' && fullTxt.toLowerCase().includes(query)) {
          searchHits.push({ step: o.step_index, kind: 'user', text: makeQueryExcerpt(fullTxt, query, 280) });
        }
        lastReply = '';
      }
    } else if (o.type === 'CHECKPOINT') {
      const stripped = stripCompactionBoilerplate(o.content || o.summary || '');
      const txt = cleanSnippet(stripped, 420);
      if (stripped) {
        checkpoints.push({ step: o.step_index, summary: txt });
        if (mode === 'search' && stripped.toLowerCase().includes(query)) {
          searchHits.push({ step: o.step_index, kind: 'checkpoint', text: makeQueryExcerpt(stripped, query, 280) });
        }
      }
    } else if (o.type === 'PLANNER_RESPONSE') {
      if (o.model) models.add(o.model);
      const calls = Array.isArray(o.tool_calls) ? o.tool_calls : [];
      for (const tc of calls) {
        const name = String(tc.name || '');
        if (name === 'edit_file' || name === 'write_file') {
          const p = String(tc.args?.Path || '').replace(/^"|"$/g, '');
          if (p) filesEdited.add(p);
        }
        if (mode === 'search') {
          const serializedCall = `${name} ${JSON.stringify(tc.args || {})}`;
          if (serializedCall.toLowerCase().includes(query)) {
            searchHits.push({ step: o.step_index, kind: 'tool_call', text: makeQueryExcerpt(serializedCall, query, 260) });
          }
        }
      }
      const fullReply = String(o.response || o.content || o.text || '').trim();
      const replyText = cleanSnippet(fullReply, 320);
      if (fullReply && calls.length === 0) {
        lastReply = replyText;
        events.push({ step: o.step_index, kind: 'assistant', text: replyText });
        if (mode === 'search' && fullReply.toLowerCase().includes(query)) {
          searchHits.push({ step: o.step_index, kind: 'assistant', text: makeQueryExcerpt(fullReply, query, 280) });
        }
      } else if (calls.length > 0) {
        const names = calls.map((c) => c.name).filter((n) => n !== 'update_focus' && n !== 'update_steps');
        if (names.length) {
          events.push({ step: o.step_index, kind: 'tools', text: names.slice(0, 6).join(', ') });
        }
      }
    }
  }

  if (currentUser) {
    qaPairs.push({ step: currentUser.step, user: currentUser.text, reply: lastReply || '(em andamento/sem texto)' });
  }

  const meta = {
    conversationId: id,
    transcriptKB: Math.round(fs.statSync(filePath).size / 1024),
    totalSteps,
    models: [...models],
    userTurns: userPrompts.length,
    checkpointsCount: checkpoints.length,
  };

  if (mode === 'qa') {
    return { ...meta, mode: 'qa', exchanges: qaPairs.slice(-limit) };
  }
  if (mode === 'recent') {
    return { ...meta, mode: 'recent', recentEvents: events.slice(-limit), filesEdited: [...filesEdited].slice(-25) };
  }
  if (mode === 'search') {
    return {
      ...meta,
      mode: 'search',
      query,
      hits: searchHits.slice(-limit),
      matchedFilesEdited: [...filesEdited].filter((f) => f.toLowerCase().includes(query)),
    };
  }

  return {
    ...meta,
    mode: 'summary',
    firstPrompts: userPrompts.slice(0, 3),
    latestPrompts: userPrompts.slice(-Math.min(limit, 8)),
    latestCheckpoint: checkpoints.length ? checkpoints[checkpoints.length - 1] : null,
    filesEdited: [...filesEdited].slice(-30),
    latestExchanges: qaPairs.slice(-4),
  };
}
