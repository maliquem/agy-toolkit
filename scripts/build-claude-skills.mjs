// Generates claude/skills/ from skills/ (Antigravity is the source). Usage: node scripts/build-claude-skills.mjs
// Every replacement must match: when a source skill changes, this fails instead of shipping Antigravity terms.
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const ATALHOS = [/`mostrar_atalhos` \(`agy-toolkit_windows`\)/g, '`mostrar_atalhos` (MCP `windows` do agy-toolkit)'];
const ASK = [/`ask_question`/g, '`AskUserQuestion`'];
const SUB_HAIKU = [/([Ss]ubagentes?) `(?:gemini-helium|gemini-4-hydrogen)`/g, '$1 `haiku`'];

export const SKILLS = {
  'agent-desktop': [
    ['# agy-desktop via `agy-toolkit_probe` (`agy-probe` v0.2.0 — primário)\n', '# agy-desktop via MCP `probe` (`agy-probe` v0.2.0 — primário)\n\nSe o MCP `probe` / `agy-probe` não estiver disponível: avisar a usuária e usar o computer use do Claude (`mcp__computer-use__*`), sem baixar nada.\n'],
    [/(?:MCP )?`agy-toolkit_probe`/g, 'MCP `probe` do agy-toolkit'],
    ['web pelo subagente `browser`', 'web pelo navegador embutido do Claude'],
  ],
  compactar: [
    ['O Antigravity não permite que o agente dispare `/compact` sozinho', 'O Claude não dispara `/compact` sozinho'],
    ['`Pronto — pode rodar /compact mantendo integralmente o bloco acima.`', '`/compact manter integralmente o bloco da última mensagem`'],
  ],
  desempenho: [
    ['um subagente (`flash_lite`)', 'um subagente (`haiku`)'],
    ['viram o checklist da sessão (`update_steps`)', 'viram a lista de tarefas da sessão'],
    ['`agy-toolkit_lab/perf_run` ou `build_and_test`', '`perf_run` ou `build_and_test` do MCP `lab`'],
    ['processo externo ao Antigravity', 'processo externo ao Claude e ao Antigravity'],
  ],
  documento: [['um subagente (`flash`)', 'um subagente (`haiku`)']],
  'inserir-iso': [
    SUB_HAIKU,
    [
      'para `gemini-helium-high` (`gemini-4-neon-high` em cenas-chave; **modelo mais avançado**, ex.: `gemini-4-carbon-high` no Gemini, em poesia/piadas/trocadilhos) reescrever',
      'para um subagente `sonnet` (`opus` em poesia/piadas/trocadilhos) reescrever',
    ],
    ['via `agy-toolkit_lab/build_and_test` se envolver compilação', 'via `build_and_test` do MCP `lab` se envolver compilação'],
    ATALHOS,
  ],
  ocr: [
    SUB_HAIKU,
    ASK,
    ['(./template_conferencia.html)', '(../../../skills/ocr/template_conferencia.html)'],
    ['**Entrega obrigatória com `agy-toolkit_windows`:**', '**Entrega obrigatória com atalho:**'],
    ATALHOS,
  ],
  'revisar-traducao': [
    ASK,
    ATALHOS,
    [/`invoke_subagent`/g, 'subagentes `Agent`'],
    [
      '(`TypeName: "research"`, `Workspace: "inherit"`, `Hydrogen High` para correlação de arquivos ou `Helium Medium` em triagem rápida 0-token)',
      '(`subagent_type: "Explore"`, `model: "sonnet"` para correlação ou `haiku` em triagem rápida 0-token)',
    ],
    [
      '- **`plan_queue` do Antigravity (recomendado para `2–3` jogos concorrentes):** ideal quando o escopo envolve **`~20–80` cenas `R2`/`R3`**, revisão de comédia/trocadilhos e diferenciação de voz em personagens-chave, rodando **1 chat Gemini dedicado por jogo** em paralelo.',
      '- **Sessões paralelas no Claude (recomendado para `2–3` jogos concorrentes):** ideal quando o escopo envolve **`~20–80` cenas `R2`/`R3`**, revisão de comédia/trocadilhos e diferenciação de voz em personagens-chave, rodando **1 sessão dedicada por jogo** em paralelo.',
    ],
    ['(`TypeName: "self"`, `Workspace: "share"`)', '(subagentes `Agent` no lugar dos modelos Gemini: `gemini-helium-high` / `gemini-4-neon-high` → `sonnet`, `gemini-4-carbon-high` → `opus`, `gemini-4-hydrogen-high` → `haiku`/`sonnet`)'],
    [/\(`TypeName: "research"`\)/g, '(`subagent_type: "Explore"`)'],
    ['(../ocr/template_conferencia.html)', '(../../../skills/ocr/template_conferencia.html)'],
  ],
  traducao: [
    ASK,
    ATALHOS,
    [/`search_web`/g, '`WebSearch`'],
    ['via `gemini_search_docs` em `pricing` ou `WebSearch`', 'via `WebSearch`'],
    ['**direto no Antigravity** (`invoke_subagent` / `run_workflow`)', '**direto no Claude** (subagentes `Agent`)'],
    [/\(ou subagente local `flash`\/`(?:helium|hydrogen)`\)/, '(ou subagente `haiku`)'],
    ['**Alternativo — Direto no Antigravity:**', '**Alternativo — Direto no Claude:**'],
    [
      'use subagentes nativos (`invoke_subagent`) ou `run_workflow` seguindo',
      'use subagentes (`Agent`) no lugar dos modelos Gemini (`gemini-helium-medium` → `haiku`, `gemini-helium-high` / `gemini-4-neon-high` → `sonnet`, `gemini-4-carbon-high` → `opus`), seguindo',
    ],
    ['(`skills/revisar-traducao/SKILL.md`)', '(`claude/skills/revisar-traducao/SKILL.md`)'],
    ['shards disjuntos em `TypeName: "self"`, `Workspace: "share"` gravando', 'shards disjuntos (`Agent`) gravando'],
    [/`TypeName: "research"`/g, '`subagent_type: "Explore"`'],
    ['em execução direta no Antigravity sem Batch API', 'em execução direta no Claude sem Batch API'],
    ['via `run_workflow` (ou lotes assíncronos', 'via subagentes `Agent` em paralelo (ou lotes assíncronos'],
    SUB_HAIKU,
    ['com subagente `flash` (incluindo', 'com subagente `haiku` (incluindo'],
    [/Pós-Colab \(`(?:gemini-helium|gemini-4-hydrogen)`\)/, 'Pós-Colab (subagente `haiku`)'],
    ['(../ocr/template_conferencia.html)', '(../../../skills/ocr/template_conferencia.html)'],
  ],
  watcher: [
    ['Chamar `invoke_subagent` com `TypeName: "research"`, `Model: "Gemini Helium (XHigh)"`, `Role: "Objective Task Watcher"`:', 'Chamar `Agent` com `subagent_type: "Explore"`, `model: "opus"` e `description: "Watcher objetivo"`:'],
    ['via `agy-toolkit_lab/build_and_test` se pesado', 'via `build_and_test` do MCP `lab` se pesado'],
  ],
};

const FORBIDDEN = /invoke_subagent|run_workflow|ask_question|search_web|gemini_search_docs|agy-toolkit_|update_steps|`flash|TypeName|manage_subagents|plan_queue|Workspace:/;

export function buildSkill(name) {
  let text = fs.readFileSync(path.join(ROOT, 'skills', name, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  for (const [from, to] of SKILLS[name]) {
    const next = text.replace(from, to);
    if (next === text) throw new Error(`${name}: replacement not found: ${from}`);
    text = next;
  }
  const left = text.match(FORBIDDEN);
  if (left) throw new Error(`${name}: Antigravity term left: ${left[0]}`);
  return text;
}

if (import.meta.main ?? process.argv[1]?.endsWith('build-claude-skills.mjs')) {
  for (const name of Object.keys(SKILLS)) {
    const dir = path.join(ROOT, 'claude', 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), buildSkill(name));
  }
}
