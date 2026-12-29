# Outpainting 16:9 multicâmera e becos sem saída (A21)

Para: expandir cenas `4:3` pré-renderizadas para `16:9` HD em salas com **duas ou mais câmeras**, salas de rolagem assimétrica (`flush_left` / `flush_right`) ou interiores fixos onde o piso caminhável encosta na borda do quadro. Antes daqui: `references/extracao.md` (sete provas de leitura) e `references/arte.md` (regras gerais de arte e gerador).

## 1. Quando usar este fluxo

- Salas com **2+ ângulos de câmera** que compartilham paredes, móveis, iluminação ou marcos arquitetônicos visíveis em uma câmera e cortados na vizinha.
- Cenas assimétricas com câmera encostada em um limite de rolagem (`flush_left` ou `flush_right`), onde apenas uma lateral recebe expansão.
- Interiores `4:3` fixos com **piso caminhável encostando na borda** (`dead_end_floor`), onde o gerador sozinho tende a inventar corredores falsos, estender tábuas de piso ou plantar postes verticais artificiais na emenda `4:3`.
- Para uso integrado em projetos com tradução e pacotes do GameTrans, combine este fluxo com a skill `/traducao`.

## 2. Cinco regras obrigatórias (artísticas e técnicas)

1. **Trava de espaço caminhável e beco sem saída:** nunca estender piso caminhável, escadas ou passarelas para fora do quadro `4:3` e nunca inventar portas, corredores ou saídas falsas. Onde a cena termina em parede ou limite de sala, as laterais fecham o ambiente de forma diegética.
2. **Proibição de postes verticais de 90° na emenda e de madeira bege clara artificial:** zero colunas, pilares, batentes ou postes isolados em pé encostados na linha `4:3`, e zero lascas/painéis de madeira clara não envelhecida destoando da paleta da cena. Todo fechamento deve ser continuação **100% integrada à cena** em perspectiva inclinada (parede, lambril escuro, treliça, biombo ou massa arquitetônica coerente com o ângulo da câmera: `oblique_eye_level` `< 40°` ou `steep_topdown` `>= 40°`).
3. **Bíblia da Sala, guarda `WALL_ALREADY_CLOSED` e projeção de marcos:**
   - Extrair uma **Bíblia da Sala** única para todas as câmeras da sala (6 amostras dominantes de paleta em hex + luminância Rec.709 `P10 / P50 / P90`) e travar o desvio de luminância das asas entre câmeras (`<= 6,0%` no acabamento; desvio-padrão `<= 3,5%` na auditoria).
   - Executar o pré-teste **`WALL_ALREADY_CLOSED`** (com apoio opcional de mapa de profundidade 16 bits `depth16`) para nunca cortar nem carimbar por cima de objetos em primeiro plano ou paredes já fechadas que encostam na borda `4:3`.
   - Projetar marcos arquitetônicos visíveis em câmeras vizinhas (por homografia/afinidade) diretamente para a asa externa da câmera-alvo e registrar o ROI do **Portão A**.
4. **Âncoras amostradas da própria cena com faixa de fusão `#FF00FF`:**
   - Em laterais `dead_end_floor`, amostrar textura arquitetônica real da própria borda superior/média da câmera (nunca caixas 2D lisas nem madeira clara sintética), aplicar cisalhamento em perspectiva conforme a inclinação da câmera e posicionar a âncora **somente na asa externa**, separada da borda `4:3` por uma faixa de fusão livre de conflito (`#FF00FF` ou croma puro adaptativo).
   - Largura da faixa de fusão: **`72 px`** nas tentativas 1 e 2 (e em retries de poste vertical/madeira bege); **`44 px`** na tentativa `>= 3` em retries de vazamento de piso no canto (**Portão B**); **`72 px` + `CRITICAL 4:3 BOUNDARY LOCK`** em retries de invasão da borda `4:3` (**Portão C**).
