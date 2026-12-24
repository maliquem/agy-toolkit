# PS1 com PSXRecomp

Conferido no código e nos documentos do framework em 2026-12. Antes de usar um comando, `--help`: a ferramenta muda toda semana. Os documentos citados estão em `psxrecomp/docs/`.

## 1. O que o framework faz
- R3000A vira C, compilado para x64. O runtime cobre GPU, GTE, SPU, CD, MDEC, DMA, timers, controles e memory card.
- BIOS: a OpenBIOS (MIT) vai junto e é o padrão. BIOS de verdade é opcional, só a imagem exata ligada ao build, e nunca vai no pacote. Save de estado de uma BIOS não abre na outra.
- `bios_hle` vem ligado: pula a abertura e atende algumas chamadas. Para caçar defeito, repetir com `PSX_BIOS_HLE=0`: se some, a causa está na camada HLE.
- Código que entra na RAM durante o jogo (overlay) roda na hora no interpretador, é capturado e compilado depois. Meta: interpretador parado.

## 2. Do disco ao título
1. Compilador (no Windows): CMake 3.20+, Ninja, Python 3 e Clang ou MSVC. O framework baixa um conjunto pronto com `psxrecomp_cli.py ensure-toolchain`; é download, então perguntar.
2. Criar o projeto **fora** da pasta do framework:
   `powershell -File tools\new_project_layout\setup_project.ps1 -Disc "C:\...\jogo.cue" -Dir C:\src`
   (`-Yes -Name ...` para rodar sem perguntas; não ligar `-CreateGithub` sem pedido). Preferir `.cue` com todas as faixas.
3. O `probe_disc.py` preenche `game.toml` (serial, endereço de carga, entrada, tamanho, pilha, somas), `seeds/ghidra_funcs.txt` e `symbols.toml`.
   Vários discos: criar com o disco 1 e depois `python psxrecomp/tools/new_project_layout/update_disc_set.py --game-toml game.toml disco1.cue disco2.cue`. Testar a troca pedida pelo jogo já na fase 5, com um save perto dela.
4. Emissores e BIOS, uma vez e após atualizar o framework: `bash psxrecomp/tools/ci/build_emitters.sh`; no framework solto, `bash tools/regen_bios.sh --config bios/OpenBIOS.toml`. Sem isso: "No recompiled BIOS backend available".
5. Gerar: `python psxrecomp/psxrecomp_cli.py generate --config game.toml --project-root . --disc "jogo.cue"`.
6. Compilar com ferramentas de teste: `python psxrecomp/psxrecomp_cli.py rebuild --config game.toml --project-root . --build-dir build-test --no-pgo --cmake-extra=-DPSX_DEBUG_TOOLS=ON`.
7. Abrir pelo `game_smoke` (`references/testes.md`).

## 3. `game.toml`: o que costuma decidir
- `text_size`: limite da análise. Menor que o do cabeçalho só com prova de que o resto não é código.
- Vários jogos têm um executável de abertura pequeno que carrega o jogo **no mesmo endereço**. Só o de abertura entra no `generate`; o resto vira overlay com `overlay_region_floor` baixo (ex.: `0x10000`).
- `seeds`: funções que a análise não achou. Vêm do registro de "função não encontrada" e do `psxrecomp-analyze`.
- `hle_scheduler`: se menu ou cena congela com tudo o mais certo, testar `false`.
- `[[recompiler.patch]]` guarda endereço, valor esperado e novo: com outra versão do jogo ele recusa em vez de estragar.
- Precedência: variável de ambiente > linha de comando > `settings.toml` > `game.toml` > padrão. Teste que "não muda nada" quase sempre é isto.

## 4. Descobrir funções
- `psxrecomp-analyze EXE --out analise --emit-tsv analise/funcoes.tsv` dá limites, chamadas, tabelas e o que **não** foi provado. Não usa execução.
- `jump_table:proven` e `guarded` são certas; `scanned` é hipótese.
- `--emit-ghidra` leva o resultado para o Ghidra; nomes voltam por `symbols.toml`.

## 5. Overlays
- Preferir compilar antes de jogar (`docs/AOT_SHARDING.md`): declarar quais arquivos do disco viram código, onde carregam e como são descomprimidos. O programa confere os bytes antes de usar.
- O que a análise não prova se captura jogando (`overlay_captures.json`) e se compila com `tools/compile_overlays.py`. A captura contém código do jogo: não publicar.
- Mudou `[recompiler]`, sites de mod ou o emissor: recompilar todos. Peça velha com programa novo é a causa mais comum de defeito "impossível".
- Medida de cobertura: porcentagem de instruções no interpretador por área visitada. Anotar por área, não a média.

## 6. Teste e diagnóstico próprios
- Opções do programa: `--hidden-window`, `--headless`, `--no-launcher`, `--debug-port N`, `--memcard-dir PASTA`, `--renderer NOME`. O fork HD-2D tem ainda `--frames N`, `--state ARQ` e `--qa-dump PASTA`; no oficial elas não existem, e o caminho que vem depois é lido como outra coisa. Conferir em `runtime/src/main.cpp` da cópia em uso.
- Porta de depuração (`PSX_DEBUG_TOOLS=ON`): JSON por linha; padrão 4370, que pode ser a do jogo dela. Usar outra. Duas instâncias podem abrir na mesma porta sem erro e o comando vai para a última: conferir o PID.
- Botão: `set_input` com `layer=host`; soltar com `clear_input layer=host`. Sem camada, o botão fica preso.
- Não mandar comando ao jogo aberto dela: os gravadores ligam e ele fica mais lento até fechar.
- Ler o contador de quadros a cada 100 ms ou mais; mais rápido que isso derruba a velocidade medida.
- Oráculo: Beetle PSX instrumentado (`docs/beetle-*.md`), porta 4380, mesmo protocolo; `tools/debug_client.py compare`, `tools/find_divergence.py`, `tools/parity_diff.py`.
- `ctest` do recompilador roda sem disco nem BIOS, em segundos. Rodar a cada mudança nele.

## 7. Melhorias que já existem
Não reescrever: resolução interna, tela larga (`docs/WIDESCREEN.md`), PGXP (`docs/ENHANCEMENTS.md`), predefinições de qualidade, texturas HD no formato do DuckStation (`docs/HD_TEXTURE_PACKS.md`), quadros intermediários (`docs/FRAME_GENERATION.md`), troca de idioma (`docs/STRING_TRANSLATION.md`), mods (`docs/MOD_PACKAGES.md`), saves de estado. Conferir em qual renderizador cada uma funciona.
- `psx_mod_set_native_vblank_rate` acelera a máquina inteira. Para 120 Hz, usar a apresentação de quadros, não o relógio do jogo.
- Arquivos que definem a identidade de execução (GTE, PGXP, estado da CPU): um byte mudado recusa todos os saves de estado. Avisar antes.
