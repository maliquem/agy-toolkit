# Launcher, manuais, pacote e publicação

## 1. O que pode ir no pacote
| Vai | Não vai |
|---|---|
| programa do projeto, sem código do jogo | imagem do disco, ROM, arquivos extraídos |
| ferramenta que gera e compila no PC de quem joga | executável, módulo (`.IRX`, `.REL`) ou overlay do jogo |
| OpenBIOS com a licença dela | BIOS do console |
| shaders, ícones e fontes próprios ou livres | captura de overlay, `generated/`, cache compilado do jogo |
| manuais, licenças, créditos | textura, som, vídeo ou texto do jogo, ampliado ou não |
| | saves, configuração, caminhos ou nome de usuário de quem fez |

O C gerado é tradução do código do jogo. Alguns frameworks oferecem pacote com o jogo já compilado; o padrão aqui é **não**: quem joga aponta o próprio disco e o programa compila na máquina dela. Mudar isso é decisão da pessoa, avisada do risco.

`python -I SKILL/scripts/confere_pacote.py PACOTE --disco "IMAGEM"` procura extensões proibidas, trechos do disco dentro dos arquivos, funções recompiladas pelo nome, caminhos pessoais e licença faltando. Aceita pasta e `.zip`; jogo com vários discos: um `--disco` para cada.
**O que ele não vê:** código recompilado sem os nomes de função e dado convertido (PNG, OGG). A garantia disso é saber como o pacote foi feito, não a busca. Passar nele é obrigatório e não substitui ler a lista de arquivos.

## 2. Launcher
- Primeira vez: escolher o disco → conferir serial e soma → preparar em segundo plano, com barra, em prioridade baixa → jogar. Interrompido, retoma.
- Disco errado, região errada, imagem cortada ou espaço faltando: dizer qual e o que fazer. Nunca abrir assim mesmo.
- Conferir antes o espaço livre e o compilador. Ferramenta que precisa baixar: origem e tamanho à vista.
- **Update** troca só arquivos do projeto e confere a soma antes. Nunca toca em saves, estados nem configuração. Falhou: volta ao que havia.
- Desinstalar pergunta antes de levar saves.
- Jogar, Opções, Manual e Update. Português e inglês. Usável com controle.
- Fotografar em cada estado: vazio, preparando, pronto, erro, texto longo, janela pequena, 200%.

## 3. Manuais
- Dois formatos, cada um em inglês e português: **com imagens** no launcher e **sem imagens** na página do projeto.
- Mudou algo que o jogador vê: os quatro mudam no mesmo commit.
- Conteúdo: o que precisa ter, instalar, controles, cada opção com o padrão, onde ficam os saves, problemas comuns, créditos, licenças. Conferir item a item contra o programa.

## 4. Nome, licença e crédito
- Nome e ícone próprios. O nome do jogo só aparece para dizer qual disco é preciso. Aviso de que não há ligação com a dona.
- Licença de cada peça, com o texto completo, em `THIRD_PARTY.txt`: framework, runtime, SDL, fontes, shaders, compilador incluído.
- PolyForm Noncommercial: não vender; ver o que o framework permite sobre doação. GPL-3.0 no runtime: publicar o código-fonte correspondente. MIT, BSD e Apache: manter aviso.
- Trecho de emulador ou de decompilação sem licença: fora.

## 5. Antes de publicar
1. Máquina ou pasta limpa: baixar, apontar o disco, jogar. Sem Python, compilador ou variável do desenvolvedor já no PC.
2. Pasta com espaço e acento, sem administrador, sem internet depois da instalação.
3. Atualizar por cima da versão anterior com saves de verdade copiados.
4. Histórico do git sem disco, BIOS, `generated/` ou texto do jogo: apagar no último commit não tira do histórico.
5. Repositório público, release e tag: só com pedido claro da pessoa, dizendo o que ficará público.
