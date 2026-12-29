# Robustez, instalador e entrega (E1–E7, G1–G3)

## 1. Robustez: o que provar

| Situação | O que fazer no código | Prova |
|---|---|---|
| Alt+Tab, minimizar | soltar teclas; não perder a tela | foto depois de 5 idas e voltas |
| placa perdida, driver reiniciado | recriar **tudo** (texturas, alvos, shaders); tentar a cada 0,5 a 1 s; aviso depois de 5 falhas | perda simulada na base e uma real |
| suspender, desligar monitor, trocar saída de som | idem; reabrir o som | máquina da pessoa, com ela |
| sem placa de som | jogo abre mudo e tenta de novo quando surge | som desligado |
| fechar pelo X, menu, Alt+F4 | encerrar tudo; vigia de 4 s que encerra o próprio processo (não vem na base) | código de saída e lista de processos |
| Steam | abrir pelo cliente; overlay; tempo de jogo | uso real |
| pasta com espaço, acento, chinês; só leitura; sem administrador | caminhos "W"; dados do mod em `%LOCALAPPDATA%` se não puder ao lado | roteiro de abrir e salvar em cada uma |
| arquivo de ajustes vazio, cortado, absurdo | campo a campo ao padrão | teste automático |
| processo morto ao salvar | arquivo ao lado, conferir, trocar | 40 mortes, 0 perdas |
| outra versão do jogo | nada muda, aviso | 1 byte trocado |
| duas cópias abertas | trava com nome da pasta, se dividem temporários (não vem na base) | abrir duas |

O que não foi testado (Windows 10, outra marca de placa, HDR, controle) vai escrito no manual e no relatório, como não testado.

## 2. Instalador pronto

`assets/instalador`: `monta.py` compara a pasta original com a pronta e gera um `Setup.exe` só com as diferenças. Usa o compilador que já vem no Windows.

1. `work/original`: cópia intocada, versão conhecida. `work/pronto`: o jogo como deve ficar.
2. Copiar `instalador.exemplo.json` e preencher. `novos`: arquivos do mod. `copias`: original com outro nome (a `SDL2_orig.dll`), que sai da pasta da pessoa e não do pacote. `saves`: o que nunca entra. `limpa`: cache que o jogo refaz; é **apagado sem cópia** ao instalar e ao remover, então só o que se viu o jogo recriar. `gerados`: o que o mod cria e sai ao remover. O programa recusa regra que alcance save ou arquivo do jogo, mas só reconhece saves pelos nomes comuns e pelos de `saves`: preencher. `steam`: pasta dentro de `steamapps/common`, para achar sozinho.
3. `python monta.py instalador.json`. Ler a lista: "quase tudo é byte novo" pede olhar se não está indo conteúdo do jogo.
4. `python monta.py --teste` prova o instalador na máquina.
5. Provar com o jogo real, numa cópia: instalar, jogar, atualizar, conferir, remover; somas iguais às do começo; saves intactos.

O que ele garante: recusa versão desconhecida sem mudar nada; prepara tudo ao lado antes de trocar; parou no meio, rodar de novo termina ou desfaz; arquivo preso avisa; o que a pessoa mudou depois vai para `_mod_changed_files`; sem janela: `Setup.exe install|uninstall|status jogo "pasta"`.

Limites: arquivo até 2 GB; sem assinatura digital, o SmartScreen avisa (dizer no manual; não pedir para desligar o antivírus); pacote de texturas de centenas de MB vai separado.

Saves automáticos e fotos ficam ao remover. Dizer isso na tela ou no manual.

## 3. O que pode ir no pacote

- Código próprio, diferenças, fontes com licença, avisos de licença (FSR, CRT, JaNai, bibliotecas).
- Não: executável, DLL, arte, som ou vídeo do jogo; fonte do Windows; ferramenta sem licença de redistribuição; chave ou senha; caminho com o nome da pessoa (procurar `C:\Users\` nos binários e no registro).
- Arte refeita e texto traduzido são obra derivada: explicar à pessoa e deixar a decisão de publicar com ela.

## 4. Manual

Nos idiomas pedidos, mesmo conteúdo, para quem joga: o que é, o que precisa (qual versão do jogo), instalar, primeiros ajustes, controles (tabela), opções do menu uma a uma, saves automáticos, remover, problemas comuns (com o caminho do registro), o que não foi testado, créditos e licenças. Conferir **item a item contra o programa** no fim: menu muda e manual esquece.

## 5. Entrega

Seguir também o padrão canônico de repositório, pastas em `D:\Jogos Modernizados\` e verificação em `references/ENTREGA_DOS_JOGOS.md`.

1. `painel.py situacao docs/modernizacao/exigencias.tsv --dll caminho.dll`: nada aberto que não esteja com a pessoa; nenhuma prova antiga que a mudança alcance.
2. Build final do zero; somas anotadas.
3. A pessoa testa **uma cópia**, com um roteiro curto: 10 passos, o que olhar em cada um.
4. Só depois da aprovação, trocar a que ela joga.
5. Publicar, enviar ou marcar versão: só a pedido.
6. Limpar pastas de trabalho: só depois da aprovação, listando antes. Guardar as provas fora do que se apaga. Junção de pasta no Windows: desfazer a junção antes de apagar, senão os dados reais vão junto.
