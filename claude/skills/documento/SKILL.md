---
name: documento
description: Regras para escrever ou reescrever qualquer documento que um modelo vai ler - plano, estudo, ficha, mapa de funções, guia técnico, relatório, registro, AVISOS, notas no repositório. Texto para modelo, não para pessoa - sucinto, objetivo, um fato por linha, com o próximo passo no topo. Usar sempre antes de criar ou mudar um desses arquivos, ou quando a usuária pedir /documento. Não vale para manual do jogador, guia do usuário, README público, página de loja e textos da interface.
---

# Documento (Escrita para Modelos)

Quem lê é o modelo, não a usuária. O melhor documento é o que o modelo lê inteiro, entende de primeira e não esquece.
Quando receber um arquivo para revisar: reescrever por estas regras sem perder nenhum fato (seção 4).

## 1. Forma

- **Topo, até 5 linhas:** para que serve, estado atual, **próximo passo** e onde ele está detalhado.
- Um fato por linha. Listas e tabelas, não parágrafos. Frases curtas, sem introdução nem conclusão.
- Nomes exatos: caminho, função, variável, comando, commit. Número sempre com unidade e onde foi medido.
- Separar o que é **decidido**, **medido**, **hipótese** e **falta**. Decisão da usuária leva data (`decisão dela, YYYY-MM-DD`).
- Seções numeradas e estáveis (outros arquivos citam `9.9`, `regra 1.5`). Não renumerar sem atualizar quem cita.
- Mesmo idioma do projeto. Sem negrito em excesso, sem emoji, sem texto para convencer.

## 2. Conteúdo

- Cada fato em um lugar só. Nos outros, um ponteiro (`docs/estudos/12-custo-gpu.md`, `arquivo.cpp::função`).
- Nada que o código, o git ou as regras globais já dizem. Regra geral fica nas regras globais ou na skill, não se repete aqui.
- Etapa pronta encolhe para o resultado: o que entrou, números finais, commit, e o que ficou para depois. A história das tentativas sai.
- Tentativa descartada fica numa linha, com o motivo, numa lista "descartado", para ninguém tentar de novo.
- Evidência longa (tabelas de medição, logs, perfis) vai para um estudo à parte. O plano só aponta.

## 3. Tamanho

- Plano ou ficha ativa: a parte que se segue cabe em até ~150 linhas. O resto (etapas prontas, referência) fica abaixo, curto, ou em arquivo próprio.
- Ficha de desempenho: as regras da skill `desempenho` (até 40 linhas e 7 passos).
- Mapa de funções: uma linha por função, no formato `nome | arquivo:linha | o que faz | quem chama`.
- Passou de ~400 linhas: dividir por assunto, com um índice de uma linha por arquivo.

## 4. Reescrever um documento que já existe

- Antes: listar as seções e contar as linhas. Depois de reescrever, conferir que todo número, caminho, nome, decisão, estado e pendência do original continua lá. Para documento longo: um subagente (`haiku`) compara original e novo e lista o que sumiu.
- Não mudar sentido, não inventar, não "atualizar" fatos sem medir.
- Commitar sozinho, com a mensagem `docs: <arquivo> sucinto (N → M linhas)`.

## 5. Ao seguir um plano

- Terminou uma parte: atualizar o estado no plano (uma linha), voltar ao plano e ler o próximo passo antes de começar outro.
- Depois de compactar, retomar pelo topo do plano, não pela memória da conversa.

## 6. Índice global e revisão semanal

- Índice de todos os documentos de modelo, por projeto: `~/.claude/docs-indice/INDICE.md` (lista de cada projeto em `indice/<projeto>.md`). Gerado por `python -I ~/.claude/scripts/indice-docs.py gerar`; não editar à mão. Sem esse script (não vem com o toolkit), pular o índice.
- Documento novo entra sozinho no próximo `gerar` (lê o git de cada repositório em `K:\src` e a comum/main). Para ele aparecer já, rodar o `gerar` depois do commit.
- Documento para gente ou de terceiros que o índice pegou por engano: pôr o padrão em `~/.claude/docs-indice/excluir.json` (`{"<repo>": ["regex"]}`).
