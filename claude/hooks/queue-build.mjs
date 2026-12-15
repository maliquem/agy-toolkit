// PreToolUse (Bash | PowerShell): sends heavy builds and tests through the queue shared with Antigravity.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectHeavyBuildCommand } from '../../modules/recomp-lab/lib/queue.mjs';

const FILA_EXEC = path.resolve(import.meta.dirname, '../../modules/recomp-lab/bin/fila-exec.mjs').replace(/\\/g, '/');
const MAX_TIMEOUT_MS = 600_000;

// MSYS2_ARG_CONV_EXCL keeps Git Bash from rewriting "/c/..." and "/flag" inside --cmd.
const SHELLS = {
  Bash: { id: 'bash', prefix: "MSYS2_ARG_CONV_EXCL='*' ", quote: (s) => `'${s.replaceAll("'", `'\\''`)}'` },
  PowerShell: { id: 'pwsh', prefix: '', quote: (s) => `'${s.replaceAll("'", "''")}'` },
};

export function processPreToolUse(payload = {}) {
  const shell = SHELLS[payload.tool_name];
  const input = payload.tool_input || {};
  const cmd = String(input.command || '');
  const hit = shell && detectHeavyBuildCommand(cmd);
  if (!hit) return null;

  const name = path.basename(String(payload.cwd || '')).replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 48) || 'build';
  // The command stays readable (no base64) so the permission prompt shows what will run.
  const command =
    `${shell.prefix}node "${FILA_EXEC}" --nome ${shell.quote(name)} --tipo ${shell.quote(hit.tipo)} --peso ${hit.peso}` +
    ` --shell ${shell.id} --cmd ${shell.quote(cmd)}`;

  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      // No permissionDecision: the normal permission flow still decides.
      // Waiting for a slot counts against the foreground timeout, so ask for the maximum.
      updatedInput: { ...input, command, ...(input.run_in_background ? {} : { timeout: MAX_TIMEOUT_MS }) },
      additionalContext: `[agy-toolkit] "${hit.tool}" foi para a fila de build (${hit.peso}/4 pontos); um cd dentro dele não vale para o próximo comando. Para pular a fila, pôr [sem-fila] num comentário do comando.`,
    },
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
