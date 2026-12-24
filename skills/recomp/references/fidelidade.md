# Fidelidade: provar que é igual e achar onde deixou de ser

## 1. Contra o quê comparar
- **Aparelho de verdade** é o juiz final, quando existe. Depois, emulador preciso em modo software, na resolução original: Beetle PSX, PCSX2 Software, Ares, Dolphin no backend de referência.
- Emulador em modo rápido, com melhoria ligada ou com correção automática por jogo não serve de juiz: ele também erra.
- O emulador é caixa-preta: medir e fotografar. Não ler o código dele para copiar solução; as licenças não combinam e o pacote fica comprometido. Documentação do hardware primeiro (psx-spx, manuais da CPU).
- Anotar emulador, versão, modo e BIOS em cada comparação.

## 2. O que provar antes de qualquer melhoria
| O quê | Como | Aceite |
|---|---|---|
| Imagem 1x | mesma cena, mesmo quadro, foto na resolução nativa | 0 pontos fora, ou cada diferença explicada |
| Som | gravar saída dos dois, alinhar, comparar altura, volume, ataque e laço | nenhuma nota errada, nenhum laço quebrado; ouvir junto |
| Velocidade | turnos do jogo por segundo, medidos no contador dele | a mesma do original em 60, 120, 144 e 240 Hz |
| Vídeo | início, meio, fim, sincronia, saída por botão | igual, sem travar no último quadro |
| Saves | salvar no original e abrir aqui, e o contrário | abre nos dois |
| Determinismo | mesma cena e mesma entrada 3 vezes | mesma soma de RAM, CPU, vídeo e som em todo quadro |

**Referência dourada:** soma por quadro de RAM, registradores, comandos de vídeo e som, em cenas fixas (menu, mapa, batalha, efeito, vídeo). Gravar só quando a fase 5 fecha. Depois disso, toda mudança roda a dourada. Shader não aparece nela: para shader, foto.
- Comparar sempre exe antigo e novo na mesma hora, na mesma pasta, com a mesma configuração e o cache de overlay completo e congelado. Referência guardada de outro dia engana.
- Conserto de verdade pode mudar a soma. Então dizer quais bytes mudaram e por quê, e só então regravar.

## 3. Achar onde começa a diferença
1. Reproduzir com entrada gravada, do mesmo estado, sem mão.
2. Correr os dois lados em paralelo e achar o **primeiro quadro** diferente, depois a primeira escrita, depois a função. Meio a meio, não quadro a quadro.
3. Perguntar de que lado está o erro, com o teste mais barato primeiro:

| Troca | Se o defeito some, a causa está em |
|---|---|
| função recompilada → interpretada | geração de código daquela função |
| overlay nativo → interpretador | captura, relocação ou peça velha |
| BIOS ou kernel imitado → original | camada imitada |
| vídeo rápido → software 1x | renderizador |
| otimização desligada (`-O0`) | conta indefinida no C gerado |
| uma thread só | corrida |
| melhorias todas desligadas | a melhoria |

4. Ler a instrução original no ponto achado. Só então escrever a causa e o conserto.
5. Consertar no lugar mais geral que explica o defeito. Se vale para outro jogo, é do framework.
6. Provar de novo do zero: abertura fria, dourada, e a cena que falhava 3 vezes.

## 4. Sinais e onde olhar
| Sinal | Primeiro suspeito |
|---|---|
| tela preta com som | troca de quadro, máscara de vídeo, espera de vblank |
| trava sem consumir CPU | thread esperando sinal que ninguém dá; retorno errado de função do kernel |
| trava consumindo CPU | espera ocupada por registrador que não avança |
| polígonos esticados | ordem de carga (load delay), arredondamento de ponto flutuante, coordenada saturada |
| textura trocada | paleta ou página atualizada tarde; cache de textura sem invalidar |
| nota aguda, grave ou presa | driver de som, frequência base, laço de amostra |
| certo na primeira vez, errado depois | overlay reaproveitado no mesmo endereço |
| erra só em Release | valor não iniciado, corrida, conta indefinida |
| erra só depois de carregar estado | estado que não foi guardado: threads, timers, DMA no meio |

## 5. Certo jogando, errado depois de carregar estado
1. Guardar o estado num ponto; seguir 300 quadros sem carregar e despejar som e memória (A). Carregar esse estado e seguir os mesmos 300 com a mesma entrada (B). A e B têm de ser iguais.
2. Comparar **no primeiro quadro** depois de carregar, bloco por bloco: RAM, CPU, timers, DMA, vídeo, e do som cada voz (altura, endereço atual e de laço, fase do envelope, volume), a RAM de som, o eco e a fila de reprodução.
3. O que difere já no primeiro quadro não foi guardado ou voltou na ordem errada. Se tudo bate, o que falta está fora da máquina emulada: conversor de taxa, relógio do hospedeiro, buffer, thread de som.
4. Som agudo: conferir altura da voz, formato e taxa do som lido do disco (XA), leitura do disco acelerada depois de carregar, taxa de saída e se o driver do jogo passou a rodar mais vezes por segundo (timer ou vblank contado em dobro).
5. Repetir carregando em 20 pontos diferentes, com e sem música do disco.

## 6. Diferença aceita
Só com explicação e OK da pessoa: por exemplo, defeito do original corrigido de propósito. Vai para `ESTADO.md`, seção 7, e vira opção quando muda a imagem.
