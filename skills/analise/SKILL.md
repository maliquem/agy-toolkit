---
name: analise
description: Revisão do trabalho antes de entregar um branch ou fazer merge — um subagente de contexto limpo (Model pro/inherit) roda o ponytail-review sobre o diff com as regras da usuária (guias de linguagem, só leitura, duas partes, itens não julgados), e a sessão atual confere e corrige tudo que se confirma. Usar ao terminar uma implementação/commit antes do merge, ou quando a usuária pedir /analise.
---

# Analise (Revisão de Contexto Limpo)

Opcionalmente aceita o commit base como argumento; vazio = onde o branch atual saiu de `master`/`main`.

## 1. Preparar

- Tudo commitado antes (`git status --porcelain` sem arquivos rastreados alterados); se não, commitar primeiro.
- Base: o commit base informado, ou `git merge-base HEAD master` (ou `main`). Diff vazio: avisar em uma linha e parar.
- Pedido original da usuária: as palavras dela, ou o texto que abriu a tarefa, copiados sem resumir.
- Linguagens no diff (`git diff --name-only <base>..HEAD`): `.rs` → `rust.md`; `.c` ou `.h` → `c.md`; `.cpp`, `.hpp` ou `.cc` → `cpp.md`.

## 2. Revisor (subagente de contexto limpo)

Chame `invoke_subagent` com `TypeName: "research"` (ou `"self"`), `Model: "pro"` (ou `"inherit"`), `Role: "Clean Code Reviewer"`. O brief leva só isto, nunca o resumo nem as justificativas de quem implementou:

```text
Repositório <raiz>, branch <branch>, diff <base>..<HEAD>.
Pedido original dela: <texto>
1. Se o diff tem Rust, C ou C++: leia antes ~/.claude/pacotes/guias-revisao/AVISOS.md e <guias da linguagem>.
2. Rode a skill ponytail-review sobre esse diff.
Regras: só leitura (não altere arquivos nem o git, não rode build). Não abra subagentes nem chame analise novamente. Comentário `shortcut:` ou `ponytail:` só dispensa um ponto se o limite declarado for real e não estiver ultrapassado.
Relatório em duas partes: "fez o que ela pediu" (falta, parcial, a mais, errado) e "qualidade" (o ponytail-review).
No fim, "não julgado": o que deixou de lado, uma linha cada, com o motivo. Devolva o relatório inteiro.
```

## 3. Corrigir (esta sessão)

- Conferir cada ponto no código. Corrigir **TODOS** os que se confirmam, não só os mais importantes e sem perguntar qual.
- "Falta" e "parcial" da parte "fez o que ela pediu" se implementam agora, nunca viram "não corrigido" nem "fica para depois". Só fica de fora o que ela já aprovou cortar, ou o que está travado de verdade e já foi avisado.
- Decidir um a um os itens "não julgado": corrigir, ou dizer por que fica.
- Build e testes pela fila (`fila-build.ps1`); commitar.
- Uma rodada só: não rodar `analise` de novo até sair limpo. Só repetir se a correção mudou o desenho da solução.

## 4. Relatório

No relatório da sessão, uma linha por ponto: corrigido (commit), falso (por quê) ou não corrigido (por quê), e o que foi decidido nos itens não julgados.
