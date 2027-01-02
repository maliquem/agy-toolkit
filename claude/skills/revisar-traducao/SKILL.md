---
name: revisar-traducao
description: Auditoria, revisão literária, polimento, correção estrutural e elevação de jogos, ROMs/ISOs, mods ou roteiros já traduzidos (oficiais ou de fãs, traduções fracas ou já boas), com suporte a múltiplos jogos em paralelo, Fase 0 0-token com VoiceProfile completo, passe especial de comédia/poesia/trocadilhos com janela conversacional, refluxo VWF sintático e polimento A/B monotônico em ondas paralelas sem colisão (Map -> Blind Judge -> Master Reduce). Usar quando a usuária pedir /revisar-traducao ou quiser auditar, revisar, polir, corrigir ou elevar uma tradução existente.
---

# Revisão, Auditoria e Elevação de Traduções Existentes (`/revisar-traducao`)

Fluxo especializado para **auditar, polir, corrigir e elevar** jogos, ROMs/ISOs, mods ou roteiros **já traduzidos** (sejam traduções oficiais rígidas, traduções de fãs irregulares ou traduções já boas com margem para ganho literário, ritmo cômico e contraste de voz), mantendo **0 regressões estruturais** e **0 degradação de falas já excelentes**.

> **Relação com `/traducao`:** para traduzir um jogo **do zero** (ou extração/upscale/outpainting de texturas e FMVs), siga `/traducao` e `/ocr`. Para revisar ou elevar texto **já traduzido**, execute esta skill — mantendo as travas editoriais de `/traducao` (`CALQUE_HONORIFIC`, anti-truncamento `TELEGRAPHIC_TRUNCATION`, anti-`CASCADE_CALQUE`, anti-`WOODEN_TRANSLATIONESE` e janela `±2` / `excess_px`).

---

## 1. Arquitetura Paralela para Múltiplos Jogos (`Multi-Game Parallel Architecture`)

Quando a usuária pedir para auditar ou revisar **vários jogos traduzidos ao mesmo tempo**:

1. **Diagnóstico paralelo somente leitura (`3–5` jogos simultâneos):**
   - Dispare **1 subagente de diagnóstico somente leitura por repositório** (`subagent_type: "Explore"`, `model: "sonnet"` para correlação ou `haiku` em triagem rápida 0-token), cada qual operando sobre seu próprio `.gametrans/project.redb` isolado (nunca compartilhar banco `.redb` entre jogos diferentes).
   - Cada diagnóstico entrega `DIAGNOSTICO_V2_COMPLETO.md` + `diagnostico_v2.json` com triagem `R1`/`R2`/`R3`, contagem de defeitos reais vs. falsos positivos estruturais, `voice_similarity_alerts` e estimativa de escopo.
2. **Escolha da estratégia de execução em massa:**
   - **Sessões paralelas no Claude (recomendado para `2–3` jogos concorrentes):** ideal quando o escopo envolve **`~20–80` cenas `R2`/`R3`**, revisão de comédia/trocadilhos e diferenciação de voz em personagens-chave, rodando **1 sessão dedicada por jogo** em paralelo.
   - **`gametrans batch_run(mode="polish_existing")` com `GEMINI_API_KEY` + `use_batch = true`:** obrigatório ou recomendado para revisões massivas de **`150–1.000+` cenas** em segundo plano via Batch API (~50% mais barato), mantendo o fluxo R1/R2/R3 + gate monotônico A/B automatizados.
   - Antes de iniciar qualquer lote pago em API externa, apresente o custo estimado e peça aprovação via `AskUserQuestion`.

---

## 2. Protocolo Obrigatório de Subagentes Paralelos de Alta Velocidade (`Map -> Blind Judge -> Master Reduce`)

Sempre que a revisão (ou tradução direta) abranger **`>= 4` cenas** ou **`>= 40` linhas** **sem Batch API externa**, é obrigatório usar fan-out paralelo de **4 a 8 subagentes simultâneos por onda** via subagentes `Agent`, seguindo estritamente as 3 etapas sem colisão abaixo:

1. **Mapa em Shards sem Colisão (subagentes `Agent` no lugar dos modelos Gemini: `gemini-helium-high` / `gemini-4-neon-high` → `sonnet`, `gemini-4-carbon-high` → `opus`, `gemini-4-hydrogen-high` → `haiku`/`sonnet`):**
   - A sessão mestre particiona as cenas-alvo em **shards disjuntos por `scene_id`** (nenhuma cena aparece em dois shards) e dispara **4 a 8 subagentes em paralelo** na mesma onda:
     - **`gemini-helium-high`:** shards gerais de NPCs, sidequests, diálogos comuns e descrições (`R2`/`R3`).
     - **`gemini-4-neon-high`:** shards dramáticos, cenas-chave e pares com *voice-bleed* / alta similaridade de voz.
     - **`gemini-4-carbon-high`:** shards de comédia, piadas, trocadilhos, duplo sentido e poesia/versos.
   - **Regra anti-colisão inviolável:** cada subagente grava **exclusivamente** em `scratch/l10n_shards/shard_<NN>.json` (ex.: `shard_01.json`, `shard_02.json`). É **terminantemente proibido** dois subagentes editarem `traducao_final.jsonl`, `.tsv`, `.po` ou arquivos vivos do roteiro simultaneamente.
