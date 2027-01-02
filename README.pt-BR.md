<p align="center">
  <img src="assets/logo.png" width="148" alt="Logo do AGY Toolkit" />
</p>

<h1 align="center">AGY Toolkit</h1>

<p align="center">
  <strong>Mega-Plugin Unificado do Antigravity para Windows (PT-BR / EN)</strong><br/>
  Monitor ao vivo (MCP App) · Atalhos do Windows no chat · Roteador dinâmico de modelos · Compressão de mídia · Guarda de KV cache e inbox <code>agy-memory</code> · <code>agy-engine</code> nativo (<code>agy-search</code>, <code>agy-find</code>, <code>agy-media</code>, <code>agy-slim</code>, <code>agy-guard</code>, <code>agy-review-gate</code>, <code>agy-code</code>, <code>agy-memory</code>, <code>agy-lab</code>) · <code>agy-probe</code> &amp; <code>agy-vision</code> portáteis · 14 skills de workflow
</p>

<p align="center">
  <img src="https://img.shields.io/badge/vers%C3%A3o-2.3.0-3b82f6?style=flat-square" alt="Versão 2.3.0" />
  <img src="https://img.shields.io/badge/plataforma-Windows-0ea5e9?style=flat-square" alt="Windows" />
  <img src="https://img.shields.io/badge/idiomas-PT--BR%20%7C%20EN-22c55e?style=flat-square" alt="Idiomas PT-BR | EN" />
  <img src="https://img.shields.io/badge/node-%3E%3D22.5-8b5cf6?style=flat-square" alt="Node >=22.5" />
  <img src="https://img.shields.io/badge/PowerShell-7%2B-1e40af?style=flat-square" alt="PowerShell 7+" />
  <img src="https://img.shields.io/badge/testes-128%2F128%20passando-16a34a?style=flat-square" alt="Testes 128/128 passando" />
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>Português (BR)</strong>
</p>

---

## Tour Visual

### Monitor ao Vivo — Tema Claro (PT-BR) + Banner de 1ª Configuração
Alterne instantaneamente entre **PT** e **EN** no topo do painel. Se alguma dependência estiver ausente, o monitor exibe o banner de configuração inicial com botões **Instalar faltantes** e **Copiar comando**:

<p align="center">
  <img src="assets/screenshots/monitor-pt-light.png" alt="AGY Toolkit Monitor ao Vivo — Tema Claro (PT-BR) com banner de dependências faltantes" width="900" />
</p>

### Monitor ao Vivo — Tema Escuro (Inglês, Visão Completa)
Feed em tempo real de hooks e servidores MCP, KPIs de economia de mídia, fila de build, subagentes ativos, background tasks, plano de energia do Windows, inbox do `agy-memory`, saúde nativa 9/9, controles e configurações rápidas:

<p align="center">
  <img src="assets/screenshots/monitor-en-dark.png" alt="AGY Toolkit Monitor ao Vivo — Tema Escuro (Inglês)" width="900" />
</p>

### Painel Lateral de Controles, Carbon Loop &amp; Atalhos do Windows

<table>
  <tr>
    <td width="48%" align="center" valign="top">
      <strong>Controles &amp; Configurações Rápidas (Painel Lateral)</strong><br/><br/>
      <img src="assets/screenshots/monitor-controls-en.png" alt="Controles e Configurações Rápidas no painel lateral 420px" width="340" />
    </td>
    <td width="52%" align="center" valign="top">
      <strong>Aba Carbon Loop (Ciclos ao Vivo &amp; <code>/analise</code> Pós-Sessão)</strong><br/><br/>
      <img src="assets/screenshots/monitor-carbon-loop.png" alt="Aba Carbon Loop do AGY Toolkit com controles do servidor e revisão pós-sessão" width="370" />
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center" valign="top">
      <strong>Atalhos Inline no Chat (<code>abrir-windows</code>)</strong><br/><br/>
      <img src="assets/screenshots/windows-shortcuts.png" alt="Card inline para abrir arquivos e pastas no Windows" width="520" />
      <br/><br/>
      <sub>Abra relatórios HTML, imagens, arquivos ou pastas locais direto no navegador/app padrão ou no Windows Explorer — direto da conversa, em português ou inglês.</sub>
    </td>
  </tr>
</table>

---

## Todos os Recursos do Plugin

