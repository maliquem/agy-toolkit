# Letra: escolher a fonte e desenhar bem (A7, D8, T2)

## 1. Escolher a fonte

A fonte define a cara do jogo inteiro e é o item que mais gera "não gostei". **Quem escolhe é a pessoa, por foto.** O trabalho da sessão é trazer boas candidatas e eliminar as ruins.

**Passo 1. Ler o estilo do jogo:** época, tema, letra original (pincel, serifa de livro, pixel, técnica), logo e molduras.

| Jogo | Procurar | Evitar |
|---|---|---|
| fantasia, wuxia, medieval | serifa humanista, com traço de pena | geométrica sem serifa, "fantasia" ilegível |
| terror, gótico | serifa estreita de alto contraste | letra gotejando |
| ficção científica, robôs | sem serifa técnica, cantos retos | letra de app moderno |
| pixel art de 240 linhas | fonte de pixel no tamanho nativo e múltiplos | vetorial fina |
| livro, detetive, guerra | serifa de jornal, máquina de escrever nos documentos | cursiva em texto corrido |

Pode haver duas: uma para fala, outra para título ou número. Mais que isso vira bagunça. Fonte "moderna e genérica" é a recusa mais comum.

**Passo 2. Cinco candidatas ou mais**, com licença que permita distribuir (OFL, domínio público). Fontes do Windows podem ser usadas na máquina da pessoa, mas não vão no pacote. Baixar pede permissão. Sem poder baixar agora: montar a folha com as do Windows para a pessoa apontar o estilo, dizer que não podem ir num pacote, e propor a equivalente livre pelo nome.

**Passo 3. Folha na caixa real:**
`python scripts/fontes.py foto.png --caixa x,y,w,h --texto falas.txt --fontes "a.ttf;b.ttf" --saida folha.png --altura 24 --limpa x,y`
As falas: a mais longa, uma com nomes próprios, uma com números, uma com os acentos do idioma. A mesma altura de maiúscula em todas. Ainda sem foto do jogo (sem DLL, ou tela exclusiva): fazer uma tela imitada com o tamanho e as cores da caixa, dizer que é imitada, e repetir com foto antes de fixar.

**Passo 4. Eliminar antes de mostrar:** glifo faltando; `I` igual a `l` (Illusory, Li); `rn` que parece `m`; `1`, `l`, `I`; `0`, `O`; zero antigo igual a `o` (comum em serifas de livro: ruim para HP e preço); número que dança em coluna; fala que passa da caixa; traço que some com contorno.

**Passo 5. Mostrar a folha** com a recomendada primeiro e o motivo em uma linha. Escolhida, aplicar e tirar foto **do jogo** em fala, menu, loja e batalha, a 1080p e 4K. A aprovação que vale é a dessa foto. Registrar com data.

`I` igual a `l` numa fonte aprovada por todo o resto: desenhar barras no `I` maiúsculo resolve, se a licença permite modificar (na OFL, com outro nome).

## 2. Medir

- Trocar a fonte obriga a refazer larguras, quebras e botões. Largura velha com letra nova corta ou espalha.
- Largura = soma dos avanços mais os pares de kerning, lida da própria fonte em tamanho de referência. Muita fonte nova só tem kerning na tabela GPOS, que GDI e Pillow básico ignoram: gerar a `kern` ou aplicar os pares por conta própria. O medidor e o desenho têm de usar a mesma conta.
- Letra do Windows em tamanho pequeno arredonda o avanço: buraco depois do `m`. Corrigir só nele; em todas, `cl` vira `d`.
- Quebra por largura real, nunca por número de letras. Página termina em fim de frase quando cabe. Evitar palavra sozinha na última linha e texto sob a seta de "continua".
- **Prova:** contagem automática de falas que passam da caixa = 0, em cada tamanho de letra oferecido, mais foto das dez piores.
- Botão e pergunta curta: medir a palavra mais larga antes de fixar a caixa ("Yes" tinha 27 pontos numa caixa de 24).
- Nome longo: encolher só o que passa, até um piso legível (~55%); abaixo disso, abreviar.
- Letra 25% maior pode deixar 41% das falas fora: oferecer tamanho só com páginas refeitas.

## 3. Letra em alta resolução

O jogo continua desenhando a letra dele na superfície original: medir, apagar e rolar seguem funcionando. A DLL anota os pontos que cada letra mudou, tira da imagem final e desenha a mesma letra grande por cima. Pronto em `common/hd_text.h`.

- Letra coberta por outra coisa não aparece: conta só o que ficou à vista.
- Limite de letras guardadas: descartar primeiro as que não estão à vista, senão nome e HP voltam ao original depois de horas.
- Texto em animação, digitando ou em fade segue o jogo.
- Detector automático de letra grande onde o jogo não escreveu acha defeito que a foto não mostra.
- Contorno e sombra crescem com a escala. Linha de base alinhada com ícones e números.
- Jogo em pixel puro: a letra de pixel do jogo ampliada pode ser a escolha certa. Perguntar.

## 4. Quando a letra tem de caber no formato do jogo

- Fonte bitmap: regerar mantendo as medidas que o programa espera; conferir todas as letras usadas, incluindo acentos, aspas e reticências. Letra ausente vira nada ou quadrado: `%` vazio obrigou a escrever "percent".
- Letra de pixel com largura variável: duas colunas entre letras; uma só depois de letra aberta à direita (r, t, f, c, k, v, x, y, z). `r` com uma coluna lê `m` em "rn". Conferir pares ampliados.
- Página de código: letra acentuada pode exigir trocar a tabela. Chaves de evento e nomes que vão para o save ficam no original; trocar só ao desenhar.
- Texto dentro do executável copiado em pedaços não aceita ponteiro novo.
- Campo fixo (nome com 10 letras + zero): cortar em fronteira de palavra.

## 5. Texto em imagem

Placa, botão, título e tutorial desenhados: refazer com a mesma família de fonte e o mesmo efeito, sobre o fundo refeito que continua grade, listras e textura. Mostrar original e nova lado a lado. Antes de ampliar: o 2x sai da versão traduzida.
