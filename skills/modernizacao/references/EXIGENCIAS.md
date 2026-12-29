# Exigências canônicas da modernização de jogos

**Fonte canônica no `agy-toolkit`:** esta lista (`skills/modernizacao/references/EXIGENCIAS.md` + `skills/modernizacao/assets/exigencias.tsv`) é o padrão universal e independente de jogo para modernização de jogos de PC (e referência compartilhada de recursos para `recomp`).
- Os IDs são estáveis e citados em todos os projetos (`A1..A8`, `A10..A22`, `B1..B6`, `C1..C7`, `D1..D13`, `E1..E7`, `F1..F3`, `G1..G3`, `T1..T3`): item novo entra sempre no fim da seção, sem renumerar.
- **Só vale "sim" com prova:** foto do jogo rodando, medida ou teste automático do comportamento. Código escrito sem teste é **"não provado"**.
- **Regra global de tela e áudio em testes:** todo teste e verificação visual roda em janela escondida e **obrigatoriamente no mudo** (driver dummy, mixer silenciado por PID ou hooks de áudio em silêncio total). Janela visível e medição pedem aviso e OK prévios; áudio só sai em teste explícito de som autorizado.
- **Implementações de referência:** `GuJian-Translation` (`remaster_menu.c`, `widescreen_patch.c`, `xinput_patch.c`, `postfx_renderer.c`), `psxrecomp` (`FRAME_GENERATION.md`), `Corum Series Project` (Split-Rate `60/90/120/Auto FPS` e menu responsivo `D13`) e `assets/kit-ddraw/` nesta skill.

