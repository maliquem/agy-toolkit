---
name: traducao
description: Tradução e localização completa com alto valor de prosa e narrativa para jogos (incluindo varredura exaustiva de textos e pipeline de texturas com ETE, notebook Colab único offline SDXL + FLUX NF4, QA visual automático com retentativa via Gemini API, conferência HTML manual de outpainting e pacotes .zip prontos) ou qualquer outro texto. Suporta múltiplos idiomas simultâneos, Bíblia de Localização + Glossário, divisão de modelos (Carbon/Neon/Helium), estimativa de créditos, pesquisa web e perguntas à usuária. Usar quando a usuária pedir tradução, localização, revisão de tradução ou pipeline completo de jogo (/traducao).
---

# Tradução e Localização Profissional

Fluxo voltado para **qualidade editorial de alto nível** (prosa fluida, natural e fiel ao sentido original), especialmente estruturado para **jogos completos**, mas aplicável a livros, apps, roteiros ou documentos.

## 0. Alinhamento inicial (`AskUserQuestion` + Pesquisa)

Antes de traduzir qualquer linha:
1. Confirme com a usuária via `AskUserQuestion` apenas o que não estiver explícito:
   - **Idiomas:** origem → 1 ou **mais idiomas de destino simultâneos** (ex.: `JP → EN + PT-BR`).
   - **Escopo:** tradução do zero ou revisão de tradução existente.
   - **Estilo, tom e referência:** tom geral da obra, época/ambientação, temas centrais, grau de liberdade literária e se segue alguma tradução/franquia oficial.
   - **Restrições técnicas (jogos/apps):** largura máxima de caixa/linhas, encoding, tags/placeholders (`%s`, `{0}`, códigos de cor/pausa).
   - **Onde executar:** **Gemini API / AI Studio** (padrão para projetos grandes, via `GEMINI_API_KEY`) ou **direto no Claude** (subagentes `Agent`).
2. **Pesquisa ativa (`WebSearch`):** sempre que houver franquia, termos culturais, históricos, mitológicos, trocadilhos ou nomes consagrados, pesquise antes de decidir.
3. **Perguntas durante o processo:** ao encontrar decisões criativas de alto impacto (nomes marcantes, títulos, bordões, tom de personagem principal), pergunte à usuária via `AskUserQuestion` em vez de chutar.

## 1. Varredura exaustiva de arquivos (obrigatória para jogos)

**Modelo:** `gemini-helium-medium` (ou subagente `haiku`).

- Vasculhe **todo** o repositório/diretório de assets extraídos para **não deixar nenhum texto para trás**:
  - Diálogos, cutscenes, NPCs, sidequests.
  - Menus, UI, HUD, tutoriais, telas de configuração, mensagens de sistema e erro.
  - Itens, equipamentos, magias, habilidades, bestiário, descrições de mapa/save, mensagens de batalha.
  - Créditos, strings embutidas em código/tabelas/scripts/binários legíveis.
  - **Texturas/imagens com texto:** listar separadamente os arquivos gráficos que contêm texto para sinalizar edição visual.
- Gere o **Inventário de Cobertura** (`docs/traducao/inventario.md` ou caminho definido no projeto) com:
  - Arquivo, categoria (`cutscene`, `dialogo`, `ui`, `sistema`, `grafico`), contagem de strings/caracteres e status (`pendente` → `revisado` → `auditado`) por idioma de destino.

## 2. Estimativa de créditos (obrigatória antes de disparar o lote)

Antes de iniciar a tradução/revisão em massa (especialmente na Gemini API / AI Studio):
1. Calcule o volume real a partir do Inventário (caracteres/tokens estimados de entrada + saída) considerando:
   - Quantidade de **idiomas de destino** (a análise do original e a Bíblia rodam **uma única vez**; as passadas de tradução/revisão escalam por idioma).
   - Quantidade de passadas por categoria (`cutscene` / `dialogo` / `ui`) e a divisão de modelos abaixo.
   - Consulte a tabela de preços vigente da Gemini API (via `WebSearch`) para calcular o custo estimado em **US\$** e **R\$** aproximado, mostrando **Modo Padrão** vs. **Batch / Flex inference** (assíncrono, ~50% mais barato).
2. Apresente a estimativa clara à usuária e peça aprovação via `AskUserQuestion` antes de rodar o lote.

## 3. Bíblia de Localização e Glossário Vivo

**Modelo:** **`gemini-4-carbon-high`** *(uso pontual de alto impacto — roda 1 vez e atualiza só quando surgem termos novos)*.

