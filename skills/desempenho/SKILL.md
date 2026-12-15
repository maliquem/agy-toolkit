---
name: desempenho
description: Estudo antes de mexer em desempenho de CPU ou GPU (render, shader, GS/GPU emulada, recompilador, EE/VU, SPU2, hitches, uso alto de GPU). Mede onde o tempo vai, explica o atraso inteiro contra a referência e entrega uma ficha de ataque curta (até 7 passos) que a sessão ou subagente segue sem se perder. Usar antes de qualquer otimização, ao bater numa barreira no meio dela, ou quando a usuária pedir /desempenho.
---

# Desempenho (Estudo + Ficha de Ataque)

Duas coisas saem daqui: o **estudo** (fundo, pode ser longo, é consulta) e a **ficha** (curta, é o que se segue). Quem implementa lê a ficha, não o estudo inteiro.

## 1. Estudo (antes de qualquer mudança de código)

- **Meta em número:** a do projeto (por exemplo, mais rápido que o PCSX2 Vulkan 6x = 6,2 ms por field), o valor de hoje e a referência medida na mesma cena e máquina. Medir alternando com o exe da `main` na mesma corrida.
- **Medir, não supor:** por passe e por função, com as ferramentas da seção 4. Separar **medido** de **hipótese**. Saída longa de ferramenta vai para arquivo; um subagente (`flash_lite`) tira os números.
- **Conta do atraso:** a soma dos custos encontrados tem que explicar a diferença inteira para a meta (sobra sem explicação ≤ 10%). Se não explica, o estudo não terminou: medir mais.
- **Comparar com a referência por dentro:** quantos desenhos, passes, envios, barreiras, cópias e esperas cada lado faz por quadro, e o que podemos fazer nativo que o emulador não pode.
- Arquivo: `docs/estudos/NN-<tema>.md`. Abre com um resumo de até 10 linhas (meta, hoje, conta do atraso); o resto é evidência.
- Falta ferramenta ou precisa dela (administrador, instalar, jogar até um ponto): pedir, dizendo o que vai medir.

## 2. Ficha de ataque (o plano)

Arquivo `docs/fichas/<tema>.md`, **no máximo 40 linhas**. Mais que 7 passos: dividir em duas fichas, em sequência.

```text
# Ficha <tema> (estudo: docs/estudos/NN-<tema>.md)
Meta: <número> | hoje: <número> | referência: <número e onde> | cena: <estado ou rota> | medir: <comando>
Conta: <atraso> = <custo A> + <custo B> + ... + não explicado <x>
Ganho somado dos passos: <número>; se não chega na meta, dizer o que falta
1. [ ] <mudança> | por que ganha: <medido> | espera: <ms ou %> | testa sem build completo: <como ou "não"> | deu:
2. [ ] ...
Barreira: 2 resultados longe do esperado, ou erro que volta → parar e voltar ao estudo (seção 1)
```

- Ordem: maior ganho primeiro. Sempre o caminho de mais desempenho, mesmo longo; tamanho não é argumento, só regressão de imagem ou de qualidade é.
- Commitar estudo e ficha antes de implementar.

## 3. Seguir a ficha (quem implementa)

- Ler a ficha e só o resumo do estudo; abrir trechos do estudo quando um passo pedir.
- Os passos da ficha viram o checklist da sessão (`update_steps`), um item por passo.
- Antes de cada build completo: dá para testar sem ele (shader lido do disco, chave de config ou variável de ambiente, repetir uma gravação, build parcial)? Se dá, testar assim primeiro.
- Cada passo fecha com uma linha em `deu:` (número medido, commit) logo ao terminar. A ficha é o estado: depois de compactar, retomar por ela.
- Bateu na barreira: anotar na ficha, voltar à seção 1 só para aquela pergunta, atualizar a ficha e seguir.
- Subagente: o brief leva o caminho da ficha e a meta, não o estudo colado.

## 4. Ferramentas