## A. Imagem
- **A1.** Resoluções: `1280x720`, `1920x1080`, `2560x1440`, `3840x2160`; proporções `16:9`, `16:10`, `21:9`, `32:9` e `4:3`. Nada esticado, cortado ou fora da tela.
- **A2.** DPI do Windows de `100%` a `200%` (`Per-Monitor V2`, `MOD_DPI` 96 e 192) e monitores com DPIs diferentes; modo janela, tela cheia sem borda, troca com `Alt+Enter` e segundo monitor.
- **A3.** Mudar resolução e modo de janela com o jogo aberto (ou registrar tecnicamente por que o motor impede).
- **A4.** **16:9 nativo sempre que o motor permitir (atualização global 2026-12-27):** tudo o que o motor conseguir renderizar nativamente em `16:9` (viewports 3D e qualquer mapa 2D com rolagem mais largo que o quadro `4:3`, além de `21:9`/`32:9` até os limites do mapa/frustum) deve sair em `16:9` real — abrindo o campo de visão horizontal em 3D e a largura visível do mapa em 2D, travando as bordas da câmera para não mostrar vazio/sobra do quadro anterior, ampliando o descarte (*culling*) de sprites/entidades para nada surgir ou sumir na antiga margem `4:3`, e mantendo o clique/hitbox do mouse exato no mundo (inclusive em batalhas que aceitem largura extra).
- **A5.** **Cenas estritamente 4:3 até o outpainting 16:9 (atualização global 2026-12-27):** onde a cena ou fundo for estritamente `4:3` (salas `4:3` de tela única, títulos/menus/ilustrações `4:3`, fundos de batalha `4:3`, vídeos `4:3` ou qualquer margem externa restante quando `largura do mapa < 16:9`), os perfis **Recomendado** e **Máximo** (`D10`) usam **molduras artísticas temáticas derivadas do jogo (`A19`)** por padrão **até** que a arte HD com outpainting `16:9` (`A21`) seja entregue e aprovada para aquela cena (quando a arte `16:9` substitui automaticamente as molduras com alinhamento central de `0,0 px`). O perfil **Original** (`D10`) mantém **preto liso** puro em `4:3`, e todas as alternativas (molduras artísticas, preto liso, laterais desfocadas e chave da arte larga `16:9`) seguem selecionáveis no menu do mod.
- **A6.** Imagem melhor que a original, com opção de desligar (neutro = `0` pontos de diferença). Jogos 2D: filtro de escala de qualidade apenas em cenário e interface, nunca nos sprites (`A12`). Jogos 3D: MSAA ou equivalente, filtragem anisotrópica `16x`, texturas com mipmap e nitidez; bloom se o motor aceitar; oclusão exigida (`A17`).
- **A7.** Textos e legendas nítidos, dentro da caixa e legíveis sobre o fundo (`references/texto-fonte.md`). A fonte escolhida combina com o estilo e a época do jogo (sem aparência moderna/genérica deslocada) e exige aprovação visual da pessoa por foto do jogo rodando (`folha de fontes` + captura real em fala, menu, loja e batalha).
- **A8.** Interface que não encolhe em resolução alta: em `1080p`, `1440p` e `4K`, menus, textos e HUD mantêm fração confortável e proporcional da altura da tela.
- *(Nota de numeração: `A9` não existe na numeração padrão; mantido o salto `A8 → A10` para preservar compatibilidade de IDs entre projetos.)*
- **A10.** Correção de cor em todos os jogos: brilho, contraste, saturação, gama e temperatura no menu do mod, com opção de desligar; no ponto neutro a imagem é bit a bit igual (`compara.py = 0`).
- **A11.** Filtro **CRT Lottes** nos jogos 2D, com configurações que acompanham a resolução (linhas, máscara, brilho difuso, nitidez, curvatura e claridade; passo inteiro da máscara proporcional em `1080p`, `1440p` e `4K` e opção de desligar).
- **A12.** Filtros separados para **texturas/cenário** e para **interface**, em dois seletores independentes (`references/filtros-cor-hdr.md`).
  - **Regra absoluta dos jogos 2D:** personagens, monstros, objetos, efeitos e ponteiros **nunca** recebem filtro bilinear/bicúbico/FSR. Se o jogo entrega o quadro já montado, separar camadas pelo dono de cada ponto; se não der com segurança, não oferecer filtro ali e registrar o motivo medido. (O CRT Lottes `A11` continua como efeito opcional de tela inteira.)
  - **Três modos de ampliação dos sprites 2D:** **Pixel nítido** (ligado de fábrica: pixel duro, mistura apenas na divisa entre dois pixels), **NN puro** (zero mistura) e **NN com escala inteira** (zero mistura, pixels iguais, bordas pretas).
  - **Filtros sugeridos:** Cenário/Texturas (`Nearest`, `Sharp Bilinear`, `Bilinear`, `Bicubic Catmull-Rom`; `Trilinear + Anisotrópico 16x` em 3D; `FSR 1` em arte pintada 2D); Interface (`Nearest`, `Sharp Bilinear`, `Bicubic Catmull-Rom`, `FSR 1`). Conferir a licença antes de incluir.