Crie `docs/traducao/biblia.md` e `docs/traducao/glossario.md` antes de traduzir:
- **Tom geral, atmosfera e temas da obra:** gênero, época/ambientação, registro predominante (ex.: gótico/sombrio, melancólico, humor ácido, épico), **temas centrais**, **motivos/palavras-chave recorrentes (*leitmotifs*)** que precisam ecoar ao longo da história e **variações de tom por arco/cena** (ex.: alternância entre drama sério e alívio cômico, sem achatar o contraste).
- **Glossário multi-idioma:** tabela única alinhada (`Original | Idioma 1 | Idioma 2 | ... | Notas`) para nomes próprios, locais, itens, magias, golpes e termos de sistema — garantindo consistência entre todos os idiomas de destino.
- **Perfil de voz por personagem:** formalidade, vocabulário, ritmo, gírias, tiques verbais, pronomes/tratamento (ex.: `ore`/`boku`/`watashi`/`sessha`) e relações entre personagens.
- **Guia de prosa e regras técnicas:** pontuação, adaptação de humor/trocadilhos, limites de caixa/linhas e preservação estrita de tags/variáveis.
- **Checkpoint (`AskUserQuestion`):** aprove nomes-chave e vozes principais com a usuária antes do lote.

## 4. Divisão de modelos e pipeline obrigatório por cena

Sempre processe **por cena completa com `Speaker ID`** (ou capítulo/seção inteira em textos comuns) — **nunca linha solta**.

| Etapa / Papel | Modelo | Obrigatoriedade | Uso |
| :--- | :--- | :--- | :--- |
| Varredura de arquivos, inventário, menus/UI simples, checagem técnica | **`gemini-helium-medium`** | **Obrigatória** | Alto volume, mecânico, baixa alucinação |
| Bíblia de Localização e Glossário Vivo da série/jogo | **`gemini-4-carbon-high`** | **Obrigatória (1× inicial + termos novos)** | Define vozes, registro, *leitmotifs* e tabela multi-idioma |
| **Passo 1 — Fidelidade e intenção** (análise do original por cena, compartilhada entre idiomas) | **`gemini-helium-high`** | **Obrigatória (não pular)** | Garante que nuance, subtexto, sujeito oculto, poemas e trocadilhos não se percam |
| **Passo 2 — Localizador literário geral** (~88% das cenas: NPCs, sidequests, diálogos gerais, `vwf_shorten_overflows`) | **`gemini-helium-high`** | **Obrigatória (não pular)** | Alta qualidade de prosa natural em volume pela metade do custo (usa Passo 1 + Bíblia + Glossário) |
| **Passo 2 — Cenas-chave, poemas e trocadilhos** (abertura, clímax, cutscenes principais, versos, trocadilhos homófonos) | **`gemini-4-neon-high`** | **Obrigatória nas cenas-chave/poemas** | Máxima adaptação poética e literária (nunca `XHigh`, evitando explicar trocadilhos na fala) |
| **Passo 3 — Auditor técnico e de consistência** (original vs. destino + Passo 1 + Glossário + tags/limites) | **`gemini-helium-medium`** (`gemini-4-neon-high` nas cenas-chave) | **Obrigatória (não pular)** | Confere 100% dos termos, `%s`/`{0}` e quebras de linha antes de aprovar a cena |
| **Passo 4 — Desempate cego** (somente quando houver conflito real entre Fidelidade e Localizador/Auditor) | **2× `gemini-4-neon-high` + 1× `gemini-4-carbon-high`** | **Por demanda** | 3 votos independentes (sem debate em manada); se continuar subjetivo/crítico, pergunta à usuária |

### Trava anti-atalho por cena (proibido pular ou fundir passos)
- **Sequência rígida por cena e idioma:** **Passo 1 (Fidelidade) → Passo 2 (Localizador) → Passo 3 (Auditor técnico)**. Só o **Passo 4 (Desempate cego)** é **por demanda** (dispara apenas se o Auditor ou uma conferência apontar conflito real com a análise de Fidelidade).
- **Proibido pular ou juntar etapas numa mesma chamada** para tentar economizar tokens/tempo: o Passo 2 só roda depois de existir o resultado salvo do Passo 1, e o Passo 3 só aprova a cena depois de validar a saída do Passo 2 contra o original, o Passo 1 e o `glossario.md`.
- **Gate no checkpoint/Inventário:** cada cena só muda para `revisado` quando o checkpoint em disco (ou saída do workflow) tiver registrados `passo1_fidelidade`, `passo2_localizacao` e `passo3_auditoria` aprovados (mais `passo4_desempate` se houver conflito). Se o Passo 3 reprovar (tag quebrada, estouro de linha, termo fora do glossário), corrige no Passo 2 e reaudita no Passo 3 antes de seguir.

