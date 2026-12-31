---
name: inserir-iso
description: Reinserção automatizada e validada de traduções (textos + texturas) em imagens ISO/BIN+CUE (PS1/PS2 e outros consoles) com encaixe de texto por largura real em pixels, integridade binária/LBA/ECC, trilha dupla de texturas (1x nativo na ISO + 4x HD para Recomp/emulador), smoke test visual automático em janela escondida e geração de patch (.xdelta/.ppf). Usar quando a usuária pedir /inserir-iso, empacotar/reinserir tradução na ISO/CUE ou preparar pacote para emulador e recomp.
---

# Reinserção de Tradução e Texturas em ISO/CUE (Emulador + Recomp)

Pipeline automatizado para encaixar textos e texturas traduzidas de volta no jogo com o mínimo de conferência manual, garantindo integridade binária, encaixe visual e compatibilidade tanto com **emuladores** (DuckStation/PCSX2) quanto com **recompilação estática** (`psxrecomp`/`ps2recomp`).

## 0. Pré-checagem e Mapeamento Estrutural (antes de gravar qualquer byte)

1. **Nunca alterar a ISO/BIN+CUE original:** trabalhar sempre sobre uma cópia/saída dedicada, mantendo a imagem limpa intacta para diff e geração de patch.
2. **Perfil e regras nativas via `gametrans` (obrigatório em jogos orientais):** rodar `insert_init --preset <plataforma>` (cria `.gametrans/insertion_profile.toml` com herança opcional de `series_profile`, caixas, encoding, normalização e `[[game.quirks]]` críticos) → `insert_rules` (checa PT-BR em Shift-JIS, `tategaki`, SOV→SVO, fonte fixa e FMV pendente) → `insert_font_plan` (auditoria de glifos, DTE/MTE, remap `.tbl`, atlas + `font_widths.json` + tiles `1/2/4/8bpp`) → `insert_prepare` (só avança com `gate_passed=true`) → `insert_apply` (para alvos declarativos) ou adaptador fino do jogo consumindo `prepared_<lang>.json` → `disc_pack` (`inspect`/`rebuild`/`verify` para ISO9660 e PS1 `MODE2/2352`) → `insert_qa_vision` (`plan` → `check`/`run_scene` → `gallery` sobre `.gametrans/vision/qa_ledger.redb`) → `disc_pack xdelta`. Guia completo: `docs/REGRAS_INSERCAO_OCIDENTAL.md` (no repo `gametrans`).
3. **Mapear estrutura da imagem e do jogo:**
   - Identificar formato (PS1 `.bin/.cue` Mode 2/2352 com XA/EDC/ECC vs. PS2 `.iso` ISO9660/UDF 2048).
   - Detectar se o jogo carrega arquivos pelo **filesystem** ou por **tabela fixa de LBA/setores** no executável (`SLUS`/`SLPS`/`SLES`) ou TOC interno.
   - Identificar compressão (LZSS, RLE, Huffman, etc.), formato de fonte (fixa vs. VWF) e formato de texturas (`TIM`, `TM2`, `CLUT` 4bpp/8bpp, swizzle GS, escala de alfa PS2 `0..128`).

## 1. Motor de Encaixe de Texto (zero overflow e zero glifo quebrado)

Antes de empacotar qualquer script:
1. **Tabela de caracteres e acentos:** validar que **100% dos caracteres** da tradução existem na tabela/fonte do jogo (zero `□`, zero acento corrompido). Se faltar acento/glifo, mapear ou injetar na fonte antes da reinserção.
2. **Simulação pela largura real em pixels:** ler a tabela real de larguras de glifos da fonte do jogo (VWF ou largura fixa) e simular **100% das caixas de diálogo, menus, itens e batalhas**.
3. **Auto-word-wrap + encurtamento automático:**
   - Quebrar linhas automaticamente pela largura exata em pixels (nunca por contagem ingênua de caracteres).
   - Detectar toda string que estourar `max_px` ou `max_lines` e enviar **apenas as linhas estouradas** para `gemini-helium-high` (`gemini-4-neon-high` em cenas-chave; **modelo mais avançado**, ex.: `gemini-4-carbon-high` no Gemini, em poesia/piadas/trocadilhos) reescrever mais curto (respeitando a Bíblia e o Glossário) em loop até **0 overflows**.
4. **Integridade de códigos de controle:** validar 100% das tags/variáveis (`%s`, `{0}`, códigos de cor, pausa, escolha, terminadores `\x00`) comparando original vs. traduzido.

## 2. Reinserção Binária Segura na ISO/CUE

