# Tradução dentro do recomp

Só quando a pessoa pede. O texto em si é trabalho da skill `traducao` (GameTranslation); aqui fica a ligação com o programa. Sem ela instalada, dizer, e seguir o mesmo roteiro à mão: extrair tudo, glossário, amostra aprovada, massa, conferência.

## 1. Caminho
- No recomp o texto é trocado **na memória ou no desenho**, sem refazer a imagem do disco. Refazer a ISO é a rota da skill `inserir-iso`, para emulador e aparelho; os dois podem usar a mesma tradução.
- Chave por endereço de origem ou por soma do texto original, nunca pela ordem de aparição. Texto igual em lugares diferentes pode pedir traduções diferentes.
- Idioma troca com o jogo aberto; o original continua disponível.

## 2. Ordem
1. Achar todos os textos: roteiro, menus, itens, erros, nomes, imagens, vídeos, executável e overlays. Contar por tipo.
2. Achar como o jogo desenha letra: largura fixa ou variável, tamanho da caixa, códigos de controle, limite por linha.
3. Fonte: três opções **no jogo**, com acentos, em fala, menu e batalha. A pessoa escolhe. Conferir a licença.
4. Largura real medida em pontos, com a fonte escolhida; quebra refeita. Nada passa da caixa, e texto que não cabe é encurtado por quem traduz, não cortado.
5. Amostra aprovada (uma cena inteira) antes da massa.
6. Imagens com texto: refazer o fundo e escrever com fonte; aprovação em folha lado a lado.
7. Vídeos: legenda sincronizada, com opção de desligar.
8. Prova: contagem de pendentes = 0, contagem de estouros = 0, foto dos piores casos, `av_check_l10n`.

## 3. Cuidados
- Ordem dos botões, nome digitado pelo jogador e busca por primeira letra dependem do alfabeto.
- Save feito no original precisa abrir com a tradução e o contrário.
- Texto do jogo, original ou traduzido, é do dono do jogo: repositório com ele fica privado, e o pacote público não o leva sem a pessoa decidir com esse aviso.
- Tradução de fãs já existente: pedir permissão e dar crédito.
