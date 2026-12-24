// PreToolUse (Bash | PowerShell): keeps heavy builds and tests in the queue shared with Antigravity.
// It blocks and suggests instead of rewriting (updatedInput): permission rules would not see the original
// command, and auto mode can deny a call that a hook changed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectHeavyBuildCommand } from '../../modules/recomp-lab/lib/queue.mjs';
import { resolveLanguage } from '../../modules/shared/settings.mjs';

const FILA_EXEC = path.resolve(import.meta.dirname, '../../modules/recomp-lab/bin/fila-exec.mjs').replace(/\\/g, '/');

export function processPreToolUse(payload = {}) {
  if (!['Bash', 'PowerShell'].includes(payload.tool_name)) return null;
  const hit = detectHeavyBuildCommand(String(payload.tool_input?.command || ''));
  if (!hit) return null;

  const name = path.basename(String(payload.cwd || '')).replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 48) || 'build';
  const gpuFlag = hit.gpu ? ' --gpu' : '';
  const soloFlag = hit.tipo === 'Medição' ? ' --sozinho' : '';
  const prefix = `node "${FILA_EXEC}" --nome ${name} --tipo ${hit.tipo} --peso ${hit.peso}${gpuFlag}${soloFlag} --`;
  const reason = resolveLanguage() === 'en'
    ? `[agy-toolkit] "${hit.tool}" must go through the build queue (runs concurrently while CPU/GPU/RAM <= 90%; exclusive only for perf measurements). Run it again with this prefix right before the heavy command only, leaving the rest as is: ${prefix} <command>. Use timeout 600000 or run in the background: it may wait if load > 90% or perf is running. If the queue makes no sense here, put [no-queue] in a comment.`
    : `[agy-toolkit] "${hit.tool}" precisa passar pela fila de build (roda em paralelo enquanto CPU/GPU/RAM <= 90%; exclusivo só em medições de performance). Rode de novo com este prefixo só antes do comando pesado, deixando o resto igual: ${prefix} <comando>. Use timeout 600000 ou segundo plano: pode esperar se uso > 90% ou houver medição. Se a fila não fizer sentido aqui, ponha [sem-fila] num comentário.`;

  return {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  try {
    const out = processPreToolUse(JSON.parse(fs.readFileSync(0, 'utf8')));
    if (out) process.stdout.write(JSON.stringify(out));
  } catch (err) {
    // Fail open: a hook error must not block the command.
    process.stderr.write(`[agy-toolkit] queue-build: ${err?.message || err}\n`);
  }
}
