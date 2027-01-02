---
name: traducao
description: Tradução e localização completa com alto valor de prosa e narrativa para jogos (incluindo varredura exaustiva de textos, checkpoint obrigatório de >= 3 caminhos de estilo via `style_pitch`, naturalização de originais CJK duros/telegráficos sem calques literais de honoríficos e pipeline de texturas com ETE, notebook Colab único JaNai + FLUX NF4, QA visual automático com retentativa via Gemini API, conferência HTML manual de outpainting e pacotes .zip prontos) ou qualquer outro texto. Suporta múltiplos idiomas simultâneos, Bíblia de Localização + Glossário, divisão de modelos (Carbon/Neon/Helium), estimativa de créditos, pesquisa web e perguntas à usuária. Usar quando a usuária pedir tradução, localização, revisão de tradução ou pipeline completo de jogo (/traducao).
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
- **Política anti-calque de honoríficos (`cjk_honorifics_policy`):** proibição estrita de calques literais de parentesco e hierarquia marcial (`CALQUE_HONORIFIC`) já na Bíblia, em `RelationEdge` e no Glossário — termos como `師兄`, `二師兄`, `師弟`, `師姐`, `師妹`, `師叔`, `師伯`, `先輩`, `兄さん`, `형`, `오빠`, `언니`, `누나`, `선배` nunca viram `"Senior Brother"`, `"Second Senior Brother"`, `"Junior Brother"`, `"Senior Sister"`, `"Junior Sister"`, `"Martial Brother/Sister/Uncle/Aunt"`, `"Big Brother <Nome>"`, `"Elder Brother <Nome>"` (EN) ou `"Irmão Sênior"`, `"Irmã Júnior"`, `"Irmão Marcial"`, `"Tio Marcial"`, `"Irmão Mais Velho <Nome>"` (PT-BR). Registre a forma natural de tratamento (nome próprio, título natural em contexto formal ou fraseado orgânico da relação).
- **Política de naturalização de originais rígidos:** diferencie rigidez acidental de roteiro CJK comprimido/telegráfico (`source_stiffness = "wooden_telegraphic"`) de laconicidade intencional do personagem (`"intentional_terse"`), autorizando a reescrita fluida e idiomática sem perda de sentido ou voz.
- **Checkpoint (`AskUserQuestion`):** aprove nomes-chave e vozes principais com a usuária antes do lote.

## 3.5. Escolha Obrigatória entre >= 3 Caminhos de Tradução (`style_pitch` + `AskUserQuestion`)

Antes de destravar a tradução em massa no Passo 2 (`scene_next` para `step2` ou `batch_run`), execute **SEMPRE** o gate `style_pitch` do `gametrans` (em projetos via `gametrans`; fora dele, apresente >= 3 amostras lado a lado via `AskUserQuestion`):

1. **Seleção de cenas representativas:** rode `style_pitch(action="prepare")` (ou `action="generate"` via **`gemini-4-carbon-high`**) para selecionar de 1 a 3 cenas representativas de diálogo/cutscene, priorizando trocas com múltiplos falantes, honoríficos relacionais/marciais CJK (ex.: `師兄`, `師妹`, `先輩`, `형`) e falas originais comprimidas ou rígidas.
2. **Proposta de >= 3 abordagens realmente distintas:** elabore e envie **pelo menos 3 caminhos genuinamente diferentes de localização** via `style_pitch(action="propose")` (por exemplo: **Opção 1 — Natural Dramático**, **Opção 2 — Cinematográfico Enxuto**, **Opção 3 — Literário de Época**). Todas as opções devem passar no lint Rust de 0 tokens (zero `CALQUE_HONORIFIC`, zero resíduo CJK, zero tag quebrada) e gerar `docs/traducao/escolha_estilo_<slug>.md` e `docs/traducao/escolha_estilo_<slug>.html`.
3. **Escolha explícita da usuária:** apresente as 3+ versões lado a lado da(s) mesma(s) cena(s) via `AskUserQuestion` (e abra/linke `escolha_estilo_<slug>.html` via `mostrar_atalhos` quando útil) para que a usuária escolha explicitamente o caminho editorial a seguir (com eventuais ajustes em notas).
4. **Registro e desbloqueio do Passo 2:** grave a escolha explícita com `style_pitch(action="select", option_id="<escolhida>", approved_by_user=true, user_notes=...)` — isso trava as diretrizes de prosa escolhidas no `SurgicalContextPack`, semeia `GoldSample`s (*Cenas-Farol*) e destrava o Passo 2. Ao revisar um jogo já traduzido, rode `style_pitch(action="reset")` primeiro para executar a escolha entre >= 3 caminhos de forma limpa antes de retraduzir.

