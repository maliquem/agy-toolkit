---
name: ocr
description: Pipeline de OCR, tradução gráfica e conferência visual manual para texturas de jogos. Usa OCR padrão (ETE/Paddle) + Qwen VL nas texturas difíceis, agrupa variantes por layout, traduz e renderiza respeitando espaçamento, estilo tipográfico e transparência RGBA, e gera formulário HTML interativo lado a lado (com fundo xadrez, aprovação/recusa, justificativa e exportação TSV) para revisão manual da usuária. Usar quando a usuária pedir /ocr ou tradução/revisão de texturas com texto.
---

# OCR e Tradução Gráfica de Texturas (com Conferência Manual)

Fluxo completo para identificar, traduzir, renderizar e aprovar visualmente texturas de jogos que contêm texto.

## 1. Extração e OCR em 2 estágios (Subagentes `haiku`)

1. **Triagem e OCR padrão:** rode o OCR padrão (ETE / PaddleOCR) sobre todas as texturas candidatas, separando as que realmente têm texto (`sim/`) das sem texto.
2. **Escalonamento para Qwen VL (casos difíceis):** toda textura com baixa confiança de OCR, kanji denso, fonte estilizada/caligráfica, baixa resolução ou fundo ruidoso vai para **Qwen VL** para leitura precisa.
3. **Agrupamento por layout único e montagem de texturas quebradas:**
   - Agrupe variantes de cor/paleta/CLUT que compartilham o mesmo texto e layout sob um **layout representante** (registrando `key`, `arquivo_rep` e `variantes`).
   - Quando uma tela/menu/texto vier **quebrada em partes (tiles/fatias/múltiplos arquivos)**, monte o preview composto da tela inteira (tanto do original quanto da traduzida) preservando o mapeamento para fatiar de volta nas peças originais na exportação.

## 2. Tradução e Renderização Gráfica

1. **Consistência editorial:** use a **Bíblia de Localização** e o **Glossário** do jogo (se existirem); para termos novos ou escolhas de fonte/estilo, confirme com a usuária via `AskUserQuestion`.
2. **Respeito rigoroso ao original:**
   - **Espaçamento e encaixe:** manter margens, alinhamento, quebras de linha e área útil de cada botão/menu/HUD sem cortar nem vazar.
   - **Estilo visual:** escolher tipografia compatível com a identidade do jogo (ex.: serifada/gótica/caligráfica) e reproduzir cor, gradiente, sombra/contorno e peso visual coerentes com o original.
   - **Transparência / canal alfa (`RGBA`):** preservar integralmente a transparência real (nada de fundo preto/sólido onde era transparente; validar modo `RGBA` e ausência de halos antes de gerar o preview).
3. **Propagação de variantes:** após renderizar o layout representante (e depois da aprovação final), propague o layout para todas as suas variantes de cor/paleta.

## 3. Formulário HTML de Conferência Manual

Antes de considerar as texturas traduzidas prontas, gere um formulário HTML interativo de conferência seguindo exatamente o template em [template_conferencia.html](../../../skills/ocr/template_conferencia.html) (tema escuro, autocontido, sem dependências externas):

- **Barra superior fixa (`sticky`):**
  - Título da rodada (`Conferência Rodada N — <Jogo> <Idioma> (<X> layouts · <Y> texturas · <Fontes> + RGBA)`).
  - Contadores ao vivo: **Aprovadas**, **Recusadas**, **Pendentes**.
  - Filtros: **Todas**, **Pendentes**, **Aprovadas**, **Recusadas**, mais botões **Aprovar pendentes** e **Exportar TSV**.
- **Um card por layout representante:**
  - Cabeçalho com `#ID`, nome do arquivo representante e badges: `N variantes de cor`, nome da fonte usada e status de alfa (`RGBA Transparente`).
  - Subtítulo com descrição da tela/menu, resolução (`WxH`) e, a partir da Rodada 2, `Pedido anterior: <justificativa da rodada anterior>`.
  - Botões **Aprovar** / **Recusar**.
  - **Par lado a lado (`Original` vs `Traduzida`)** dentro de molduras com **fundo xadrez (checkerboard)** para evidenciar transparência/RGBA, `loading="lazy"` e link **`abrir 1:1`** (`file:///...`, `target="_blank"`) em cada figura. **Obrigatório:** quando a textura vier quebrada em partes/tiles no jogo, o HTML de conferência deve exibir a **imagem montada inteira** (original montada vs. traduzida montada), nunca peças soltas separadas.
  - Campo `<textarea>` **Justificativa / ajuste desejado (obrigatório ao recusar)**, persistido em `localStorage` com `STORAGE_KEY` único por jogo/rodada.
- **Exportação TSV:** gera download de `conferencia_traducao_<jogo>_rodada<N>.tsv` com colunas:
  `id	layout	arquivo_rep	variantes	status	justificativa`
- **Entrega obrigatória com atalho:** assim que gerar o `.html`, chame `mostrar_atalhos` (MCP `windows` do agy-toolkit) passando o caminho do arquivo para a usuária abrir no navegador padrão com 1 clique.

## 4. Ciclo de Rodadas (Correção a partir do TSV)

Quando a usuária devolver o `.tsv` exportado:
1. Congele todos os layouts marcados como `aprovado` (propagando para todas as variantes de cor).
2. Refaça **somente** os layouts marcados como `recusado`, aplicando exatamente o que estiver na coluna `justificativa` (fonte, alinhamento, transparência, tradução, etc.).
3. Gere o HTML da **Rodada N+1** contendo apenas os itens refeitos (preenchendo `Pedido anterior:` com a justificativa da rodada anterior) e abra o atalho via `mostrar_atalhos` (MCP `windows` do agy-toolkit).
4. Repita até **100% dos layouts estarem aprovados** antes de empacotar/reinserir no jogo.
