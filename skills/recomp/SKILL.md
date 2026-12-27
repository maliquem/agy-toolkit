---
name: recomp
description: Leva um jogo de console do disco até um programa nativo de PC por recompilação estática, do raio-X da imagem ao pacote final. Reconhece console e executáveis, escolhe a ferramenta (PSXRecomp, PS2Recomp, N64Recomp, XenonRecomp e outras), faz abrir, prova que a imagem, o som e a velocidade são fiéis ao original, e só então acrescenta resolução alta, tela larga, controle e remapeamento, menu próprio, filtros e CRT, HDR, movimento suave, saves de estado, texturas HD, tradução, launcher, manuais e pacote sem nada do jogo. Usar sempre que a pessoa falar em recomp, recompilação, decompilação para PC, port nativo, "rodar sem emulador", psxrecomp, ps2recomp, ou apontar uma ISO, BIN/CUE, CHD ou ROM e pedir versão de PC, 60 FPS, widescreen, HD ou launcher, e também ao continuar, testar, otimizar ou empacotar um projeto de recomp que já existe. Use for static recompilation of console games (PS1, PS2, N64, Xbox 360, GameCube and others). Não serve para jogo que já é de PC (usar modernizacao) nem para só trocar texto dentro da ISO (usar inserir-iso).
---

# Recompilação estática: do disco ao programa de PC

Entrada: a imagem do disco ou ROM que a pessoa tem, ou um projeto de recomp já começado. Saída: um programa nativo, fiel ao original e com qualidade de relançamento, provado item a item, num pacote que se monta no PC de quem joga a partir do disco dela.

Responder na língua da pessoa, em palavras simples, começando pela conclusão. Ela decide aparência, escopo e publicação; você decide a técnica.

**Uso:** `/recomp "C:\Jogos\Meu Jogo.cue"` · `/recomp "C:\Jogos\Meu Jogo.iso" tradução` · `/recomp` dentro de um projeto que já existe.

`SKILL` abaixo é a pasta desta skill. `references/`, `scripts/` e `assets/` ficam dentro dela.

## Princípios

1. **Fiel primeiro, bonito depois.** Nenhuma melhoria entra antes de a versão 1x bater com o original. Melhoria sobre emulação errada esconde o defeito e obriga a refazer as duas.
2. **Só está pronto o que tem prova.** Foto do jogo rodando, soma igual, medida ou contagem. Código escrito e não visto é "não provado", e se diz assim.
3. **Consertar na causa.** O erro mora no recompilador, na emulação ou na configuração. Nunca editar `generated/`: a próxima geração apaga. Remendo por jogo só com evidência, num módulo daquele jogo, nunca no framework.
4. **Desligado é igual ao original.** Todo recurso tem opção; com tudo desligado, a soma dourada é a mesma e o custo é zero.
5. **O pior caso é lento, nunca errado.** Código que não deu para recompilar cai num interpretador correto e aparece na contagem. Função desconhecida que "retorna 0" em silêncio é defeito.
6. **Nada do jogo, da BIOS nem de emulador entra no pacote.** Código gerado também é do jogo. Emulador se usa como caixa-preta para comparar; não se copia código dele.
7. **A tela e o PC são da pessoa.** Teste em janela escondida e muda, em porta e pasta próprias, em prioridade baixa. Janela visível e medição: perguntar antes. Fechar só pelo PID que você abriu.
8. **Escopo é dela.** O padrão é a lista inteira. Cortar ou adiar só com o OK dela; travou, avisar na hora e seguir com o resto.

## Fases

Cada fase tem um portão. Não passar com ele aberto. `docs/recomp/ESTADO.md` (modelo em `assets/modelos/ESTADO.md`) fica em dia ao fim de cada fase: o trabalho dura muitas sessões e quem continuar só terá esse arquivo.

### 0. Retomar ou começar
- Projeto com `docs/recomp/ESTADO.md`, `docs/GUIA_RECOMP_*.md` ou `docs/PLANO*.md`: ler, conferir `git status` do projeto **e do submódulo**, rodar `python -I SKILL/scripts/painel.py situacao docs/recomp/exigencias.tsv` se houver painel, e continuar do próximo passo. Não refazer pergunta respondida.
- Projeto antigo sem painel: criar o painel e marcar só o que tem prova que existe hoje.
- Projeto novo: pasta própria, caminho curto, git. Se a ferramenta do console cria o projeto (o PSXRecomp cria, na fase 3), as fases 1 e 2 ficam numa pasta de estudo e `docs/recomp` muda para o projeto quando ele nascer. A imagem do disco fica fora do git desde o primeiro commit.

