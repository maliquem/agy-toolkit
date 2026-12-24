# Raio-X, ferramenta e viabilidade

## 1. Raio-X
- `python -I SKILL/scripts/disco.py raiox IMAGEM --fundo --saida docs/recomp` grava `RAIOX.md` e `raiox.json`. Aceita `.cue`, `.bin`, `.iso`, `.img`, ROM solta e executável extraído. Não muda a imagem.
- `python -I SKILL/scripts/disco.py extrai IMAGEM PASTA [--so "*.IRX;SYSTEM.CNF"]` tira arquivos do disco. A pasta fica fora do git.
- `.chd`, `.cso`, `.rvz`, `.wbfs`: converter antes para `.cue/.bin` ou `.iso` com a ferramenta do formato (`chdman extractcd` / `extractdvd` do MAME). Baixar programa: perguntar.
- Guardar: serial, região, revisão, SHA-1 da faixa de dados, tamanho. Endereço vale para **uma** compilação do jogo: outra região ou revisão muda tudo.
- Vários discos: raio-X de cada um. O executável costuma ser o mesmo; conferir a soma.
- Binário estranho: `probe_binary` do MCP `probe` ou `bin_inspect` do MCP `tools`.

## 2. Ferramenta por console
Consulta de 2026-12-24 nas páginas dos projetos. Conferir de novo antes de começar: estado, licença e endereço mudam (dois destes trocaram de dono em 2026).

| Console | Ferramenta | Licença | O que esperar |
|---|---|---|---|
| PS1 | PSXRecomp (`github.com/RetroPortingToolKit/psxrecomp`) | PolyForm Noncommercial | runtime completo, OpenBIOS inclusa, vários jogos jogáveis; é a rota madura |
| PS1 | RecompOne (`github.com/BlackLabelHQ/RecompOne`, C#) | MIT | sem lista de jogos na página |
| PS2 | PS2Recomp (`github.com/ran-j/PS2Recomp`) | GPL-3.0 | experimental; o autor diz que VU e GS são lentos e que parte é stub. Contar com trabalho de motor |
| N64 | N64Recomp + N64ModernRuntime + RT64 | MIT; runtime GPL-3.0; MIT | maduro, mas pede ELF com símbolos (na prática, uma decompilação) |
| Xbox 360 | XenonRecomp + XenosRecomp, ou ReXGlue | MIT; BSD-3-Clause | XenonRecomp não traz runtime; ReXGlue em começo de desenvolvimento |
| GameCube, Wii | DolRecomp (`github.com/ExpansionPak/DolRecomp`) | GPL-3.0 | só CPU: vídeo, som e controle ficam com você |
| SNES, GBA, NES | snesrecomp (`github.com/RetroPortingToolKit/...`), gbarecomp e nesrecomp (`github.com/mstan/...`) | PolyForm Noncommercial | beta; cada jogo pede validação |
| Switch | Kirikae (`github.com/Cor3Duo/kirikae`) | Apache-2.0 | prévia inicial; pede cópia já decriptada, que você não faz |
| Dreamcast, PSP, PS3, Xbox | há projetos citados por terceiros | não confirmado | pesquisar na hora; não prometer |
| Saturn, Mega Drive, 3DS | nada achado | – | dizer que não há rota pronta |

Licença decide o que se pode fazer: PolyForm Noncommercial proíbe vender; GPL-3.0 obriga a entregar o código-fonte do que for ligado a ela. Dizer isso à pessoa antes de começar, não no lançamento.

## 3. O que mede a dificuldade
| Sinal no raio-X | Efeito |
|---|---|
| símbolos no executável | semanas a menos: nomes de função e limites prontos |
| "parece código" em arquivo de dados | overlay: contagem de retornos de função, forte mas não prova; confirmar desmontando um trecho |
| muitos executáveis ou módulos no disco | código carregado em pedaços (overlays): planejar captura e compilação deles |
| quase todo arquivo num pacote só (`.BIN`, `.DAT`) | módulos escondidos no pacote; precisa abrir o formato |
| muitos `jr`/`jalr` por registrador | tabelas e ponteiros de função: mais entradas a descobrir |
| microcódigo VU1 grande (PS2), RSP (N64) | a GPU do jogo é programada: precisa de JIT ou recompilação própria |
| driver de som próprio no processador de E/S | rodar o módulo original é mais seguro que imitar |
| jogo irmão ou mesma série já feita | começar por ele: metade dos endereços e truques serve |

## 4. Quando a resposta honesta é outra
- Imagem criptografada ou com proteção de cópia ativa: não quebrar. A pessoa precisa ter a cópia já legível.
- Jogo que já tem versão de PC boa: a rota é a skill `modernizacao`.
- Só quer jogar traduzido no emulador: `inserir-iso` resolve em muito menos tempo.
- Existe recomp ativo do mesmo jogo: ler a licença, usar ou contribuir, em vez de refazer.
- Dizer o esforço em faixas e o que pode dar errado. Não inventar prazo.
