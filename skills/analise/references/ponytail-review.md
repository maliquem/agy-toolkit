# Ponytail Review — Checklist de Revisão de Diff

Revise a mudança como o engenheiro sênior que será acordado quando quebrar.
Ordem de prioridade: **correto > seguro > aguenta carga real > testado > rápido > enxuto (lean)**.
Enxuto importa: toda linha extra precisa ser lida, testada e mantida depois.
Somente leitura: liste achados, nunca altere código.

## 1. Entender antes de julgar

- Leia o diff completo **e o código conectado**: callers de cada função alterada, funções chamadas, testes e README/docs tocados.
- Rastreie o fluxo real: entrada de dados → validação → estado/persistência → saída.
- Quando assinatura, retorno, erro ou efeito colateral mudar, busque **todos os callers** no repositório (mudança pode quebrar código fora do diff).
- Identifique a carga esperada (script local, app desktop/emulador em tempo real, serviço multiusuário/concorrente) e julgue escala contra ela.

## 2. O que procurar

1. **Bug:** resultado errado, crash, caso de borda perdido (vazio, zero, último item, overflow, arredondamento, fuso horário, encoding/caminho Windows), caller quebrado pela mudança, correção aplicada num caller enquanto a função compartilhada continua quebrada. Nos limites, teste valores logo abaixo e logo acima contra a regra real do código.
2. **Risco (segurança e perda de dados):** injeção (shell/SQL/HTML/path traversal), segredos expostos, entrada externa sem validação, erro engolido silenciosamente, escrita não atômica ou fora de ordem, recurso não liberado em erro/timeout.
3. **Escala e concorrência:** funciona para 1 chamada, quebra sob carga/paralelismo: race check-then-write, lock/deadlock, listas/caches crescendo sem limite, O(n²) em entrada grande, estado por processo que deveria ser compartilhado ou sincronizado.
4. **Teste faltando:** lógica arriscada nova (branch crítico, parser, binário, segurança, escrita de dados, correção de bug) sem teste que falhe se quebrar. Um bom teste dirigido, não cobertura artificial.
5. **Desempenho:** regressões reais são problemas (`Should`/`Must`); ganhos menores em hot loops (render, recomp, áudio, frame loop) são sugestões (`Nice`), exceto onde cada ms conta.
6. **Enxuto (Lean):** código que não deveria existir ou pode encolher:
   - `delete`: código morto, opções não usadas, features especulativas.
   - `reuse`: helper já existe no repositório (citar o caminho).
   - `stdlib`: biblioteca padrão ou plataforma já resolve; dependência nova para poucas linhas.
   - `yagni`: abstração com 1 implementação, wrapper só repassando chamada, config que ninguém usa.
   - `merge`: quase-cópias que precisam mudar juntas.
   - `split`: função misturando responsabilidades sem relação, difícil de ler/testar (dividir por trabalho, nunca por número de linhas).

## 3. Conferir antes de relatar

- **Sem caso concreto, sem achado:** todo item precisa mostrar entrada/cenário → resultado errado concreto.
- Releia as linhas reais e confirme: o caller existe, o valor pode mesmo ser vazio/nulo, o código está mesmo sem uso (buscando testes, configs e referências dinâmicas).
- Comentário `shortcut:` ou `ponytail:` NÃO dispensa atalhos de baixo rigor/qualidade (ex.: MVP ingênuo, blend linear com ghosting, polling lento) — só dispensa um ponto se houver restrição comprovada de hardware, API ou ambiente externo que torne a alternativa superior inviável e o limite declarado ainda não estiver ultrapassado.
- Proponha a **menor correção que resolve**; prefira apagar código em vez de adicionar camadas.
- Sem preferência estética subjetiva, sem "considere", sem preocupações vagas.

## 4. Formato de saída (para `/analise`)

Sem preâmbulo nem elogios. Se zero pontos nas três partes: responder `APROVADO — 0 pontos` (ou `APPROVED — 0 findings` em inglês) + 1 linha com o que foi conferido.

Caso contrário, entregue em 4 blocos (3 partes + Não julgado):

### Parte 1 — Fez o que ela pediu
- Classificar cada desvio como `falta`, `parcial`, `a mais` ou `errado`, com âncora `arquivo::função` (ou `arquivo:linha`) e evidência concreta.
- Se o diff tocou UI/HTML/CSS/layout, conferir se há evidência de verificação visual por subagente (senão apontar em `falta` ou `Não julgado`).
- Se aderiu 100%: `OK — atendeu integralmente ao pedido.`

### Parte 2 — Qualidade (Ponytail)
Agrupar por severidade (`Must`, `Should`, `Nice`), numerando continuamente (`1`, `2`, `3`...), omitindo grupos vazios:
- **Must:** bug, segurança, perda de dados, quebra sob carga esperada ou contrato quebrado.
- **Should:** código arriscado sem teste, lentidão real, duplicação, função misturando papéis, bloat claro.
- **Nice:** pequenas otimizações ou simplificações seguras dentro do escopo.

Formato por achado:
```text
N. [Must|Should|Nice] Título curto (`arquivo::função` ou `arquivo:L10-L20`) [tag lean se aplicável]
   - Problema: cenário/entrada concreta → falha real.
   - Correção: menor mudança necessária.
   - Impacto: o que quebra se ignorar.
```

### Parte 3 — Barra de Qualidade e Otimização (Anti-MVP)
- Verificar explicitamente: a mudança pegou algum atalho ingênuo onde existe algoritmo/arquitetura/UX claramente superior e viável? Há gargalos óbvios em hot-path, alocações desnecessárias ou regressões de qualidade visual/sonora? Os piores casos (entradas extremas, movimento rápido, bordas) foram verificados? Pergunta-guia: *"A usuária teria que pedir para refazer isso?"*

### Não julgado
- 1 linha por item deixado de fora + motivo objetivo (ex.: falta de contexto runtime, arquivo binário, build não executado).

---
*Metodologia adaptada de [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) (MIT License, Copyright (c) 2026 DietrichGebert).*
