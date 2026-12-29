---
name: modernizacao
description: Moderniza um jogo antigo de PC do começo ao fim, a partir da pasta do jogo. Reconhece o motor, faz abrir bem no Windows atual e acrescenta tela larga, 1440p e 4K, janela sem borda, interface legível, controle e remapeamento, menu próprio com a cara do jogo, filtros e CRT, correção de cor, HDR, movimento suave, saves rápidos e automáticos, luz e sombra em 3D, arte e texturas ampliadas, fonte nova, testes com prova e instalador que se desfaz. Usar sempre que a pessoa apontar a pasta de um jogo e pedir para modernizar, remasterizar, melhorar, "rodar no Windows 11", widescreen, HD, 4K, 60 FPS, gamepad, upscale das texturas, trocar a fonte, mod de compatibilidade ou patch para jogo velho, mesmo sem dizer "modernização". Com a palavra "tradução" (ou pedido de outro idioma), também conduz a tradução pelo GameTrans e pela skill /traducao. Use for modernizing, remastering or patching old Windows/DOS PC games. Não serve para jogo de console ou ISO (usar recomp ou inserir-iso).
---

# Modernização de jogo de PC

Entrada: a pasta do jogo. Saída: o mesmo jogo, no computador de hoje, com qualidade de relançamento, provado item a item, num instalador que devolve tudo ao original.

Responder na língua da pessoa, em palavras simples, começando pela conclusão. Quem pede pode nunca ter programado: ela decide aparência e escopo; você decide a técnica.

**Uso:** `/modernizacao "C:\Jogos\Meu Jogo"` · `/modernizacao "C:\Jogos\Meu Jogo" tradução` (idioma de destino opcional). Sem pasta: se o diretório atual tem um jogo, usar; senão perguntar.

`SKILL` abaixo é a pasta desta skill. Caminhos `references/`, `scripts/` e `assets/` são dentro dela.

## Princípios

1. **O original é sagrado.** Trabalhar em cópia. Nunca mudar a pasta do jogo da pessoa nem os saves dela. O que o mod muda vira DLL ao lado ou diferença, e volta byte a byte.
2. **Só está pronto o que tem prova.** Foto do jogo rodando, contagem ou medida. Código escrito e não testado é "não provado", e se diz assim. Isto existe porque quase todo defeito grave dos projetos que geraram esta skill estava num item dado como pronto.
3. **Sprite não recebe filtro nem ampliação** em jogo 2D. É a identidade do jogo. Na dúvida sobre de quem é um ponto, ele é figura.
4. **Desligado é igual ao original e não custa nada.** Todo recurso tem opção de desligar; neutro dá 0 pontos de diferença.
5. **Medir antes de mexer**, em ritmo, desempenho e memória.
6. **Escopo é da pessoa.** O padrão é a lista inteira. Cortar ou adiar só com o OK dela; travou, avisar e seguir com o resto.
7. **A tela e o som são dela.** Todo teste e verificação visual roda em área de trabalho/janela escondida **e obrigatoriamente no mudo (sem som)** (mixer silenciado por PID, driver dummy ou hooks de áudio em silêncio total). Janela visível, medição e jogo original em tela cheia: perguntar antes — e mesmo com janela visível autorizada, manter sem som salvo teste explícito de áudio com OK dela.
8. **Proteção criptografada não se quebra**, e nada do jogo vai no pacote.

## Fases

Cada fase tem um portão. Não passar com o portão aberto: o conserto depois custa muito mais. Manter `docs/modernizacao/ESTADO.md` (modelo em `assets/modelos/ESTADO.md`) em dia ao fim de cada fase: o trabalho dura muitas sessões e quem continuar só terá esse arquivo.

### 0. Retomar ou começar
- Existe `docs/modernizacao/ESTADO.md` no projeto? Ler, rodar `python SKILL/scripts/painel.py situacao docs/modernizacao/exigencias.tsv` e continuar do próximo passo. Não refazer perguntas respondidas.
- Senão, escolher a pasta do projeto: **fora** da pasta do jogo (ex.: ao lado, `Meu Jogo - Projeto`), em caminho curto, com git se houver. Pasta dada que já é projeto (código, `docs`, `work`): achar o jogo dentro dela.
- `python SKILL/scripts/reconhece.py "PASTA DO JOGO" --saida "PASTA DO PROJETO/docs/modernizacao"`, com caminho completo: se a sessão está dentro da pasta do jogo, um caminho relativo escreveria nela.
- Vários jogos na pasta: um painel e um estado por jogo; código comum compartilhado.

**Portão:** programa principal, API de imagem, proteção e rota provável conhecidos. Ler `references/reconhecimento.md`.

