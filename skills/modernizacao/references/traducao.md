# Modernização com tradução

Ler quando a pessoa chamar a skill com "tradução", ou pedir idioma novo.

## 1. Quem faz o quê

- **Skill `/traducao`** (agy-toolkit) conduz a parte editorial: estilo, bíblia, glossário, três passos por cena, revisão.
- **GameTrans** (servidor MCP `gametrans`) guarda o estado, monta o contexto por cena, confere sem gastar tokens e mede largura.
- **Esta skill** extrai e reinsere os textos, faz a fonte, a quebra, as imagens e as provas no jogo.

Se `/traducao` está na lista de skills: chamá-la na fase 8, com o que a fase 3 descobriu (formato, largura da caixa, página de código, marcas). Não repetir aqui as regras dela.

## 2. Ligar o GameTrans

Procurar ferramentas `gametrans` (`project_status`, `scene_next`...). Se não há:

1. Dizer o que falta e pedir permissão para instalar.
2. Fonte: `https://github.com/maliquem/gametrans` (Rust). Seguir o README de lá; não há binário pronto publicado (conferido em 2026-12-23).
3. Registrar: `claude mcp add gametrans -- <caminho>\gametrans.exe mcp --profile full`. Outros programas: `gametrans setup-mcp --target all --profile full` imprime a configuração. Reabrir a sessão.
4. O conjunto de skills em português está em `https://github.com/maliquem/agy-toolkit`.

Sem GameTrans e sem `/traducao`, dá para traduzir pelo caminho da seção 6. Avisar que perde a memória entre cenas e as conferências prontas.

**Se dois guias discordarem:** as fases e perguntas desta skill mandam na ordem; `/traducao` manda em como traduzir. Pular dela o que não cabe no jogo (vídeo, textura, API paga) dizendo que pulou.

Línguas de origem do GameTrans: japonês, chinês, coreano. Outra origem: seção 6.

## 3. Antes de traduzir: o jogo lê esse texto?

Achar o nome do arquivo no programa, ou trocar uma letra de uma fala na cópia e vê-la mudar na foto. Arquivo de versão antiga, sobra de desenvolvimento ou de outro idioma existe em muito jogo. `reconhece.py` marca os nomes que o programa não cita; nome montado na hora (`Stg%02d.msg`) também cai nessa marca. Se o jogo não lê, dizer à pessoa antes de gastar trabalho.

## 4. Ordem com GameTrans

| Passo | Ferramenta | Cuidado |
|---|---|---|
| criar | `project_init`, `project_scan`, `project_sample` | pasta do projeto, não a do jogo; passar sempre `source_lang`, `target_langs` (senão cria inglês e português) e `backup_dir` dentro do projeto; o scan lê JSON, CSV, TSV, PO ou TXT, não o formato do jogo |
| dizer as regras do jogo | `insert_init` (`preset: custom` ou `pc_utf8`), `insert_rules` | largura real em pontos, linhas por caixa, marcas, letras que a fonte tem |
| custo | `cost_estimate` | API paga só com o OK da pessoa, com o valor na pergunta |
| estilo | `style_pitch` | três caminhos ou mais, lado a lado; **a pessoa escolhe**; `select` só depois da resposta dela |
| nomes e vozes | `bible_sync`, `glossary_upsert` | aprovar nomes principais antes |
| traduzir | `scene_next`, `scene_context_pack`, `scene_submit_step`, ou `batch_run` | por cena inteira, com quem fala |
| conferir | `text_lint`, `vwf_shorten_overflows`, `vitality_report` | 0 erro duro |
| revisar | `review_editorial_html` | a pessoa comenta e devolve |
| sair | `export_translation_pack` | a reinserção lê daqui; faz cópia de segurança sozinho: `auto_backup_prisma: false` se a pessoa não usa isso |
| imagens | `tex_*` ou skill `/ocr` | |
| vídeos | `fmv_*` | |