## 4. Divisão de modelos e pipeline obrigatório por cena

Sempre processe **por cena completa com `Speaker ID`** (ou capítulo/seção inteira em textos comuns) — **nunca linha solta**.

| Etapa / Papel | Modelo | Obrigatoriedade | Uso |
| :--- | :--- | :--- | :--- |
| Varredura de arquivos, inventário, menus/UI simples, checagem técnica | **`gemini-helium-medium`** | **Obrigatória** | Alto volume, mecânico, baixa alucinação |
| Bíblia de Localização e Glossário Vivo da série/jogo | **`gemini-4-carbon-high`** | **Obrigatória (1× inicial + termos novos)** | Define vozes, registro, *leitmotifs* e tabela multi-idioma |
| **Passo 1 — Fidelidade e intenção** (análise do original por cena, compartilhada entre idiomas) | **`gemini-helium-high`** | **Obrigatória (não pular)** | Garante nuance, subtexto, sujeito oculto, poemas, trocadilhos e mapeamento multi-caixa (`continues_into_next`, `span_group`, `beat_role` em `cjk_notes`) |
| **Passo 2 — Localizador literário geral** (~88% das cenas: NPCs, sidequests, diálogos gerais, `vwf_shorten_overflows`) | **`gemini-helium-high`** | **Obrigatória (não pular)** | Prosa natural em volume pela metade do custo (usa Passo 1 + Bíblia + Glossário), planejando `SOV → SVO` no `span_group` inteiro sem vazar revelações finais |
| **Passo 2 — Cenas-chave** (abertura, clímax, cutscenes principais) | **`gemini-4-neon-high`** | **Obrigatória nas cenas-chave** | Alta qualidade dramática e coerência de voz nas cenas centrais |
| **Passo 2 — Poesia, piadas e trocadilhos** (poemas, versos, rimas, piadas, trocadilhos homófonos, `kakekotoba`/`shuangguan`/`duilian`) | **Modelo mais avançado** (no Gemini: **`gemini-4-carbon-high`**) | **Obrigatória em poesia/piadas/trocadilhos** | Sempre traduzir com o modelo mais avançado disponível (nunca explicar a piada/trocadilho na fala) |
| **Passo 3 — Auditor em duas etapas** (**3A:** leitura cega em voz alta `oral_flow_verdict` → **3B:** confronto original + Passo 1 + Glossário + tags/limites) | **`gemini-helium-medium`** (`gemini-4-neon-high` nas cenas-chave; **modelo mais avançado** / **`gemini-4-carbon-high`** em poesia/piadas/trocadilhos) | **Obrigatória (não pular)** | Avalia fluidez oral às cegas antes de ver o CJK (3A) e depois confere 100% dos invariantes, termos, `%s`/`{0}` e quebras VWF antes de aprovar (3B) |
| **Passo 4 — Desempate cego** (somente quando houver conflito real entre Fidelidade e Localizador/Auditor) | **2× `gemini-4-neon-high` + 1× `gemini-4-carbon-high`** | **Por demanda** | 3 votos independentes (sem debate em manada); se continuar subjetivo/crítico, pergunta à usuária |

