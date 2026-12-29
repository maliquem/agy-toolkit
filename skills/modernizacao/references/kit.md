# A base pronta: assets/kit-ddraw

Ler quando a rota for DirectDraw em 640x480 (8 ou 16 bits). Para outras rotas, serve de modelo: menu, ajustes, controle, saves, som e testes não dependem do DirectDraw.

## 1. O que já vem funcionando

Copiando `modelo/` e compilando, sem escrever código do jogo: janela e tela cheia sem borda, Alt+Enter, qualquer resolução, três ampliações sem filtro em sprite, laterais pretas ou desfocadas, CRT com três predefinições, correção de cor, HDR, controle (Xbox e Sony) e remapeamento **para as teclas que o jogo pergunta** (`GetAsyncKeyState`, `joyGetPos`, DirectInput antigo), menu no Home, foto, ajustes em `mod_config.ini`, registro em `mod_runtime.log`.

O que depende do jogo fica `nullptr` em `kGame` e **não aparece no menu**: melhor não oferecer do que oferecer e não funcionar.

## 2. Começar

1. Copiar `assets/kit-ddraw` para o projeto (ex.: `runtime/`). Trocar o título em `modelo/src/title.h`.
2. `sh compila.sh` no Git Bash (compila e roda o autoteste; ~2 min; compilador em ferramentas.md). O caminho do projeto precisa ser curto, com menos de 160 letras.
3. Provar a base com o jogo de mentira antes do jogo real: `i686-w64-mingw32-g++ -std=c++20 -O2 -static -mwindows jogo-de-teste/jogo.cpp -o Ilha.exe -lddraw -ldxguid -lwinmm -lgdi32 -luser32`. Pôr a `ddraw.dll` ao lado de `Ilha.exe` **antes** de abrir: sem ela o jogo toma a tela. Assim, o que falhar depois é do jogo, não da máquina.
4. Pôr `modelo/build/ddraw.dll` na cópia de trabalho do jogo e abrir com `scripts/jogar.py`.
5. Ler `mod_runtime.log`: classe da janela, modo pedido, falhas.

## 3. Contrato `kGame` (common/host.h), na ordem em que vale a pena preencher

| Campo | Para quê | Prova |
|---|---|---|
| `windowClass`, `windowsPointer`, `codePage`, `registryKey`, `discLabel`/`discFile` (arquivos do disco em `DISC`, ao lado do jogo, ou `disc_folder` nos ajustes) | abrir direito | título na foto |
| `recognize`, `install` | versão conhecida e mudanças de código. `recognize` só vê o que se manda conferir: incluir todos os bytes que serão trocados, ou a soma do `.exe` inteiro | trocar 1 byte **de um dos lugares conferidos**: nada muda e o registro avisa |
| `messageKeys` | **conferir sempre:** teclas que o jogo recebe por `WM_KEYDOWN`. Sem a lista, controle e remapeamento não fazem nada nelas, sem erro nenhum | falar, salvar e sair pelo controle de mentira |
| `startOpensMenu` | Start sozinho abre o menu, se o jogo não tem ação para ele | foto |
| `secondMenuKey` | F1 além do Home | lista de teclas do jogo |
| `theme` | menu com a cara do jogo, lido dos arquivos da pessoa | foto ao lado de um menu original |
| `labels` | nomes dos comandos no menu, como o jogo os chama | foto |
| `save_folder`, `quick_asked()`, `autosave()` | saves rápidos e automáticos; os automáticos vão para `mod_autosave` dentro dela | controles-menu.md, 5 |
| `may_hurry` | acelerar fala e batalha | turnos por segundo |
| `music` | volumes separados | pico de som |
| `text` + avisos de `hd_text.h` | letra na resolução da tela | texto-fonte.md |
| `owners` | filtros de cenário e de interface | 0 pontos de figura mudados |
| `smooth` | movimento suave | movimento-suave.md |
| `history` + `said_by()`, `said()` | histórico de falas | foto |
| `film` | vídeo em tamanho cheio | foto e som em dia |
| `without_interface` | foto limpa | foto |

`common/actions.h` lista os comandos: trocar pelas teclas que o jogo usa de verdade, e tirar as linhas do que ele não oferece (acelerar, foto limpa, saves rápidos), que senão aparecem na página de controles. Ver o que cada tecla faz: onde Esc fecha o jogo na hora, ele não vai no botão B. Os cinco últimos (acelerar, fotos, salvar e carregar rápido) são da DLL: conferir se o jogo não usa essas teclas.

**Exemplo completo:** `jogo-de-teste/exemplo_game.cpp` preenche isto para o jogo de mentira: letra de `TextOutA` em alta resolução, cores do menu, teclas por mensagem. Copiar por cima de `modelo/src/game.cpp` para ver funcionando. Letra de largura variável: não contar os espaços à `hd_text`, que junta palavras de letra larga; contar só as letras, com o lugar de cada uma, como no exemplo.

## 4. Variáveis de teste (só para o arnês)

`MOD_HEADLESS` sem janela à vista; `MOD_OUT=3840x2160` tamanho da saída (ignorado com `MOD_WINDOW`); `MOD_DPI`; `MOD_PAD` caminho do arquivo com o controle de mentira; `MOD_HDR`; `MOD_LAYERS` mostra o dono de cada ponto em cores; `MOD_SPEED` relógio acelerado; `MOD_SHOT_DIR`; `MOD_DISC`; `MOD_WINDOW`.

## 5. Limites conhecidos

- **Só 640x480.** Outro tamanho não aparece e o registro diz "Picture of ... not shown". Tela larga ou jogo em 800x600 pede mudar juntos, em `host.cpp`: `kW`/`kH`, mouse, `GetClientRect`, `GetSystemMetrics`, foto e donos; em `presenter`: `Placement` e texturas; e `hd_text`, `ddraw_com`. `DirectDraw 7` e superfícies 3D não são respondidos.
- **Funções respondidas:** a lista está em `hook_imports` (`host.cpp`). Não estão lá: `RegOpenKeyExA`, `GetKeyState`, `GetKeyboardState`, `DirectInput8Create`, `GetTickCount`, `QueryPerformanceCounter` e as versões "W". Se o jogo usa uma delas (ver as importações em `reconhecimento.json`), registro, controle, acelerar ou relógio de teste não fazem efeito até acrescentá-la. Conferir antes de concluir que "não funciona".
- A linha "pointer speed" aparece mesmo em jogo sem ponteiro.
- Não vêm prontos: `WM_CHAR` pelo controle, vibração, trava de duas cópias, vigia de 4 s ao fechar, save automático a cada 5 minutos, molduras, zoom do mapa, segundo idioma do menu (os textos estão em `menu.cpp`, em inglês).
- A primeira vez que um filtro de camada liga, o shader compila na hora: um engasgo de até 250 ms.
- O menu do mod não pausa o jogo: os turnos seguem correndo atrás. Pausar pede achar o laço de cada jogo.
- Filtro por camada não funciona junto com o CRT; dizer isso no menu.
- HDR só foi conferido por números, não a olho em monitor HDR. DualShock e DualSense entram por raw input: testar com o aparelho.
- O código comum é compartilhado: mudou para um jogo, `self_test` de novo.
