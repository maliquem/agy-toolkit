---
name: analise
description: Revisão obrigatória pós-sessão (worktree/rodada antes de avaliar, commitar ou fazer merge), pós-commit e pré-merge — um subagente de contexto limpo (TypeName research, roteamento assimétrico cross-model via model-router: piso Hydrogen High em micro-edições, Neon High padrão, Neon XHigh em domínios críticos ou pai Neon XHigh) roda ponytail-review + Barra de Qualidade e Otimização (Anti-MVP) sobre o diff materializado com os guias de linguagem do agy-toolkit, pré-check ripwire, três partes e itens não julgados, e a própria sessão mestre confere e corrige todos os pontos confirmados (1 sessão mestre por tarefa). Usar ao fim de cada sessão executora antes da avaliação/merge, após cada commit de implementação/feature/fix, antes de merge, ou quando a usuária pedir /analise.
---

# Analise (Revisão de Contexto Limpo Pós-Sessão, Pós-Commit e Pré-Merge)

Aceita opcionalmente `<base>` (commit/ref base) como argumento.
- **Pós-sessão / Worktree (obrigatório ao terminar sessão filha, worktree ou rodada do Carbon Loop, antes de avaliar, commitar ou fazer merge):** quando `git status --porcelain` não estiver vazio (mudanças ainda não commitadas na worktree), revisa `git diff HEAD` + conteúdo dos arquivos novos relevantes não rastreados (`git ls-files --others --exclude-standard`), corrige diretamente na worktree (1 única rodada anti-loop) e re-roda build/testes **antes** da avaliação final / aprovação / commit / merge.
- **Pós-commit (padrão após cada commit):** árvore limpa e sem argumento → revisa `HEAD~1..HEAD` (em commit inicial sem pai: `git show HEAD`).
- **Pré-merge (branch inteiro):** com `<base>` informado → `<base>..HEAD`; se chamado para revisar um branch inteiro sem `<base>` → `git merge-base HEAD master` (ou `main`) `..HEAD`.
- **Anti-loop:** não rodar `/analise` sobre o commit ou rodada de correção gerado pela própria `/analise` (só repetir se a correção mudou o desenho/arquitetura) nem em commit puramente de registro (ex.: `auditoria R<n>`).

## 1. Preparar (sessão principal)

- **Detectar modo (Pós-sessão/Worktree vs Commitado):**
  - **Modo Pós-sessão / Worktree (`git status --porcelain` não vazio):** materializar `git diff HEAD` (excluindo ruído abaixo) + conteúdo dos arquivos novos relevantes não rastreados (`git ls-files --others --exclude-standard`, excluindo lockfiles/build/artefatos não relacionados) em `<Artifact Directory Path>/scratch/analise-diff.patch` (ou usar o patch já gerado pelo orquestrador), junto do `git diff --stat HEAD` e lista dos arquivos novos.
  - **Modo Pós-commit / Pré-merge (árvore limpa):** definir `<base>..HEAD` conforme acima e gravar o diff limpo em `<Artifact Directory Path>/scratch/analise-diff.patch` junto do `git diff --stat <base>..HEAD`. Se o diff estiver vazio → avisar em 1 linha e parar.
- **Exclusões de ruído no diff:** `:(exclude)*lock*`, `:(exclude)build*`, `:(exclude)target`, `:(exclude)_deps`, `:(exclude)vendor`, `:(exclude)third_party`, código gerado e binários.
- **Pré-check determinístico (`agy-toolkit_tools/review_diff` + `agy-toolkit_code` / `agy-code`):** rodar `agy-toolkit_tools/review_diff` sobre o repositório (escaneia hazards no diff, símbolos exportados alterados, callers externos afetados e arquivos sem teste em <20 ms) e `agy-toolkit_code` (`agy-code`: `diff_callers`, `quality_delta`, `affected`, `doc_drift`, `ffi_bridge`); anexar a saída **bruta** (sem interpretações nem desculpas da sessão).
- **Pedido original da usuária:** copiar literal, sem resumir.
- **Linguagens e Superfície Visual/L10N no diff** (`git diff --name-only` + arquivos novos relevantes no modo worktree):
  - `.rs` → `rust.md`; `.c`/`.h` → `c.md`; `.cpp`/`.hpp`/`.cc`/`.cxx` → `cpp.md`; `.js`/`.mjs`/`.cjs`/`.ts`/`.tsx` → `js-ts.md`; `.py` → `python.md`; `.ps1`/`.psm1` → `powershell.md`.
  - Se o diff tocar UI/HTML/CSS/Direct2D/GPUI/HUD, renderização/shaders/GPU/FMV de recomp ou localização/VWF/fontes/scripts/texturas (`.SF2`/`.TSF`): marcar `VISUAL_L10N_TOUCHED=sim` (`UI_TOUCHED=sim` legado; exige evidência concreta de auditoria `agy-vision` + verificação multimodal pelo subagente `Visual QA Inspector`).

