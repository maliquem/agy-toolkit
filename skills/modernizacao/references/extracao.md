# Extração: ler o jogo certo antes de ampliar (A16, A21)

Para: transformar arquivo do jogo em PNG 1x correto, uma vez só. Ampliar o que foi lido errado custa horas de placa, cota do gerador e tudo de novo.
**Portão:** nada vai para o Colab, para a placa ou para a fila do gerador sem as sete provas da seção 1, por formato de arquivo.
Próximo passo depois do portão: `references/arte.md`, seção 2.

## 1. As sete provas

1. **A conta fecha.** Cabeçalho + blocos + camadas + paleta = tamanho do arquivo, em 100% dos arquivos. Byte sobrando ou "quase todos" = formato ainda não entendido.
2. **O programa do jogo concorda.** Achar no executável a rotina que lê a célula e copiar dela: começo dos blocos, bloco ou bloco + 1, transparência, ordem. Tentativa que "parece certa" não vale.
3. **`arte.py leitura MAPAS LARGURAxALTURA`** nos mapas montados e `arte.py leitura TELAS` em telas e retratos. "Suspeita" = parar.
4. **Olhar inteiro.** Três mapas por formato ao lado de foto do jogo sem mod, mais as telas especiais: título, fim de jogo, pergaminho, mapa-múndi, retrato. Em tamanho cheio, não em miniatura: o erro do Corum 1 só aparecia em parte do mapa.
5. **Todas as camadas.** Listar as camadas do formato e dizer de cada uma: o que é, quem desenha, vai em 2x ou fica. Copas, telhados e paredes são cenário. Grade no arquivo não é sempre de blocos: a ordem e o tipo de cada uma vêm do carregador do jogo, não da contagem. Grade cujo maior valor nunca passa do número de objetos é de objetos.
6. **Cobertura.** Todo bloco que algum mapa mostra tem imagem; todo mapa do jogo está na lista; faltando = 0, contado por programa.
7. **Ida e volta.** Recortar e remontar do PNG dá 0 pontos de diferença do 1x, e `arte.py dobro` no jogo também dá 0. Isso prova o pacote, não a leitura: tela de prova montada pela mesma função que fez o pacote bate sempre, mesmo com o mapa errado. A leitura só se prova pelas provas 2 e 4.

Anotar no `docs/formatos/<jogo>.md`: deslocamentos, quantos arquivos conferidos, endereço da rotina no executável, data.

## 2. O que `leitura` mede

Medido em 2026-12-27 em quatro jogos com o erro e o conserto conhecidos (302 mapas) e em 458 telas e retratos de cinco jogos. Vale a mediana da pasta; um mapa sozinho pode passar do limite.

| Leitura | divisa | linhas/colunas |
|---|---|---|
| certa | 1,00 a 1,23 | 0,86 a 1,28 |
| número do bloco errado (1 ou 12 a mais) | 1,85 a 3,14 | igual à certa |
| losango lido como quadrado | 1,65 | 2,17 |
| largura da linha errada em 8 pontos | não se aplica | 2,37 a 3,58 |
| limite do programa | 1,40 | 1,70 |

**Não pega:** paleta errada, camada faltando, imagem deslocada por igual, de cabeça para baixo, transparência errada. Para isso são as provas 4 e 5.

## 3. Uma leitura só

- A mesma função lê o mapa para extrair, ampliar, montar o pacote e testar. Cópias da leitura em quatro programas divergiram, e o conserto entrou em um só.
- Consertou a leitura: tudo que saiu dela morre. Listar e refazer: PNG, zip, resposta do Colab, trabalho na fila do gerador, arte pronta, pacote, cópia entregue. Trabalho "pronto" feito do original torto volta a ser gravado no próximo fechamento se não sair da fila.
- Guardar no `indice.tsv` a soma (SHA-256) dos pontos do original. Na volta, a soma tem de ser a do original de hoje.

## 4. Erros que já aconteceram

