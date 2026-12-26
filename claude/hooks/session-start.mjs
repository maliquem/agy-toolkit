// SessionStart: the agent goes to low priority, so everything it opens leaves the PC usable, and the rule enters the context.
import { lowerAgentHosts } from '../../modules/shared/priority.mjs';
import { resolveLanguage } from '../../modules/shared/settings.mjs';

const RULE = {
  pt: '[agy-toolkit] Prioridade baixa: a pessoa usa o PC enquanto as tarefas rodam. O que esta sessão abre já nasce em prioridade baixa (BelowNormal); não subir. Programa que não herda (Start-Process, serviço, tarefa agendada): abrir e pôr em BelowNormal. Só a medição de desempenho roda em prioridade normal, pela fila com `sozinho`. Computador lento mesmo assim: `scripts/pc-leve.ps1` do agy-toolkit. Jogos em teste e verificação visual: SEMPRE em janela escondida e no mudo (proibido abrir com som, salvo teste explícito de áudio autorizado por ela).',
  en: '[agy-toolkit] Low priority: the person uses the PC while jobs run. Whatever this session opens already starts at low priority (BelowNormal); do not raise it. A program that does not inherit it (Start-Process, service, scheduled task): open it and set BelowNormal. Only performance measurements run at normal priority, through the queue with `sozinho`. PC still slow: agy-toolkit `scripts/pc-leve.ps1`. Games opened for testing or visual verification: ALWAYS hidden window and muted (never open with sound unless explicitly authorized by the user to test audio).',
};

try {
  lowerAgentHosts();
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: RULE[resolveLanguage() === 'en' ? 'en' : 'pt'] },
  }));
} catch (err) {
  // Fail open: a hook error must not hold the session.
  process.stderr.write(`[agy-toolkit] session-start: ${err?.message || err}\n`);
}
