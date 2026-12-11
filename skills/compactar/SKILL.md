---
name: compactar
description: Prepara uma âncora enxuta com o que realmente importa na conversa (pedidos literais, decisões, caminhos, branches/commits, estado de testes e próximo passo) antes de a usuária rodar /compact, evitando perda de contexto na compactação. Usar quando a usuária pedir /compactar ou preparar para compactar.
---

# Compactar (Âncora Pré-`/compact`)

O Antigravity não permite que o agente dispare `/compact` sozinho, mas o compactador preserva muito melhor o que estiver consolidado e explícito na última mensagem antes do `/compact`.

## Procedimento (1 turno, sem rodar comandos desnecessários)

1. Não releia arquivos nem rode comandos, salvo um único `git status --short` + `git branch --show-current` + `git log -1 --oneline` se o repositório tiver estado incerto.
2. Escreva uma resposta curta e estruturada com exatamente estas seções (omitindo o que não existir):
   - **Objetivo atual (literal):** pedido exato da usuária ainda aberto.
   - **Decisões tomadas:** escolhas confirmadas pela usuária ou restrições descobertas.
   - **Estado do código:** repo, branch, último commit, arquivos alterados e resultado do último build/teste.
   - **Descartar na compactação:** saídas brutas de log/build, tentativas descartadas e itens já resolvidos.
   - **Próximo passo imediato:** ação exata ao retomar.
3. Termine com uma única linha pronta para a usuária copiar/executar:
   `Pronto — pode rodar /compact mantendo integralmente o bloco acima.`
