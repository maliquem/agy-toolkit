# Resolução, janela, widescreen e escala da interface (A1–A5, A8, A19, A20)

## 1. Desenho geral

O jogo desenha num quadro próprio, do tamanho original; a DLL leva esse quadro à janela. Assim resolução, filtro e janela não encostam na lógica. A escala sai da altura: `escala = altura da saída / altura do jogo`, com a largura que sobra virando cenário a mais ou lateral.

## 2. Resolução e janela

- Testar 1280x720, 1920x1080, 2560x1440, 3840x2160; 16:10, 21:9, 32:9, 4:3 e monitor em pé. Em pé: piso de largura em 4:3, senão a imagem estreita.
- Divisão inteira na escala zera o recurso: 1080/480 virou 2, e 720/480 virou 1, "sem efeito".
- DPI: Per-Monitor V2, com recuo para as versões antigas (`SetProcessDpiAwarenessContext(-4)`, depois `SetProcessDpiAwareness(2)`, depois `SetProcessDPIAware`). Tamanhos sempre em pontos reais.
- Tamanho máximo da janela: área útil do monitor menos barra de título. Limitar também valor absurdo vindo do arquivo.
- Guardar o tamanho ao fechar ou meio segundo depois de soltar; maximizado não vira o tamanho salvo; F11 duas vezes volta ao tamanho arrastado.
- Usar o monitor onde a janela está, não o primeiro.
- Trocar modo com o jogo aberto: soltar recursos da placa antes, não durante vídeo (adiar até acabar), soltar a trava antes do `SetWindowPos`. Modo recusado volta ao anterior e diz o motivo.
- Alt+Enter se prova com a janela visível. Um arnês que desliga a tela cheia já deixou passar "sem borda" que só existia no papel.

## 3. Ampliação sem filtro (três modos, sempre os três)

- **Pixel nítido** (fábrica): cada ponto continua duro, só a divisa entre dois é misturada.
- **NN puro**: nenhuma mistura; pontos de tamanhos desiguais em escala quebrada.
- **NN inteiro**: pontos iguais, bordas pretas. Em 1080 com jogo de 480 linhas só cabe 2x: a letra fica pequena; avisar.

A câmera arredonda depois de somar tudo. Somar antes já escolheu a coluna vizinha no empate.

## 4. Mais cenário nas laterais

**Regra global (2026-12-27):** renderizar **16:9 nativo sempre que possível (A4)** — câmeras 3D e qualquer mapa 2D com rolagem mais largo que 4:3 abrem nativamente para 16:9 (e proporções mais largas até o limite do mapa), travando as bordas da câmera para não mostrar vazio, ampliando o descarte de entidades e sprites para nada surgir ou sumir na antiga margem 4:3 e mantendo o clique do mouse exato no mundo.

Antes, medir a largura real de todos os mapas: a largura boa é a que a maioria cobre e que respeita o alinhamento do jogo (ex.: 856 = múltiplo de 8 e 1,78 de 480).

Achar **todos** os lugares que repetem a largura: buffer, recorte, colunas de peças, fade, flash, limite da câmera, lista de objetos visíveis, clique. A mesma largura costuma estar em duas constantes. O que ficar de fora vai anotado.

Defeitos que sempre aparecem:

| Sinal | Causa | Conserto |
|---|---|---|
| objeto some ou surge na borda | descarte pela largura antiga | usar a nova na lista e no desenho |
| sobra do quadro anterior na lateral | mapa mais estreito que a tela | pintar de preto ou espelhar |
| câmera em X negativo, lógica com peça -1 | limite calculado com piso antes do teto | inverter a ordem; mapa estreito fica no centro |
| caixa de fala partida em dois | âncora no centro dos 640 pontos | recalcular o X antes de desenhar |
| retrato cortado em linha reta | recorte 4:3 | desenhar o retrato inteiro por cima |
| fundo distante some | camada só cobre a largura antiga | repetir, ou anotar como limite |
| fade ou clarão só no meio | segunda constante | mudar as duas |
| céu ou vazio atrás da parede (3D) | cenário só existia para 4:3 | preto no que não é cenário |

Escolher o modo pela tela ativa: cena fixa e vídeo em 4:3 no centro; mapa largo em 16:9. Nunca esticar. Mapa que não aguenta desliga o recurso sozinho.

Clique: depois de alargar, provar que o ponto clicado é o ponto do mapa, nas duas pontas.

3D: manter o campo vertical e abrir o horizontal pelo formato. Se o motor já faz isso, multiplicar de novo dobra o campo. Interface com meia altura fixa e largura pelo formato.

**Zoom do mapa (A20):** só passos inteiros (1x, 2x), só no mapa, com a interface parada. O caminho é desenhar o mapa menor num quadro próprio e ampliar por ponto repetido; câmera, limite do mapa e clique usam o tamanho visível novo. Se o motor desenha mapa e interface no mesmo quadro sem dono de cada ponto, não dá: escrever o motivo.

**Cenas estritamente 4:3 até o outpainting 16:9 (A5, A19, A21):** em cenas/fundos estritamente 4:3 (salas de tela única 4:3, títulos/menus/CGs 4:3, fundos de batalha 4:3, vídeos 4:3 ou margens restantes quando `largura do mapa < 16:9`), usar **molduras artísticas derivadas do jogo (A19)** por padrão nos perfis **Recomendado** e **Máximo** **até** a arte HD com outpainting 16:9 (A21) ser entregue para aquela cena (momento em que a arte 16:9 assume automaticamente com alinhamento central de **0,0 px**). O perfil **Original (D10)** usa **preto liso** puro. Preto liso, desfoque escuro, molduras artísticas e alternância da arte larga 16:9 permanecem todos selecionáveis no menu do mod. Desfoque acompanha o movimento suave, senão anda aos saltos.

## 5. Interface que não encolhe

Exigência: menus, falas e HUD ocupam a mesma fração da altura em 1080p, 1440p e 4K. Medir em porcentagem nas três fotos.

- Jogo que escala o quadro inteiro já cumpre. Jogo 3D que desenha a interface em pontos da tela não: multiplicar por `altura / altura de projeto`, e o clique pela conta inversa.
- Letra ampliada fica em degraus: desenhar na resolução final (texto-fonte.md).
- Texto refeito ao mudar a janela: quem guarda o tamanho antigo mostra borrado.
- Texto refeito a cada quadro custa caro (22 refeitos, 25 ms cada): guardar pronto até mudar.
- Menu do mod: medidas em altura de 720 linhas; página nova quando não cabe.