**Jogo já traduzido (revisão de legado):** use a skill **`/revisar-traducao`** (e Seção 4.5 de `/traducao`): rode `editorial(action="align_legacy")` → `editorial(action="triage_legacy")` antes da Bíblia (`bible_sync` 100% dos `VoiceProfile`s) e execute as 4 Fases (Fase 0 `DIAGNOSTICO_V2_COMPLETO.md` + `backup_v1/` SHA-256; Fase 1 Passe Especial de Comédia/Poesia/Personagens-Chave com `polished_locked_ids.json`; Fase 2 Correções Estruturais & Refluxo VWF `wrap_syntactic_dp`; Fase 3 Polimento A/B nas Trilhas R1/R2/R3 com Anti-Voice-Bleed e painel `Legado vs. Novo`). Em execução direta sem Batch API, autorize ondas de **4–8 subagentes simultâneos** (`Map -> Blind Judge -> Master Reduce`) em shards disjuntos `scratch/l10n_shards/shard_<NN>.json` antes do merge atômico na sessão mestre.

Formatos que funcionaram (conferidos em 2026-12-23):

```json
[{"id": "fala_000", "scene_id": "praia", "speaker": "浜辺の少年", "source": "やっと目が覚めたのか。"}]
```

`style_pitch`, ação `propose`, `options` com três ou mais:

```json
{"option_id": "natural", "label": "1. Natural", "philosophy": "uma frase",
 "prose_directives": "um texto só, não uma lista",
 "sample_renders": [{"scene_id": "praia", "target_lang": "pt-BR", "lines": {"fala_000": "Até que enfim você acordou."}}]}
```

## 5. O que é desta skill

1. **Extrair sem perder:** ida e volta byte a byte (reconhecimento.md, 6). Inventário de tudo: falas, menus, itens, batalha, mensagens do executável, modelos de save, imagens, vídeos. Contagem de pendentes = 0 é a prova T1.
2. **Quem fala:** do roteiro ou do retrato. Sem certeza, sem nome.
3. **Tamanho novo:** formato que aceita realocar; ponteiros refeitos; limite de linha e página do motor, inclusive tamanho máximo de buffer (um texto de 509 bytes travava). Conferir a ordem dos comandos do roteiro: mudar quebra save antigo.
4. **Fonte antes da massa** (texto-fonte.md): a largura dela alimenta a quebra. Trocar depois refaz tudo.
5. **Acentos:** cp932, 936, 949 e 950 não têm `ã`, `ç`, `é`. Três saídas, da melhor para a pior: a DLL desenha a letra e entende uma página própria (cp1252, ou UTF-8 com tabela); trocar a página que o jogo pede ao criar a fonte (`lfCharSet`) e a ida de bytes duplos; pôr os acentos em códigos vagos da fonte bitmap. Byte acima de 0x80 pode ser lido como metade de um ideograma e engolir a letra seguinte: provar "ção", "não é" e "Às 9h" antes da massa.
6. **Escrever:** conferir resíduos do idioma original em `.exe`, dados e modelos de save, por varredura de bytes.
7. **No jogo:** as dez falas mais longas, cada menu, loja, batalha, mensagem de erro, perguntas com escolha, nomes digitados, final.
8. **Imagem com texto:** traduzir antes de ampliar. Folha original e nova, aprovada pela pessoa.
9. **Vídeo:** legenda desenhada pela DLL por cima, com tempo pelo número do quadro do vídeo, não por contagem. Texto queimado: tarja só sobre a área dele. Arquivo de camadas pesou 0,8 MB contra 27 MB do filme refeito.
10. **Instalador:** o idioma entra como diferença, junto do mod ou separado, à escolha da pessoa.

## 6. Sem GameTrans

Bíblia e glossário em arquivos do projeto. Por cena inteira, com quem fala: entender o original, escrever, auditar contra o original e o glossário, três passos separados. Amostra em três estilos para a pessoa escolher. Programa pequeno que confere marcas, largura, glifos e sobras. Estado por cena em disco, para retomar.
