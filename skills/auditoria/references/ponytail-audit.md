# Ponytail Audit — Checklist de Auditoria de Repositório

Audite o repositório (ou área) como o engenheiro sênior que acabou de herdá-lo e será acordado quando quebrar.
Ordem de prioridade: **correto > seguro > aguenta carga real > testado > rápido > enxuto (lean)**.
Relatório em tiro único, somente leitura — nunca altere código.

## 1. Mapear antes de julgar

- Leia README, configuração de build/deploy, lista de dependências, pontos de entrada (`main`, rotas, handlers, CLI, hooks, servidores MCP) e suíte de testes.
- Identifique a carga esperada (uso local, jogo/emulador em tempo real, multi-processo/concorrente) e declare a premissa no topo.
- Rastreie fluxos principais ponta a ponta: entrada externa → validação → estado/persistência → saída, lendo por completo caminhos críticos (I/O, binários, auth, concorrência, persistência, cleanup de processos).
- Em áreas grandes: aprofunde onde um erro custa mais caro, em vez de passar raso arquivo por arquivo. Registre explicitamente o que não foi lido.

## 2. O que procurar

1. **Bug:** resultado errado, crash, caso de borda perdido (vazio, zero, último item, overflow, arredondamento, fuso horário, caminhos Windows), callers que discordam do retorno real, mesma regra implementada diferente em dois lugares.
2. **Risco (segurança e perda de dados):** injeção (shell/SQL/HTML/path traversal), aleatoriedade fraca, segredos no código, entrada sem validação, erros engolidos, escritas não atômicas ou sem ordem/transação, processos/handles órfãos.
3. **Escala e concorrência:** races check-then-write, trabalho duplicado entre processos, memória/listas que só crescem, N+1, O(n²) em entrada grande, estado por processo que deveria ser compartilhado ou protegido.
4. **Teste faltando:** lógica arriscada (branch crítico, parser, binário, segurança, escrita de dados) sem teste que falhe se quebrar.
5. **Desempenho:** gargalos reais (`Must`/`Should`) e trabalho repetido em hot loops (`Nice`, ou `Should` em render/recomp/áudio).
6. **Enxuto (Lean):**
   - `delete`: código morto, flags/opções/configs sem uso, features especulativas.
   - `reuse`: dois helpers fazendo a mesma coisa (manter um, citar ambos caminhos).
   - `stdlib`: stdlib/plataforma já resolve; dependência inteira para poucas linhas.
   - `yagni`: interface com 1 implementação, factory com 1 produto, wrapper pass-through.
   - `merge`: quase-cópias que mudam juntas.
   - `split`: função/classe misturando trabalhos sem relação (dividir por responsabilidade, não por tamanho).

## 3. Conferir antes de relatar

- **Sem caso concreto, sem achado:** mostre entrada/situação → falha real.
- Antes de declarar código morto, busque na árvore inteira (incluindo testes, fixtures, configs, scripts, hooks e referências dinâmicas por string).
- Comentário `shortcut:` ou `ponytail:` só dispensa um ponto se o limite declarado for real e ainda não estiver ultrapassado.
- Proponha a menor correção possível; prefira deletar código a criar abstrações.
- Sem gosto pessoal, sem "considere", sem preocupações vagas.

## 4. Formato de saída (para `/auditoria`)

Comece com `O que esta área faz:` (2–3 linhas) + carga assumida.
Agrupe por severidade (**Must**, **Should**, **Nice**), mais crítico primeiro, omitindo grupos vazios (máximo 20 achados no relatório; se cortou menores, informe quantos).

Cada achado traz âncora `arquivo::função` (não só linha) e 4 campos curtos:
```text
N. [Must|Should|Nice] Título curto (`arquivo::função`, L10-L25) [tag lean se aplicável]
   - O que é: contexto curto do código.
   - Problema: cenário/entrada concreta → falha real.
   - Correção: menor mudança que resolve.
   - Se ignorar: consequência prática.
```

Termine com:
- `Veredito:` 1 linha (saudável ou o que corrigir primeiro).
- `Lean: -<N> linhas, -<M> dependências possíveis.` (quando houver achados lean).
- `Regressões:` lista das correções `ok` conferidas que sumiram ou voltaram a falhar (com id antigo + caso concreto), ou `0 regressões`.
- `Not checked:` pastas/arquivos não lidos ou pontos não verificados + motivo.

---
*Metodologia adaptada de [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) (MIT License, Copyright (c) 2026 DietrichGebert).*
