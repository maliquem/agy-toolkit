---
name: auditoria
description: Audita o repositório atual com ponytail-audit em subagentes de contexto limpo (TypeName research, política de 2 marchas via model-router: Neon High em repos gerais e Neon XHigh em sistemas críticos/pré-release máximo), registra cada achado em docs/AUDITORIA.md e executa/delega as correções. Lê o registro antes para não repetir o que já foi feito. Só roda quando a usuária pedir auditoria (/auditoria).
---

# Auditoria do Repositório

Modos opcionais no pedido: `novo` (só arquivos alterados desde a última base + o que ficou sem ler), `ver` (só relatório, sem corrigir). Opcionalmente informe uma pasta ou área específica; vazio = repositório inteiro.

## 1. Preparar (sessão principal)

- Raiz do repositório e commit atual: `git rev-parse --show-toplevel`, `git rev-parse --short HEAD`.
- Registro: `docs/AUDITORIA.md` (sem pasta `docs`, `AUDITORIA.md` na raiz). Se existir, ler inteiro. Se não, criar com o modelo da seção 5.
- Área: o argumento, ou o repositório inteiro. Ficam sempre de fora: `build*`, `target`, `_deps`, `vendor`, `third_party`, lockfiles, código gerado (saída do recompilador), dados de jogo, fotos.
- Dividir: até ~150 arquivos de código, um auditor. Mais que isso, um por área grande (pastas de topo ou módulos), no máximo 4 ao mesmo tempo. O que ficou "não lido" na rodada anterior entra primeiro.
- Pré-check determinístico (`agy-toolkit_tools/review_diff` + `agy-toolkit_code` / `agy-code`): no modo `novo`, rodar `agy-toolkit_tools/review_diff` (hazards + callers + arquivos sem teste) e `agy-toolkit_code` (`agy-code`: `diff_callers`, `quality_delta`, `affected`, `doc_drift`, `ffi_bridge`) e incluir a saída bruta no brief da área.
- Linguagens na área: `.rs` → `rust.md`; `.c`/`.h` → `c.md`; `.cpp`/`.hpp`/`.cc`/`.cxx` → `cpp.md`; `.js`/`.mjs`/`.cjs`/`.ts`/`.tsx` → `js-ts.md`; `.py` → `python.md`; `.ps1`/`.psm1` → `powershell.md`.

## 2. Auditores (subagentes)

Política de **2 marchas** para seleção de modelo dos auditores (aplicada automaticamente pelo `model-router`):
- **1ª marcha — `Gemini Neon (High)` (`Neon High`, Tier 3):** auditorias gerais de repositório/módulo (Node/JS/TS, Python, CLI/MCP, UI, persistência comum, pipelines L10N) e subagentes de varredura não críticos.
- **2ª marcha — `Gemini Neon (XHigh)` (`Neon XHigh`, Tier 4):** auditorias críticas (recomp PS1/PS2, GPU/Vulkan/shaders, código C++/Rust concorrente/`unsafe`/memória, DSP de áudio em tempo real, segurança/criptografia ou auditoria pré-release máxima explícita). Em auditoria pré-release máxima explícita sobre um repositório geral, incluir a tag `[audit-max]` (ou `"auditoria pré-release máxima"`) no cabeçalho do brief abaixo para o `model-router` manter a 2ª marcha sem rebaixar para `Neon High`.

Para cada área, invoque `invoke_subagent` em paralelo (`TypeName: "research"`, `Model: "Gemini Neon (High)"` na 1ª marcha ou `"Gemini Neon (XHigh)"` na 2ª marcha, `Role: "Repo Auditor <area>"`). Não escrever mensagem a cada um que termina; seguir quando todos terminarem. Brief de cada um, sem resumo nem opinião da sessão:

```text
Auditoria de repositório (ponytail-audit).
Repositório <raiz>, commit <hash>. Área: <pastas>. Fora: <exclusões>.
Pré-check determinístico (`review_diff` / `ripwire`, se disponível): <saída bruta ou "não aplicável">
1. Leia antes ~/.gemini/config/plugins/agy-toolkit/skills/analise/references/guias/AVISOS.md e os guias das linguagens da área (<lista em .../references/guias/>). Se ~/.claude/pacotes/guias-revisao/ existir na máquina, leia-o também como complemento.
2. Siga o checklist nativo ~/.gemini/config/plugins/agy-toolkit/skills/auditoria/references/ponytail-audit.md sobre a área.
3. Pontos já registrados em <caminho do registro>: não repita os que estão `aberto`, `ok`, `falso` ou `adiado`.
4. Confira se estas correções continuam no código: <linhas `ok` da área: id|arquivo::função|como>. A que sumiu ou voltou a falhar é regressão: relate com o id antigo e o caso concreto.
(Modo `novo`: a área é a lista de arquivos que mudaram; leia quem os chama quando precisar.)
Regras: só leitura (não altere arquivos, nem o git, nem rode build). Não abra subagentes.
Comentário `shortcut:` ou `ponytail:` só dispensa um ponto se o limite declarado for real e não estiver ultrapassado.
Local de cada ponto como `arquivo::função` (não só linha). Liste também o que deixou de julgar, com o motivo.
Grave o relatório completo em <Artifact Directory Path>/scratch/auditoria-<area>.md e devolva no máximo 15 linhas: contagem por grupo (Must/Should/Nice), correções conferidas, regressões e "Not checked".
```

## 3. Consolidar (sessão principal)

- Juntar os relatórios, tirar repetidos entre auditores e os que já estão no registro.
- Numerar a partir do maior id do registro (`A1`, `A2`...). Acrescentar a rodada e uma linha `aberto` por achado (formato da seção 5). Itens "não julgados" entram como `aberto` só se tiverem um caso concreto; os outros vão para o "não lido" da rodada. Regressão vira id novo, grupo `M`, achado `regressão de A<n>: <caso>`; a linha antiga fica como está.
- Commitar só o registro (`git add <registro>` e commit `auditoria R<n>`), sem push (este commit só de registro não dispara `/analise`).
- Sem achados: registrar a rodada com `nada`, commitar, avisar em uma linha e parar.
- Avisar a usuária numa mensagem curta: quantos achados por grupo, regressões, o que ficou sem ler.

## 4. Correção (não no modo `ver`)

Corrigir (na sessão principal ou delegando em branch isolado com `Workspace: "share"`, `Model: "pro"` ou `"inherit"`):
- Para cada id `aberto`: conferir no código; corrigir todos os que se confirmam (também os `Nice` seguros dentro do escopo); teste pequeno para lógica arriscada nova ou bug lógico corrigido.
- Build e testes após a última edição via `agy-toolkit_lab/build_and_test` (usa `fila-build.ps1` se instalado ou executa direto com log resumido).
- No registro, trocar o estado de cada linha da `R<n>` para `ok <commit>`, `falso` ou `adiado`, e a última coluna para como corrigiu ou o motivo, em até 6 palavras. Nada fica `aberto`. Commitar o registro junto com as correções.
- Depois do commit de correções, rodar `/analise` sobre esse commit/branch (uma rodada, conforme regras de `/analise`).

## 5. Formato do registro

Só fatos, sem frases. Uma linha por achado; a correção diz o como, não o porquê.

```text
# Auditoria
id|grupo (M Must, S Should, N Nice)|arquivo::função|achado|estado (aberto, ok <commit>, falso, adiado)|como corrigiu ou motivo

## R1 2026-11-27 base 1a2b3c4 área: tudo | não lido: src/net
A1|M|src/cfg.rs::load|arquivo vazio derruba o jogo|ok 9f8e7d6|retorna o padrão
A2|S|src/gpu.c::flush|lista só cresce|falso|limpa em reset()
A3|N|src/ui.rs::draw|recalcula layout a cada quadro|adiado|precisa medir

## R2 2026-12-01 base 5d6e7f8 novo: 12 arquivos | conferidos: 1 ok, 0 regressões
A4|S|src/pad.rs::poll|controle novo sem teste de desconexão|aberto|
```