### Trava anti-atalho por cena (proibido pular ou fundir passos)
- **Sequência rígida por cena e idioma:** **Passo 1 (Fidelidade + mapeamento multi-caixa) → Passo 2 (Localizador `SOV → SVO` por `span_group`) → Passo 3 (3A leitura oral cega `oral_flow_verdict` → 3B confronto original + Passo 1 + Glossário + tags/VWF)**. Só o **Passo 4 (Desempate cego)** é **por demanda** (dispara apenas se o Auditor ou uma conferência apontar conflito real com a análise de Fidelidade).
- **Proibido pular ou juntar etapas numa mesma chamada** para tentar economizar tokens/tempo: o Passo 2 só roda depois de existir o resultado salvo do Passo 1, e o Passo 3 executa obrigatoriamente a **Etapa 3A** sem acesso ao original CJK antes de confrontar a saída na **Etapa 3B** contra o original, o Passo 1 e o `glossario.md`.
- **Gate no checkpoint/Inventário:** cada cena só muda para `revisado` quando o checkpoint em disco (ou saída do workflow) tiver registrados `passo1_fidelidade`, `passo2_localizacao` e `passo3_auditoria` (3A `oral_flow_verdict` + 3B) aprovados (mais `passo4_desempate` se houver conflito). Se o Passo 3 reprovar (tag quebrada, estouro/quebra VWF desbalanceada, termo fora do glossário, `TELEGRAPHIC_TRUNCATION`, `CASCADE_CALQUE` ou `WOODEN_TRANSLATIONESE`), corrige no Passo 2 (com janela `±2` e `excess_px` quando houver ajuste de largura) e reaudita no Passo 3 antes de seguir.

### Princípio editorial (obrigatório em todos os idiomas)
- **Fidelidade ao sentido + prosa de nível profissional:** o sentido, a intenção emocional, o subtexto e o **tom/tema da obra e da cena** nunca podem ser invertidos ou achatados, mas o texto **deve** ser reescrito de forma natural, expressiva e bem escrita no idioma de destino (zero "tradutês"), preservando *leitmotifs* e respeitando sempre a Bíblia e o Glossário.
- **Mapeamento multi-caixa e preservação de batida dramática (`span_group` + `beat_role`):** sempre que uma fala cruzar **2–3 caixas de texto**, o **Passo 1** deve registrar `continues_into_next`, `span_group` e `beat_role` (`setup`, `turn`, `punchline`, `reveal`) dentro de `cjk_notes`. No **Passo 2**, planeje a prosa `SOV → SVO` sobre o **`span_group` inteiro** (nunca caixa por caixa isolada) distribuindo as cláusulas de forma orgânica sem vazar o `reveal` ou `punchline` da caixa final antes da hora.
- **Naturalização e portão anti-truncamento / anti-calque em cascata:** roteiros CJK (especialmente jogos dos anos 1990/2000 e textos com sabor clássico) frequentemente usam cláusulas comprimidas, parataxe seca e frases truncadas por hábito de caixa original. No **Passo 1**, diferencie rigidez acidental do roteiro (`source_stiffness = "wooden_telegraphic"`) de laconicidade intencional da personalidade (`"intentional_terse"`). No **Passo 2**, reescreva falas rígidas para soarem fluidas e idiomáticas mantendo 100% do sentido e da voz. É terminantemente proibido aprovar:
  - **`TELEGRAPHIC_TRUNCATION`:** amputação seca de artigos, preposições, verbos auxiliares ou conectivos para "caber" na caixa.
  - **`CASCADE_CALQUE`:** calques estruturais ou em cascata vindos do CJK ou de ponte EN — possessivos redundantes em partes do corpo (*"levantou sua mão"*, *"fechou seus olhos"*), excesso de pronomes sujeito/objeto, gerundismo e falsos amigos em cascata ancorados no CJK (como `eventualmente` para *eventually/por fim*, `atualmente` para *actually/na verdade*, `realizar que` para *realize/perceber*).
  - **`WOODEN_TRANSLATIONESE`:** tradutês rígido calcado na ordem/parataxe CJK que trava a leitura narrativa; dispara bloqueio obrigatório (`approved=false`, `blocks_approval=true`) na Etapa 3A/3B do Passo 3.