### Princípio editorial (obrigatório em todos os idiomas)
- **Fidelidade ao sentido + prosa de nível profissional:** o sentido, a intenção emocional, o subtexto e o **tom/tema da obra e da cena** nunca podem ser invertidos ou achatados, mas o texto **deve** ser reescrito de forma natural, expressiva e bem escrita no idioma de destino (zero "tradutês"), preservando *leitmotifs* e respeitando sempre a Bíblia e o Glossário.
- **Tradução simultânea para 2+ idiomas:** reutilize a mesma análise de cena (Passo 1 — Fidelidade + contexto de falantes) como base para gerar cada idioma de destino em paralelo nos Passos 2 e 3, mantendo o Glossário multi-idioma sincronizado e preservando a naturalidade própria de cada língua (sem traduzir "em cascata" de um idioma intermediário quando o original estiver disponível).

## 5. Passada global obrigatória e garantia de 100% de cobertura

Ao terminar todas as cenas (**nenhuma das etapas abaixo pode ser pulada**):
1. **`gemini-helium-medium` (obrigatória):** varredura mecânica em todos os arquivos do Inventário procurando:
   - Textos esquecidos ou sobras no idioma original.
   - Tags/placeholders corrompidos ou linhas excedendo o limite da caixa.
   - Divergências contra o `glossario.md`.
   - Cenas sem registro completo dos **Passos 1, 2 e 3** no checkpoint.
2. **`gemini-4-neon-high` (obrigatória):** revisão cross-scene de coerência de voz dos personagens principais, *leitmotifs* e tom do começo ao fim da obra.
3. Atualize o Inventário confirmando **0 textos pendentes** (e listando eventuais texturas/imagens pendentes de edição gráfica).

## 6. Modos de execução

- **Padrão — AI Studio / Gemini API:**
  - Crie um script local (Python/Node) usando `GEMINI_API_KEY` (nunca hardcoded).
  - Salve **checkpoint em disco por cena e idioma** registrando explicitamente os estados dos **Passos 1, 2 e 3** (e **Passo 4** quando acionado) para poder pausar e retomar sem refazer o que já foi pago — e impedindo o script de marcar uma cena concluída se faltar algum passo obrigatório.
  - Prefira **Batch / Flex inference** em jogos inteiros ou lotes grandes; use chamadas paralelas normais em lotes curtos ou interativos.
- **Alternativo — Direto no Claude:**
  - Para textos menores ou revisão integrada ao repositório, use subagentes (`Agent`) no lugar dos modelos Gemini (`gemini-helium-medium` → `haiku`, `gemini-helium-high` / `gemini-4-neon-high` → `sonnet`, `gemini-4-carbon-high` → `opus`), seguindo exatamente a mesma sequência travada (**Passo 1 → Passo 2 → Passo 3**, com **Passo 4** apenas sob conflito, e **Passada global** no fim).

## 7. Pipeline de Texturas, Upscale HD e Outpainting (Jogos)

Sempre que o projeto for um jogo com texturas/assets gráficos (quando aplicável ou solicitado; **OCR e tradução gráfica de texturas com texto ficam na skill `/ocr`**):

### 7.1 Extração e classificação com ETE (Subagentes `haiku`)
- Delegue a **subagentes `haiku`** a extração completa das texturas do jogo usando o **ETE** (`ete-cli`).
- Classifique **100% das texturas extraídas** no `inventario.md` preservando a estrutura de pastas e manifestos do ETE:
  1. **Todas as texturas do jogo entram no Upscale HD 4×.**
  2. **Marcação de Outpainting pós-upscale (`manifest_outpaint_169.json`):** identificar e listar explicitamente quais texturas (cenas/ilustrações 2D 4:3 → 16:9) devem passar pelo outpainting **depois** de concluído o upscale 4×.
  3. **Texturas com texto:** apenas sinalizar a pasta/lista para a skill `/ocr`.

