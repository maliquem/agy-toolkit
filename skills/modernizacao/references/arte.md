# Arte: ampliar e devolver ao jogo (A16, A21)

Para: levar a arte 1x já provada até o jogo, sem refazer. Antes daqui: `references/extracao.md`, com as sete provas.

## 1. Quatro grupos, quatro caminhos

| Grupo | O que é | Caminho |
|---|---|---|
| **Intocável** | sprites de personagem, monstro, objeto e efeito em jogo 2D; cenário em pixel art; letra em pixel | fica em 1x, sempre |
| **Cenário e interface** | cenário pintado, molduras, painéis, texturas de modelo 3D | JaNai puro em 2x, liso |
| **Arte desenhada** | cartas, retratos secundários, fundos | JaNai puro: 4x até 480 pontos de lado, 3x acima |
| **Arte principal** | retratos principais, títulos, pinturas de história, tela 4:3 que precisa de laterais novas | gerador de imagem (Nano Banana / Gemini), seção 4 |

- JaNai = IllustrationJaNai V3 **denoise**, sem mistura e sem granulado. É o que a dona desta skill escolheu em fotos (2026-12-23 e 25), no lugar de Real-ESRGAN com granulado. Outra pessoa: mostrar a amostra e perguntar.
- Existe a do gerador e a do JaNai para a mesma arte: vale a do gerador. O JaNai fica de reserva.
- Ícone até 32 pontos: em pixel, ou redesenhado pelo gerador com liberdade no contorno (seção 4), se a pessoa quiser. Ampliar não resolve.
- Sprite tirado de modelo 3D (não desenhado em pixel): só com o OK da pessoa, por JaNai, com prova em movimento. Começar por um personagem.
- Não entram: mapa normal ou de brilho, máscara, tabela de cor, imagem lisa, menor que 16 pontos, versão que alguém já ampliou (voltar ao 1x).
- 2x basta para quase tudo. Textura vista de longe em 4x só gasta memória.

## 2. Ordem

1. **Extrair e provar** (`references/extracao.md`). Sem isso, parar.
2. **Encaixe:** `arte.py dobro` faz 2x repetindo pontos. Com ele no jogo, a tela sai igual à de 1x: 0 pontos diferentes. O mod acha o cenário em **todos** os mapas: olhar o registro, não só um mapa.
3. **Amostra** no jogo, original ao lado: um mapa com copas e telhados, um com grama ou areia, um retrato, uma moldura, uma tela com laterais. **A pessoa aprova antes da massa.**
4. **Empacotar:** `arte.py pacote pasta jogo.zip --fora "sprites/*"`. Repetidas entram uma vez.
5. **Ampliar:** `scripts/ampliar.py` numa placa NVIDIA, ou `assets/colab/ampliar.ipynb`. Retoma de onde parou. Um mapa de cada formato primeiro, olhado; depois a leva.
   - Tempo: na RTX 4070 SUPER, cerca de 0,18 milhão de pontos de entrada por segundo. Jogo com 300 a 1.000 milhões: 30 minutos a 2 horas.
   - Muitos blocos repetidos: ampliar cada bloco uma vez, dentro do mapa montado, com 24 pontos ou mais de folga.
6. **Receber:** `arte.py recebe` confere zip, tamanho e falta. `arte.py confere` compara com o original **de hoje**; olhar as piores e uma de cada tipo.
7. **Voltar ao jogo** (seção 5). Cada ponto do cenário que a tela mostra tem 2x: o montador recusa e conta o que falta (`sem 2x = 0`), nunca pula calado.
8. **Entregar:** o programa do mod vai junto da arte se mudou; arte nova com DLL antiga não aparece e não avisa. Copiar com o jogo fechado, comparar SHA-256, e provar que saves e opções não mudaram.

## 3. O que dá errado ao ampliar

| Sinal | Causa | Conserto |
|---|---|---|
| grama dura, areia pontilhada | o JaNai trata pontilhado de paleta como desenho | pasta `macio` do `ampliar.py` só nesses trechos, com máscara de borda suave, decidida pela cor no jogo inteiro para o mesmo chão sair igual |
| risquinhos em neve, tecido, palha, telha | o modelo cria trama | olhar as piores de `confere`; aquela peça vai por `macio` |
| contorno escuro ou colorido | cor sob o alfa 0, ou a cor-chave, entrou na conta | vazar a cor visível para baixo do transparente antes |
| contorno em degraus | recorte duro só esticado | borrar pouco e cortar de novo (o `ampliar.py` faz em 3x e 4x) |
| lâmina, corda ou fio de 1 ponto some | o corte da borda engole a linha | tratar à parte as linhas retas de 1 ponto |
| borda vira meio-tom em jogo que só aceita recorte | alfa suave | cortar em 128 na volta; suave só onde o jogo aceita |
| transparência em xadrez vira preto cheio | borda pontilhada do original | meio-tom no alfa, ou ficar com o original |
| emenda em textura que repete | borda ampliada sem ver o outro lado | margem com o lado oposto |
| linha entre blocos de cenário | peça ampliada sozinha | mapa montado; medir com `leitura` no resultado, bloco no dobro |
| letra borrada ou inventada | letra ampliada como desenho | refazer a letra com fonte, por cima do 2x |
| animação que treme | cada quadro ampliado por si | medir a mudança entre quadros contra o original; tremeu, fica em 1x |
| só parte dos quadros em HD | faltou quadro na leva | cena animada entra inteira ou não entra |
| cor diferente | jogo em 16 bits, arte em 24 | aceitar até 3 em 255 ou converter igual |
| mancha em ponto quase transparente | mipmap feito em RGBA | reduzir canal a canal |
| brilho a menos | o motor corrige a cor ao abrir um formato e não o outro | medir contra o jogo, um de cada formato |
| tradução voltou ao idioma antigo | o 2x saiu do original | refazer da versão traduzida; lista de "não cobrir" |
| foto da prova embaralhada | erro no programa da foto, não na arte | conferir no arquivo antes de mexer na arte |