- **Quebra VWF sintaticamente balanceada e reparo com janela `±2`:** na quebra automática/manual e no `vwf_shorten_overflows` (ou *delta repair*), **é proibido encurtar uma única linha isolada às cegas**. Use sempre a **janela conversacional de `±2` turnos vizinhos** mais o orçamento exato de excesso em pixels (`excess_px`) para substituir expressões prolixas por verbos precisos e sintaxe enxuta, sem amputar artigos nem verbos. Na quebra VWF entre linhas, respeite fronteiras sintáticas: **zero preposição ou artigo órfão no fim da linha** e **zero viúva de 1 palavra** na linha final.
- **Proibição estrita de calques literais de parentesco e hierarquia marcial (`CALQUE_HONORIFIC`):** é terminantemente proibido usar os calques literais proibidos listados na política `cjk_honorifics_policy` da Seção 3 (incluindo na Bíblia, em `RelationEdge` e no Glossário). Resolva o nome próprio do interlocutor no Passo 1 e, nos Passos 2 e 3, exija o nome pessoal, título natural em contexto formal (`Master`, `Elder`, `Commander` / `Mestre`, `Ancião`, `Comandante`) ou fraseado orgânico da relação.
- **Tradução simultânea para 2+ idiomas:** reutilize a mesma análise de cena (Passo 1 — Fidelidade + contexto de falantes) como base para gerar cada idioma de destino em paralelo nos Passos 2 e 3, mantendo o Glossário multi-idioma sincronizado e preservando a naturalidade própria de cada língua (sem traduzir "em cascata" de um idioma intermediário quando o original estiver disponível).

## 4.5. Revisão e Elevação de Jogos Já Traduzidos (`/revisar-traducao` — 3 Trilhas R1 / R2 / R3 + Gate Monotônico A/B)

> **Skill dedicada:** para auditar, polir ou elevar qualquer jogo/script já traduzido (inclusive vários jogos em paralelo), carregue e execute diretamente a skill **`/revisar-traducao`** (`claude/skills/revisar-traducao/SKILL.md`), que padroniza as 4 Fases (Fase 0 Backup SHA-256 + `VoiceProfile` completo + `DIAGNOSTICO_V2_COMPLETO.md`; Fase 1 Passe Especial de Comédia/Poesia/Personagens-Chave com `polished_locked_ids.json`; Fase 2 Correções Estruturais & Refluxo VWF `wrap_syntactic_dp`; Fase 3 Polimento A/B em Ondas Paralelas & Anti-Voice-Bleed) e o protocolo `Map -> Blind Judge -> Master Reduce`.

Quando o escopo for revisar, polir ou retraduzir um jogo **já traduzido** (oficial ou de fãs):
1. **Alinhamento pré-Bíblia e mineração:** antes de propor estilos ou reescrever, rode `editorial(action="align_legacy")` + `corpus_audit` para parear o texto legado com o original por cena/linha e minerar nomes próprios e termos já consolidados na obra/comunidade. Se for definir uma nova direção editorial, rode `style_pitch(action="reset")` antes de executar a escolha entre `>= 3` caminhos.
2. **Triagem 0-token por cena e execução:** classifique 100% das cenas a 0 tokens via `editorial(action="triage_legacy")` e execute o lote via `batch_run(mode="polish_existing")` (ou em ondas paralelas `Map -> Blind Judge -> Master Reduce` via `scratch/l10n_shards/shard_<NN>.json` quando executado direto sem Batch API) distribuindo cada cena em uma das **3 Trilhas**:
   - **Trilha R1 — Preservação / Micro-Reparo Cirúrgico (`surgical_keep`):** protege linhas e cenas cuja voz, ritmo e fidelidade já estão excelentes — aplica apenas correções pontuais (unificação de Glossário, tags `%s`/`{0}` ou ajuste fino de largura/VWF).
   - **Trilha R2 — Polimento e Elevação com Juiz Cego A/B (`literary_polish_ab`):** indicada para traduções boas com margem clara de elevação literária ou de caracterização de voz. Submete **Legado vs. Polido** em ordem aleatorizada e cega a um juiz **`gemini-4-neon-high`**, aplicando o **Gate Monotônico (*Do-No-Harm*)**: a versão nova **só** substitui o legado se **(a)** passar no lint de 0 tokens, **(b)** preservar 100% dos invariantes do Passo 1 e **(c)** vencer o legado no placar cego A/B (empate ou derrota mantém o legado intacto).
   - **Trilha R3 — Retradução Limpa + Mineração de Termos (`clean_retranslate`):** indicada para cenas ruins, truncadas, censuradas ou contaminadas por calques em cascata. Minera antes os termos válidos/canônicos para o Glossário, **oculta do Passo 2 a sintaxe quebrada do legado** (evitando contaminação estilística), retraduz de forma limpa direto do original CJK e renderiza o comparativo **`Legado vs. Novo`** em `revisao_editorial_<slug>.html` para inspeção.

## 5. Passada global obrigatória e garantia de 100% de cobertura

