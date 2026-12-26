# Testar sem atrapalhar e sem se enganar

## 1. Uma instância só sua
- Pasta própria (`build-test/<tema>`), com saves, configuração, porta e título próprios. Conferir que a configuração copiada não aponta para os saves da pessoa.
- Janela escondida e som mudo (**OBRIGATÓRIO**): `--hidden-window` ou `PS2X_HIDDEN_WINDOW=1`, sempre sem `--som`. O jogo desenha e apresenta normalmente. Se o programa não tem isso, acrescentar é a **primeira** tarefa da fase 4. **Proibido** abrir jogo, recomp ou emulador para teste ou verificação visual com áudio saindo (nunca passar `som: true`/`--som`; áudio só em teste explícito de som com OK prévio da usuária).
- Janela visível só para testar a própria janela (tela cheia, troca de tamanho, segundo monitor), com aviso e OK antes.
- Conta de conquistas, controle em segundo plano e mouse: desligados.
- Fechar pelo PID que abriu. Nunca pelo nome: o jogo dela tem o mesmo.
- Prioridade baixa em tudo, menos em medição combinada com ela.

## 2. Ferramentas do toolkit
| Precisa | Usar |
|---|---|
| abrir, apertar, fotografar, fechar | `game_smoke` do MCP `lab`; sem MCP, `python -I SKILL/../../modules/recomp-lab/scripts/jogo.py --porta N roteiro EXE "esperar 300" "apertar start" "foto t.png" --saves PASTA` |
| comparar duas fotos | `python -I SKILL/../../modules/recomp-lab/scripts/imagem.py comparar A B --tol 0 --limiar 0 --dif d.png`, ou `img_inspect` |
| folha de fotos para a pessoa | `img_contact_sheet` |
| compilar e rodar testes | `build_and_test` |
| medir | `perf_run`, skill `desempenho` |
| conferir quadro e som por regra | `av_run_scene`, `av_run_batch`, `av_suite_status` |
| sintoma de janela ou processo | `probe_run`, `probe_window` |

No PS2Recomp o roteiro usa o memory card de verdade da pasta: rodar numa cópia dela.

## 3. Despejo de quadro (`--qa-dump`)
O fork HD-2D do PSXRecomp já aceita (`--qa-audio-ms N` diz quanto som gravar); o oficial não. Procurar `--qa-dump` no `main.cpp` da cópia em uso e, se faltar, instrumentar o programa para aceitar `--qa-dump PASTA` com `--state`, `--qa-warmup`, `--qa-frames`, `--qa-audio-ms`, `--qa-headless`, e gravar:
- `manifest.json`;
- etapas do vídeo em `.rqabuf` (`scene_raw`, `depth`, `ao_raw`, `scene_postfx`, `ui_plane`, `final`, `native_1x`);
- som em `.wav` de 32 bits antes do corte.

O formato está em `rqa_dump.h`, no framework que o tiver. O MCP `vision` audita: `av_check_dump` (um despejo), `av_run_batch` (cenas), `av_promote_golden` e `av_diff_golden` (referência), `av_build_gallery` (página), `av_check_l10n` (texto e tradução).
O registro guarda a soma do executável: mudou o programa, o resultado antigo vira `Stale` e a cena roda de novo. Dispensar cena só em `Failed`, com motivo.

## 4. Cenas
- Uma lista fixa (`tools/scenes.json`): título, menu, mapa interno, mapa aberto, fala longa, loja, batalha com magia, efeito de tela cheia, vídeo, salvar, carregar.
- Cada cena: estado salvo, quantos quadros esperar, o que tem de aparecer. **Olhar** a foto de cada cena ao gravar: estado que falhou em carregar parece cena boa para o programa.
- Batalha parada não prova batalha: incluir um ataque.
- Estados do teste em pasta e número próprios, longe dos da pessoa.

## 5. Matriz da prova geral
| Eixo | Valores |
|---|---|
| Tamanho | 1280x720, 1920x1080, 2560x1440, 3840x2160 |
| Proporção | 4:3, 16:9, 16:10, 21:9, 32:9 |
| Modo | janela, sem borda, Alt+Enter, troca com o jogo aberto |
| Escala do Windows | 100% e 200% |
| Monitor | 60, 120, 144, 240 Hz |
| Renderizador | cada um que o jogador pode escolher |
| Idioma | cada um |

Não é preciso o produto completo: pares que se tocam (proporção com menu, Hz com batalha, idioma com janela de texto).

Percurso: abertura fria → título → jogo novo → primeiro mapa → fala → menu → loja → batalha → salvar → fechar → abrir → carregar → vídeo. Depois, saves de começo, meio e fim.
Duração: 30 minutos ou mais, com memória e identificadores no início e no fim.
Robustez: Alt+Tab, minimizar, suspender, trocar saída de som, tirar o controle, disco ausente, pasta com acento e só leitura, matar no meio de um salvamento.

## 6. Quando parar de repetir
Três passadas seguidas com o mesmo requisito: provado. Só repetir se o código ou o teste mudou. O que precisa de aparelho real (HDR, controle por cabo, outra placa) fica "parcial" com o que falta escrito.