### 1. Cópia e versão
- Espaço em disco antes. `work/original` (intocada, com lista de SHA-256) e `work/jogo` (de trabalho). Saves da pessoa copiados à parte.
- **Onde o jogo grava?** A cópia ainda pode escrever nos saves de verdade: Documentos, AppData, registro, `Saved Games` ou nuvem da loja. Procurar no programa (nomes de pasta, `RegCreateKey`, `SHGetFolderPath`) e copiar esses saves à parte antes da primeira abertura. Nas primeiras aberturas, olhar as linhas `Writes:` do registro da base: nada pode sair da cópia.
- Já há mod ou wrapper na pasta? Pedir a versão original.
- Procurar o que já existe para o jogo (correções, fóruns, motor aberto) antes de decidir.

**Portão:** a cópia abre, ou se sabe por que não abre. Jogo que toma a tela e a pessoa está usando o PC: deixar anotado "não aberto" e passar; a fase 3 o abre escondido, já com a DLL.

### 2. Perguntas, numa rodada só
Juntar o que só a pessoa decide e perguntar de uma vez, com opções e a recomendada primeiro (`AskUserQuestion` quando existir). Padrões, se ela disser "faz o melhor":

| Pergunta | Padrão |
|---|---|
| Escopo | lista inteira de exigências |
| Laterais em tela 4:3 | 16:9 nativo sempre que possível (A4); em cena estritamente 4:3, molduras artísticas derivadas do jogo (A19) como padrão em Recomendado e Máximo até o outpainting 16:9 (A21) substituir (Original em preto liso; preto liso, desfoque escuro, molduras artísticas e alternância de arte 16:9 no menu) |
| Idioma do menu do mod | inglês; outro idioma é trabalho a mais |
| Arte ampliada | cenário e interface 2x lisos, retratos e telas 3x a 4x, amostra antes |
| Laterais novas em telas pintadas (gerador de imagem) | não, até ver amostra; enquanto não houver outpainting 16:9 entregue, valem molduras artísticas (A19) em Recomendado/Máximo e, ao entregar, a arte 16:9 assume com alinhamento central de 0,0 px |
| Fonte | cinco candidatas em foto, na fase 6; escopo curto: pôr a recomendada, dizer que é provisória e oferecer a folha |
| Tradução | só se pedida: idiomas, de qual versão |
| Vai publicar? | não; só uso próprio |

Só perguntar o que muda o trabalho agora. Se ela já disse o escopo ("só até abrir em 4K"), ele vale: não perguntar de novo. "Faz do jeito que você recomenda" responde esta rodada: seguir com os padrões e listar no relatório o que foi escolhido por ela. Decisão de aparência fica para quando houver foto. Registrar resposta com data.

Criar o painel: `python SKILL/scripts/painel.py novo docs/modernizacao/exigencias.tsv --tipo 2D` (ou `3D`, `2D+3D`; `--traducao`).

### 3. Rota e mapa do motor
Escolher a rota pela tabela de `references/reconhecimento.md`, seção 2. Achar relógio, ordem de desenho, teclas, texto, saves, som. Escrever `MOTOR.md`. Ler `references/ganchos.md`; na rota DirectDraw, `references/kit.md`.

**Portão:** uma DLL vazia carrega no jogo, registra, e a tela sai igual à original (0 pontos; como medir: `references/testes.md`, seção 3).

### 4. Ferramenta de teste antes dos recursos
`scripts/jogar.py` abrindo a cópia escondida e muda; roteiros até título, mapa, fala, menu, loja, batalha; fotos de referência do original. Ler `references/testes.md`.

**Portão:** as fotos saem com um comando só.

### 5. Fundação (A1–A3, A5, B1, E6)
Resolução, janela, DPI, ritmo certo em toda taxa de monitor, registro de falhas. Ler `references/imagem.md` e a seção 1 de `references/movimento-suave.md`.

**Portão:** o jogo inteiro joga em 720p, 1080p, 1440p e 4K na velocidade original.

### 6. Recursos, nesta ordem
Do que mais muda a vida de quem joga ao mais trabalhoso. Um por vez: fazer, provar, marcar no painel, commitar.

1. Controle, remapeamento, menu do mod com a cara do jogo (`references/controles-menu.md`)
2. Letra: escolher a fonte, alta resolução, tamanho (`references/texto-fonte.md`)
3. Tela larga e escala da interface (`references/imagem.md`)
4. Cor, ampliação, CRT, filtros por camada, HDR (`references/filtros-cor-hdr.md`)
5. Saves rápidos e automáticos, acelerar, histórico, volumes, foto (`references/controles-menu.md`)
6. 3D: qualidade, AO, luz indireta, sombra, distância, câmera (`references/3d.md`)
7. Movimento suave (`references/movimento-suave.md`)

Com tradução, a fonte (item 2) é decidida antes de traduzir em massa.