## 4. Gerador de imagem

- Várias por imagem, com fundo e margem certos: 16 ícones, 4 retratos ou 1 tela por vez. Usar, se existirem no ambiente: a fila `_gemini` (`LEIA_PRIMEIRO.md`), a skill `upscale-nanobanana` e as ferramentas `tex_upscale_*` do GameTrans.
- Pedir fidelidade: mesma pose, rosto, expressão, olhos, boca, roupa, texto e enquadramento; nada novo; "NO title, NO text" em arte sem letra. Nome de arquivo no pedido vira letra na arte.
- Laterais: continuar a cena, sem personagem nem letra nova. O centro é o original. **Regra global (2026-12-27):** enquanto uma cena estritamente 4:3 não tiver arte HD com outpainting 16:9 entregue (A21), os perfis Recomendado e Máximo exibem molduras artísticas derivadas do jogo (A19) e o Original exibe preto liso; ao entregar o outpainting 16:9, ele substitui as molduras com alinhamento central de **0,0 px** e continua alternável no menu do mod.
- Salas com múltiplas câmeras 4:3, rolagem assimétrica ou piso caminhável encostando na borda (`dead_end_floor`): seguir o fluxo canônico de Bíblia da Sala, trava `WALL_ALREADY_CLOSED`, projeção de marcos e auditoria 3-Gate (A/B/C) em `references/outpaint-multicamera.md` com `scripts/outpaint_multicamera.py`.
- Com letra ou logotipo no centro: do gerador só as laterais; o centro vem do modelo local.
- Variação de expressão: gerar a base e trocar só o retângulo do rosto. Conferir antes que a variação só muda ali (mais de 15% diferente: gerar inteira).
- Ícone: dar liberdade no traço; o objeto, as cores e a direção não mudam. Descrição de cada um no pedido.
- **Olhar a arte final, já com o acabamento, ao lado do original.** Um acabamento com defeito passou em 200 artes porque se olhava só a saída do gerador.

| Defeito do acabamento | Conserto |
|---|---|
| emenda entre o centro e as laterais | casar a cor na divisa e misturar numa faixa; medir a divisa em todas |
| riscos na beira do retrato | não repetir a linha de dentro; nessa faixa vale o modelo local |
| fio verde ou magenta na borda | tirar 2 pontos da borda; olhar contorno preto que era transparente |
| faixas pretas do original voltam nas laterais | achar as faixas antes de colar |
| dentes, olho aberto, joia a mais ou a menos | trocar só o pedaço pelo do modelo local |

- Refazer no máximo duas vezes, dizendo o erro em inglês; depois, modelo local.
- Decote, nudez, criança: não insistir com o gerador; modelo local ou original.
- Guardar por soma do original o que já foi feito. Arte refeita à mão sai da fila automática, senão o próximo fechamento a apaga.
- Custo pago ou conta da pessoa: só com o OK dela, com o número de imagens dito antes. Não contornar recusas nem cota.

## 5. Usar no jogo em 32 bits

- Pacote grande (um deles tem 1,4 GB): só a tabela na memória; cada pedaço lido do arquivo quando precisa. Montar em fluxo também. Teto de memória: 160 MB de texturas abertas.
- Vizinhos lidos e abertos fora do quadro, um por vez. Todos de uma vez dava 30 ms de engasgo; um por vez, 3 a 5 ms.
- Mapa em 1x até o 2x ficar pronto. PNG 2x leva ~40 ms, 4x ~130 ms.
- Ponto do mapa que mudou (porta, bloco animado) ou que não bate com o 1x cai para 1x sozinho. Isso esconde erro: contar quantos pontos caíram e escrever no registro.
- Câmera: canto da tela no mapa lido do executável, inclusive nos quadros intermediários do movimento suave. Grade isométrica tem origem que depende da largura do mapa.
- RGBA 2x de um mapa grande: 299 MB; BC7: 75 MB; BC1: 37 MB. BC7 exige Direct3D 11 e lado até 16.384. Interface em degradê: sem compressão ou BC7; DXT5 faz faixas.
- Descarregar ao trocar de mapa. Limite no código: arquivo pequeno pode pedir gigabytes.
- Cenário 2x sob figura 1x: provar 0 pontos de figura mudados. Fade, clarão e paleta do dia também passam no 2x; se não der, aquele turno sai em 1x.
- Ligado de fábrica depois de a pessoa ver no jogo e da memória medida.

## 6. Licenças

IllustrationJaNai V3: CC BY-NC 4.0: uso não comercial, com o crédito "IllustrationJaNai V3, by the-database". Real-ESRGAN: BSD-3. Arte ampliada continua sendo obra do dono do jogo: distribuir só como diferença ou pacote que exige o jogo, e dizer isso à pessoa antes de publicar.