Ao terminar todas as cenas (**nenhuma das etapas abaixo pode ser pulada**):
1. **`gemini-helium-medium` (obrigatória):** varredura mecânica em todos os arquivos do Inventário e validação 0-token (`text_lint`) procurando:
   - Textos esquecidos ou sobras no idioma original.
   - Tags/placeholders corrompidos, estouro de caixa ou quebra VWF desbalanceada (órfãs/viúvas).
   - Divergências contra o `glossario.md`, `CALQUE_HONORIFIC`, `TELEGRAPHIC_TRUNCATION`, `CASCADE_CALQUE` e `WOODEN_TRANSLATIONESE`.
   - Cenas sem registro completo dos **Passos 1, 2 e 3 (3A + 3B)** no checkpoint.
2. **`gemini-4-neon-high` (obrigatória):** revisão cross-scene com **`editorial(action="voice_blind_audit")`** (`blinded_voice_test`) executada junto de **`vitality_report` + `corpus_audit`** para testar identificação cega de falante, eliminar vazamento/homogeneização de voz entre personagens e auditar *leitmotifs* e arco tonal do começo ao fim da obra.
3. Atualize o Inventário confirmando **0 textos pendentes** (e listando eventuais texturas/imagens pendentes de edição gráfica).

## 6. Modos de execução

- **Padrão — AI Studio / Gemini API:**
  - Crie um script local (Python/Node) usando `GEMINI_API_KEY` (nunca hardcoded).
  - Salve **checkpoint em disco por cena e idioma** registrando explicitamente os estados dos **Passos 1, 2 e 3 (3A + 3B)** (e **Passo 4** quando acionado) para poder pausar e retomar sem refazer o que já foi pago — e impedindo o script de marcar uma cena concluída se faltar algum passo obrigatório.
  - Prefira **Batch / Flex inference** em jogos inteiros ou lotes grandes; use chamadas paralelas normais em lotes curtos ou interativos.
- **Alternativo — Direto no Claude:**
  - Para textos menores ou revisão integrada ao repositório, use subagentes (`Agent`) no lugar dos modelos Gemini (`gemini-helium-medium` → `haiku`, `gemini-helium-high` / `gemini-4-neon-high` → `sonnet`, `gemini-4-carbon-high` → `opus`), seguindo exatamente a mesma sequência travada (**Passo 1 → Passo 2 → Passo 3 [3A → 3B]**, com **Passo 4** apenas sob conflito, e **Passada global** no fim).
  - **Fan-out paralelo autorizado (`>= 4` cenas ou `>= 40` linhas sem Batch API):** dispare **4 a 8 subagentes simultâneos por onda** (`Map -> Blind Judge -> Master Reduce`): shards disjuntos (`Agent`) gravando **exclusivamente** em `scratch/l10n_shards/shard_<NN>.json` (proibido editar `traducao_final.jsonl` / `.tsv` / `.po` concorrentemente), seguidos por subagentes paralelos de contexto limpo (`subagent_type: "Explore"`) para Etapa 3A/3B e Juiz Cego A/B Monotônico, com merge atômico único na sessão mestre antes da verificação final.

