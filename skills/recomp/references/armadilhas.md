# Armadilhas que voltam em todo projeto

Cada linha já custou dias a alguém. Ler antes da fase 3 e de novo ao travar.

## 1. Geração de código
- **Delay slot:** a instrução depois do desvio roda antes do destino, e pode ela mesma mudar o registrador do desvio. Exceção ali tem endereço próprio (EPC e BD). Função que começa num delay slot existe.
- **Load delay (R3000A):** o valor lido só aparece uma instrução depois. Jogo que depende disso falha em silêncio.
- **Tabela de salto:** o limite tem de ser provado. Tabela lida "até parar de parecer endereço" gera destino falso.
- **Tabela relocada pelo carregador:** o disco tem um valor, a RAM tem outro. Ler da RAM.
- **Função sem prólogo, com várias entradas ou que cai na seguinte:** limites do Ghidra são ponto de partida, não verdade.
- **Dados no meio do código** viram instrução absurda; código no meio dos dados some.
- **Chamada que troca de thread** não volta por `return`. Pilha do hospedeiro crescendo sem parar é este caso.
- **Desalinhado:** acesso no fim da RAM encosta na variável vizinha. Guardar a cauda.
- **Inteiro no C:** estouro com sinal e deslocamento maior que a largura são indefinidos; usar sem sinal e mascarar.
- **Ponto flutuante do PS2** não é IEEE: sem infinito nem NaN, arredonda para zero. VU e FPU têm regras diferentes entre si.
- **GameCube e N64:** ordem de bytes trocada e aliases de memória.

## 2. Código que muda na RAM
- Overlay: dois trechos no mesmo endereço em horas diferentes. A peça nativa só roda se os bytes conferem **agora**.
- Código que se modifica fica no interpretador, sempre. Não tentar compilar.
- Publicar peça compilada de forma inteira: arquivo temporário, depois renomear. Leitura pela metade é defeito raro e cruel.
- Trocar de compilador, opção ou emissor invalida todo o cache. A chave do cache leva os três.

## 3. Kernel, threads e tempo
- Valor de retorno de chamada do kernel importa: um 0 no lugar do número da thread já travou jogo minutos depois.
- Interrupção só entra em limite seguro; no meio de uma peça compilada estraga registrador.
- Espera ocupada (`while (!flag)`) precisa que o tempo ande. Avançar o relógio na volta do laço.
- Disco rápido demais quebra jogo tanto quanto lento. Começar pelo tempo original; acelerar é recurso, com opção.
- Mudar o ritmo do vblank acelera a máquina inteira. Taxa alta se faz na apresentação.

## 4. Vídeo
- Ler a memória de vídeo de volta é comum (transições, fumaça, menus). Resolver na placa quando der; esperar por ela custa o quadro.
- Ordem de desenho é parte da imagem. Agrupar chamadas só com prova de que não se cruzam.
- Meio ponto de deslocamento aparece em escala alta como linha fina entre peças.
- Entrelaçado: tratar os dois campos antes de culpar o jogo por tremor.
- Conta que decide o ponto precisa do mesmo resultado em toda máquina: `-ffp-contract=off` e nada de matemática rápida.

## 5. Som
- Driver do jogo roda no processador original: imitar por fora erra altura e laço.
- Nunca avançar o som dentro de uma chamada síncrona do jogo: dá reentrada e trava.
- Reiniciar o som não pode zerar a fila da música do disco, se o original não zera.
- Medir falta de amostra (underrun), não confiar no ouvido.

## 6. Saves e estado
- Escrever em arquivo temporário e renomear: queda de luz no meio não estraga.
- Cartão de memória inteiro, com as respostas do aparelho (ocupado, sem cartão, novo cartão). Jogo confere.
- Estado guarda threads, DMA no meio, timers, som e versão do programa. Versão que não combina recusa com aviso; nunca carrega pela metade.
- Vários discos: a troca precisa de porta aberta e fechada, com o tempo que o jogo espera.

## 7. Ambiente que engana
- Exe antigo na pasta de teste; geração antiga; cache de outro build; configuração do jogador vencendo a do teste.
- Porta de depuração de outra instância: o comando vai para o jogo errado.
- Teste que falhava antes da mudança: contar **antes** de mexer.
- Foto igual de cenas que deviam ser diferentes: a cena não carregou.
- Controle da pessoa lido em segundo plano pelo jogo de teste: desligar entrada sem foco (`SDL_JOYSTICK_ALLOW_BACKGROUND_EVENTS=0`).