## 1.5. Pipeline Especulativo em Paralelo (`Build || QA Visual || /analise`)

Para evitar esperar build/testes, QA visual e revisão em série (e evitar expirar o KV cache de ~5 min em sessões >120K), use o pipeline especulativo sobreposto logo após concluir as edições:
1. **Portão determinístico 0-token (<50 ms):** rode `agy-toolkit_tools/review_diff` + `agy-toolkit_code` (`edit_check` / `diff_callers`) antes de abrir qualquer subagente — se acusar erro óbvio de sintaxe, caller quebrado ou hazard trivial, corrija antes de disparar o paralelo.
2. **Disparo paralelo no mesmo turno:** lance simultaneamente:
   - `agy-toolkit_lab/build_and_test` com **`async: true`** (retorna `jobId` em <100 ms sem bloquear o turno; em loops internos de iteração rápida, pode usar **`incremental: true`** para rodar apenas os testes afetados via `agy-code affected`);
   - **QA visual** (`av_verify_visual` / `av_run_batch` com delta skip `final_buffer_blake3`, quando `VISUAL_L10N_TOUCHED=sim`);
   - **Subagente `/analise`** (contexto limpo, roteamento assimétrico da Seção 2).
3. **Passada única unificada de correção + portão final síncrono:** recolha o resultado do `queue_status(jobId)` + QA visual + achados de `/analise`, corrija **tudo em uma única passada anti-loop** e finalize **OBRIGATORIAMENTE** com um `build_and_test` **completo e síncrono** (`incremental: false`, `async: false`) estritamente após a última edição.

## 2. Revisor (subagente de contexto limpo — roteamento assimétrico cross-model)

Toda sessão mestre que alterar arquivos abre **este único subagente** `research` de contexto limpo antes de encerrar, chamando `invoke_subagent` com `TypeName: "research"`, `Role: "Clean Code Reviewer"` e política **assimétrica cross-model** aplicada pelo `model-router` (nunca `inherit` cego em código):
- **Tier 0 / micro-edições** (1 arquivo simples, docs, CSS puro) → piso **`Gemini Hydrogen (High)`** (`Hydrogen High`).
- **`Hydrogen High` multi-arquivo (Tier 1), qualquer `Helium XHigh` (Tier 2), `Neon High` (Tier 3) ou pai Carbon / Orchestrator (padrão)** → **`Gemini Neon (High)`** (`Neon High`, nunca herdando cota Carbon).
- **Pai `Neon XHigh` (Tier 4) ou domínio crítico** (recomp, shaders/Vulkan, concorrência/UB, segurança/cripto) → **`Gemini Neon (XHigh)`** (`Neon XHigh`).
- **Pai Claude ativo** (sem cota esgotada) em `/analise` de tradução literária pode herdar com segurança (`Model: "inherit"`); em código ou se a cota Claude estiver esgotada, roteia para `Gemini Neon (High)` / `Gemini Neon (XHigh)`.

A sessão mestre recebe os achados de volta, corrige todos os pontos confirmados em 1 passagem anti-loop e re-roda `build_and_test` na própria sessão mestre, evitando abrir 3 sessões separadas por tarefa.
O brief leva **só isto**, nunca o resumo nem as justificativas de quem implementou (quando o pedido/orquestrador vier em inglês, enviar o brief e responder integralmente em inglês com `APPROVED — 0 findings`, `"Spec Compliance"`, `"Code Quality"`, `"Craft, SOTA & Optimization Bar"`, `"Not Evaluated"` e status `fixed` / `false_positive` / `not_fixed`; em sessões interativas em português, manter `APROVADO — 0 pontos` e `corrigido` / `falso` / `não corrigido`):

