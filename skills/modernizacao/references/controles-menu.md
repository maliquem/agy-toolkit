# Controles, menu do mod e conforto (C1–C7, D1–D13)

## 1. Controle

- Ler **todos** os controles e seguir o que agiu por último. Defeitos comuns: só o primeiro é lido; DualShock ignorado quando existe um XInput ligado.
- XInput para Xbox. DualShock 4 e DualSense por raw input da janela, sem driver; ligar e desligar chega como mensagem. Família pelo fabricante (`0x054C`). Resto por `joyGetPosEx`.
- Estado por controle. Ao desconectar ou perder o foco, soltar tudo, senão a tecla fica presa.
- Zona morta radial, não por eixo; analógico 0,20 a 0,24; gatilho 0,15 em jogo que mede a força, perto de 0,5 quando ele faz papel de botão (a base). Ajustável.
- Repetição em menu: 300 a 380 ms para começar, 95 a 140 ms entre passos.
- Analógico já inclinado ao abrir uma tela só vale depois de solto.
- Ponteiro: analógico direito move, gatilho clica; some no controle e volta no mouse, também em janela.
- Dica de botão na tela muda conforme o último controle usado.
- Toque curto: usar o evento da tecla, não o estado uma vez por quadro. `GetAsyncKeyState` sem borda fazia um toque descer três linhas.
- Dois Shifts soltos juntos: o Windows avisa uma soltura; soltar os dois.
- Repetição automática de tecla que o jogo não viu descer: ignorar.

Prova: roteiro com `MOD_PAD` do título à saída prova o **fluxo**. O **aparelho** só se prova com ele na mão: até lá, C1 é "parcial". Pedir à pessoa um teste de dois minutos por controle.

## 2. Remapear

- Dentro do jogo, tecla e botão, duas posições por comando. Editar arquivo não conta.
- Esc cancela a captura; só é gravado ao remapear o próprio comando Cancelar.
- Tecla já usada: ela muda de dono e o menu diz quem a perdeu. O outro comando não perde as demais teclas.
- OK e Cancelar nunca ficam sem tecla. Home fica reservada.
- "Voltar ao padrão". Nome de tecla desconhecido no arquivo fica sem ação e o resto carrega.
- Uma tabela só de nomes de tecla, para ler e gravar.

## 3. Menu do mod

- **Tecla:** Home em todos; F1 também se o jogo não usa. Se o jogo usa Home, só F1 (na base, mudar o teste de `VK_HOME` em `host.cpp`). Conferir pela lista de teclas lidas (reconhecimento.md, 5), não por tentativa.
- **Entrada:** ao abrir, mandar "soltou" de tudo ao jogo. Ao fechar, a tecla ou botão que fechou não chega ao jogo, nem na descida, nem na subida, nem se continuar apertado. Não abrir durante vídeo.
- **Tempo:** se der, pausar o relógio do jogo e descontar a pausa. Se não, dizer que o jogo segue atrás.
- **Aparência e cache (D5):** moldura, fundo, cores, abas/setas ornamentadas, cursor e ponteiro lidos dos arquivos instalados da pessoa, com recuo para o visual simples. Nada do jogo entra no pacote do mod. Letra com fonte legível em 720p e 4K. Manter cache persistente de moldura/chrome, fontes, superfície DIB e textura GPU (`UpdateSubresource`), coalescer redesenhos de `WM_MOUSEMOVE` à taxa da tela e adiar gravação de configuração/som para soltura do mouse ou fechamento (sem engasgo). Expor no `Home`/`F1` as opções nativas relevantes do jogo (dispositivo de BGM, SE, velocidade de texto, detalhe) com sincronia ao vivo; quando o título ou diálogo de *Load* original for legado/inconsistente (ex.: janela Win98 ou título sem botão de opções), oferecer tela de título padronizada de 5 itens (*Continue*, *Load*, *New Game*, *Option* → `Home`/`F1`, *Exit*, sem *flash* do menu antigo) e modal *Load* HD translúcido (com guarda contra saves corrompidos). Prova: foto ao lado de um menu original.
- **Efeitos sonoros unificados de UI (`ui_sfx`, D5):** quatro sinais consistentes (*Move*, *Confirm*, *Cancel*, *Error*) no menu do mod e nas telas/modais gerenciados pelo mod (título, *Load*), lidos em memória dos arquivos instalados do jogo ou sintetizados por fallback procedural limpo (zero bytes de áudio protegido distribuídos no pacote). Respeitar volume de efeitos, chave de SE do jogo e silêncio sem foco; manter **100% mudo** em testes *headless*. Deduplicar *hover* e quantizar arraste de barra para não metralhar o som.
- **Páginas:** Perfis, Imagem, Som, Controles, Jogo, Saves. Se não cabe em 960x720, página nova, não letra menor.
- **Mouse completo, responsivo e ponteiro HD em todo o jogo (D13):** ponteiro HD temático/ornamentado desenhado em **pixels nativos da tela** e estável a 60–120 Hz em todo o jogo (título, menu `Home`/`F1`, mapa, batalha, menus internos e diálogos), substituindo todos os ponteiros legados de baixa resolução. Ocultar o cursor do SO na área cliente (`SetCursor`) e interceptar `SetCursorPos`/`ShowCursor`/`ClipCursor` para eliminar sequestros ou pulos autônomos do cursor após entrada do mouse físico. No menu: *hover* que acompanha o cursor; clique em abas, botões e setas `<`/`>`; arraste contínuo em barras deslizantes e barras de rolagem com `SetCapture` (mantendo o arraste mesmo se o cursor sair da trilha); roda do mouse para rolar listas; clique direito, botão `X` ou clique fora do painel para fechar/voltar. Calcular layout e áreas clicáveis a partir da mesma transformação de DPI Per-Monitor-V2 (100%–200%) e de qualquer resolução/proporção (4:3, 16:9, 21:9, 32:9), sem desalinhamento entre visual e hitbox. Bloquear 100% dos eventos de mouse (movimento, clique, arraste, roda e soltura do botão que fechou/abriu o menu) para que nada vaze ao jogo pausado.
- **Ajuda** de uma linha por opção, dizendo quando só vale ao reabrir e quando uma opção anula outra.
- Aviso de problema só some com tecla ou clique, não com o mouse passando.
- Só mostrar o que funciona naquele jogo.
- Perfis: Original (laterais 4:3 em preto liso), Recomendado (fábrica: 16:9 nativo onde possível; molduras artísticas A19 em cenas estritamente 4:3 até o outpainting 16:9 A21), Máximo (mesma regra 16:9/molduras/outpainting). Preto liso, desfoque escuro, molduras artísticas e alternância de arte 16:9 ficam selecionáveis no menu. Mudar um ajuste mostra "Custom"; trocar de perfil não apaga controles nem volumes.
- Idioma: perguntar. Padrão desta skill: inglês. Segundo idioma é trabalho a mais: os textos da base estão em `menu.cpp`.

