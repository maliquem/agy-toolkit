# Recursos: o que acrescentar e como não estragar

Com a skill `modernizacao` instalada, os guias dela sobre filtros, HDR, movimento suave, controles, menu, arte e fonte valem também aqui: ler o do assunto. Aqui fica o que muda por ser recomp.

## 1. Regra de todo recurso
1. Ver se o framework já tem. Quase sempre tem.
2. Pôr no lugar certo: útil a outro jogo → framework, desligado de fábrica; endereço deste jogo → módulo do jogo, com conferência dos bytes originais.
3. Opção no menu, guardada, com perfis Original, Recomendado e Máximo.
4. Funcionar em todos os renderizadores que o jogador pode escolher, ou sumir do menu no que não tem.
5. Provar: dourada igual com ele desligado; foto ligado e desligado; custo em ms em 1440p e 4K.
6. Vale para o jogo inteiro por regra, nunca por lista de cenas ou personagens.

## 2. Imagem
- **Resolução interna:** 1x a 8x, separada do tamanho da janela. Ampliar para a tela em passo inteiro ou com filtro escolhido. Conferir fonte e molduras: meio ponto vira risco.
- **Tela larga de verdade:** abrir o campo de visão, não esticar. Mexer junto na projeção **e** nos testes de descarte do jogo, senão objetos somem na borda. Lista de endereços com a instrução original conferida. 21:9 e 32:9 são testes próprios.
- **Interface:** separada do 3D pela lista de desenho, presa a cantos ou ao centro 4:3, com a mesma fração da tela em 1080p, 1440p e 4K. Fundo 2D do tamanho exato da tela original: laterais lisas, imagem desfocada ou arte ampliada, à escolha.
- **Precisão de geometria (PS1):** corrige tremor e textura torta. Desligar em cena que quebra não é conserto; achar o vértice que perde o valor preciso.
- **Filtros por camada:** cenário, interface e vídeo separados: sem filtro, nítido bilinear, bilinear e um de preservação de borda. **Sprite nunca é filtrado nem ampliado.** CRT com máscara e linhas em pontos da tela real, medidos em 1080p e 4K.
- **Cor e HDR:** neutro não muda nada. HDR desligado de fábrica. Emissão e luz antes da interface; branco da interface com brilho próprio.
- **Efeitos 3D** (sombra suave, oclusão, luz indireta, brilho): usam profundidade do jogo, entram antes da interface, têm níveis e custo medido. Halo em volta de personagem é falha.

## 3. Movimento suave
- Jogo de 20 ou 30 quadros por segundo: a lógica fica como está; as imagens do meio são desenhadas de novo com posição interpolada. Mudar a lógica para 60 muda física e tempo.
- Não interpolar em corte de câmera, teleporte, troca de mapa, fala que aparece e placar. A regra vem do jogo, não de limite de distância chutado.
- Provar em 1/4, 1/2 e 3/4 do intervalo: câmera, batalha, corte, teleporte e fala. Se não der sem fantasma, mostrar isso à pessoa e deixar fora, com o motivo.

## 4. Controle, menu e conforto
- Controle lido no quadro em que chega, com entrada bruta própria. Xbox, DualShock 4, DualSense; ligar e desligar no meio; ícones da família em uso.
- Remapear dentro do jogo, com conflito, cancelar e voltar ao padrão. Teclado e mouse em todo o jogo.
- Menu das opções **com a cara do jogo**: moldura, fonte, cursor e som lidos do disco da pessoa. Home abre; F1 também, onde o jogo não usa. Pausa o jogo ao abrir.
- Saves de estado com foto, data e lugar; salvar ao sair; rodízio automático. Separados dos saves do jogo, e com aviso quando a versão mudou.
- Acelerar segurando um botão, com som tratado; volumes por canal; silêncio fora do foco; legendas; modo foto; histórico de falas.

## 5. Texturas e arte HD
1. Despejar com a chave do **motor** (soma dos texels e da paleta), jogando todas as áreas. Paleta animada gera mil cópias da mesma figura: agrupar.
2. **Provar a leitura antes de ampliar** (três jogos de uma série foram ampliados com o mapa lido errado, e tudo se refez):
   - a conta do tamanho fecha em 100% dos arquivos, e a rotina do jogo confirma começo dos blocos, bloco ou bloco + 1, transparência e paleta;
   - mapa montado inteiro, com todas as camadas (copas e telhados também), ao lado de foto do jogo;
   - remontar do PNG dá 0 pontos de diferença; todo bloco mostrado tem imagem, contado por programa;
   - com a skill `modernizacao` instalada: `python scripts/arte.py leitura PASTA LxA` e os erros conhecidos em `references/extracao.md`.
   - Consertou a leitura: refazer tudo que saiu da antiga, inclusive o que já está na fila do gerador.
3. Separar por tipo: arte pintada (retrato, ilustração, título), cenário, interface, letra, sprite. Sprite fica fora.
4. Amostra por tipo **dentro do jogo**, lado a lado. Aprovação com data antes da massa.
5. Arte pintada em 4x e cenário em 2x, pelo modelo de ilustração (JaNai), lisos. Cenário sempre no mapa montado, nunca bloco solto. Letra nunca é ampliada junto da arte: refazer com fonte.
6. Conferir transparência, borda entre peças, repetição lado a lado, cor média e tamanho, na arte final e contra o original de hoje.
7. Carregar em segundo plano, com teto de memória. Contagem: pedidas, achadas, não achadas por área; falta nunca passa calada.
8. O pacote de textura deriva da arte do jogo. **Não vai no pacote público**; fica com a pessoa ou se gera no PC de quem joga.