```text
/analise — post-session / pre-merge / post-commit review (ponytail-review).
Repositório: <raiz> | Branch: <branch> | Diff: <HEAD+worktree | base..HEAD> | Superfície Visual/L10N (UI/render/L10N): <sim|não>
Diff salvo em: <Artifact Directory Path>/scratch/analise-diff.patch
Resumo de arquivos (--stat):
<saída de git diff --stat + arquivos novos se worktree>

Pré-check determinístico (`review_diff` + `ripwire` se disponível, saída bruta):
<saída bruta ou "não aplicável">

Pedido original dela:
<texto literal>

Instruções:
1. Leia antes ~/.gemini/config/plugins/agy-toolkit/skills/analise/references/guias/AVISOS.md e os guias das linguagens tocadas (<lista em .../references/guias/>). Se ~/.claude/pacotes/guias-revisao/ existir na máquina, leia-o também como complemento.
2. Siga o checklist nativo ~/.gemini/config/plugins/agy-toolkit/skills/analise/references/ponytail-review.md sobre o diff salvo e o código conectado (leia arquivos ao redor, callers e testes — não só as linhas +/- do diff).
3. Use o pré-check determinístico (`review_diff` / `ripwire`, se presente) como pista verificável no código real.
4. Regras: só leitura (não altere arquivos/git, não rode build, não abra subagentes nem chame /analise). Comentário `shortcut:` ou `ponytail:` NÃO dispensa atalhos de baixo rigor/qualidade (ex.: MVP ingênuo, blend linear com ghosting, polling lento) — só dispensa um ponto se houver restrição comprovada de hardware, API ou ambiente externo que torne a alternativa superior inviável e o limite declarado ainda não estiver ultrapassado. Todo achado exige `arquivo::função` (ou `arquivo:linha`), severidade (`Must`/`Should`/`Nice`) e caso concreto de falha — sem gosto pessoal nem preocupações vagas.
5. Saída:
   - Se 0 pontos nas três partes: responda apenas `APROVADO — 0 pontos` (ou `APPROVED — 0 findings` em inglês) + 1 linha com o que foi conferido.
   - Senão, três partes:
     a) "Fez o que ela pediu" / "Spec Compliance" (falta, parcial, a mais, errado; se Superfície Visual/L10N=sim, exigir evidência concreta de `agy-vision` + subagente `Visual QA Inspector`).
     b) "Qualidade" / "Code Quality" (ponytail-review por Must/Should/Nice).
     c) "Barra de Qualidade e Otimização" / "Craft, SOTA & Optimization Bar" (verificar explicitamente: a mudança pegou algum atalho ingênuo onde existe algoritmo/arquitetura/UX claramente superior e viável? Há gargalos óbvios em hot-path, alocações desnecessárias ou regressões de qualidade visual/sonora? Os piores casos — entradas extremas, movimento rápido, bordas — foram verificados? Pergunta-guia: "A usuária teria que pedir para refazer isso?" / "Would the user have to ask to redo this?").
   - No fim, "Não julgado" / "Not Evaluated": o que ficou de fora, 1 linha por item + motivo.
   - Se o relatório passar de ~80 linhas (diff grande ou >8 achados), grave o texto completo em <Artifact Directory Path>/scratch/analise-<branch>.md e devolva resumo compacto com todos os IDs, severidades e o caminho do arquivo.
```

## 3. Corrigir (esta sessão)

- Se o revisor retornar `APROVADO — 0 pontos` ou `APPROVED — 0 findings`: encerrar e reportar em 1 linha.
- Conferir cada ponto no código real. Corrigir **TODOS** os confirmados (não só os `Must` e sem perguntar qual); exceção apenas para refactor especulativo fora de escopo que arrisque regressão (registrar em `não corrigido` com motivo objetivo).
- `falta` e `parcial` da parte "Fez o que ela pediu" se implementam agora — nunca viram "fica para depois" (salvo corte já aprovado pela usuária ou bloqueio real já avisado).
- Atalhos ingênuos, gargalos de hot-path ou regressões confirmadas na **"Barra de Qualidade e Otimização"** ("a usuária teria que pedir para refazer isso?") são corrigidos nesta mesma passagem — comentários `shortcut:` / `ponytail:` não justificam baixo rigor sem limitação comprovada de hardware, API ou ambiente externo.
- Para cada bug lógico confirmado, adicionar teste pequeno de regressão quando o projeto tiver suíte.
- Decidir um a um os itens de "Não julgado": corrigir, verificar ou justificar por que fica.
- Rodar build e testes **após a última edição** via `agy-toolkit_lab/build_and_test` (usa `fila-build.ps1` se instalado ou executa direto com log resumido). No modo pós-sessão/worktree, deixar a worktree pronta e verificada **antes** da avaliação final / aprovação / merge (sem commitar se o orquestrador ou a usuária controlar os commits); no modo pós-commit, commitar as correções.
- **Uma rodada só:** não rodar `/analise` novamente sobre a correção gerada aqui; só repetir se a correção mudou o desenho/arquitetura da solução.

## 4. Relatório

Uma linha por ponto: `corrigido (<commit ou worktree>)`, `falso (<por quê>)` ou `não corrigido (<por quê>)` — em contrato inglês do Orquestrador: `fixed (<commit or worktree>)`, `false_positive (<reason>)` ou `not_fixed (<reason>)` — mais o que foi decidido nos itens de `"Não julgado"` / `"Not Evaluated"`.