1. **Ponteiros e offsets:** recalcular todas as tabelas de ponteiros internas (relativos ou absolutos) sem sobrescrever blocos vizinhos; quando um arquivo crescer além do espaço original, realocar de forma segura atualizando TOC/LBA (ou expandir no fim da imagem quando o jogo permitir).
2. **Round-trip obrigatório de compressão:** para todo arquivo comprimido, executar `comprimir → descomprimir → comparar` garantindo integridade antes de gravar na imagem.
3. **Integridade de setores:**
   - Em PS1 `.bin/.cue` (Mode 2 / 2352 bytes): recalcular **EDC/ECC** de todos os setores modificados e validar o `.cue`.
   - Em PS2 `.iso`: preservar alinhamento de setores (2048 bytes), LBA de arquivos críticos e estrutura ISO9660/UDF.
4. **FMV / Undub (quando houver legendas embutidas):** exigir `fmv_index.json` aprovado (`gametrans` `fmv_apply_edits --approve`), pular entradas com `skip: true`, nunca confiar em smoke test mudo para sincronia e validar pós-build que **100%** dos setores de áudio originais seguem idênticos bit-a-bit e que os frames de vídeo alterados batem exatamente com `start_frame..end_frame` (`extra=0`, `missing=0`).
5. **Relatório pré-boot:** confirmar 0 erros de ponteiro, 0 overflows, 0 arquivos truncados e tamanho final coerente.

## 3. Duas Trilhas Automáticas para Texturas Traduzidas

A partir das texturas traduzidas e aprovadas na skill `/ocr` (e HD/outpainting de `/traducao`), gerar as duas saídas quando aplicável:

- **Trilha A — ISO/CUE (1× nativo para emulador/hardware real):**
  - Downscale de alta nitidez para a resolução exata 1× original.
  - **Fatiamento automático** de volta nas peças/tiles originais (usando o mapeamento de montagem da skill `/ocr`).
  - Quantização para paleta/CLUT compatível preservando o índice transparente, **alfa PS2 (`0..128`)** e swizzle nativo (`TIM`/`TM2`/etc.).
  - Validação automática de transparência, dimensões e tamanho em bytes antes de inserir na imagem.
- **Trilha B — HD Pack / Recomp (4× RGBA nativo):**
  - Empacota diretamente as texturas traduzidas 4× RGBA (e outpainting 16:9) no formato esperado pelo **Recomp** ou pasta de substituição do emulador (`replacements/` no PCSX2 / DuckStation), sem perda por quantização 4bpp/8bpp.

## 4. Smoke Test Automático Pós-Build + Geração de Patch

1. **Validação visual automática em janela escondida (Subagente `gemini-helium`):**
   - Rodar a ISO/CUE gerada (ou o Recomp, via `agy-toolkit_lab/build_and_test` se envolver compilação) em janela escondida e **obrigatoriamente no mudo (sem som)** (driver de áudio dummy/desativado ou processo silenciado no mixer do Windows; proibido abrir com áudio fora de teste explícito de som autorizado pela usuária).
   - Testar boot e, quando houver savestates de telas-chave (título, menu principal, batalha, loja, diálogo), capturar frames automaticamente e conferir:
     - Boot limpo sem crash/freeze.
     - Zero glifo faltando/corrompido (`□`) e zero texto vazando da caixa.
     - Texturas traduzidas sem fundo preto/halo, cor invertida ou desalinhamento.
   - **Conferência determinística de localização (`insert_qa_vision` / MCP `vision` `agy-vision`):** validar as capturas `.png` / `--qa-dump` com `insert_qa_vision` (ou `av_plan_l10n` + `av_check_l10n` / `av_run_scene` no MCP `vision` (`agy-vision`)), cobrindo as 7 regras `L10N_*` — texto não traduzido/CJK residual com PaddleOCR dinâmico, truncamento/ponteiro trocado contra `prepared_<lang>.json`, overflow de caixa, mojibake/diacríticos PT-BR, colisão/caixa vazia, alfa PS1 `TIM` / PS2 `TM2` `0..128` e sincronia FMV/Undub — antes do `disc_pack xdelta` (cujo gate bloqueia cenas `Pending`, `Stale` ou `Failed` sem waiver).
   - Se detectar regressão objetiva, corrigir e retestar antes de entregar.
2. **Saída distribuível limpa:**
   - Gerar o **patch binário** (`.xdelta` para PS2/ISO ou `.ppf`/`.xdelta` para PS1) contra a imagem original limpa, para distribuição legal sem a ISO completa.
   - Entregar ISO/CUE de teste, patch e pacote HD chamando `mostrar_atalhos` (`agy-toolkit_windows`) para abrir a pasta no Explorer.