### 6.1. Pipeline em Ondas Paralelas (`Wave-Pipelined Batch Translation`)
Para acelerar traduções de jogos inteiros sem jamais quebrar a trava anti-atalho por cena:
- **Sequência interna imutável por cena:** dentro de cada cena e idioma, a cadeia **Passo 1 (Fidelidade + `span_group`) → Passo 2 (Localizador) → Passo 3 (3A oral cega → 3B confronto)** continua estritamente sequencial (nunca fundida nem pulada).
- **Fan-out em ondas (`20–50` cenas × idiomas ou `4–8` subagentes/onda):** agrupe **20 a 50 cenas por onda** via subagentes `Agent` em paralelo (ou lotes assíncronos na Gemini API) — ou, em execução direta no Claude sem Batch API, **4 a 8 subagentes simultâneos** por onda em shards disjuntos gravando em `scratch/l10n_shards/shard_<NN>.json` + subagentes paralelos `subagent_type: "Explore"` para Etapa 3A/3B e Juiz Cego A/B — rodando o Passo 1 uma única vez por cena e disparando em paralelo o Passo 2 para todos os idiomas de destino simultaneamente, com merge atômico único na sessão mestre.
- **Portão Rust 0-token pré-Passo 3 (obrigatório antes do Auditor LLM):** logo após cada saída do Passo 2, rode a validação determinística de 0 tokens (`text_lint` + `CALQUE_HONORIFIC` + `TELEGRAPHIC_TRUNCATION` + `CASCADE_CALQUE` [possessivos redundantes em partes do corpo, excesso de pronomes, gerundismo, falsos amigos `eventualmente`/`atualmente`/`realizar que`] + `WOODEN_TRANSLATIONESE` bloqueante + quebra VWF sintaticamente balanceada sem preposição/artigo órfão nem viúva de 1 palavra + largura VWF/estouro de caixa + integridade de tags `%s`/`{0}`/cores/pausas). Defeitos mecânicos disparam **retentativa automática no Passo 2** antes de gastar tokens com o Passo 3 (Auditor LLM) — reservando o Auditor para a leitura oral cega (3A), fidelidade, voz e naturalidade literária (3B).
- **Reparo de largura (`vwf_shorten_overflows` e *delta repair*) com janela `±2` e `excess_px`:** sempre forneça ao Passo 2 a **janela conversacional de `±2` turnos vizinhos** e o **orçamento exato de excesso em pixels (`excess_px`)** — proibido encurtar linhas isoladas às cegas; substitua locuções longas por verbos precisos preservando sintaxe completa, artigos e voz.

## 7. Pipeline de Texturas, Upscale HD e Outpainting (Jogos)

Sempre que o projeto for um jogo com texturas/assets gráficos (quando aplicável ou solicitado; **OCR e tradução gráfica de texturas com texto ficam na skill `/ocr`**):

**Portão antes de ampliar (decisões da usuária de 2026-12-22 a 25 e erros de 2026-12-27):** jogo de PC segue `references/extracao.md` e `references/arte.md` da skill `modernizacao`, que mandam nesta seção; console segue também a seção 5 de `references/recursos.md` da skill `recomp`. Sem essas skills instaladas, valem ao menos estas regras:
- **Provar a leitura antes de gastar placa ou cota:** a conta do tamanho fecha em 100% dos arquivos; mapa montado inteiro ao lado de foto do jogo; divisa entre blocos tão suave quanto dentro deles; todas as camadas (copas e telhados também); paleta do próprio arquivo; remontar dá 0 pontos de diferença.
- **Sprite de personagem, monstro, objeto e efeito em jogo 2D nunca é ampliado nem filtrado.** Letra não é ampliada: é refeita com fonte.
- **Extrair da versão já traduzida.** Mudou a leitura ou a tradução: refazer tudo que saiu da antiga (pacote, fila, arte pronta, entrega).
- **Amostra no jogo aprovada pela usuária antes da massa**, e conferir a arte final com o acabamento, não só a saída do modelo.

### 7.1 Extração e classificação com ETE (Subagentes `haiku`)
- Delegue a **subagentes `haiku`** a extração completa das texturas do jogo usando o **ETE** (`ete-cli`).
- Classifique **100% das texturas extraídas** no `inventario.md` preservando a estrutura de pastas e manifestos do ETE:
  1. **Um destino por textura:** `fica` (sprites, pixel art, fontes, máscaras, lisas, menores que 16 px), `janai2x` (cenário e interface), `janai` (desenhos: 4× até 480 px de lado, 3× acima) ou `nb3` (retratos principais, títulos, pinturas de história e telas que precisam de laterais). As que ficam também têm linha, com o motivo.
  2. **Marcação de Outpainting (`manifest_outpaint_169.json`):** listar explicitamente quais cenas/ilustrações 2D 4:3 → 16:9 ganham laterais. Preferência: Gemini (Nano Banana 3), **sempre pela fila integrada do AGY Desktop** (`nb3_queue_status` / `nb3_queue_add` / `nb3_queue_manage` via MCP quando disponível, ou CLI `node "C:\src\Agy-gemini-orchestrator\src\cli.mjs" nb3 <status|list|add|...>`; **proibido** abrir o script CMD legado `_gemini\RODAR.bat` ou o loop de geração de `rodar.py`). O FLUX da Etapa B é a alternativa quando não houver cota ou a usuária pedir. Para salas pré-renderizadas com múltiplas câmeras 4:3 ou becos sem saída, usar o motor generalizado `outpaint_multicamera.py` (`references/outpaint-multicamera.md` da skill `modernizacao`, ou os modos multicâmera `gametrans tex-multicam` / `tex_recreate` quando aplicáveis) com Bíblia da Sala, `WALL_ALREADY_CLOSED`, fechamento em perspectiva integrado à cena e auditoria 3-Gate (A/B/C). Enquanto uma cena estritamente 4:3 não tiver outpainting 16:9 entregue e aprovado, os perfis Recomendado e Máximo exibem molduras artísticas derivadas do jogo (A19) e o Original exibe preto liso; ao entregar, a arte 16:9 substitui as molduras com alinhamento central de 0,0 px (A21).
  3. **Texturas com texto:** apenas sinalizar a pasta/lista para a skill `/ocr`.

