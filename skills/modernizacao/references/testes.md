# Testes: como provar cada coisa

## 1. O que vale como prova

| Vale | Não vale |
|---|---|
| foto do jogo rodando com a DLL final | "o código está escrito" |
| contagem automática (0 pontos, 0 falas fora) | olhar uma foto e achar igual |
| medida com fonte e condição anotadas | medida com a máquina ocupada |
| defeito posto de volta e o teste falhando | teste que nunca falhou |
| controle de verdade na mão | controle simulado (prova só o fluxo) |
| roteiro do início ao fim | save montado (prova a tela, não a história) |

`scripts/painel.py` guarda o estado: "sim" exige arquivo de prova. "Não se aplica" exige motivo medido. Nada é cortado sem a pessoa.

## 2. A ferramenta de teste vem primeiro

`scripts/jogar.py` (ou o runner do projeto) abre o jogo numa área de trabalho invisível **e obrigatoriamente no mudo (sem som)**, manda teclas, cliques e controle, e fotografa. Nada aparece na tela nem sai nas caixas de som da pessoa.

```
MOD_OUT=1920x1080 python scripts/jogar.py work/jogo/game.exe work/fotos 6 enter 2 quadro:titulo down enter 4 quadro:mapa home 1 quadro:menu
```

- Guardar os roteiros em `tools/roteiros/`: título, mapa, fala, menu, loja, batalha, salvar, carregar, vídeo.
- Saves de teste perto de cada coisa. Atalho para abrir mapa, batalha e cena pelo número, recusando número que não existe.
- Uma pasta temporária e uma área de trabalho por cópia aberta. Duas cópias na mesma `TEMP` misturaram mapas.
- Encerrar só pelo PID que abriu.
- **Conferir a soma da DLL copiada em cada rodada.** Cópia que falhou deixou a DLL velha e uma rodada inteira sem valor.
- Relógio acelerado serve para percorrer, não para provar ritmo.
- **Proibido abrir com som:** todo teste e verificação visual (em janela escondida ou mesmo em janela visível autorizada) deve silenciar o processo no mixer (`mudo.py`), usar driver dummy ou zerar os hooks de áudio (DirectSound/FMOD/winmm/Bink). Áudio só pode sair em teste específico de som com OK prévio da pessoa.
- Janela escondida: som de alguns jogos fecha, `Present` volta "coberto", tela cheia não é a de verdade. Esses itens pedem janela visível, com o OK da pessoa (e continuam no mudo se não forem teste de som).

**Fotos de referência do original sem tocar no monitor da pessoa**, na ordem: (1) a DLL da base em `MOD_OUT=640x480`, tudo no neutro, serve quando a troca é só a apresentação; (2) um wrapper em janela (cnc-ddraw, dgVoodoo2) na área escondida, com o OK dela para baixar; (3) o jogo puro em tela cheia, só com a pessoa avisada. Dizer no relatório qual foi usada.

## 3. Provas por contagem

**Igual ao original, como medir:** com `MOD_LAYERS=1` e `MOD_OUT=640x480`, `quadro:nome` grava também `nome.raw.png`, o quadro cru que o jogo entregou. Comparar os dois: `compara.py nome.png nome.raw.png`. Isso prova a saída da DLL; que o jogo desenha o mesmo que sem ela se prova com o jogo num wrapper em janela, ou com a pessoa vendo.

`python scripts/compara.py A.png B.png --ignora x,y,w,h`

| O que | Comparar | Passa |
|---|---|---|
| mod desligado ou neutro | com o quadro original | 0 |
| filtro de camada | pontos de figura, com e sem | 0 |
| mapa lido certo | `arte.py leitura MAPAS LxA` | divisa até 1,40 e linhas/colunas entre 0,59 e 1,70 |
| 2x encaixado | `arte.py dobro` contra 1x | 0 |
| movimento suave | repintura sem mover | 0 |
| efeito 3D | interface, com e sem | 0 |
| efeito 3D desligado | sem a DLL de efeito | 0 |
| HDR desligado | sem o recurso | 0 |
| versão nova | versão anterior, fora do que o jogo anima | 0 ou explicado |

## 4. Matriz mínima antes de entregar

Resoluções: 720p, 1080p, 1440p, 4K, 21:9, 4:3. Escalas: 100% e 200%. Telas: título, mapa, fala, menu, loja, batalha, vídeo. Perfis: os três. Entradas: teclado, mouse, controle. Combinações de filtro: todas, por programa.

Fotografar em lote, montar folhas com `compara.py --folha` e olhar cada folha. Muita foto: um subagente olha e devolve só os defeitos, com nome do arquivo.

O que olhar: texto cortado ou sobreposto; borda escura; peça faltando; proporção; lateral suja; ponteiro duplicado; ícone de botão errado; menu do mod fora do estilo.

## 5. Autoteste sem o jogo

Regras puras (encaixe na tela, zona morta, conflito de tecla, rodízio, ritmo, quebra de linha, donos) em arquivos sem o jogo, com teste que roda em cada build. Um jogo de mentira que desenha, toca som e salva testa a DLL inteira: `assets/kit-ddraw/jogo-de-teste`.

Para cada defeito achado: teste que falha com o defeito, depois o conserto.

## 6. Sessão longa e percurso

- 30 minutos ou mais, com mapas, lutas e saves. Memória, identificadores e threads no começo e no fim. Vazamento só aparece aqui.
- Repetir a mesma carga 50 vezes e a mesma batalha 25: queda rara vira queda certa.
- Percorrer por programa todos os mapas, batalhas, falas e vídeos, anotando onde parou para continuar.
- Queda no percurso: repetir sem o mod e sem o atalho antes de culpar alguém.

## 7. Auditoria

Com tudo "pronto", uma leitura do código inteiro por alguém de contexto limpo (subagente), só leitura, procurando caminho, cenário e conserto. Duas dessas acharam 14 e 15 defeitos em DLLs que passavam em tudo. Consertar todos os confirmados e repetir a prova do que mudou.