Ajustes em arquivo: gravação inteira ou nada; vazio, cortado ou absurdo volta ao padrão campo a campo e o jogo abre. Sem permissão: avisar no menu.

## 4. Conforto

- **Acelerar / Turbo até 6x (D4):** turbo até `6x` no jogo inteiro (batalhas, exploração/mapa, menus internos, diálogos e cutscenes), pausado automaticamente (`1x`) na tela de título, no menu do mod, no modo foto e em vídeos, sem acelerar música. Oferecer velocidades separadas para **Batalha** (`Battle turbo speed`) e **Campo/Resto** (`Other turbo speed`) nos passos `1x`, `1,5x`, `2x`, `3x`, `4x`, `5x` e `6x`, além de modo **segurar** ou **alternar** (*hold/toggle*). Incluir atalhos remapeáveis em tempo real **`Turbo +`** (`=`) e **`Turbo -`** (`-`) (teclado e controle), com aviso imediato na tela e selo discreto **`» Nx`** no canto enquanto ativo. Acelerar a lógica e as esperas com salvaguardas de passo/colisão para não atravessar paredes nem pular gatilhos em `6x`; cena que espera a música acabar não acelera (outro relógio). Medir turnos por segundo em batalha e mapa.
- **Histórico (D7):** últimas 200 falas ou mais. Nome só quando o jogo diz; senão, sem nome. Fala de várias páginas é uma entrada só. Na batalha, comando de batalha vence.
- **Letra e velocidade (D8):** letra maior refaz quebra e páginas (texto-fonte.md). Fala com escolha por posição do clique fica no tamanho original.
- **Volumes e MIDI SoundFont (D11):** no buffer de cada som, sem mexer no volume do Windows. MIDI: controle 7 de cada canal; `midiOutSetVolume` muda o do Windows. Devolver ao jogo os valores que ele pôs. Silêncio fora da janela: volume mínimo, sem pausar, também no menu e no vídeo. Quando o jogo usa BGM em MIDI, incluir síntese opcional embutida por **SoundFont** (FluidSynth estático, `.sf2`/`.sf3`/`.dls`) com pasta `Soundfont\` criada junto ao jogo e seletor na aba **Som** (habilitado no modo MIDI); sem SoundFont escolhido, manter **100% dormente** (zero threads e zero dispositivos de áudio abertos) e nunca chamar WinMM segurando travas internas.
- **Foto (D12):** com e sem interface (ex.: modo foto e/ou `F12` completa / `F8` limpa). Copiar na thread que desenha, gravar em outra (57 ms viraram 1 a 6); ao sair, esperar a gravação.

## 5. Saves rápidos e automáticos (D3, D9)

1. Só em momento seguro, definido pelo código do jogo: mapa livre, vez do jogador parada por meio segundo. Nunca em golpe, fala, vez do inimigo ou carga.
2. Arquivos próprios, com nome que o jogo não abre, em pasta própria (a base usa `mod_autosave`). **Nunca** nos saves do jogo.
3. Rodízio de 5, com foto, data e lugar; um por mudança de mapa ou a cada 5 minutos; parado não repete. Data no futuro (relógio errado) sai primeiro do rodízio.
4. Escrever ao lado, `FlushFileBuffers`, conferir, `MoveFileEx` com troca. Estragado sai primeiro do rodízio.
5. Falha avisa uma vez e tenta depois. Testar se dá para criar o arquivo **antes** de chamar a rotina do jogo: muitas fecham o jogo se falha.
6. Carregar espera a gravação em curso.
7. Prova: encerrar o processo no meio da gravação 40 vezes; sempre sobra um arquivo inteiro e os do jogo têm a mesma soma.

O formato: chamar a rotina de salvar do jogo desviando o caminho do arquivo, ou copiar o bloco de memória inteiro que ele grava. Trocar a ordem de comandos do roteiro numa tradução quebra save antigo.
