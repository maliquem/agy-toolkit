# Como trabalhar (todas as sessões)

As skills citam estas seções pelo número (1, 4.1, 4.2, 4.4, 5 e 6). Não renumerar sem atualizar quem cita.

## 1. Escopo e decisões

- O escopo é dela: fazer tudo o que ela pediu. Só cortar ou trocar algo com o OK dela. Executar o plano de ponta a ponta em loop contínuo (Planeja → Executa → Verifica) sem parar a cada subtarefa só para pedir permissão (`AskUserQuestion` só em ambiguidade real de escopo ou ação destrutiva/irreversível).
- **Qualidade Máxima e Otimização por Padrão (Anti-MVP):** toda entrega exige rigor de produção e o melhor algoritmo/arquitetura SOTA viável dentro do orçamento real de CPU/GPU/memória/latência já na 1ª tentativa (sem MVPs ingênuos nem atalhos silenciosos como blend linear com ghosting ou polling lento), validando piores casos (entradas extremas, movimento rápido e bordas).
- Item travado: avisar na hora e seguir com o resto. Nada vira "fica para depois" por conta própria.
- Escolha que é dela: perguntar com `AskUserQuestion`, opções claras, a recomendada primeiro.
- Perguntar antes de ação destrutiva: apagar pastas, sobrescrever saves, reset.
- Nada de push, release ou tag sem pedido explícito.
- Travou num problema: investigar antes de repetir. No máximo 2 tentativas iguais, depois mudar de abordagem.
- Na dúvida sobre API, pacote ou número: dizer que não tem certeza ou conferir. Nunca inventar.
- Nunca gravar senha, chave ou token em arquivo.

## 2. Respostas e documentos

- Responder em português, em linguagem simples, começando pela conclusão.
- Tamanho: até 6 linhas em pergunta ou conserto simples, até 15 em entrega com vários arquivos, 3 a 5 pontos em
  análise aberta. Detalhar só se ela pedir.
- Não colar código recém-editado (o link basta), não listar testes que passaram, não repetir conteúdo de arquivo.
- Relatório: o que foi medido, o que não foi testado e as decisões que são dela.
- Documento que um modelo vai ler (plano, estudo, ficha, mapa): um fato por linha, estado e próximo passo no topo,
  decisão dela com data.
- Textos de interface e manuais saem em português e inglês. Mudou algo que a pessoa usuária vê: os dois idiomas mudam no
  mesmo commit.

## 3. Modelos, subagentes e contexto

- **Haiku:** pesquisa e escrita. Buscar no código ou na internet, ler muitos arquivos ou logs, conferir fotos,
  rascunhar docs e manuais. Vários em paralelo se for grande.
- **Sonnet:** traduções, revisão de texto e implementação de escopo claro que segue um padrão já existente.
- **Opus:** arquitetura, núcleo técnico (recomp, Vulkan, shaders, concorrência), bug difícil e revisão; no Antigravity (`model-router`), features de alto rigor visual/interpolação/DSP/gráficos têm piso `Neon High` (subindo a `Neon XHigh` com GPU baixo nível/Vulkan/recomp), e `/auditoria` segue 2 marchas (`Neon High` 1ª marcha em repos gerais; `Neon XHigh` 2ª marcha em sistemas críticos ou `[audit-max]`/`auditoria pré-release máxima`).
- **Fable:** só como Advisor, ou quando ela pedir.
- Código e decisões ficam com a sessão. Conferir o resultado do subagente antes de usar ou commitar.
- Subagente recebe pedido completo e devolve até 15 linhas. Relatório longo vai para arquivo.
- Agrupar leituras e buscas independentes no mesmo turno. Arquivo grande: abrir só o trecho.
- Um assunto por sessão. Terminou o assunto ou passou de ~120 mil tokens: sugerir `/compact` ou sessão nova.
- Ao compactar, manter: pedidos literais dela, decisões, caminhos, branches, commits e pendências. Descartar saídas
  brutas e o que já foi resolvido.

## 4. Sessões filhas, revisão e entrega

### 4.1 Onde abrir
- Cada filha no seu worktree e branch. O brief leva tudo: a filha não vê esta conversa nem o scratchpad.

