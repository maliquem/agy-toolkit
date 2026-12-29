# Entrar no jogo sem estragá-lo

Ler na fase 3, ao escrever a DLL. Vale para qualquer rota.

## 1. Regras que evitam os defeitos mais caros

1. **Conferir todos os bytes esperados antes de escrever o primeiro.** Se um não bate, não mexer em nada. Mudar metade é pior que não mudar: um jogo travava em 500 falas porque só o primeiro de dois ganchos entrou.
2. **Ganchos não podem disputar endereço.** Manter a lista `endereço, tamanho, dono` e um teste que acusa repetição. Dois recursos no mesmo ponto já desligaram uma arte HD inteira, sem erro nenhum.
3. **Falha nunca é calada.** Registro em arquivo com módulo, endereço e bytes achados, e uma linha na tela dizendo o que fazer. Espera por trava que vence também é falha.
4. **Conferir o retorno do `VirtualProtect`.** Antivírus recusa; sem a conferência, a próxima escrita derruba o jogo.
5. **`FlushInstructionCache` depois de escrever.**
6. **Versão:** data, tamanho, ponto de entrada e trechos de código. Sete bytes de amostra deixaram passar um executável parecido, que recebeu parte das mudanças.
7. **Recurso desligado sai do caminho.** Não rodar com valor neutro: pular.

## 2. Qual gancho usar

- **Troca de importação (IAT)** para função do Windows chamada pelo jogo. Simples e reversível. Refazer em DLL carregada depois.
- **Tabela virtual** para objetos COM (DirectDraw, Direct3D, DirectSound) e classes C++ do jogo.
- **Endereço fixo + bytes conferidos** para função interna. `patch_bytes`, `patch_jump` e `patch_call` da base conferem antes e devolvem falso se nada mudou: olhar o retorno e registrar.
- **Endereço na DLL do motor:** a base conta endereços a partir do `.exe`. Para uma DLL, definir `g_code` e `g_codeBase` (o ImageBase do arquivo dela) no começo de `install`, e só depois de ela estar carregada.
- **Assinatura com máscara** quando há mais de uma versão. Exigir exatamente uma ocorrência.
- **Biblioteca (MinHook, safetyhook)** só quando é preciso chamar a função original com o começo trocado.

## 3. DLL no lugar de uma do sistema

- O Windows procura primeiro na pasta do jogo. O arquivo `.def` exporta os mesmos nomes; o que não é nosso repassa à do sistema, carregada pelo caminho completo da pasta do Windows (senão carrega a si mesma).
- `KnownDLLs` ignora a pasta do jogo: `user32`, `gdi32`, `kernel32` não servem. `ddraw`, `d3d8`, `d3d9`, `dinput8`, `dsound`, `winmm`, `version`, `opengl32`, `dxgi` costumam servir. Provar abrindo.
- No `DllMain` só o mínimo: nada de criar janela, esperar thread, carregar ou soltar DLL. O resto na primeira chamada do jogo. `FreeLibrary` na saída é risco de travamento; deixar o processo acabar.
- SDL: exportar todos os símbolos da versão que o jogo usa. A original não vai no pacote: o instalador a copia da pasta da própria pessoa.
- Overlay da Steam e outros mods podem usar o mesmo nome. Dizer no manual.

## 4. O que jogos antigos esperam do Windows

- `GetDeviceCaps` com 8 bits de cor: responder 8, senão o jogo trava ao pedir paleta.
- Perda de foco escurece ou trava alguns jogos (`WM_NCACTIVATE`, `WM_ACTIVATEAPP`): segurar a mensagem.
- Jogo que move o ponteiro sozinho só enxerga o botão depois de receber `WM_MOUSEMOVE`: avisar o jogo depois do `SetCursorPos`.
- Registro e pasta de instalação: responder pela DLL, sem escrever no Windows da pessoa.
- Pasta com letra fora do idioma do Windows vira `????` nas funções "A": devolver caminho curto 8.3 ou relativo (`.\`).
- Pasta sem permissão de escrita: trocar por `%LOCALAPPDATA%` o que for do mod; arquivo de depuração do jogo que não pode ser criado vai para `NUL`.
- Arquivo aberto sem compartilhamento dá erro 32 quando o antivírus lê: tentar por 2 segundos antes de desistir.
- Cor de texto `-1` era branco e hoje sai preto.
- Decodificador de vídeo de 2001 não está registrado: Media Foundation ou DirectShow do sistema.
- Mais de um núcleo revela corrida antiga entre threads. Fixar em um núcleo é paliativo; achar a corrida é o conserto.

## 5. Threads e memória

- Não encerrar à força thread que pode segurar trava do jogo: a próxima carga espera para sempre. Pedir para sair, esperar 1 s, soltar a trava.
- Quem lê lista do jogo em outra thread precisa da mesma trava que o jogo usa. Um ponteiro de mouse lendo a lista de textos caiu 3 em 3 sem trava, 0 em 3 com ela.
- Memória nova pedida por jogo antigo muitas vezes "vinha zerada" por sorte. Entregar zerada onde ele lê antes de escrever.
- Processo de 32 bits: 2 GB, ou 4 GB com a marca de endereço grande. O que derruba é a falta de bloco contínuo, não o total: medir o maior bloco livre.
- Foto, leitura de tela e desenho na thread que desenha. Fora dela, queda sem registro.
- Leitura de arquivo pesado em outra thread, trabalhando numa cópia da lista, nunca na memória do jogo; ao sair do mapa, só marcar e parar no próximo trecho.

## 6. Queda

- Filtro de exceção que grava módulo, endereço e pilha antes de tentar o minidump. O dump sai de outro processo: de dentro às vezes trava.
- Queda que muda de lugar é memória estragada antes. Guarda de heap (cada bloco em página própria) aponta a escrita errada na hora; já achou erro do próprio jogo.
- Antes de caçar, repetir sem o mod e sem o atalho de teste. Mapa inexistente pedido pelo roteiro de teste já pareceu defeito do jogo várias vezes.