- **A13.** Saída em **HDR** (`scRGB` `R16G16B16A16_FLOAT`) para monitor compatível (`IDXGIOutput6`), desligada de fábrica; sem HDR a imagem não muda (`compara.py = 0`). Interface e texto permanecem em nível de papel com máscara exata.
- **A14.** 3D: sombras em resolução maior e mais suaves (sem descolar do pé).
- **A15.** 3D: distância de visão maior (neblina e lista de objetos ajustadas juntas), sem objeto surgindo de repente.
- **A16.** 3D: texturas em HD (`2x`), somente após as sete provas de `references/extracao.md` e amostra aprovada pela pessoa antes da massa; sem serviço pago nem download sem perguntar. Medir limite de memória em processos 32-bit (`2 GB` / `4 GB` LAA).
- **A17.** 3D: **AO** (oclusão de ambiente). **A18.** 3D: **GI/IL** (iluminação indireta). Ambos com níveis e opção de desligar, aplicados antes da interface (`0` pontos mudados na UI), sem halo, tremulação ou vazamento de luz (`references/3d.md`). Avaliar também bloom, nitidez CAS e luz do herói quando couber.
- **A19.** 2D: **molduras artísticas** temáticas derivadas do jogo nas laterais de cenas estritamente `4:3` (e margens externas mais estreitas que `16:9`). **Padrão (2026-12-27):** ligadas de fábrica nos perfis **Recomendado** e **Máximo** (`D10`) **até** a entrega do outpainting `16:9` (`A21`) para aquela cena; o perfil **Original** mantém preto liso e todas as alternativas continuam selecionáveis no menu.
- **A20.** 2D: zoom do mapa em passos inteiros (`1x`, `2x`, `3x`), mantendo a interface fixa.
- **A21.** 2D: **retratos, ilustrações e outpainting 16:9 em HD**, nunca sprites (`references/arte.md`, `references/outpaint-multicamera.md`, `references/extracao.md`). Mesma condição do `A16`: sete provas de extração e amostra no jogo aprovada antes da massa. Quando a arte HD em outpainting `16:9` de uma cena `4:3` for entregue e aprovada, substitui automaticamente as molduras artísticas laterais (`A19`) nos perfis **Recomendado** e **Máximo** com alinhamento central de `0,0 px` (mantendo alternância no menu do mod e perfil **Original** em preto liso). Em salas multicâmera ou becos sem saída `4:3`, validar Bíblia da Sala, `WALL_ALREADY_CLOSED`, fechamento em perspectiva sem postes de 90° na emenda e auditoria 3-Gate (`scripts/outpaint_multicamera.py`).
- **A22.** 2D: predefinições do CRT (`A11`): **TV**, **Monitor de PC** e **Fliperama**.

## B. Fluidez
- **B1.** Ritmo de quadros estável em monitores de `60`, `120`, `144` e `240 Hz`: a velocidade lógica do jogo, das batalhas e dos vídeos não muda.
- **B2.** Movimento e rolagem sem tremor (posição por quadro contínua em `100` quadros seguidos). Acima de `60 FPS` sempre que o motor permitir com segurança; senão, registrar a causa medida.
- **B3.** Média, `1%` pior e maior engasgo medidos em mapa, batalha e troca de área (`scripts/ritmo.py` / `perf_run`, `3` pares `A/B`). Uso de CPU parado no menu bem abaixo de um núcleo.
- **B4.** Memória e identificadores estáveis numa sessão de `30` minutos ou mais.
- **B5.** **Smooth Motion de ponta em todos os jogos:** quadros intermediários reais (câmera e objetos em posições intermediárias até a taxa do monitor, **proibido** blend linear com *ghosting*), com opção de desligar e mantendo a velocidade lógica intacta (`B1`), interface/texto estacionários e nítidos (`0,00 px`), e zero mistura/filtragem em sprites (`A12`).
  - **Padrão de arquitetura *Split-Rate* (`60 / 90 / 120 / Auto FPS`, referência Corum 3):** oferecer seletor **`Frame Rate`** no Menu do Mod (`Auto`, `60 FPS`, `90 FPS`, `120 FPS` e taxa original nativa, ex.: `30 FPS`), mantendo a **frequência lógica nativa travada e intocada** por acumulador QPC / `OldMonitor` (sem acelerar física, fades ou efeitos), combinada a **interpolação espacial sub-tick** do mundo (re-execução ou interpolação de camadas do cenário e entidades por fase `0 < t < 1`) + deslocamento sub-pixel da câmera no apresentador D3D11 (`|worldShift| <= 0,5 px`) e HUD/diálogos estacionários.
  - **Prova obrigatória:** capturas em `0`, `1/4`, `1/2`, `3/4` e `1` do turno lógico em câmera andando, batalha, corte de cena, teleporte e fala aberta, com `0` fantasma, `0` rastro e `0` interpolação indevida em cortes/fades/menus. Se um motor não suportar com segurança, registrar o motivo medido e submeter à pessoa.