5. **Auditoria 3-Gate (A/B/C) normalizada por luminância e vitrine antes da massa:**
   - **Portão A (`>= 0,52`):** correlação de gradiente Sobel + cor dos marcos projetados nos ROIs (`N/A` quando não há marco).
   - **Portão B (`>= 0,55`):** fechamento diegético (`plank_suppression`, `perspective_enclosure`, `corner_floor_leak <= 0,10`, `tan_excess <= 0,015` [alvo `0,000`; `<= 0,010` em cenas noturnas], `anti_pole_pass == True` contra postes verticais de 90° na emenda e `scene_integration`). Normaliza Sobel pela faixa dinâmica estrutural local `max(P90 - P10, 6,0)` e credita paredes noturnas em sombra profunda (`luma < 3,5%` em câmeras de parede escura) quando livres de vazamento de piso, postes verticais, faixas pretas lisas e excesso bege.
   - **Portão C:** alinhamento central de **`0,00 px`** com validação dupla (saída finalizada e invasão bruta do NB3 pré-acabamento: `center_mae <= 4,5`, `center_border_mae <= 6,5` na faixa interna de `8 px`, `wing_bleed_ratio <= 0,001`, `max_seam_delta_rgb <= 22,0` e `cross_camera_wing_luma_std <= 3,5%`).
   - Sempre gerar a **vitrine HTML interativa** (`< 1,3 MB`, linhas `<= 132` caracteres) e obter aprovação visual da pessoa antes da produção em massa (`references/EXIGENCIAS.md`, item `A21`).

## 3. Fluxo de linha de comando (`scripts/outpaint_multicamera.py`)

O motor reutilizável `scripts/outpaint_multicamera.py` aceita uma pasta com os PNGs `4:3` da sala (descoberta automática, pareando `*_depth16.png` quando existir) ou um `config.json` com `room_id`, `game_name`, `style_anchor`, `nb3_size` (padrão `1344x756`), `target_size` (padrão `1920x1080`) e lista `cameras` (`id`, `input`, `depth16` opcional, `placement`, `pitch_deg`/`pitch_class`, `left_topology`/`right_topology`, `landmarks`).

```bash
# 1. Preparar Biblia da Sala, placas fontes/, guias/ e queue_items.json (compativel com nb3_queue_add)
python -B scripts/outpaint_multicamera.py prepara sala_config.json --saida work/sala_01

# 2. Apos gerar as saidas brutas do NB3 em work/sala_01/raw/, aplicar acabamento HD 0,00 px
python -B scripts/outpaint_multicamera.py acabamento work/sala_01 --raw work/sala_01/raw --destino work/sala_01/finished

# 3. Auditar os 3 portoes (A/B/C) e preparar retry seletivo APENAS para cameras reprovadas
#    (--max-tentativas 2 e o orcamento padrao; usar --tentativa 2 --max-tentativas 3 ao escalar Gate B para 44 px)
python -B scripts/outpaint_multicamera.py audita work/sala_01 --tentativa 1 --max-tentativas 2 --prepara-retry

# 4. Gerar vitrine HTML interativa (<1,3 MB) e copia compacta (<260 KB) para aprovacao visual
python -B scripts/outpaint_multicamera.py vitrine work/sala_01 --html work/sala_01/vitrine.html --compacto work/sala_01/vitrine_compacto.html

# 5. Autoteste deterministico do motor (tambem rodado por scripts/testa_tudo.py)
python -B scripts/outpaint_multicamera.py --teste
```

## 4. Integração com molduras e entrega (A19 e A21)

- Enquanto uma sala `4:3` não tiver todas as câmeras aprovadas na vitrine com os 3 portões fechados, os perfis **Recomendado** e **Máximo** mantêm as molduras artísticas derivadas do jogo (`A19`) e o perfil **Original** mantém preto liso.
- Ao entregar o conjunto `16:9` aprovado (`A21`), a arte HD substitui automaticamente as molduras com deslocamento central `0,00 px` e preservação da alternância no menu do mod (`references/EXIGENCIAS.md`).
