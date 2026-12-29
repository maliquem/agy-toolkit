# Movimento suave e ritmo (B1, B2, B5)

## 1. Primeiro o ritmo

- Medir turnos de lógica por segundo no original e com o mod, em 60, 75, 120, 144 e 240 Hz. Têm de ser iguais. Exemplos reais de erro: lógica por quadro dava 48 por segundo em 144 Hz; a DLL respondendo ao `Flip` na hora fazia o jogo andar na velocidade do PC.
- O ritmo vem do relógio do jogo, com a sobra acumulada; o desenho só acompanha.
- Relógio de reserva em 100 ns (QPC). `1000/60` em inteiro vira 62,5 por segundo; 144 vira 166,7.
- Direct3D 9 em janela pode não esperar o monitor, mesmo pedindo: medir, e contar os ciclos se preciso. Taxa do monitor da janela, não do principal.
- Em D3D11, espera pelo sinal da fila: cada imagem mostrada gasta um sinal. Mostrar sem gastar adianta a fila e cada `Present` passa a esperar um ciclo inteiro.
- Transição com número fixo de passos fica lenta: calcular o passo pelo tempo decorrido.
- 60 quadros **nativos** com lógica a 30 é outro trabalho: partir cada passo ao meio em código e dados. Passo ímpar trava "andar até x,y". Avaliar por último e só fazer se a pessoa pedir.

## 2. O método (padrão *Split-Rate* `60 / 90 / 120 / Auto FPS`)

Entre dois turnos do jogo, desenhar de novo a mesma cena com cada coisa no ponto certo do caminho. **Nenhuma pose inventada, nenhuma mistura de duas imagens, nada adivinhado da imagem pronta.** Fluxo óptico em sprite faz fantasma.

- **Seletor `Frame Rate` e lógica travada (referência Corum 3):** oferecer seletor `Frame Rate` no menu do mod (`Auto`, `60 FPS`, `90 FPS`, `120 FPS` e taxa original nativa, ex.: `30 FPS`), mantendo a frequência lógica nativa travada e intocada via acumulador QPC / `OldMonitor` (`WaitForVerticalBlank` no ritmo original para lógica e fades, enquanto `Flip`/apresentação acompanha a taxa escolhida). Nos quadros intermediários (`0 < t < 1`), usar interpolação espacial sub-tick do mundo (re-execução ou interpolação das camadas de cenário e entidades) + deslocamento sub-pixel da câmera no apresentador D3D11 (`|worldShift| <= 0,5 px`), mantendo HUD e textos estacionários (`0,00 px`), sprites sem filtro (`A12`) e custo `0` quando desligado.

1. **Gravar a fita:** interceptar as rotinas de desenho e anotar, por turno, cada peça: imagem, lugar, recorte, paleta, dono, ordem. Se o desenho executa regras (conta poses, consome efeitos), não chamar de novo: repetir a fita.
2. **Provar a fita:** repintar sem mover nada tem de dar o quadro do jogo ponto a ponto. Este teste vem antes de qualquer interpolação; num projeto ele sozinho achou quatro erros.
3. **Casar peças** do turno anterior com o atual: mesmo dono, mesma identidade (endereço do objeto, idade) e lugar perto. Mesma imagem em dois lugares não é a mesma peça.
4. **Mover** câmera e peças casadas. Arredondar sempre para o mesmo lado, igual para fundo e figura: senão o boneco escorrega no chão. A pose é a do turno novo.
5. **Quantas imagens:** no máximo uma por ponto andado e o que cabe no monitor; teto de tempo por turno (ex.: 12 ms). Se não dá tempo 25 vezes seguidas, cair para menos e tentar de novo depois de 10 s. A última posição sempre aparece.

## 3. O que passa direto, sem imagem no meio

Corte de cena, teleporte, salto de câmera (limite medido por jogo: 48, 60, 64, 96 pontos já serviram), figura que salta mais de 20 pontos, objeto que nasce ou some, troca de mapa, abertura de janela, fade, vídeo, interface e texto. Interface e texto ficam parados e nítidos.

Câmera que anda de casa em casa sem caminho no meio: recusar e escrever o motivo medido.

Passo irregular no original (casa em 40 + 80 ms) continua irregular: usar a média dos três últimos intervalos.

## 4. Provas

| Prova | Como | Passa |
|---|---|---|
| fita fiel | repintar sem mover, milhares de quadros | 0 pontos |
| meio do caminho | fotos em 0, 1/4, 1/2, 3/4 e 1 do turno | cada peça inteira, uma vez só |
| várias taxas | taxa fingida de 60, 120, 144, 240 | posições iguais às calculadas |
| cortes | contar imagens no meio em corte, teleporte e fala | 0 |
| câmera | posição por imagem em 100 imagens | passo constante (6 pontos por turno = 2,0 a 60 Hz, 1,0 a 120) |
| lógica | mesmo roteiro com e sem, relógio igual | mesmos dados, mesmo sorteio |
| liga e desliga no meio do passo | as três ordens | duração do passo igual |

Testar só em 1/2 não basta: erro de arredondamento aparece em 1/4 e 3/4.

Janela escondida não mede: o Windows não compõe e o `Present` volta `0x087A0001`. A regra do ritmo vai num arquivo sem o jogo, com teste que falha com a regra antiga.

## 5. 3D

Guardar matriz ou vértices do turno anterior por objeto e desenhar em posição intermediária; ossos também. Câmera por interpolação de rotação. Mesmo corte por distância.
