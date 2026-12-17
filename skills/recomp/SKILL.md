---
name: recomp
description: Guidelines and workflow for static recompilation projects (PS1, PS2, and other consoles), including hidden-window testing, recomp architecture guides, dual player manuals (EN/PT), and clean legal release packaging. Activate whenever working on a console recompilation project (e.g., PS1, PS2, psxrecomp, ps2recomp, Breath of Fire IV, or new recomp targets).
---

# Projetos de Recompilação Estática (PS1, PS2 e outros)

Use estas diretrizes sempre que estiver trabalhando em um projeto de recompilação estática de jogos ou no respectivo framework (`psxrecomp`, `ps2recomp`, etc.).

## 1. Testes de Jogo com Janela Oculta (`--hidden-window`)

- Todo teste que abre o executável do jogo (imagem dourada, medição de velocidade, captura de fotos, roteiros TCP, testes automatizados) deve rodar **sempre com a janela escondida**, para não aparecer na tela da usuária nem roubar o foco.
- Se o executável suportar `--hidden-window` (renderiza e apresenta normalmente, apenas sem exibir a janela), passe `--hidden-window`.
- Para ferramentas ou scripts que não expõem essa flag diretamente, invoque através do wrapper, se ele existir (não vem com o toolkit; sem ele, avise a usuária antes de abrir a janela):
  ```powershell
  python -I ~/.claude/scripts/jogo-oculto.py <ferramenta.py> [args]
  ```
  (Ele injeta `--hidden-window` em todo executável aberto com `--no-launcher`.)
- **Exceção:** só abra a janela visível quando o teste exigir validar comportamento real de janela (tela cheia exclusiva, Borderless, redimensionamento do SO), e **sempre avise a usuária antes de abrir**.

## 2. Guia de Engenharia do Recomp (PS1 / PS2)

- **Antes de iniciar um projeto novo de recomp (ou uma frente nova de arquitetura como EE/VU/GS no PS2 ou GTE/PGXP no PS1):**
  - Se o projeto já tiver seu guia próprio em `docs/` (ex.: `docs/GUIA_RECOMP_PS2.md` ou `docs/GUIA_RECOMP_*.md`), leia-o primeiro e siga as fases em ordem.
  - Use como referência base de estrutura e lições aprendidas o guia consolidado de PS1 em `K:\src\BreathOfFire4Recomp\docs\GUIA_RECOMP_PS1.md`.
- **Atualização contínua no mesmo dia:** sempre que implementarmos um recurso novo no jogo ou no framework de recomp, descobrirmos uma correção que ensina algo sobre o hardware/compilador, uma armadilha (*pitfall*) de CPU/GPU/overlays ou uma otimização tentada (mesmo que descartada), atualize o guia de recomp correspondente **no mesmo dia** e faça commit no repositório.

## 3. Manuais do Jogador (Inglês e Português)

- Todo projeto de recomp mantém **dois manuais do jogador**, em **inglês e português**, documentando melhorias de QoL, melhorias gráficas e recursos novos:
  1. **Manual com imagens:** exibido dentro do launcher (botão *Manual*).
  2. **Manual sem imagens:** exibido na página pública do jogo.
- **Regra de sincronia:** sempre que qualquer comportamento, opção, atalho ou melhoria visível ao jogador mudar, atualize os manuais **no mesmo commit** da alteração.
- **Modelo de referência:** `K:\src\BreathOfFire4Recomp\docs\GUIA_RECOMP_PS1.md`.

## 4. Pacote Público e Distribuição Legal (Zero Assets/Código do Jogo)

- **Nenhum código ou asset proprietário do jogo entra no pacote público de release:**
  - O instalador/setup compila localmente no PC do jogador a partir do disco/ISO original dele.
  - As áreas dinâmicas, módulos ou overlays (ex.: overlays de PS1 ou módulos/IRX/ELF secundários de PS2) são extraídos do disco do jogador.
  - A compilação em segundo plano fica desacoplada fora do núcleo do jogo.
  - O botão **Update** do launcher baixa apenas ferramentas/executáveis do projeto e **nunca toca nos saves** do jogador.
- **Modelo de referência:** `K:\src\BreathOfFire4Recomp\docs\PLANO_RELEASE_SETUP.md` (e seção 13 do guia de recomp).

## 5. QA Determinístico de Vídeo e Áudio (`--qa-dump` + MCP `vision`)

- **Contrato `--qa-dump` (`include/rqa_dump.h`):** instrumente o executável do jogo/recomp para aceitar `--qa-dump <dir>` (com `--state`, `--qa-warmup`, `--qa-frames`, `--qa-audio-ms`, `--qa-headless`) e gravar `manifest.json` + buffers `.rqabuf` intermediários da GPU (`scene_raw`, `depth`, `fog_trans`, `ao_raw`, `scene_postfx`, `ui_plane`, `final`, `native_1x`) + `.wav` IEEE Float32 pré-clamp.
- **Auditoria via MCP `vision` (`agy-vision`):** use como complemento determinístico às tools leves de PNG (`img_inspect`/`img_contact_sheet`):
  - `av_check_dump`: auditoria *stateless* de um único `manifest.json` (regras de vídeo por tiles `64x64` + regras DSP de áudio).
  - `av_run_scene` / `av_run_batch` / `av_suite_status`: registra e consulta execuções no ledger persistente `qa_ledger.redb`.
  - `av_promote_golden` / `av_diff_golden`: promove e compara o buffer `final` contra a referência golden.
  - `av_build_gallery`: gera `gallery.html` e pranchas diagnósticas 2×2 (`diag_<RULE_ID>.png`, `diag_GOLDEN_DIFF_<scene>.png`).
- **QA de localização e UI (`av_plan_l10n`, `av_check_l10n`, `av_ocr_status`):** suporte direto a `.png` além de `.rqabuf` (com PaddleOCR ONNX dinâmico e regras `L10N_*`), integrado à ponte `insert_qa_vision` do `gametrans` para conferência de tradução/UI antes do empacotamento.
- **Gate anti-atalho (`qa_ledger.redb`):** `av_suite_status` e `av_build_gallery` recalculam o BLAKE3 do binário no disco e invalidam registros antigos para `Stale` se o executável mudou; `waive-scene` só é aceito em `Failed` (proibido em `Stale`/`Pending`), e `av_build_gallery` bloqueia a saída enquanto houver cena obrigatória `Pending`, `Stale` ou `Failed` sem waiver.