- **Pré-voo obrigatório antes de qualquer medição (`perfhelper`, FPS, frametime, Nsight, RenderDoc, WPA, `medir.py`):**
  1. Reservar os **4 lugares da fila** (`sozinho: true` / `-Sozinho` via `perfhelper`, `agy-toolkit_lab/perf_run` ou `build_and_test`) e rodar `preparo-medicao.ps1` (`perf_preflight` com `action="preparar"`, `perf_compare` com `run_preflight: true`, ou `pwsh -NoProfile -File ~/.claude/scripts/preparo-medicao.ps1 -- <comando>`).
  2. Ele **espera CPU (< 15%) e GPU (< 10%) ficarem livres por pelo menos 30 segundos contínuos** (30 s); se algum processo externo ao Antigravity (`llama-server`, jogo, etc.) continuar ocupando, aborta listando PID/% para avisar a usuária.
  3. Troca o plano de energia do Windows para **`Prisma Jogo`** e coloca a GPU em performance máxima se houver privilégio (`nvidia-smi -lgc` quando Admin; caso contrário mantém ASPM desligado + PowerMizer).
  4. Ao terminar a bateria, restaurar o plano anterior (`perf_preflight` `action="restaurar"` ou `preparo-medicao.ps1 -Acao restaurar`; automático no `-- <comando>` e no `perf_compare` com `run_preflight: true`).
- **`perfhelper` (MCP padrão 0.2 — usar primeiro em todo jogo/recomp/emulador, sempre passando `repo=<pasta>`; 14 tools, guia em `docs/otimizacao.md` do `PerformanceHelper`):**
  - **Captura (fila 4/4):** `perf_profile` (Vulkan Layer por passe/barreiras/SPIR-V + CPU/JIT simbolizado + ETW Kernel/DXGI quando Admin + guarda térmico NVML 20 Hz; lê `perfhelper.toml` ou `exe` direto; suporta `shader_override_dir` sem rebuild; devolve resumo enxuto + `run_id`), `perf_sweep` (matriz de ablação em tabela única), `perf_compare` (A/A para medir ruído `aa_noise_p95_pct` ou A/B alternado com teste bilateral exato dos sinais — `≥ 6` pares efetivos p/ `p ≤ 0,05`, 3 padrão p/ triagem; `mann_whitney_p` é secundário; usar `run_preflight: true` nas oficiais; grava histórico automático; `run_a`/`run_b` faz diff offline descritivo).
  - **Aprovação e regressão:** para aprovar alteração automaticamente, exigir `verdict` da validação (não só `stats.verdict` — inclui `≥ 100` intervalos/captura, térmico válido, fidelidade PNG/checkpoints e ausência de regressão de cauda `p95`/`p99`/`>33,3 ms`). `perf_validate` e `perf_regression` avaliam listas de pares independentes (sem repetir ID) e detectam regressões/risco de cauda por cena (`record: true` salva).
  - **Análise offline (sem re-executar):** `perf_runs` (filtra por `scene`/`commit`), `perf_plan` (ranqueia próximos experimentos e últimas 3 tentativas), `perf_ledger` (fecha a Conta do Atraso multi-cena `≤ 10%` não explicado), `perf_drill` (`pass:<nome>`, `shader:<hash>`, `func:<simbolo>` com `iced-x86`, `jit:<substr>`, `hitch_frame:<idx|worst>`, `threads`, `thermal`; paginação `offset`/`limit`/`full`), `perf_subsystems` (amostras por subsistema guest + contadores/fallbacks), `perf_calltree` (pilhas raiz→folha + `flamegraph: true` SVG), `perf_hitches` (frames lentos correlacionados), `perf_history` (lê/registra `.perfhelper/history.jsonl`).
  - **Integrações opcionais no `perfhelper.toml`:** `unit` em métricas, `reference_scene`, `replay_id`, `stack_depth` (2–32 via frame pointers), `golden_png`/`screenshot_png`, `checkpoints`/`golden_checkpoints`, `guest_map` e `telemetry`.
- **Deep-dive complementar (quando `perfhelper` não cobrir, ex. contadores HW de GPU ou inspeção de pixel/recurso):**
  - **GPU:** Nsight Graphics (GPU Trace; contadores só como administrador: pedir a ela), Nsight Systems (linha do tempo CPU e GPU, envios), RenderDoc (um quadro).
  - **CPU:** Nsight Systems, WPR e WPA (amostragem do Windows), contadores do próprio runtime.
  - **Referência:** o emulador na mesma cena, medido via `perf_profile`/`perf_compare` (Vulkan Layer ou ETW/DXGI) e, se necessário, Nsight/RenderDoc.
  - **Fallback CLI (benchmarks não gráficos, só se o script existir):** `python -I ~/.claude/scripts/medir.py` (pela fila com `-Sozinho`, após `preparo-medicao.ps1`): N execuções com aquecimento, mediana/mín/máx, A e B alternados com veredito de ruído, número lido da saída por `--regex`; JSON.
- Os scripts de captura do projeto (por exemplo `perfhelper.toml` ou `build/<etapa>/prof/`) ficam anotados no estudo, para reusar.
