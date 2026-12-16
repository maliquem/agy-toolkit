import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getStatePath,
  loadConfig,
  readJsonSafe,
  readLatestContextMetrics,
  writeJsonSafe,
} from '../lib/cache_guard.mjs';
import { checkProjectInbox, isSubagentTranscript } from '../lib/inbox.mjs';
import { logActivity } from '../../shared/activity.mjs';

const COMPACT_RE = /^\/compact(?:\s|$)/i;

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

export function processPreInvocation(payload = {}, options = {}) {
  const config = options.config || loadConfig();
  if (!config.enabled) return {};

  // Only fire at start of a user turn to protect Prompt Cache stability
  if (Number.isInteger(payload.invocationNum) && payload.invocationNum > 0) return {};

  const lastUserInput = String(payload.lastUserInput || '').trim();
  if (COMPACT_RE.test(lastUserInput)) return {};

  const convId = String(payload.conversationId || 'default');
  const statePath = options.statePath || getStatePath(convId);
  const state = readJsonSafe(statePath) || {};
  let stateDirty = false;
  const notices = [];

  // 1. Automatic ai-memory inbox check for interactive sessions (never subagents)
  if (config.checkInbox && !isSubagentTranscript(payload.transcriptPath)) {
    const paths = [];
    if (Array.isArray(payload.workspacePaths)) paths.push(...payload.workspacePaths);
    if (payload.cwd) paths.push(payload.cwd);

    const inbox = checkProjectInbox(paths, options.dbPath);
    if (inbox.pendingMessages.length > 0) {
      const latestTs = inbox.pendingMessages[0].createdAt || 0;
      const fingerprint = `${inbox.projects.join(',')}|${inbox.pendingMessages.length}|${latestTs}`;
      if (state.lastInboxFingerprint !== fingerprint) {
        const topSubjects = inbox.pendingMessages
          .slice(0, 3)
          .map((m) => `"${m.subject}"`)
          .join('; ');
        const first = inbox.pendingMessages[0];
        notices.push(
          `[ai-memory inbox] Há ${inbox.pendingMessages.length} mensagem(ns) pendente(s) em ${first.workspace}/${first.project} (${topSubjects}). Use \`memory_message_pop\` para ler.`,
        );
        logActivity({
          module: 'inbox',
          action: 'inbox_alert',
          status: 'warn',
          title: `Inbox · ${first.workspace}/${first.project}`,
          detail: `${inbox.pendingMessages.length} pendente(s): ${topSubjects}`,
        });
        state.lastInboxFingerprint = fingerprint;
        stateDirty = true;
      }
    } else if (state.lastInboxFingerprint) {
      delete state.lastInboxFingerprint;
      stateDirty = true;
    }
  }

  // 2. 5-minute KV Cache cliff guard using total context (`input_tokens + cache_read_tokens`)
  const metrics = readLatestContextMetrics(payload.transcriptPath);
  if (metrics.totalTokens < config.cacheWarnTokens) {
    if (state.lastCacheWarnBucket !== undefined) {
      delete state.lastCacheWarnBucket;
      stateDirty = true;
    }
  } else {
    const bucket = Math.floor(
      (metrics.totalTokens - config.cacheWarnTokens) / Math.max(10_000, config.cacheWarnStepTokens),
    );
    const prevBucket = typeof state.lastCacheWarnBucket === 'number' ? state.lastCacheWarnBucket : -1;
    if (bucket > prevBucket) {
      const kTok = Math.round(metrics.totalTokens / 1000);
      notices.push(
        `[cache-guard] Contexto total ~${kTok}K tokens (KV cache expira após ~5 min ocioso). Antes de rodar builds lentos ou preparo-medicao.ps1, delegue a espera a um subagente \`flash\` (\`Hydrogen Medium\`) ou rode \`/compactar\` + \`/compact\`.`,
      );
      logActivity({
        module: 'cache-guard',
        action: 'context_warn',
        status: 'warn',
        title: `Alerta KV Cache · ~${kTok}K tokens`,
        detail: `Contexto acima de ${Math.round(config.cacheWarnTokens / 1000)}K (cache: ${Math.round(metrics.cacheReadTokens / 1000)}K + entrada: ${Math.round(metrics.inputTokens / 1000)}K)`,
      });
      state.lastCacheWarnBucket = bucket;
      stateDirty = true;
    }
  }

  if (stateDirty) {
    state.updatedAt = Date.now();
    writeJsonSafe(statePath, state);
  }

  if (notices.length === 0) return {};

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: notices.join('\n'),
        },
      },
    ],
    terminationBehavior: '',
  };
}

function main() {
  try {
    const raw = readStdinSync();
    const payload = raw && raw.trim() ? JSON.parse(raw) : {};
    process.stdout.write(JSON.stringify(processPreInvocation(payload)));
  } catch {
    process.stdout.write('{}');
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  main();
}