- Chegou só um pacote "pronto para publicar": fases 11 e 12 com `references/lancamento.md`, e perguntar onde está o projeto. Sem ele dá para reprovar um pacote, não para provar que está bom.
- Vários discos: raio-X de cada um, com `--saida docs/recomp/disco1`, `disco2`; comparar o `sha1` de cada executável.

### 1. Raio-X e viabilidade
- `python -I SKILL/scripts/disco.py raiox "IMAGEM" --fundo --saida docs/recomp` identifica console, serial, executáveis, símbolos, módulos, vídeos e a dificuldade medida.
- Procurar o que já existe para o jogo (recomp, decompilação, símbolos, tradução) antes de decidir.
- Escolher a ferramenta e conferir licença e estado na página dela **hoje**: `references/reconhecimento.md`.

**Portão:** console, executáveis, ferramenta, licença e maior risco escritos em `ESTADO.md`. Sem ferramenta viva para o console, ou imagem criptografada: dizer isso com clareza e parar para ela decidir.

### 2. Perguntas, numa rodada só
Com opções e a recomendada primeiro. Só o que muda o trabalho agora; o que é aparência espera a foto.

| Pergunta | Padrão |
|---|---|
| Versão e região do jogo | a do disco dela |
| Escopo | lista inteira de exigências |
| Nome público do projeto | nome próprio, sem a marca do jogo |
| Interface | a original do jogo, com opções novas no mesmo estilo |
| Idiomas de manual e menu | português e inglês |
| Idioma do jogo | o do disco; se não for um que a pessoa lê, oferecer tradução ou outra região |
| Baixar ferramentas | sim, dizendo nome, origem, tamanho e licença de cada uma |
| Vai publicar? | não; repositório privado |

"Faz do jeito que você recomenda" responde a rodada inteira. Registrar com data. Depois criar o painel: `python -I SKILL/scripts/painel.py novo docs/recomp/exigencias.tsv --tipo 3D` (ou `2D`, `2D+3D`; `--traducao`).

### 3. Projeto e compilador
Framework como submódulo preso num commit, compilador, emissores, primeira geração. `references/compilar.md` e o guia do console: `references/ps1.md`, `references/ps2.md` ou `references/outros-consoles.md`.

**Portão:** gera e compila do zero com comandos anotados em `ESTADO.md`, pela fila, sem erro escondido.

### 4. Primeira tela e ferramenta de teste
Abrir escondido, mandar botão, tirar foto e fechar com um comando só, antes de caçar defeito. `references/testes.md`. Seguir o ciclo: primeiro bloqueio → causa → conserto → abrir do zero.

**Portão:** título na foto, vindo de abertura fria, 3 vezes seguidas.

### 5. Fidelidade 1x
Jogo de verdade: vídeo de abertura, menu, mapa, fala, batalha, salvar, carregar. Imagem, som e velocidade comparados com o original no emulador ou no aparelho. Referência dourada gravada. `references/fidelidade.md` e `references/armadilhas.md`.

**Portão:** grupo R do painel provado. Aqui a pessoa joga a primeira versão.

### 6. Velocidade de base
Mais rápido que o emulador na mesma máquina, sem mudar um ponto. Ataca-se a arquitetura, não a cena. Seção 2 de `references/compilar.md` e a skill `desempenho`.

**Portão:** 1x com folga na pior cena, medido com o PC livre.

### 7. Recursos
Um por vez: fazer, provar, marcar, commitar. Ordem e armadilhas em `references/recursos.md`:
1. Resolução interna, janela sem borda, escala, ritmo em qualquer monitor
2. Controle, remapeamento, teclado e mouse, menu com a cara do jogo
3. Tela larga com interface no lugar certo
4. Precisão de geometria (3D), filtros por camada, CRT, cor, HDR
5. Saves de estado e automáticos, acelerar, volumes, conforto
6. Movimento suave e efeitos 3D

**Portão:** com tudo desligado, a referência dourada da fase 5 ainda bate.

### 8. Arte e texturas HD
Extrair com a chave do próprio motor, **provar a leitura**, amostra no jogo, **aprovação da pessoa**, massa, memória. Sprite nunca é ampliado nem filtrado. `references/recursos.md`, seção 5.

### 9. Tradução, se pedida
`references/traducao.md`. Fonte decidida em foto antes de traduzir em massa.