- **B6.** Otimização rigorosa em todos os recursos (`references/desempenho.md`): recurso desligado custa `0 ms` e não retém memória; cada efeito tem custo de GPU e CPU medido em `ms` em `1440p` e `4K` (com fila exclusiva e `preparo-medicao.ps1`). Meta de orçamento: todos os pós-efeitos combinados até `1,5 ms` por quadro em `4K`, sem piorar o `1%` pior nem gerar engasgos. Smooth Motion é medido pelo ritmo de quadros e estabilidade sub-tick.

## C. Controles
- **C1.** Xbox, DualShock 4 e DualSense, por cabo e Bluetooth; conectar e desconectar durante o jogo; dois controles simultâneos.
- **C2.** O jogo inteiro jogável só com o controle: título, entrada de nome, mapa, menus, loja, batalha, minijogos, salvar e sair.
- **C3.** Troca automática e sem conflito entre teclado, mouse e controle; cursor do mouse some no controle e reaparece ao mover o mouse.
- **C4.** Remapear teclas e botões **dentro do jogo**, com aviso de conflito, cancelar (`Esc`) e voltar ao padrão (editar `.ini` não conta).
- **C5.** Os ícones/botões mostrados na tela combinam com a família do controle em uso.
- **C6.** Zona morta radial, sensibilidade e vibração ajustáveis onde aplicável.
- **C7.** 3D: câmera livre no analógico direito e campo de visão (FOV) ajustável.

## D. Menu do mod
- **D1.** Menu dentro do jogo, em **inglês** por padrão (manuais continuam bilíngues PT-BR e EN em `G3`), operável por controle, teclado e mouse, cobrindo Perfis, Imagem, Som, Controles, Jogo e Saves.
- **D2.** Preferências persistidas atomicamente; arquivo de configuração vazio, cortado ou com valor absurdo cai para o padrão campo a campo e nunca impede o jogo de abrir.
- **D3.** Salvamento rápido e carregamento rápido por botão, mais salvamento automático ao trocar de área, em **arquivos separados** dos saves nativos do jogo (`mod_autosave` / `mod_quicksave`). *(Exceção somente se o motor exigir slot interno fixo: usar as últimas vagas dedicadas sem jamais sobrescrever um save existente da pessoa.)*
- **D4.** Acelerar batalhas e falas segurando um botão (`2x` ou `3x`), sem acelerar história, vídeo nem música.
- **D5.** Menus do mod com a **cara da interface de cada jogo**: moldura, fundo, cores, cursor, destaque de seleção e estilo de fonte lidos dos arquivos instalados do jogo (com fallback seguro), legíveis em `1440p`/`4K` (`A8`). Prova: foto do menu do mod ao lado de um menu original do mesmo jogo.
- **D6.** Tecla padrão do menu do mod: `Home` abre em todos os jogos; `F1` também abre onde o jogo não usa `F1`. Se o jogo já usa `Home`, fica só `F1`. (`F9`/`F10` não são padrão.)
- **D7.** Histórico de falas: reler diálogos recentes dentro do jogo, com nome de quem falou (somente quando o jogo informa), por teclado, mouse e controle.
- **D8.** Tamanho da letra e velocidade do texto ajustáveis; fonte maior refaz quebras de linha e paginação sem texto cortado nem vazando da caixa.
- **D9.** Saves automáticos em rodízio com miniatura/foto, data e local, em arquivos separados, sem jamais sobrescrever saves nativos do jogo.
- **D10.** Perfis prontos no menu: **Original** (como o jogo era, `4:3` em preto liso), **Recomendado** e **Máximo** (`16:9` nativo onde possível, molduras artísticas `A19` em cenas `4:3` até outpainting `16:9` `A21`). Nenhum perfil aplica filtro em sprite (`A12`); editar uma opção depois muda para `Custom` sem apagar controles nem volumes.
- **D11.** Volumes separados de música, efeitos e vozes (onde o jogo os separa) e opção de silenciar quando a janela perde o foco.
- **D12.** Modo foto: captura limpa sem interface, gravada em PNG em pasta do usuário sem travar o quadro.
- **D13.** **Menu do mod responsivo e completo no mouse (2026-12-27):**
  - Escala responsiva em `720p`, `1080p`, `1440p` e `4K`, nas proporções `4:3`, `16:9`, `16:10`, `21:9` e `32:9`, em janela ou sem borda, com DPI `100%` a `200%` (`Per-Monitor V2`, `A2` e `A8`), sem texto cortado nem área de clique pequena demais.
  - Ponteiro sempre visível e sem atraso a `60–120 Hz` enquanto o menu está aberto, mesmo que o jogo oculte ou prenda o cursor (`ShowCursor`, `ClipCursor` ou DirectInput).
  - *Hover* imediato acompanhando o cursor, clique direto em abas, linhas, setas `<`/`>`, chaves e cartões de save, arrasto contínuo com captura (`SetCapture`) em barras deslizantes e de rolagem, rolagem pela roda do mouse (`WM_MOUSEWHEEL`) em listas longas (histórico, saves, remapeamento) e fechamento limpo por botão direito, botão fechar ou clique fora do painel.
  - **Zero vazamento (*click-through*):** nenhum clique, movimento, arraste, roda ou soltura do botão que fechou o menu pode vazar para o jogo pausado atrás dele. Hitboxes e renderização compartilham a mesma transformação DPI/widescreen.
  - **Prova:** roteiro automático das áreas de clique, arrasto e roda em `1080p`/`4K` e `MOD_DPI 96`/`192`, mais fotos de *hover*, arrasto e rolagem.