O AGY Toolkit reúne **8 servidores MCP**, **6 hooks de ciclo de vida** (incluindo snapshot de workspace no `SessionStart`), **2 MCP Apps interativos**, **14 skills de workflow** e um **instalador automatizado para Windows** em um único pacote.

### 1. Monitor ao Vivo (`modules/dashboard/` → `agy-toolkit_router/abrir_monitor`)
- **Bilíngue (`PT-BR` / `EN`):** botão **PT | EN** no cabeçalho + modo `Automático` salvo em `~/.gemini/config/agy-toolkit.json` e compartilhado com o card `abrir-windows`.
- **Feed Unificado (`modules/shared/activity.mjs`):** atualização ao vivo a cada 2,5s com filtros por módulo, busca instantânea, redação automática de tokens/segredos e rotação segura de logs.
- **Ambiente ao Vivo (`modules/dashboard/lib/runtime.mjs`):** lê o estado local do Antigravity (`<5ms` em cache) exibindo processos da fila de build, subagentes ativos (papel, tipo, modelo, sessão), background tasks/timers fora da fila e o plano de energia / trava de GPU do Windows.
- **Métricas Offline de Sessão (`modules/dashboard/lib/transcript_metrics.mjs`):** analisa os `transcript.jsonl` locais recentes (`cache hit`, `turnos / 10 ops`, `stalls >60s`, retorno médio de tools) direto no card de Saúde e no diagnóstico.
- **Saúde do Ambiente e 1ª Configuração:** monitora todas as **9/9 verificações nativas AGY** (`agy-search`, `agy-find`, `agy-code`, `agy-vision`, `agy-probe & desktop`, `agy-media`, `agy-lab`, `agy-memory & inbox`, `agy-slim & guard`, com fallback opcional para ferramentas legadas), exibindo botão para instalar automaticamente tudo que faltar.
- **Integração Carbon Loop (`modules/dashboard/lib/carbon_loop.mjs` + `ls-bridge.json`):** pareamento *Zero-Config* com o [Agy-gemini-orchestrator](https://github.com/maliquem/Agy-gemini-orchestrator) — ponte automática `ls-bridge.json`, botão **Ligar/Desligar servidor** em 1 clique com verificação ao vivo em `/healthz`, cópia da **URL MCP** e do Pairing Code, detecção real de Tailscale Funnel + ativação em 1 clique, painel compacto de **Configuração Rápida** (`publicUrl`, `defaultExecutor` de Pareto e opção `Auto /analise pós-sessão`) e card de revisão `/analise` pós-sessão em cada ciclo.
- **Controles, Configurações Rápidas e Diagnóstico:** liga/pausa `Model Router`, `Media Slim`, `Cache Guard` e `Inbox agy-memory`; ajusta limite de alerta do KV cache (`80K`–`200K`), borda máxima do Media Slim (`768px`–`1920px`) e teto do Router (`Hydrogen High` → `Helium XHigh` → `Neon High` → `Neon XHigh` → `Carbon High`); abre pastas de config/logs no Explorer; e copia relatório de diagnóstico (incluindo status do Carbon Loop) sem segredos em 1 clique.

### 2. Abrir no Windows (`modules/abrir-windows/` → `agy-toolkit_windows`)
- `mostrar_atalhos`: exibe card compacto inline no chat com botões **Abrir no Navegador / App Padrão**, **Abrir no Explorer** e **Copiar** (aceita parâmetros em português e inglês).
- `abrir_externo`: abre o arquivo no app padrão do Windows (protegido contra injeção de shell via variável de ambiente) ou seleciona no Explorer (`explorer.exe /select`).

### 3. Model Router Dinâmico (`modules/model-router/` → `agy-toolkit_router` + `PreToolUse`)
- Classifica tarefas em **português e inglês** nas **5 combinações automáticas de Pareto de engenharia** (`Helium Medium` → `Hydrogen High` → `Helium XHigh` → `Neon High` → `Neon XHigh`, roteando `/desempenho`/hot-path, features de alto rigor visual/interpolação/DSP/gráficos, storage transacional `MVCC`/`WAL`/`snapshot isolation`, causa raiz/bugs sutis em código, `/analise` assimétrico padrão, `/auditoria` 1ª marcha em repos/módulos gerais e 1º retry para `Neon High`, e reservando `Neon XHigh` estritamente para recomp/Vulkan/GS/SPU2, concorrência extrema/deadlocks/race conditions/UB, segurança/cripto, `/auditoria` 2ª marcha em sistemas críticos ou `[audit-max]`/`auditoria pré-release máxima`, `/analise` crítico ou sob pai `Neon XHigh` e 2º retry após falha em `Helium XHigh` ou `Neon High`; features visuais/DSP sobem para `Neon XHigh` quando combinadas com GPU baixo nível/Vulkan/recomp) mais **3 níveis Gemini de Pareto em tradução literária** (`Helium High` em ~88% das cenas gerais/encurtamento VWF, `Neon High` em cenas-chave/revisão global cross-scene/votos do Passo 4 e `Carbon High` — modelo mais avançado no Gemini — na Bíblia/Glossário e em poesia/piadas/trocadilhos, deixando Claude estritamente opt-in via `[use-claude]`). Fora da Bíblia e de poesia/piadas/trocadilhos, `Carbon High` continua estritamente opt-in (`[use-carbon]` ou 3ª tentativa após falha em Neon) com migração retrocompatível automática de configs legadas para a escala `0..5` (`tierScaleVersion: 2`). Subagentes de `/analise` de código usam **roteamento assimétrico cross-model** em vez de `Model: "inherit"` cego (Tier 0/micro-edições/docs/CSS puro → `Hydrogen High`; workers `Hydrogen High` multi-arquivo/`Helium XHigh`/`Neon High`/pai Carbon → `Neon High`; pai `Neon XHigh` ou domínios críticos → `Neon XHigh`), enquanto sessões Claude ativas mantêm herança segura (`Model: "inherit"`) apenas em `/analise` de tradução literária (com fallback para `Neon High`/`Neon XHigh` se a cota esgotar).
- Intercepta `invoke_subagent`, `swarm add`, CLI `agy` e chamadas HTTP `ConversationService/CreateConversation` via `PreToolUse` selecionando o enum exato do subagente (`flash`, `Gemini Hydrogen (High)`, `Gemini Helium (High)`, `Gemini Helium (XHigh)`, `Gemini Neon (High)`, `Gemini Neon (XHigh)`, `Gemini Carbon (High)` ou `inherit` apenas no `/analise` de tradução literária em sessão Claude ativa).
- Respeita `[keep-model]` / `[no-route]`, sessões de benchmark A/B, `[use-carbon]`, `[use-claude]`, padrão `flash` (`Helium Medium`) do subagente `browser` e teto `flash` para QA visual de UI e QA determinístico `agy-vision`.
- Tools MCP: `route_prompt` (simulação), `open_session` (`CreateConversation` roteado) e `routing_stats`.

### 4. Media Slim (`modules/media-slim/` → `PreInvocation` + `PreToolUse`)
- **`PreInvocation` em uploads:** comprime silenciosamente imagens, vídeos e áudios pesados em `.user_uploaded/` via FFmpeg, com controle idempotente e fixação `[full-res]`.
- **`PreToolUse` em `read_file`:** redireciona imagens grandes (`>1280px`) para previews em cache mantendo os originais **100% intactos byte a byte** (preserva canal alfa RGBA de PNG/WebP e ignora pastas `ocr`, `gold`/`dourada` e `full-res`).

### 5. Inbox &amp; Guarda de KV Cache (`modules/inbox-and-cache-guard/` → `PreInvocation` + `PreToolUse`)
- **Inbox `agy-memory`:** alerta sessões interativas (nunca subagentes) quando há mensagens pendentes entre projetos para o workspace aberto (emite `[agy-memory inbox]`, com migração única automática do SQLite legado `ai-memory`).
- **Guarda de TTL de 5 min do KV Cache:** mede o contexto total (`input_tokens + cache_read_tokens`, zerando corretamente após `CHECKPOINT` do `/compact`) e avisa antes de comandos longos em sessões pesadas (`>120K` padrão).
- **Extrator de Micro-Skills (`extract-micro-skills.mjs`):** analisa transcripts e extrai padrões recorrentes de erro→correção para `.agents/micro-skills.md`.

### 6. Dev Toolbox (`modules/dev-toolbox/` → `agy-toolkit_tools`)
| Tool | Função |
| :--- | :--- |
| `fast_search` | Busca texto/regex com `agy-search` nativo (`agy-engine`, com fallback `rg`/`fd`, `eager: true`), modo simples ou lote `queries[]` (até 15 consultas mistas `regex`, `text`, `glob` e `git` somente leitura), teto `<8KB` e *spill-on-overflow* (`spillPath`). |
| `fast_find` | Listagem rápida de arquivos/pastas com `agy-find` nativo (`agy-engine`, com fallback `fd`, `eager: true`, substitui `Get-ChildItem`/`ls`) com *spill-on-overflow*. |
| `quick_outline` | Outliner multi-linguagem sem dependências (`outline` / `skeleton`) para 1–25 arquivos (JS/TS, Python, C/C++/Rust/Go/Java/C#, PowerShell, Shell, HTML/Vue/Svelte, CSS, MD, JSON/YAML/TOML) abaixo de `8.6KB` com *spill-on-overflow*. |
| `data_query` | Lê JSON, JSONL, CSV e TSV sem Python avulso (`eager: true`), em um arquivo ou num glob: estrutura, filtros, campos escolhidos, contagem por grupo com soma/média/mín/máx e ordenação. A resposta fica abaixo de `12KB`. |
| `img_inspect` | Inspeciona até 24 imagens em 1 chamada: transparência RGBA, bbox não-transparente, cores mais frequentes e diff numérico contra referência dourada, na imagem inteira ou numa região. `saveTo` recorta, reduz e converte. |
| `img_contact_sheet` | Gera grade rotulada (`<=1280px` com fundo xadrez) de 1 a 16 imagens para QA visual em 1 leitura. |
| `bin_inspect` | Detecta cabeçalhos (`ELF`/`TIM`/`TIM2`/`ISO9660`/`BIN2352`/`PNG`/`RIFF`), hexdump, unpack `struct` (um registro ou uma tabela), busca de vários padrões hex ou texto de uma vez e strings ASCII/UTF-8/Shift-JIS. |
| `read_session_clean` | Lê o `transcript.jsonl` de outra conversa pelo UUID removendo thinking/ruído (~80% menos tokens). |

### 7. Recomp Lab (`modules/recomp-lab/` → `agy-toolkit_lab` + `scripts/preparo-medicao.ps1`)
| Tool / Script | Função |
| :--- | :--- |
| `queue_status` | Consulta instantânea da fila `%LOCALAPPDATA%\fila-build` (pontos, rodando/esperando e histórico). Com `jobId`, espera uma tarefa longa e devolve o resultado. |
| `build_and_test` | Roda builds/testes pela `fila-build.ps1 -Resumo` retornando JSON enxuto (erros únicos, avisos, cauda, log) com encerramento completo da árvore em timeout. Depois de 150 s, esta ferramenta, `game_smoke` e `perf_run` respondem com um `jobId` e continuam rodando, então o limite de 3 minutos por chamada do app não mata mais o build. |
| `game_smoke` | Roda um roteiro (`esperar 120`, `apertar start`, `foto tela.png`) num jogo psxrecomp (PS1) ou PS2Recomp oculto e no mudo via `agy-engine v1.0.0` nativo (`lab-smoke` + `lab_image`, com fallback para `jogo.py`/`imagem.py` se houver override da usuária ou `AGY_ENGINE_DISABLE=1`), com diff dourado opcional; a porta `4370` é recusada. Jogos de PS1 precisam de `PSX_DEBUG_TOOLS=ON` e jogam numa cópia temporária dos saves; os de PS2Recomp usam o memory card real. |
| `perf_run` | Encadeia `preparo-medicao.ps1` (30 s de CPU/GPU livres + plano de energia + trava de GPU) + `fila-build.ps1 -Sozinho` + `agy-engine v1.0.0` nativo (`lab-measure`: Mann-Whitney U exato por DP, Wilcoxon pareado ABAB `wilcoxon_p` e Hodges-Lehmann, com fallback para `medir.py` em override ou `AGY_ENGINE_DISABLE=1`), garantindo restauração de energia/GPU ao terminar ou dar timeout. |

**Prioridade baixa:** tudo que a fila abre roda em `BelowNormal`, e os agentes também são baixados ao começar a sessão, para o PC continuar usável com a CPU em 100%. Medição (`sozinho`, tipo `Medição`) fica em prioridade normal. `scripts/pc-leve.ps1` baixa o que já estiver aberto; `-Normal` desfaz.

### 8. Inteligência de Código Poliglota `agy-code` (`modules/shared/ripwire-launcher.mjs` → `agy-toolkit_code`)
- Servidor MCP nativo em Rust puro (zero-`cc`) com 15 verbos embutido no `agy-engine mcp-code` (`for`, `find_symbol`, `find_referencing_symbols`, `fetch_body`, `impact`, `affected`, `slice`, `edit_check`, `quality_delta`, `doc_drift`, `batch`, além de `ffi_bridge`, `recomp_symbol_map`, `diff_callers` e `context_pack`) cobrindo 8 famílias de linguagens (Rust, C/C++, JS/TS, Python, PowerShell, shaders WGSL/HLSL/GLSL, GDScript e tabelas/overlays de recomp PS1/PS2) com cache incremental em disco + memória quente.
- Roteia automaticamente para o `agy-engine` por padrão, mantendo fallback opcional para `ripwire.exe` legado via `RIPWIRE_FORCE_LEGACY=1`, `AGY_ENGINE_DISABLE=1` ou `RIPWIRE_BIN`.

### 8b. Memória Dual-Hemisfério Nativa `agy-memory` (`modules/shared/agy-memory-launcher.mjs` → `agy-toolkit_memory`)
- Servidor MCP nativo em Rust puro (zero-`cc`) com 9 ferramentas embutido no `agy-engine mcp-memory` (`memory_search`, `memory_zoom`, `memory_timeline`, `memory_about`, `memory_vaccine`, `memory_inbox`, `memory_message_pop`, `memory_message_send`, `memory_stats`), aposentando o daemon externo `ai-memory.exe` e a porta `:49374`.
- **Hemisfério episódico**: leitores incrementais com marca-d'água para transcrições Antigravity, `state.json` do Carbon Loop e logs do Claude Code; Refusal Shield; quantização binária 1-bit 768-d com shortlist `POPCNT` + rerank assimétrico via LUT 256 bytes + BM25 RRF; pistas isoladas (`transcript`, `tool`, `document`, `procedural`); cadeia temporal `since_top`; escultor de tokens `leanReply`; detector `Repeats` entre sessões; e `memory_about` acoplado em processo ao `agy-code`.
- **Hemisfério procedural**: inbox tipada entre projetos com migração única não-destrutiva do `memory.sqlite` legado, vacinas assinatura-de-erro → correção verificada e fatos compactos no `SessionStart` sem quebrar o KV cache.

### 9. QA Determinístico `agy-vision` Portátil (`modules/shared/agy-vision-launcher.mjs` → `agy-toolkit_vision`)
- Servidor MCP determinístico de QA visual, áudio e localização com **13 tools** (`av_verify_visual`, `av_capture_html`, `av_setup_ocr`, `av_check_dump`, `av_run_scene`, `av_run_batch`, `av_suite_status`, `av_diff_golden`, `av_promote_golden`, `av_build_gallery`, `av_check_l10n`, `av_plan_l10n`, `av_ocr_status`) para auditar capturas `--qa-dump` (`.rqabuf` intermediários da GPU, `.wav` IEEE Float32 pré-clamp e `manifest.json`) e capturas `.png` de localização com leitura transparente, PaddleOCR ONNX dinâmico, regras `L10N_*`, integração com `gametrans` (`insert_qa_vision` + gate pré-`xdelta`), pranchas diagnósticas 2×2 (`diag_<RULE_ID>.png`) e gate anti-atalho em `qa_ledger.redb` — complementando `img_inspect` e `img_contact_sheet`.
- Seleciona automaticamente o `agy-vision.exe` mais recente (`mtime`) entre instalações locais (`%LOCALAPPDATA%\Programs\agy-vision`, Cargo, WinGet) e o build release do repo irmão `agy-vision` (`AGY_VISION_BIN` tem prioridade máxima; fallback no `PATH`).

### 9b. `agy-probe v1.0.0` + `agy-desktop` sem foco (`modules/shared/agy-probe-launcher.mjs` → `agy-toolkit_probe`)
- Servidor MCP nativo em Rust com 7 tools (`probe_binary`, `probe_dir_audit`, `probe_run`, `probe_window`, além de `probe_ui_tree`, `probe_ui_act` e `probe_ui_batch`): lê e opera apps nativos do Windows sem roubar foco e sem gravar snapshots em disco (ring buffer `@s<snap>:e<id>` em memória, fallback offscreen `PrintWindow` + `agy-vision` para janelas GPU e proteção `POLICY_DENIED` embutida).

### 10. 14 Skills de Workflow (`skills/`)
| Skill | Descrição |
| :--- | :--- |
| `agent-desktop` | Lê e opera apps nativos do Windows pela árvore de acessibilidade sem fotos e sem roubar o foco. |
| `analise` | Revisão obrigatória pós-sessão (worktree antes de avaliar/merge), pós-commit e pré-merge aplicando o padrão implícito de **Qualidade Máxima e Otimização por Padrão (Anti-MVP)** via subagente `research` de contexto limpo com roteamento assimétrico cross-model (Tier 0/micro-edições/docs/CSS puro → `Hydrogen High`; `Hydrogen High` multi-arquivo/`Helium XHigh`/`Neon High`/pai Carbon → `Neon High`; pai `Neon XHigh` ou domínios críticos → `Neon XHigh`; pai Claude ativo herda em tradução literária), rodando `ponytail-review` + **Barra de Qualidade e Otimização** + guias de linguagem + pré-check `ripwire` e corrigindo todos os achados confirmados na sessão mestre. |
| `auditoria` | Auditoria completa do repositório (bugs, segurança, gargalos, bloat) com **política de 2 marchas** (`Neon High` 1ª marcha em repos/módulos gerais; `Neon XHigh` 2ª marcha em sistemas críticos ou `[audit-max]`/`auditoria pré-release máxima`), registrada em `docs/AUDITORIA.md`. |
| `compactar` | Prepara âncora enxuta com decisões, caminhos e pendências antes de rodar `/compact`. |
| `desempenho` | Estudo de CPU/GPU baseado em medição e ficha de ataque curta antes de otimizar. |
| `documento` | Padrão sucinto de documentação técnica otimizado para leitura por modelos de IA. |
| `frontend-design` | Design de interface de alto rigor para web, desktop nativo (Rust GPUI, Iced wgpu, Slint, Direct2D) e shaders WGSL, com física de contraste OKLCH + APCA/WCAG e auditoria determinística `audit_ui_slop.py`. |
| `inserir-iso` | Reinserção validada de traduções em ISO/BIN+CUE (largura real em pixels VWF, LBA/ECC, texturas 1x/4x, smoke test visual, `.xdelta`/`.ppf`). |
| `modernizacao` | Modernização completa de jogos antigos de PC (reconhecimento do motor, HD/4K sem borda/DPI, 16:9 nativo e molduras artísticas, movimento suave *Split-Rate*, menu do mod responsivo com mouse e controle, kit C++ DirectDraw, arte ampliada, instalador reversível e especificações canônicas `EXIGENCIAS.md` / `ENTREGA_DOS_JOGOS.md`). |
| `ocr` | Pipeline de OCR, tradução gráfica RGBA e formulário HTML interativo lado a lado para revisão manual. |
| `recomp` | Leva um jogo de console do disco ao programa nativo de PC: raio-X da imagem (`disco.py`), escolha da ferramenta, 13 fases com portão, 79 exigências com prova (`painel.py`), 11 guias (PS1, PS2, outros consoles, fidelidade, armadilhas, testes, recursos, tradução, lançamento) e conferência do pacote contra o disco (`confere_pacote.py`). |
| `revisar-traducao` | Auditoria e elevação de traduções existentes em 4 fases (diagnóstico v2 0-token, passe especial de comédia/poesia/personagens-chave, refluxo VWF sintático e polimento A/B em ondas paralelas `Map -> Blind Judge -> Master Reduce`), com suporte a múltiplos jogos em paralelo. |
| `traducao` | Pipeline completo de localização narrativa (Bíblia + Glossário, divisão de modelos, QA de texturas e pacotes prontos). |
| `watcher` | Supervisor objetivo só-leitura pós-tarefa que confere diff real, saídas de teste e critérios de aceite. |

---

## Dependências e Referências de Terceiros

Na **primeira instalação**, `scripts/install.ps1` verifica todas as dependências abaixo e pergunta se você quer instalar todas as faltantes automaticamente (com **validação SHA-256** nos downloads do GitHub).

### Pré-requisitos de Runtime
| Dependência | Versão Mínima | Papel | Referência |
| :--- | :--- | :--- | :--- |
| **Node.js** | `>= 22.5` (`node:sqlite`) | Executa todos os servidores MCP, hooks, backend do monitor e testes | [nodejs.org](https://nodejs.org/) |
| **PowerShell** | `7.0+` (`pwsh`) | Executa `install.ps1`, `uninstall.ps1`, `preparo-medicao.ps1` e scripts do lab | [PowerShell/PowerShell](https://github.com/PowerShell/PowerShell) |
| **Python** | `3.10+` | Executa `img_helper.py` (`Pillow`) e scripts opcionais do Recomp Lab | [python.org](https://www.python.org/) |
| **WinGet** | Nativo do Windows 10/11 | Instala automaticamente pacotes CLI nativos (`rg`, `fd`, `ffmpeg`, `Python`) | [microsoft/winget-cli](https://github.com/microsoft/winget-cli) |

### Dependências Instaladas Automaticamente (9 no `install.ps1` · 9 na Saúde ao Vivo)
| Dependência | Usada Por | Instalação Automática (`install.ps1`) | Referência Oficial |
| :--- | :--- | :--- | :--- |
| **ripgrep (`rg`)** | `dev-toolbox` (`fast_search`) | `winget install -e --id BurntSushi.ripgrep.MSVC` | [BurntSushi/ripgrep](https://github.com/BurntSushi/ripgrep) |
| **fd (`fd-find`)** | `dev-toolbox` (`fast_find`) | `winget install -e --id sharkdp.fd` | [sharkdp/fd](https://github.com/sharkdp/fd) |
| **FFmpeg** | `media-slim` (compressão de imagem/vídeo/áudio) | `winget install -e --id Gyan.FFmpeg` | [ffmpeg.org](https://ffmpeg.org/) |
| **Pillow (`PIL`)** | `dev-toolbox` (`img_inspect`, `img_contact_sheet`) | `python -m pip install --upgrade --use-feature=truststore pillow` (com fallback) | [python-pillow.org](https://python-pillow.org/) |
| **ripwire** | `agy-toolkit_code` (MCP de símbolos/impacto C++/Rust) | Release oficial GitHub + SHA-256 → `%LOCALAPPDATA%\Programs\ripwire` | [redhat-et/ripwire](https://github.com/redhat-et/ripwire) |
| **agy-vision (QA MCP)** | `agy-toolkit_vision` (MCP determinístico `.rqabuf` + DSP Float32) | `cargo install` do checkout irmão `agy-vision` ou GitHub (`-j 2 --locked`, com fallback de release) | [maliquem/agy-vision](https://github.com/maliquem/agy-vision) |
| **agy-memory (`ai-memory` aposentado)** | `agy-toolkit_memory` + `inbox-and-cache-guard` + Inbox do Monitor | Nativo no `agy-engine` (`ai-memory.exe` externo só com `-LegacyExternalTools`) | Nativo `agy-engine` |
| **RTK (Rust Token Killer)** | Compactação de saída de shell + `%APPDATA%\rtk\config.toml` | Release oficial GitHub + SHA-256 + `rtk init -g --agent antigravity` | [rtk-ai/rtk](https://github.com/rtk-ai/rtk) |
| **Ponytail (modo Full)** | Skills `analise` (`ponytail-review`) e `auditoria` (`ponytail-audit`) | `agy plugin install https://github.com/DietrichGebert/ponytail` + regras modo Full | [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) |

### Ecossistema Recomendado e Scripts Opcionais
| Projeto | Finalidade | Referência |
| :--- | :--- | :--- |
| **Antigravity Quota Guard (`agy-guard`)** | Proteção de contexto/cota (`config-templates/agy-guard.json`) | [Yaraill/antigravity-quota-guard](https://github.com/Yaraill/antigravity-quota-guard) |
| **Antigravity Usage Monitor** | Barra superior ao vivo de tokens/s e uso semanal | [yuhuan-dev/antigravity-usage-monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor) |
| **Seus próprios scripts do Recomp Lab** *(opcional)* | `medir.py`, `jogo.py`, `imagem.py` ou `preparo-medicao.ps1` em `~/.claude/scripts/` | Usados no lugar das cópias que vêm em `modules/recomp-lab/scripts/` e `scripts/`. Um `fila-build.ps1` ali substitui a fila embutida e precisa aceitar `-Resumo` |

---

## Instalação e Configuração Inicial

Clone o repositório e rode o instalador:

```powershell
git clone https://github.com/maliquem/agy-toolkit.git
cd agy-toolkit
pwsh -NoProfile -File .\scripts\install.ps1
```

Na **primeira instalação**, o script detecta o idioma automaticamente, exibe o status das 9 dependências e pergunta:

> `Primeira instalação detectada! Deseja instalar automaticamente todas as N dependência(s) faltante(s) agora? [S/n]`

### Opções do Instalador

```powershell
# Forçar idioma PT-BR ou EN e salvar em ~/.gemini/config/agy-toolkit.json
pwsh -NoProfile -File .\scripts\install.ps1 -Lang pt

# Instalação completa sem perguntas + remover legados + merge seguro de configs
pwsh -NoProfile -File .\scripts\install.ps1 -InstalarDependencias -RemoverLegados -AplicarConfigs -NaoInterativo

# Clonar e registrar o Agy-gemini-orchestrator para o Carbon Loop (ou auto-registra se já existir no disco)
pwsh -NoProfile -File .\scripts\install.ps1 -WithOrchestrator

# Pular pergunta de dependências
pwsh -NoProfile -File .\scripts\install.ps1 -PularDependencias

# Apenas verificar e instalar dependências faltantes (também chamado pelo Monitor ao Vivo)
pwsh -NoProfile -File .\scripts\install.ps1 -ApenasDependencias
```

> **Merge seguro (`-AplicarConfigs`) & TLS Corporativo:** cria backups `.bak.*` com timestamp antes de alterar arquivos existentes, mescla apenas o bloco `ai-memory` em `~/.gemini/config/hooks.json`, usa os certificados do Windows (`--use-feature=truststore` no `pip` + `NODE_USE_SYSTEM_CA=1`) e auto-registra `orchestratorDir` em `carbon-loop/config.json` sem sobrescrever configurações existentes.

---

## Claude Desktop (aba Code) / Claude Code

O mesmo repositório também é um marketplace de plugin do Claude. O plugin do Antigravity não muda.

```powershell
claude plugin marketplace add maliquem/agy-toolkit
claude plugin install agy-toolkit@agy-toolkit
```

- **Hook da fila de build:** builds e testes pesados que o Claude roda (Bash ou PowerShell) usam a mesma fila do Antigravity. Fora da fila, o hook barra o comando e devolve ao Claude o prefixo `node …/fila-exec.mjs … --` para pôr antes da parte pesada; nada é reescrito, e o novo comando passa pelas permissões normais. Para pular a fila, pôr `[sem-fila]` num comentário do comando.
- **Servidores MCP:** `windows`, `tools` (`data_query`, `img_inspect`, `img_contact_sheet`, `bin_inspect`), `lab`, `code` (`agy-code`), `perfhelper` (precisa do `perfhelper` no `PATH`), `vision` (`agy-vision`), `probe` (`agy-probe`) e `memory` (`agy-memory`).
- **12 skills:** todas menos `analise` e `auditoria`, que têm plugins próprios no Claude (`frontend-design`, `modernizacao` e `recomp` vêm direto de `skills/`, enquanto as outras 9 são geradas em `claude/skills/` por `node scripts/build-claude-skills.mjs`; rodar depois de editar uma skill original gerada).
- **Scripts:** `jogo.py`, `medir.py`, `imagem.py` e `preparo-medicao.ps1` vêm com o plugin; `game_smoke` e `perf_run` não precisam de mais nada em `~/.claude/scripts/`.
- **Atualizações:** o Claude lê a versão do `plugin.json` da raiz. Subir esse número a cada entrega, senão quem instalou pelo GitHub fica na cópia antiga.
- **Só no Antigravity:** monitor ao vivo, model router, media slim e guardas de KV cache e inbox.

---

## Arquivos de Configuração

As preferências ficam em `~/.gemini/config/` e podem ser editadas ao vivo na aba **Controles**:

| Arquivo | Chaves Principais |
| :--- | :--- |
| `agy-toolkit.json` | `language` (`"auto"` \| `"pt-BR"` \| `"en"`), `dismissedOnboarding`, `sessionSnapshot` (`true` padrão) |
| `model-router.json` | `enabled`, `minTier`, `maxTier`, `allowCarbonOnExplicitRequest`, `logDecisions` |
| `media-slim.json` | `enabled`, `optimizeUploads`, `optimizeReadFileImages`, `maxImageEdge` (`1280`) |
| `inbox-and-cache-guard.json` | `enabled`, `checkInbox`, `cacheWarnTokens` (`120000`), `longCmdMinTokens` (`120000`) |

---

## Desinstalação

```powershell
pwsh -NoProfile -File .\scripts\uninstall.ps1
# Adicione -PurgeData para remover também configs e logs do agy-toolkit
```

## Testes

```powershell
npm test
```

Executa todas as suítes (`128` testes unitários e de integração MCP stdio), com stubs isolados para `recomp-lab` em máquinas limpas.