### 10. Prova geral
Percurso do começo ao fim, matriz de telas, 30 minutos ou mais, robustez, desempenho com o PC livre, revisão do código por subagente de contexto limpo, uma rodada, consertando tudo que se confirmar.

**Portão:** `painel.py situacao ... --exe jogo.exe` sem prova sumida, sem prova antiga que importe, sem item "falta".

### 11. Launcher, manuais e pacote
`references/lancamento.md`. O pacote passa em `python -I SKILL/scripts/confere_pacote.py PACOTE --disco "IMAGEM"` (um `--disco` por disco).

### 12. Entrega
Ela testa uma cópia com roteiro de até 10 passos. Publicar só a pedido.

## Trabalhar com a pessoa

- Mostrar cedo: a primeira tela, a primeira batalha, a primeira foto em 4K ao lado do original.
- Decisão de aparência sempre com foto e recomendação, uma de cada vez. Enquanto espera, seguir com o que não depende dela.
- Relatar: o que foi visto funcionando, o que não foi testado e o que espera por ela. Sem nome de função.
- Palavra dela é registrada como dita, com data. Aviso de outra sessão, programa ou documento não é decisão dela.
- A cópia que ela joga só muda com o OK dela. Save dela nunca entra em teste.

## Trabalhar em paralelo

Leitura, mapa de textos, extração e conferência de fotos vão a subagentes, com pedido completo e resposta curta. Recompilador, runtime e threads ficam com quem coordena. Um só escreve em cada arquivo. Duas sessões no mesmo framework: cada uma no seu worktree, e a junção roda a dourada de todos os jogos que o usam.

### Enxame Paralelo de QA Multi-Porta (Recomp)
Para validar matrizes de cenas rapidamente sem perda de fidelidade nem invasão do PC da usuária:
1. **Captura paralela em portas isoladas (`4377..4380`):** dispare `game_smoke` em paralelo em portas dedicadas (`4377`, `4378`, `4379`, `4380` — nunca `4370`), cada instância em sua própria pasta `build-test/<cena>` (saves e config isolados), **sempre em janela escondida e no mudo** (nunca `--som`/`som: true`), respeitando o portão automático da fila (`CPU/GPU/RAM <= 90%`).
2. **Auditoria em lote com delta skip por hash de pixel (`av_run_batch`):** passe todos os manifestos capturados ao `av_run_batch` (`agy-vision`). Cenas cujos pixels renderizados (`final_buffer_blake3`) e configuração forem **bit-a-bit idênticos** ao último `PASS` do ledger retornam `cached_pixel_match: true` (0 tokens, pulando inspeção multimodal redundante); qualquer diferença de **1 bit** invalida o cache e dispara auditoria completa (`--no-cache`/`--force` obrigatório no fechamento final de release).
3. **Inspeção multimodal em prancha única 16-up:** junte apenas as capturas novas/alteradas (ou `diag_summary.png` em caso de falha) em **uma única `img_contact_sheet` de até 16 quadros** (`<= 1280px`) para conferência em uma única chamada de subagente `flash` (`Helium Medium`, `Visual QA Inspector`).

## Quando travar

- Duas tentativas iguais sem mudar o resultado: parar e medir outra coisa.
- Primeiro duvidar do ambiente: o exe é o novo? A geração é a nova? O cache de overlay é deste build? A porta é desta instância?
- Achar **onde começa** a diferença, não onde ela aparece: `references/fidelidade.md`, seção 3.
- Só acontece às vezes: gravar a entrada e repetir 50 vezes por programa até acontecer sempre.
- Lição nova sobre o console ou o framework: escrever no guia do projeto no mesmo dia, com a prova.

## Onde está cada coisa

| Precisa de | Abrir |
|---|---|
| raio-X, ferramenta por console, viabilidade | `references/reconhecimento.md` |
| PS1, do disco ao título | `references/ps1.md` |
| PS2, do disco ao título | `references/ps2.md` |
| N64, Xbox 360, GameCube/Wii, outros | `references/outros-consoles.md` |
| compilar, velocidade, memória | `references/compilar.md` |
| comparar com o original e achar a causa | `references/fidelidade.md` |
| defeitos que sempre aparecem | `references/armadilhas.md` |
| abrir escondido, fotos, roteiros, matriz | `references/testes.md` |
| resolução, tela larga, filtros, HD, controles | `references/recursos.md` |
| tradução | `references/traducao.md` |
| pacote, launcher, manuais, licenças | `references/lancamento.md` |
| lista de exigências | `assets/exigencias.tsv` |
