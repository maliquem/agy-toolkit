# Compilar e velocidade

## 1. Compilar sem dor
- Todo build pela fila (`build_and_test` do MCP `lab`, ou o prefixo `fila-exec.mjs`). Ela já abre em prioridade baixa, para a pessoa usar o PC. Um pesado por vez, nunca uma fila dentro da outra.
- Código gerado é enorme: arquivos divididos (`single_file_output = false`), `Ninja`, e poucos trabalhos em paralelo se a memória apertar. "Compilador fechou sozinho" ou "out of heap" é memória: repetir com `-j 2`, não mexer no código.
- Caminho curto no Windows (`C:\src\jogo`): o limite de 260 letras quebra build de shader e de submódulo.
- Não editar fonte enquanto compila: objetos saem misturados e o defeito parece do jogo.
- Submódulo preso num commit. Atualizar framework é uma tarefa própria: regenerar tudo, limpar cache de overlay, rodar a dourada.
- `generated/`, imagem do disco, capturas e saves no `.gitignore` antes do primeiro `git add`.
- Três builds, com nomes: `build-dev` (o dela, só muda com OK), `build-test` (o seu), `build-release` (o do pacote).
- Release sem janela de console e sem registro por quadro: texto na tela a cada quadro já custou mais que a emulação.
- Guardar em `ESTADO.md` os comandos exatos e o tempo de cada um.

## 2. Velocidade
Meta: mais rápido que o emulador na mesma máquina, em qualquer cena e escala. Começar pela skill `desempenho`: medir, explicar o tempo inteiro, só então mexer.

Onde o tempo costuma estar, na ordem em que vale procurar:
1. **Interpretador rodando o que devia ser nativo.** Ver a cobertura antes de qualquer otimização.
2. **CPU esperando a placa de vídeo.** Leitura de volta da memória de vídeo, trava no fim do quadro, envio repetido de paleta ou textura.
3. **Processador gráfico programável** (VU1, RSP). JIT conferido contra o interpretador.
4. **Memória do console.** Checagem de endereço em cada acesso: caminho rápido para RAM comum, o resto separado.
5. **Chamada indireta.** Procura de função por endereço em tabela lenta.
6. **Som e E/S** avançando ciclo a ciclo quando não há nada a fazer.
7. **Compilador:** otimização entre módulos (LTO) e guiada por uso (PGO, só na máquina de quem compila). Sem `-ffast-math` nem `/fp:fast`: muda conta do jogo.

Regras:
- Atacar a arquitetura, nunca a cena, o efeito ou o shader isolado. Caso a caso é para imagem errada, não para lentidão.
- Cada mudança: soma dourada igual **e** tempo menor em pares A e B alternados. Sem as duas, volta.
- Mudança no gerador se julga com PGO nos dois lados.
- Sem limite de quadros (turbo) para medir CPU; com vsync normal para medir engasgo. Reportar média, 1% pior e maior engasgo.
- Compilar shader e overlay no meio do jogo é engasgo: preparar antes ou em segundo plano, com cache.
- Medição: PC livre, com o OK da pessoa, fila com `sozinho`. É a única tarefa em prioridade normal.
- Notebook e placa fraca: dizer a escala recomendada por medida, não por palpite.