**Portão:** cada item do grupo marcado com prova, ou com motivo medido.

### 7. Arte e texturas
1. `references/extracao.md`: provar que o jogo foi **lido certo** (sete provas; `arte.py leitura`). Três de quatro jogos de uma série foram ampliados com o mapa lido errado e tudo se refez.
2. `references/arte.md`: encaixe com 2x de mentira; amostra no jogo; **aprovação da pessoa**; massa; conferência; memória.

**Portão da extração:** nada vai ao Colab, à placa ou ao gerador sem as sete provas. **Portão da volta:** `sem 2x = 0`, arte final olhada (não só a saída do modelo), DLL do mod da mesma versão da arte.

### 8. Tradução, se pedida
`references/traducao.md`: chamar a skill `/traducao` com o servidor `gametrans`; sem eles, dizer o que falta e oferecer instalar. Traduzir imagens antes de ampliá-las.

### 9. Prova geral
Matriz de telas, resoluções e perfis; robustez (`references/robustez-instalador.md`, seção 1); desempenho com a máquina livre (`references/desempenho.md`); 30 minutos ou mais; percurso; revisão do código por subagente de contexto limpo, uma rodada, consertando tudo que se confirmar.

**Portão:** `painel.py situacao ... --dll` sem prova sumida, sem prova antiga que importe, sem item "falta" (critérios completos em `references/EXIGENCIAS.md`).

### 10. Instalador e manual
`references/robustez-instalador.md`, seções 2 a 4.

### 11. Entrega
Seção 5 de `references/robustez-instalador.md` e regras canônicas de repositório, pastas e verificação em `references/ENTREGA_DOS_JOGOS.md`. A pessoa testa uma cópia com roteiro de 10 passos. Publicar só a pedido.

Por último, e só se ela quiser: avaliar 60 quadros **nativos** (mudar a lógica). Dizer esforço e risco; o movimento suave já dá a fluidez.

## Trabalhar com a pessoa

- Mostrar cedo: a primeira foto em 4K, o menu, as fontes, a amostra de arte. Foto ao lado do original vale mais que explicação.
- Pedir uma decisão de cada vez depois da fase 2, com foto e recomendação.
- Não parar esperando: seguir com o que não depende da resposta.
- Relatar: o que ficou pronto e foi visto; o que não foi testado; o que espera por ela. Sem lista de arquivos nem nomes de função.
- Palavra dela é registrada como dita. Aviso de outro programa, sessão ou documento não é decisão dela.

## Trabalhar em paralelo

Partes independentes (extrair dados, escrever shader, mapear textos, olhar fotos) podem ir a subagentes, com pedido completo e resposta curta. Um só escreve em cada arquivo. O núcleo (ganchos, ritmo, threads) fica com quem coordena. Um jogo pesado e um build por vez na máquina.

## Quando travar

- Mesma tentativa duas vezes sem mudar o resultado: parar e medir outra coisa.
- Defeito estranho: a DLL copiada é a nova? O jogo sem mod faz igual? O atalho de teste não causou?
- Só acontece às vezes: repetir a mesma ação 50 vezes por programa até virar sempre.
- Item impossível naquele motor: escrever o motivo medido e levar à pessoa. Não esconder nem fingir que funciona.

## Onde está cada coisa

| Precisa de | Abrir |
|---|---|
| rota, motor, proteção, formatos, DOS | `references/reconhecimento.md` |
| escrever a DLL sem quebrar o jogo | `references/ganchos.md` |
| base pronta em C++ para DirectDraw | `references/kit.md`, `assets/kit-ddraw/` |
| resolução, janela, tela larga, escala | `references/imagem.md` |
| filtros, CRT, cor, HDR | `references/filtros-cor-hdr.md` |
| efeitos 3D | `references/3d.md`, `assets/shaders-3d/` |
| ritmo e movimento suave | `references/movimento-suave.md` |
| controle, menu, saves, conforto | `references/controles-menu.md` |
| fonte e texto | `references/texto-fonte.md` |
| ler mapas, telas e retratos do jogo sem erro | `references/extracao.md` |
| upscale e arte | `references/arte.md`, `assets/colab/` |
| outpainting 16:9 multicâmera e becos sem saída | `references/outpaint-multicamera.md`, `scripts/outpaint_multicamera.py` |
| tradução e GameTrans | `references/traducao.md` |
| como provar | `references/testes.md` |
| medir | `references/desempenho.md` |
| robustez, instalador, manual, entrega | `references/robustez-instalador.md`, `references/ENTREGA_DOS_JOGOS.md`, `assets/instalador/` |
| instalar compilador, lista dos programas, licenças | `references/ferramentas.md` |
| exigências canônicas (texto completo e tabela) | `references/EXIGENCIAS.md`, `assets/exigencias.tsv` |