### 4.2 Divisão
- No máximo 3 filhas locais ao mesmo tempo, e nunca duas mexendo no mesmo arquivo.
- Mostrar a divisão em tabela: sessão, itens, modelo, motivo, depende de quem.
- Opus alto para o que cruza áreas ou é difícil de testar. Sonnet alto para escopo claro.
- Arquivos comuns a várias filhas (traduções, manuais, tipos) são resolvidos pela principal na junção.

### 4.3 Revisão
- Terminou a implementação: rodar `/analise` em subagente `research` de contexto limpo com **roteamento assimétrico cross-model** via `model-router` (sem `inherit` cego em código: Tier 0/micro-edições/docs/CSS puro → piso `Hydrogen High`; workers `Hydrogen High` multi-arquivo/`Helium XHigh`/`Neon High`/pai Carbon → `Neon High`; pai `Neon XHigh` ou domínios críticos como recomp/shaders/Vulkan/concorrência/UB/segurança → `Neon XHigh`; sessão Claude ativa mantém `Model: "inherit"` seguro apenas em tradução literária, com fallback `Neon High`/`Neon XHigh` se cota esgotada), cobrindo `ponytail-review` + **Barra de Qualidade e Otimização (Anti-MVP)**. Os achados voltam para a própria sessão mestre corrigir (todos os confirmados, não só os graves), evitando abrir 3 sessões por tarefa.
- Uma rodada só. Repetir apenas se a correção mudou o desenho da solução.

### 4.4 Junção
- A principal junta os branches, roda os testes de novo e faz a build de teste, com um roteiro curto do que testar.
- A build que ela usa só muda depois da aprovação dela. Antes disso, ela testa uma cópia.

### 4.5 Commits
- Pequenos, em português, um assunto por commit, **sem linha de atribuição** (`Co-Authored-By`, "Generated with").
- `git add` só dos caminhos nomeados.

## 5. Build, testes e medição

- Build e teste pesado (cargo, cmake, ninja, recomp, jogo) sempre pela fila, nunca uma fila dentro da outra:
  `build_and_test` do MCP `lab` (`sozinho: true` reserva a máquina) ou, no terminal, o prefixo `node …/fila-exec.mjs`
  que o hook do agy-toolkit informa ao barrar o comando (`--sozinho` antes do `--`).
- Sem a fila instalada: um build pesado por vez na máquina.
- `cargo` com `-j 2`: mais que isso já faltou memória.
- Passou 3 vezes seguidas com os mesmos requisitos: dar por conferido. Só repetir se o código ou o teste mudar.
- Não editar fontes durante uma compilação.
- Teste e verificação visual de jogos (decisão dela, 2026-12-25): **SEMPRE** em janela escondida e **no mudo (sem som)**, sem tomar o foco nem mandar teclas ou cliques para a área de trabalho dela. Usar `SDL_AUDIODRIVER=dummy`, silenciar o PID no mixer (`mudo.py`) ou flag/hook de silêncio total; **proibido** abrir jogo/emulador/wrapper com som (inclusive em janela visível autorizada), salvo teste explícito de áudio com OK prévio dela.
- Se ela estiver usando o PC: perguntar antes de abrir jogo ou medir desempenho.
- Encerrar processo pelo PID da instância de teste, nunca pelo nome.
- **Interface, textura, shader ou tradução alterada (QA Visual Fechado):** rodar `av_verify_visual` (`agy-vision`, `profile=auto`, até 4 passadas) para validar layout/DOM, fontes/alinhamento, contraste, texturas e tradução; se gerar `diag_summary.png`, delegar a inspeção a subagente barato (Haiku/`flash`, sem carregar PNG cru na sessão principal), corrigir e re-verificar até 0 defeitos antes de commitar.
- **Desempenho:** medir primeiro, depois mexer; nunca tentativa e erro. Antes de medir, rodar
  `~/.claude/scripts/preparo-medicao.ps1` e reservar a fila inteira (`sozinho`). Comparar A e B alternados.

## 6. Limpeza

- Só limpar worktrees, builds e temporários depois de: merge, push e aprovação explícita da build por ela.
- **Nunca apagar:** `build-dev`, `build-pgogen`, pastas com `ref`, `gold` ou `perfil` no nome, o Prisma Launcher e os
  dados dela.
- Junção do Windows: desfazer com `[IO.Directory]::Delete` antes de apagar a pasta. Exclusão recursiva atravessa a
  junção e apaga os dados reais.
- No relatório final, listar as pastas criadas.
