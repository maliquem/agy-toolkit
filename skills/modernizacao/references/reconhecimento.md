# Reconhecer o jogo e escolher a rota

Ler na fase 0 e na fase 3. Resultado: `docs/modernizacao/RECONHECIMENTO.md` (gerado) e `MOTOR.md` (escrito à mão, com endereços).

## 1. O que o programa já responde

`python scripts/reconhece.py PASTA_DO_JOGO --saida docs/modernizacao` só lê. Diz programa principal, bits, API de imagem, proteção, motor, formatos, saves e rotas.

- Importação direta do programa principal vale mais que nome achado no texto do arquivo: a SDL, o DOSBox e DLLs auxiliares citam `d3d9.dll` sem o jogo usar.
- "Módulos do jogo" pode ter a API em outra DLL: o gancho entra nela.
- "Wrapper ou mod já na pasta": o jogo já foi mexido. Pedir à pessoa a cópia original antes de medir qualquer coisa; assinatura e soma saem erradas de arquivo mexido.
- O programa erra. Conferir abrindo o jogo (seção 4).

## 2. Rotas de entrada, da mais simples à mais cara

| O jogo desenha com | Rota | Guia |
|---|---|---|
| DirectDraw, 640x480, 8 ou 16 bits | `assets/kit-ddraw`: DLL `ddraw.dll` ao lado do jogo | kit.md |
| DirectDraw em outro tamanho | a mesma base, mudando o presenter e as telas falsas | kit.md, seção 5 |
| Direct3D 1 a 7 | dgVoodoo2 para ver rodando; depois `ddraw.dll` própria que traduz para D3D11 | 3d.md |
| Direct3D 8 | proxy `d3d8.dll` que cria o Direct3D 9 por baixo: dá profundidade como textura e shader 3.0 | 3d.md |
| Direct3D 9 | proxy `d3d9.dll`, ou troca de `Direct3DCreate9` na DLL do motor | 3d.md |
| Direct3D 10/11, OpenGL | proxy `dxgi.dll`/`opengl32.dll`, ou injeção por `winmm.dll`/`version.dll` | ganchos.md |
| SDL 1, 2, 3 | nossa `SDL2.dll` que repassa à original, copiada na máquina da pessoa como `SDL2_orig.dll` | ganchos.md |
| GDI (`StretchDIBits`, `BitBlt`) | DLL carregada por `winmm.dll`/`version.dll` que troca a importação | ganchos.md |
| DOS dentro de DOSBox | `opengl32.dll` ao lado do `dosbox.exe` recebe o quadro cru; config `output=opengl` (sem isso a nossa DLL nunca recebe o quadro), `scaler=none`, `aspect=false` | seção 7 |
| Motor com versão aberta (ScummVM, reimplementação) | usar o motor aberto; o trabalho vira configurar, traduzir e ampliar; os guias de arte, texto e testes valem | site do motor |

Wrapper pronto (cnc-ddraw, dgVoodoo2, DXVK) resolve "abrir no Windows 11" em minutos e é um bom primeiro degrau. Não resolve filtro por camada, movimento suave, letra em alta resolução nem menu com a cara do jogo: para isso a DLL tem de saber o que o jogo desenha. Dizer à pessoa qual dos dois ela está escolhendo.

## 3. Proteção: onde parar

- UPX e semelhantes: só compactam. O código aparece na memória depois de abrir; gancho depois da descompactação, nunca no arquivo.
- Steam stub: o jogo precisa abrir pelo cliente (fora dele sai com código 53). Assinatura conferida na memória, não no disco.
- StarForce, SecuROM, SafeDisc, Themida, VMProtect: não alterar o executável nem contornar a proteção. Quase sempre há DLL do motor sem proteção ao lado, que importa a API de imagem: os ganchos vão nela. Provado com StarForce em 140 aberturas.
- Se nada couber sem mexer na proteção, parar esse caminho e dizer à pessoa. Alternativa honesta: versão relançada sem a proteção, que ela compre.
- Checagem simples de disco (nome do volume e um arquivo): a pasta com os arquivos do disco da própria pessoa pode responder como CD (`common/disc.h`). A checagem continua existindo e lê o arquivo de verdade. Não serve para disco com proteção criptografada.

## 4. Ver rodando, antes de planejar

