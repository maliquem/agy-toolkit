import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectHeavyBuildCommand } from '../lib/queue.mjs';
import { logActivity } from '../../shared/activity.mjs';
import { resolveLanguage } from '../../shared/settings.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_FILA_EXEC = path.resolve(__dirname, '..', 'bin', 'fila-exec.mjs');

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function sanitizeJobName(rawCwd, fallbackTool) {
  const base = rawCwd ? path.basename(String(rawCwd).trim()) : '';
  const clean = (base || fallbackTool || 'build').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return (clean || 'build').slice(0, 48);
}

export function processPreToolUse(payload = {}, options = {}) {
  const allow = { decision: 'allow' };
  if (String(payload?.toolCall?.name || '') !== 'run_command') return allow;

  const cmdLine = String(payload?.toolCall?.args?.CommandLine || '');
  const contextText = [
    payload?.lastUserInput,
    payload?.toolCall?.args?.explanation,
    payload?.toolCall?.args?.intent,
  ].filter(Boolean).join('\n');
  const hit = detectHeavyBuildCommand(cmdLine, contextText);
  if (!hit) return allow;

  const filaExecPath = options.filaExecPath || DEFAULT_FILA_EXEC;
  const nome = sanitizeJobName(payload?.cwd, hit.tool);
  const cmdB64 = Buffer.from(cmdLine, 'utf8').toString('base64');
  const gpuFlag = hit.gpu ? ' --gpu' : '';
  const soloFlag = hit.tipo === 'Medição' ? ' --sozinho' : '';
  const wrapped = `node "${filaExecPath}" --nome ${nome} --tipo ${hit.tipo} --peso ${hit.peso}${gpuFlag}${soloFlag} --cmd-b64 ${cmdB64}`;

  const isEn = resolveLanguage() === 'en';
  logActivity({
    module: 'lab',
    action: 'queue_wrap',
    status: 'ok',
    title: isEn ? `Queue · ${nome} (${hit.peso}pt)` : `Fila · ${nome} (${hit.peso}pt)`,
    detail: cmdLine.slice(0, 140),
  });

  return {
    decision: 'allow',
    reason: isEn
      ? `[recomp-lab] Heavy command (${hit.tool}) auto-enqueued (runs concurrently while CPU/GPU/RAM <= 90%; exclusive only for perf measurements).`
      : `[recomp-lab] Comando pesado (${hit.tool}) colocado automaticamente na fila (roda em paralelo enquanto CPU/GPU/RAM <= 90%; exclusivo só em medições de performance).`,
    overwrite: {
      CommandLine: wrapped,
    },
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
