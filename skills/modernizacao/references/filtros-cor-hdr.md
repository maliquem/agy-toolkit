# Filtros, CRT, cor e HDR (A6, A10–A13, A22)

## 1. Filtro nunca em sprite

Personagem, monstro, objeto, retrato e ponteiro ficam no ponto original. Filtro só em cenário e em interface, cada um com o seu seletor. Isso exige saber de quem é cada ponto da tela.

**Dono de cada ponto:** cenário = igual ao mapa refeito sem ninguém por cima; interface = o que as janelas mudaram; o resto, e os oito vizinhos de uma figura, é figura. **Na dúvida é figura.** Se o mapa refeito difere mais de 2% do que o jogo mostrou, nada é filtrado naquele turno.

Jogo que entrega a imagem já montada: refazer o mapa por fora ou marcar o dono dentro das rotinas de desenho. Se não der com segurança, não oferecer o filtro e escrever o motivo medido.

**Prova por contagem:** em cada cena, cada filtro e três resoluções, pontos de figura diferentes do quadro sem filtro = 0. Um projeto fechou em 0 de 152 milhões. A foto não basta: um vazamento de 1 ponto não se vê.

## 2. Filtros que valem a pena

| Filtro | Onde | Observação |
|---|---|---|
| Sharp Bilinear | padrão geral | nítido, sem pontos desiguais |
| Nearest, Bilinear | opção | bilinear não serve para letra |
| Bicúbico (Catmull-Rom) | cenário, interface | lê dois pontos além: prender o resultado entre os vizinhos, senão sai ponto escuro |
| FSR 1 | arte pintada | MIT; levar o aviso no pacote |
| Trilinear + anisotrópico 16x | 3D | |

xBRZ é GPLv3: não misturar com código de outra licença. Conferir a licença de todo shader copiado.

Linha escura entre peças: o filtro leu além da borda da peça. Conserto: filtrar o mapa **montado**, com o chão pintado também sob as figuras, ou margem que repete a borda. Bloco cheio de chão é opaco; borda suave nele escurece.

Cor em 5 ou 6 bits por canal: converter no shader com a conta do jogo, senão o verde sai diferente do original.

Direct3D 9: dois filtros num shader só passam do limite do `ps_3_0` (erro X4505) e tudo sai sem filtro, calado. Dois passos. Testar **todas** as combinações do menu: 14 de 41 falhavam num projeto, incluindo o perfil Máximo.

## 3. CRT Lottes (jogos 2D)

- Ajustes: linhas, máscara, brilho difuso, nitidez, curvatura, claridade. Predefinições: TV, monitor de PC, fliperama.
- O passo da máscara e das linhas cresce com a saída: 3 pontos em 1080, 4 em 1440, 6 em 2160 na predefinição de monitor; o dobro nas de TV e fliperama. Passo fixo some em 4K. Passo quebrado ondula: usar inteiro.
- É efeito de tela inteira, por cima de tudo, inclusive sprites. Com ele ligado, filtro de camada não faz sentido: dizer no menu.
- Compilar os shaders ao abrir. Na primeira troca custava 150 a 250 ms.
- Medir com imagem de teste em três resoluções; o número vale mais que a foto.

## 4. Correção de cor

Brilho, contraste, saturação, gama, temperatura. **Neutro = imagem byte a byte igual**: o passo não roda. Provar nas 65.536 cores, ou com `compara.py`, em cada combinação. Tabela de 256 níveis por canal ou conta no shader, com erro de até 1 em 255.

## 5. HDR

- Desligado de fábrica. Sem monitor HDR nada muda, e a opção some do menu (é o que a base faz) ou diz por quê.
- Tudo segue em 8 bits; só o último passo converte para scRGB (`R16G16B16A16_FLOAT`, 1,0 = 80 nits). Branco da imagem em 200 nits, ajustável de 80 a 480.
- Em 3D, só o claro da cena sobe ao pico do monitor. Interface e texto ficam no nível de papel, por uma máscara exata ao ponto: meio ponto de erro acendeu 1.257 pontos na moldura.
- Detectar pelo DXGI (`IDXGIOutput6::GetDesc1`) no monitor da janela. Nunca mudar o modo do Windows.
- Direct3D 9 sozinho não faz: precisa de saída em D3D11. Se a placa recusa, dizer e seguir em cor normal; não tentar a cada quadro.
- Ajuste de aspecto só vale "sim" olhado num monitor HDR. Sem ele: "não provado".

## 6. Foto de teste

Há duas: a do quadro do jogo e a da saída. Correção de cor, CRT e HDR só aparecem na da saída. Confundir as duas já fez um defeito passar.

## 7. Texturas ampliadas em memória

Cópia 4x para filtro bom em 3D: teto de memória (ex.: 450 MB) e, acima, recuo para trilinear. Arte 2D ampliada mostrada em 1080p: `mip bias` de -0,5, senão sai borrada.