## E. Robustez
- **E1.** `Alt+Tab`, minimizar, perda/reinício de dispositivo de vídeo, suspender o Windows, trocar saída de áudio e desligar o monitor.
- **E2.** Windows 10 e 11; placas Intel, AMD e NVIDIA (registrar claramente o que não pôde ser testado na máquina local).
- **E3.** Pasta com espaço, acento, outro alfabeto ou somente leitura; Windows em português, inglês e CJK; usuário sem privilégio de administrador.
- **E4.** Saves antigos abrem, saves novos funcionam; encerrar o processo no meio de um salvamento nunca corrompe o arquivo (`.tmp` + `FlushFileBuffers` + `MoveFileEx`).
- **E5.** Fechar pelo botão X da janela, pelo menu e por `Alt+F4` encerra tudo sem processo preso.
- **E6.** Falha do mod grava log detalhado em arquivo (`mod_runtime.log`) e exibe mensagem clara, nunca fechamento mudo.
- **E7.** Abre pela loja de origem (ex.: Steam), preservando overlay, tempo de jogo e integrações originais (se alguma se perder, documentar qual).

## F. Percurso
- **F1.** Do título ao primeiro mapa, fala, menu, loja, batalha, salvar, carregar e vídeo: roda inteiro em roteiro automático.
- **F2.** Batalhas e áreas de começo, meio e fim abertas por save ou atalho de teste, sem travar nem vazar memória.
- **F3.** Todos os vídeos e finais abertos e conferidos (com legenda sincronizada quando houver tradução).

## G. Instalador
- **G1.** Instala, atualiza, confere e remove (`assets/instalador/`); devolve os arquivos originais byte a byte (SHA-256); nunca toca em saves.
- **G2.** Recusa versão desconhecida do jogo sem alterar nada; retoma ou desfaz instalação interrompida com segurança.
- **G3.** Manual em português e inglês fiel item a item ao que o programa realmente faz.

## T. Tradução (quando solicitada)
- **T1.** 100% dos textos traduzidos (diálogos, menus, itens, strings do executável, modelos de save e textos em imagens), contagem de pendentes = `0`.
- **T2.** Nada passa da caixa nem é cortado com a fonte escolhida e em cada tamanho de texto oferecido (`contagem automática de estouros = 0` + foto dos 10 piores casos).
- **T3.** Imagens e vídeos com texto traduzidos e aprovados em revisão lado a lado (`references/traducao.md` e skills `/traducao` + `/ocr`).