2. **Etapa 3A/3B e Juiz Cego A/B Monotônico em Contexto Limpo Paralelo (`subagent_type: "Explore"`):**
   - Subagentes paralelos de contexto limpo (`gemini-4-neon-high`; usar `gemini-4-carbon-high` especificamente quando o shard julgar **trocadilhos, piadas ou poesia**) executam em lote paralelo sobre os shards gerados:
     - **Etapa 3A — Leitura Oral Cega (*Blind Spoken Table-Read*):** recebe **APENAS** o texto de destino (acesso **zero** ao original CJK/fonte) e emite `oral_flow_verdict` verificando naturalidade falada, ritmo, pontuação e ausência de `WOODEN_TRANSLATIONESE` ou `CASCADE_CALQUE`.
     - **Etapa 3B — Confronto Fonte / Bíblia / Glossário:** verifica fidelidade semântica ao original, aderência ao `VoiceProfile` e ao `glossario.md` travado, integridade de tags (`%s`, `{0}`, `{PERS:n}`, pausas) e limites VWF.
     - **Juiz Cego A/B Monotônico (`Legacy vs. Candidate`):** recebe pares **Legado vs. Candidato** em ordem aleatorizada e cega. Um candidato **só é adotado** quando **(a)** vence estritamente o legado no julgamento cego **E** **(b)** passa com 0 falhas nos lints determinísticos (0 tokens), VWF e tags. **Empate ou derrota mantém o texto legado intacto** (*Do-No-Harm*).
3. **Reduce Atômico pelo Mestre & Verificação Final (`Master Reduce`):**
   - **Somente a sessão mestre** lê os `scratch/l10n_shards/shard_<NN>.json` + vereditos dos juízes, mescla atomicamente apenas os candidatos vencedores nos arquivos vivos (`traducao_final.jsonl` / `.tsv` / `.po`) e executa **1 única passada determinística final** de verificação VWF / tags / encaixe binário (`gametrans insert_prepare`, `--estudo`, `--self-test`) estritamente como último comando após todas as edições de arquivo.

---

## 3. As 4 Fases Padronizadas de Revisão

### Fase 0 — Backup Imutável & Diagnóstico v2 0-Token (Somente Leitura)
Antes de alterar qualquer linha traduzida:
1. **Proteção imutável:** gere snapshot com checksum **SHA-256** em `backup_v1/` e trave arquivos binários originais (`.iso`, `.bin`, `.cue`, `.pak`, `.img`) em `immutable_files` (nenhuma edição de revisão toca imagens de disco nesta etapa).
2. **Bíblia 100% preenchida & Glossário travado (`gemini-4-carbon-high`):** rode `bible_sync` completando **100% dos `VoiceProfile`s recorrentes** — **0 células vazias** em `Vocabulário & Cadência`, com regras exatas de pronomes, tratamento, registro e contrações por personagem — e trave `glossario.md` (`locked = true`), mantendo a política `cjk_honorifics_policy` (zero `CALQUE_HONORIFIC`).
3. **Sincronia limpa dos rascunhos:** sincronize os rascunhos a partir da tradução viva, normalizando tokens de paginação do motor de forma limpa para evitar falsas divergências de tags.
4. **Pipeline diagnóstico 0-token:** execute em sequência:
   - `editorial(action="align_legacy")` → pareamento original × legado.
   - `editorial(action="triage_legacy")` → classifica cenas em **`R1`** (preservar / micro-reparo), **`R2`** (polimento A/B) e **`R3`** (retradução limpa), separando explicitamente **falsos positivos estruturais intencionais** (ex.: dígitos fullwidth de escolha no PS1, puzzles de katakana ou códigos de comando válidos) dos **defeitos acionáveis reais**.
   - `vitality_report` → calcula diversidade lexical (`MATTR-100`) e emite `voice_similarity_alerts` entre pares de personagens com voz homogênea.
   - `corpus_audit` + `text_lint` → detecta `TELEGRAPHIC_TRUNCATION`, `CASCADE_CALQUE`, `WOODEN_TRANSLATIONESE`, `CRUTCH_REPETITION` e `AI_SLOP_OR_ANACHRONISM`.
   - **Simulação determinística `wrap_syntactic_dp` em pixels:** calcula larguras reais incluindo *padding* reservado para tags variáveis (`{PERS:n}`, `{NUM}`, `{TXT}` etc.) e removendo cabeçalhos de falante no meio da entrada apenas quando `p_idx >= 0` (sem remover texto de narração sem falante!).