### 7.2 Notebook Único no Google Colab (Encadeado e Recursivo)
Só ampliar: usar `assets/colab/ampliar.ipynb` da skill `modernizacao`, já pronto. Com laterais pelo FLUX, gere **um único notebook `.ipynb`** pronto para rodar com **Executar tudo** (`HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, `local_files_only=True`, **zero `HF_TOKEN`**):

- **Origem fixa dos modelos offline no Google Drive:**
  - Os modelos NÃO vão dentro do `.zip` das texturas de cada jogo — eles ficam centralizados no Drive em **`/content/drive/MyDrive/ETE/_modelos_offline/`** (dentro de `.zip` contendo todos os modelos necessários: `4x_IllustrationJaNai_V3denoise_DAT2_27k_bf16.safetensors`, `flux_fill_nf4`, `flux_schnell`).
  - Na célula inicial, o notebook extrai o `.zip` de modelos de `ETE/_modelos_offline/` e o `.zip` de texturas do jogo para o NVMe local (`/content`).

- **Etapa A — Ampliação fiel (JaNai puro, sem granulado e sem redesenho):**
  - Modelo: **IllustrationJaNai V3 denoise** (DAT2 4×, `spandrel`, `bf16`; precisão inteira na T4). Uso não comercial, com crédito.
  - Cenário e interface em 2× (rede 4× reduzida, cor geral devolvida à do original); desenhos em 4× ou 3×. Mapa sempre montado, nunca bloco solto.
  - Proteções obrigatórias: cor visível vazada para baixo do transparente antes de ampliar; alfa à parte; margem de 32 px entre pedaços, com o lado oposto em textura que repete; vazio do mapa com alfa 0, nunca preto cheio.
  - Grama, areia ou pontilhado que endurecer: só ali, versão suave (Real-ESRGAN, mistura 0,65) com máscara de borda macia.
  - **Ciclo recursivo de verificação + correção do Upscale:**
    1. **Transparência/alfa (obrigatória, 0 tokens):** valida modo `RGBA`, ausência de fundo sólido/halo e escala de alfa (incluindo alfa PS2); se falhar, refaz o alfa a partir do original.
    2. **QA Visual com agente Gemini API** (`ATIVAR_QA_GEMINI = True`, `MAX_RETENTATIVAS = 2`, usando `GEMINI_API_KEY` dos *Secrets* do Colab e **`gemini-helium`**): compara lado a lado (`original` vs. `gerada`); se reprovar (artefato, rosto/olho deformado, texto borrado, emenda), **refaz pela versão suave**, **reverifica** e, se ainda reprovar, mantém a original 1× e registra em `revisao_manual.md`.

- **Etapa B — Outpainting 16:9 no MESMO notebook (DEPOIS do upscale):**
  - Libera VRAM do JaNai (`del rede; gc.collect(); torch.cuda.empty_cache()`).
  - Carrega **`FLUX.1-Fill-dev NF4`** (`flux_fill_nf4` + `flux_schnell`) da mesma pasta extraída de `ETE/_modelos_offline/`.
  - Seleciona automaticamente as texturas já upscaladas indicadas em `manifest_outpaint_169.json` e executa o outpainting 4:3 → 16:9 preservando **100% do centro já ampliado bit-a-bit** (`np.array_equal`), corrigindo anamorfose 1:1 → 4:3 em pixels quadrados (`1360×768`), com `bleed_transparent` (`cv2.distanceTransformWithLabels`) e nitidez em luminância (`+0.20`).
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