1. Fazer a cópia de trabalho (SKILL.md, fase 1). Nunca testar na pasta original.
2. Jogo antigo em tela exclusiva muda a resolução do monitor da pessoa. Perguntar antes, ou abrir já com a DLL ou um wrapper em janela.
3. Fotografar título, mapa, fala, menu, loja e batalha: são as telas de comparação do projeto inteiro.
4. Anotar o que já está ruim no original (texto cortado, cor, queda). Sem isso, defeito antigo parece defeito do mod.

## 5. O que descobrir no código (vai para MOTOR.md)

Cada linha: `nome | endereço com a base declarada | o que faz | quem chama | como foi confirmado`.

- **Relógio.** Quantos turnos de lógica por segundo e de onde vem a espera. Exemplo real: relógio de 100 tiques, um turno a cada 4, lógica e desenho juntos = 25 por segundo. Baixar o passo dobra a velocidade de tudo. Não copiar o número de outro jogo do mesmo motor: três jogos de uma série tinham 20, 20 e 25.
- **Ordem de desenho.** O jogo junta os objetos numa lista e desenha no fim (dá para separar camadas), ou desenha direto na imagem (não dá, sem refazer)? A lista é o ponto de ataque de filtro e movimento suave.
- **Tabelas de ponteiros.** Trocar a entrada da tabela de desenho é mais seguro que trocar instrução.
- **Teclas.** Todas as chamadas de leitura de tecla e os códigos comparados. Define a tecla do menu e os atalhos livres. Algumas só valem com a depuração ligada.
- **Texto.** Quem desenha letra, de onde é chamado (a mesma rotina serve a nome e fala: separar pelo endereço de retorno), página de código, largura por letra.
- **Saves.** Bloco de memória que vira arquivo. Com o mapa dele dá para montar saves de teste e chegar ao fim do jogo sem jogar 40 horas.
- **Som.** Qual buffer é música e qual é efeito; a regra de um jogo não vale no outro.
- **Vídeo.** Biblioteca, tamanho, em que thread toca.
- **Tela ativa.** Reconhecer a tela pela classe ou variável do jogo, não por aparência.

Confirmar pelo que a função faz, com ponto de parada ou foto, não pelo nome: numa tabela de tipos de câmera, plano e 3D estavam trocados, e a função "da tela 4:3" era também a que avançava os efeitos, que correram 3 vezes mais rápido.

## 6. Dados do jogo

- Antes de editar um formato: ler e regravar todos os arquivos e ter byte a byte o original (soma igual). Só então mudar conteúdo. Um arquivo do próprio jogo pode já vir estragado; anotar.
- Alguns jogos invertem todos os bits (`0xFF - x`) ou somam constante. O cabeçalho repetido em muitos arquivos denuncia.
- Página de código: 932 japonês, 936 chinês simplificado, 949 coreano, 950 chinês tradicional. O programa conta os textos soltos; os que ficam dentro do executável precisam da conferência à mão.
- Extensão mente: JPG em `.bgr`, MPEG em `.bik`. O programa identifica pelo conteúdo.
- Arquivo solto pode substituir o do pacote: descobrir a ordem de busca evita editar o que não é lido.
- **Texto que o jogo não lê** existe: provar antes de traduzir (traducao.md, 3).
- Mapa ou cena que o jogo nunca abre pode estar quebrada nos dados. Conferir se alguém a chama antes de consertar.

## 7. Jogo de DOS

- Pixel não é quadrado: 320x200 aparece em 4:3. Escala exata: 1200 linhas dá 5x6; em 1080, 4x5 fica 4% estreito. Mostrar a conta à pessoa.
- Medir ritmo com ciclos fixos (20.000, 60.000, 120.000), não por relógio. O teto da tela do DOS é 70.
- Um jogo não escrevia o último byte de cada 64 KB: quatro pontos pretos fixos. Cobrir com o vizinho só quando estiver preto.
- O DOSBox lista a pasta uma vez; arquivo criado depois não aparece para `COPY`.
- Imagem de CD precisa ter os setores do disco real: 25 setores a menos tocaram a música errada em todas as faixas.

## 8. Versões do jogo

Registrar SHA-256 do executável e dos arquivos mexidos, e de que loja ou edição vieram. A DLL e o instalador só agem na versão registrada; nas outras, o jogo abre normal e o registro diz por quê. Suportar outra edição é repetir a prova, não trocar a soma.
