---
name: watcher
description: Supervisor objetivo no fim de uma tarefa (metodologia Watcher do Sagent): um subagente só leitura confere o diff real, os requisitos originais e as saídas reais de build/teste, contestando apenas lacunas objetivas (arquivos editados após o último teste, requisito não verificado, limite/edge-case ignorado). Usar em tarefas com critérios claros de aceite ou quando a usuária pedir /watcher.
---

# Watcher (Validação Objetiva Pós-Tarefa)

Inspirado no padrão `--watch` do `rekursiv-ai/sagent`: mantém o worker rápido (idealmente em raciocínio `Medium`) e só aciona uma verificação objetiva quando a implementação chega ao fim, evitando voltas subjetivas.

## 1. Quando usar

- Ao concluir uma tarefa com critérios claros de aceite (testes, build, schema, comportamento verificável), antes de reportar "pronto".
- Complementa `/analise` (revisão de aderência + `ponytail-review` após cada commit e antes de merge); `/watcher` foca em **evidência objetiva de conclusão**.

## 2. Coletar insumos (1 turno em paralelo)

Reunir antes de chamar o subagente:
- Pedido original exato da usuária e critérios de aceite.
- `git status --short` e `git diff --stat` (ou `git diff <base>..HEAD`).
- Caminho dos logs/saídas reais do último build e teste (e o timestamp de quando rodaram vs última edição de arquivo).

## 3. Disparar o Watcher (subagente só leitura)

Chamar `invoke_subagent` com `TypeName: "research"`, `Model: "Gemini Helium (XHigh)"`, `Role: "Objective Task Watcher"`:

```text
Repositório: <raiz>
Pedido original e critérios de aceite:
<texto>

Evidências declaradas (diff + saídas/logs de teste):
<resumo com caminhos de arquivo e horários>

Política do Watcher (só leitura — não editar arquivos nem rodar builds):
1. Verifique os arquivos alterados e as saídas reais de teste/build antes de contestar qualquer item.
2. Conteste SOMENTE lacunas objetivas comprovadas:
   - Arquivo editado DEPOIS do último teste/build que passou.
   - Requisito, saída, limite ou critério de aceite do pedido que não foi verificado na prática.
   - Validação circular/viciada (ex.: teste que não exercita o caminho alterado ou ignora erro).
   - Caso de borda ou regressão evidente nos arquivos tocados.
   - Alteração de UI/layout/texto sem evidência de conferência visual por subagente (alinhamento de UI/textos, sobreposição e corte).
3. NUNCA conteste por preferência estilística subjetiva, renomeação cosmética ou "poderia ser mais limpo".
4. Se todas as verificações objetivas passaram: responda exatamente "APROVADO" em 1 linha.
5. Se houver lacuna: liste 1 linha por lacuna com arquivo/evidência exata.
```

## 4. Ação na sessão atual

- Se o Watcher retornar `APROVADO`: encerrar e reportar à usuária.
- Se apontar lacunas objetivas: corrigir todas, re-executar o check afetado (via `agy-toolkit_lab/build_and_test` se pesado) e encerrar — no máximo 1 rodada extra, salvo regressão real.