| Sinal | Causa | Conserto |
|---|---|---|
| parte do mapa certa, parte trocada | os blocos começavam 768 bytes antes do lido: 12 blocos de erro | conta do tamanho em todos os arquivos |
| mapa quase certo, com peças vizinhas trocadas | a célula guarda bloco + 1 e 0 é vazio | ler `test`/`dec` na rotina do jogo |
| ruído em linhas dentro de cada bloco | bloco em losango (linhas de 4, 8 … 32 … 8, 4 pontos), grade isométrica | desenhar ponto a ponto na posição do losango |
| tela pintada deslocada | a tela é um mapa de blocos, lida com o mesmo erro de número | conferir as telas especiais junto dos mapas |
| cores trocadas em alguns mapas | paleta global usada no lugar da paleta do próprio arquivo | achar a paleta pela posição, não por uma rampa de cinza; testar também a tela de fim de jogo |
| cor 0 e cores do sistema diferentes | paleta do evento ≠ paleta do mapa | cenário usa a do mapa; figura usa a do evento |
| copas e telhados em 1x sobre chão em 2x | só a primeira camada foi extraída (13%, 32% e 51% do mapa ficaram de fora em três jogos) | compor chão + camada de cima quando o mod as cobre juntas; cada par (chão, cima) vira um bloco |
| chão por toda parte, sem as salas; blocos soltos sem sentido em cima | grade de objetos lida como camada de blocos (o arquivo alternava blocos, objetos, blocos, objetos): 314 de 412 mapas, e a prova do pacote dava 100% | ler o carregador; olhar mapas inteiros com muita camada de cima, não só um recorte de chão |
| preto onde devia ver o chão, ou furo no preto | o 0 só é transparente quando o bloco diz que é | ler o byte de sinal do bloco |
| risco na beira do cenário depois de ampliar | vazio exportado como preto cheio | vazio sai com alfa 0, ou preenchido com a cor em volta |
| emenda no mapa ampliado | peças ampliadas soltas, ou com o vizinho errado na margem | mapa montado inteiro; peça animada com 32 pontos do mapa em volta |
| imagem de cabeça para baixo | o motor vira um formato ao abrir (.tga) e o outro não (.dds) | conferir por formato, não por jogo |
| recorte com fio magenta, verde ou preto | cor-chave tratada como cor | cor-chave vira alfa 0 antes de tudo |
| furos dentro do desenho | pontos transparentes no meio da figura | fechar os pequenos (até 5 pontos) antes de ampliar |
| alfa que não é transparência | brilho, máscara ou valor fixo | coluna `alfa` = brilho ou fixo; repor o valor original na volta |
| proporção errada | 320x200 em tela 4:3: ponto não é quadrado (1,2) | esticar antes do gerador, desfazer na volta |
| letra do idioma antigo na arte ampliada | extraída antes da tradução | extrair da versão traduzida; achar também texto dentro de mapa e pergaminho |
| milhares de imagens iguais | cópias, ou a mesma figura com outra paleta | juntar por soma dos pontos; coluna `iguais` |
| boneco ampliado dentro do fundo | pessoa pintada no cenário | listar olhando; aquele pedaço volta em 1x |
| figura de batalha ou efeito no pacote | separado pelo nome da pasta, não pelo uso | abrir cada pasta e ver; na dúvida é figura e fica |
| o jogo pede um nome que o pacote não tem | mapa numerado pela ordem da pasta | chave = nome do arquivo que o jogo abre |
| nome da peça com anotação junto | coluna `obs` colada no nome | nome e observação em colunas separadas |

## 5. Entrega para ampliar

- `originais/` ou zip com o caminho do arquivo do jogo, e `indice.tsv`: `arquivo`, `tipo` (cenario, interface, retrato, ilustracao, titulo, icone, monstro, item), `modelo` (gerador, janai, janai2x, fica), `largura`, `altura`, `alfa`, `texto`, `iguais`, `soma`, `obs`.
- Toda imagem do jogo tem linha, inclusive as que ficam (`fica`, com o motivo). É o que prova que nada foi esquecido.
- Contar blocos diferentes e milhões de pontos **antes** de ligar a placa: dá o tempo. Bloco repetido em dez mapas amplia uma vez.
