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
