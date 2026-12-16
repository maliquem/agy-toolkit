import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decodeFilaCmdB64,
  isLongBlockingCommand,
  loadConfig,
  readLatestContextMetrics,
} from '../lib/cache_guard.mjs';
import { logActivity } from '../../shared/activity.mjs';

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

export function processPreToolUse(payload = {}, options = {}) {
  const allow = { decision: 'allow' };
  const config = options.config || loadConfig();
  if (!config.enabled) return allow;

  const cmd = String(payload?.toolCall?.args?.CommandLine || '');
  if (!isLongBlockingCommand(cmd)) return allow;

  const metrics = readLatestContextMetrics(payload.transcriptPath);
  if (metrics.totalTokens < config.longCmdMinTokens) return allow;

  const kTok = Math.round(metrics.totalTokens / 1000);
  const displayCmd = decodeFilaCmdB64(cmd) || cmd;
  logActivity({
    module: 'cache-guard',
    action: 'long_cmd_warn',
    status: 'warn',
    title: `Comando longo em ~${kTok}K`,
    detail: displayCmd.slice(0, 140),
  });
  return {
    decision: 'allow',
    reason: `[cache-guard] Comando longo em sessão pesada (~${kTok}K tokens totais): se levar >5 min, o KV cache expira; prefira delegar esperas longas a subagente flash (Hydrogen Medium).`,
  };
}

function main() {
  try {
    const raw = readStdinSync();
    const payload = raw && raw.trim() ? JSON.parse(raw) : {};
    process.stdout.write(JSON.stringify(processPreToolUse(payload)));
  } catch {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  main();
}