5. **Saída obrigatória da Fase 0:** grave `DIAGNOSTICO_V2_COMPLETO.md` e `diagnostico_v2.json`.

### Fase 1 — Passe Especial de Comédia, Poesia, Trocadilhos e Personagens-Chave (`gemini-4-neon-high` / `gemini-4-carbon-high`)
Execute antes de qualquer refluxo automático ou edição em massa:
1. **Janela conversacional completa lado a lado:** audite trocas inteiras (incluindo as falas de *setup* e resposta do interlocutor / *straight-man*) para que ganchos verbais (`setup -> punchline`) nunca quebrem entre turnos ou caixas.
2. **Resgate de humor e registro:** corrija piadas físicas/culturais diluídas, trocadilhos perdidos (`gemini-4-carbon-high` para piadas/trocadilhos/poesia; `gemini-4-neon-high` para ritmo dramático/personagens-chave), deslizes de registro (ex.: gíria de rua acidental na fala de um personagem pomposo ou erudito) e desmecanize bordões repetitivos no fim das caixas.
3. **Trava de linhas aprovadas (`polished_locked_ids.json`):** grave todos os `id`s aprovados na Fase 1 em `polished_locked_ids.json` para que a Fase 2 preserve integralmente suas quebras de linha intencionais e ritmo cômico/poético.
4. **Relatório dedicado:** gere o comparativo *Antes × Depois* da Fase 1 em Markdown e HTML (entregando o HTML via `mostrar_atalhos` (MCP `windows` do agy-toolkit)).

### Fase 2 — Correções Determinísticas Estruturais, Glossário & Refluxo VWF Sintático (`gemini-4-hydrogen-high` em scripts 0-token; `gemini-helium-high` em retrabalho textual)
1. **Limpeza mecânica e de glossário:** corrija estouros de caixa/linha, resíduos `\u3000` ou tags malformadas, desvios reais contra o `glossario.md` travado e encurtamentos de UI.
2. **Refluxo conservador com `wrap_syntactic_dp`:** aplique quebra sintática em pixels apenas em palavras funcionais órfãs no fim de linha (artigos, preposições, conjunções) e quebras órfãs no meio de oração.
3. **Exclusões obrigatórias (nunca tocar no refluxo automático):**
   - IDs listados em `polished_locked_ids.json` (Fase 1);
   - Puzzles posicionais e acrósticos;
   - Listas de escolhas / menus estruturados;
   - Linhas de cutscene temporizadas (sincronia por quadro/áudio);
   - Pausas dramáticas intencionais multi-frase.

### Fase 3 — Polimento Literário A/B em Ondas Paralelas (`R2` + `R3` estilísticas), Anti-Voice-Bleed & Painel HTML Filtrável
1. **Execução em ondas (`Map -> Blind Judge -> Master Reduce`):** execute ondas paralelas de 4–8 shards (`scratch/l10n_shards/shard_<NN>.json`) sobre as cenas `R2` e `R3` estilísticas, seguidas por Juiz Cego A/B Monotônico em contexto limpo (aceita só vitória estrita + 0 falhas de lint/VWF/tags).
2. **Eliminação de muletas e tradutês:** remova agrupamentos repetitivos de muletas (`"I see."`, `"Honestly,"`, `"Well,"`, `"Entendo."`, `"Sinceramente,"`), clichês de IA (`AI_SLOP_OR_ANACHRONISM`) e calques CJK residuais.
3. **Anti-*Voice-Bleed* (`voice_blind_audit`):** diferencie ativamente os pares apontados em `voice_similarity_alerts` (alta similaridade cosseno) e rode o teste cego de atribuição de falante via `editorial(action="voice_blind_audit")` (ou subagente de contexto limpo com falantes mascarados `Speaker_A`, `Speaker_B`, ...).
4. **Painel HTML filtrável antes de mexer em binários:** gere `revisao_editorial_<slug>.html` exibindo **`Legado vs. Novo` + original + larguras em pixels** (com filtros por trilha `R1`/`R2`/`R3`, personagem, alertas e busca, seguindo o padrão de [template_conferencia.html](../../../skills/ocr/template_conferencia.html)) e entregue via `mostrar_atalhos` (MCP `windows` do agy-toolkit) **antes** de destravar qualquer reinserção em `.iso`/`.bin`/`.pak` (pedindo confirmação via `AskUserQuestion` se houver pendências editoriais críticas).