### 7.2 Notebook Único no Google Colab (100% Offline, Encadeado e Recursivo)
Gere **um único notebook `.ipynb`** pronto para rodar com **Executar tudo** (`HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, `local_files_only=True`, **zero `HF_TOKEN`** e zero download de modelos da internet):

- **Origem fixa dos modelos offline no Google Drive:**
  - Os modelos NÃO vão dentro do `.zip` das texturas de cada jogo — eles ficam centralizados no Drive em **`/content/drive/MyDrive/ETE/_modelos_offline/`** (dentro de `.zip` contendo todos os modelos necessários: `4x_UniversalUpscalerV2-Neutral_115000_swaG.onnx`, `RealVisXL_V4.0`, `controlnet-union-sdxl-1.0`, `sdxl-vae-fp16-fix`, `flux_fill_nf4`, `flux_schnell`).
  - Na célula inicial, o notebook extrai o `.zip` de modelos de `ETE/_modelos_offline/` e o `.zip` de texturas do jogo para o NVMe local (`/content`).

- **Etapa A — Upscale 4× de TODAS as texturas (SDXL + Tile `0.30`):**
  - 1º estágio GPU CUDA: **`4x_UniversalUpscalerV2-Neutral_115000_swaG.onnx`** (`onnxruntime-gpu`).
  - 2º estágio SDXL local: **`RealVisXL_V4.0`** + **`ControlNet Union ProMax`** (`controlnet-union-sdxl-1.0` / `config_promax.json` + `diffusion_pytorch_model_promax.safetensors`) + **`sdxl-vae-fp16-fix`** (`DPMSolverMultistepScheduler` com Karras sigmas).
  - Proteções obrigatórias: `bleed_alpha_rgb` antes do upscale + canal alfa 4× separado em `LANCZOS`, `make_grid` múltiplo de 64 + `tile_weight` cosseno, `pipe.vae.enable_tiling()` e TF32.
  - **Ciclo recursivo de verificação + correção do Upscale:**
    1. **Transparência/alfa (obrigatória, 0 tokens):** valida modo `RGBA`, ausência de fundo sólido/halo e escala de alfa (incluindo alfa PS2); se falhar, reaplica `alpha_4x` (`LANCZOS` do original).
    2. **QA Visual com agente Gemini API** (`ATIVAR_QA_GEMINI = True`, `MAX_RETENTATIVAS = 2`, usando `GEMINI_API_KEY` dos *Secrets* do Colab e **`gemini-helium`**): compara lado a lado (`original` vs. `gerada`); se reprovar (artefato, rosto/olho deformado, texto borrado, emenda), **refaz automaticamente** (reduz `strength`, ex.: `0.30 → 0.18`, e na 2ª falha faz fallback para **ONNX 4× puro**) e **reverifica** até aprovar ou atingir `MAX_RETENTATIVAS` (casos residuais vão para `revisao_manual.md`).

- **Etapa B — Outpainting 16:9 no MESMO notebook (DEPOIS do upscale):**
  - Libera VRAM do SDXL (`del pipe; gc.collect(); torch.cuda.empty_cache()`).
  - Carrega **`FLUX.1-Fill-dev NF4`** (`flux_fill_nf4` + `flux_schnell`) da mesma pasta extraída de `ETE/_modelos_offline/`.
  - Seleciona automaticamente as texturas já upscaladas indicadas em `manifest_outpaint_169.json` e executa o outpainting 4:3 → 16:9 preservando **100% do centro 4× original bit-a-bit** (`np.array_equal`), corrigindo anamorfose 1:1 → 4:3 em pixels quadrados (`1360×768`), com `bleed_transparent` (`cv2.distanceTransformWithLabels`) e nitidez em luminância (`+0.20`).
  - **Ciclo recursivo de verificação + correção do Outpainting:** o mesmo agente Gemini API inspeciona cada saída e, se detectar borda desconexa, objeto inventado ou emenda visível, **refaz com nova `seed`/prompt e reverifica** até aprovar (até `MAX_RETENTATIVAS`).

- **Etapa C — Pacote final único no Drive + Padrões anti-erro obrigatórios:**
  - Ao final das etapas A e B, empacota **tudo junto** em um único `<jogo>_hd_pronto.zip` no Drive (todas as texturas upscaladas + texturas com outpainting 16:9 + manifestos + `revisao_manual.md` se houver).
  - **Detecção dinâmica de GPU (A100 / L4 / T4):** ajusta `dtype` (`bf16`/`fp16`), `tile_max` (`1280`/`1152`/`896`), `batch_size` e `cpu_offload`, falhando cedo se não houver GPU CUDA ou disco livre suficiente (`>= 22 GB` em `/content`).
  - **NVMe local + Checkpoints ZIP em lote no Drive:** grava no SSD local e salva `ckpt_*.zip` (`ZIP_STORED`) no Drive periodicamente (ex.: a cada 250 texturas para upscale e a cada lote no outpainting); ao reconectar, pula tudo que já está aprovado nos checkpoints.
  - **Guia rápido anti-erro na célula 1 (Markdown):** qual GPU escolher + tempo estimado, aviso de que mensagens vermelhas do `pip` sobre `datasets`/`huggingface-hub` são inofensivas, espera pela sincronização do Drive, configuração de `GEMINI_API_KEY` nos Secrets do Colab (se ausente, pula QA sem travar) e retomada simples com *Executar tudo*.

### 7.3 Pacote `.zip` leve das texturas e Revisão Final Pós-Colab (subagente `haiku`)
- Gerar o **`.zip` das texturas do jogo** (leve — **sem modelos**, contendo apenas `texturas/` + manifestos do ETE + `manifest_outpaint_169.json`) pronto para subir no Drive junto com o `.ipynb` único.
- Ao entregar os arquivos (`.ipynb` e `.zip`), chamar `mostrar_atalhos` (MCP `windows` do agy-toolkit) para abrir a pasta direto no Windows Explorer.
- **Nova revisão completa na volta (Subagente `haiku`):** depois de baixar o `<jogo>_hd_pronto.zip` do Drive, rodar um subagente `haiku` para auditar **tudo que voltou do Colab** antes da reinserção no jogo:
  - 100% das transparências/canal alfa (modo `RGBA`, proporção de pixels transparentes, halos nas bordas).
  - Cobertura de 100% contra o manifesto do ETE (nenhuma textura faltando).
  - Conferência de que todas as texturas marcadas em `manifest_outpaint_169.json` receberam outpainting 16:9 sem alterar o centro 4× e revisão de qualquer item em `revisao_manual.md`.
- **Formulário HTML de conferência manual do Outpainting (obrigatório):**
  - Gerar um formulário HTML interativo seguindo o mesmo padrão de [template_conferencia.html](../../../skills/ocr/template_conferencia.html) (topbar fixa, contadores Aprovadas/Recusadas/Pendentes, filtros, fundo xadrez, links `abrir 1:1`, justificativa em `localStorage` e **Exportar TSV**) exibindo lado a lado **`Original 4:3 (montada)`** vs. **`Outpainting 16:9 (montada)`** para todas as cenas expandidas (sempre montadas caso a textura venha quebrada em partes no jogo).
  - Entregar o HTML chamando `mostrar_atalhos` (MCP `windows` do agy-toolkit) para a usuária abrir no navegador padrão; ao receber o `.tsv` de volta, refazer apenas as cenas marcadas como `recusado` seguindo a `justificativa` e gerar a Rodada N+1 até 100% aprovado.

## 8. Undub e Legendas de FMV (Obrigatório via `gametrans`)

- **Proibido chutar timestamps com LLM** ouvindo MP3/WAV inteiro (1–5 min) ou confiar em teste mudo de emulador para sincronia.
- **Fluxo obrigatório (`gametrans`):** `fmv_init` (preferir `.wav` sem compressão para evitar ~26 ms de atraso do MP3 + FPS exato) → `fmv_align` (Demucs `htdemucs` + scan independente Whisper `large-v3` + alinhamento forçado **por blocos** com Silero VAD, fallback em áudio cru para gritos/sussurros e recorte de `suspect_clips`) → auditar **todos** os recortes suspeitos com subagente `haiku` (incluindo checar grunhidos/rugidos sem fala real para marcar `skip: true` **sem renumerar `line_id`**) → `fmv_review_html` (abrir com `mostrar_atalhos` para a usuária conferir/ajustar) → `fmv_apply_edits(approve=true)` para liberar `fmv_index.json` e `.srt`.

## 9. Perfil de Inserção Ocidental em Jogos Orientais (`gametrans`)

- **Criar antes de traduzir:** rodar `insert_init --preset <plataforma>` + `insert_rules` para registrar encoding (`.tbl`/Shift-JIS/UTF-8), direção (`tategaki`), acentos PT-BR, tags ordenadas (SOV→SVO), limites de caixa e `[[game.quirks]]` em `.gametrans/insertion_profile.toml` — `text_lint` e `scene_context_pack` passam a aplicar/exibir essas restrições automaticamente desde o Passo 1.
