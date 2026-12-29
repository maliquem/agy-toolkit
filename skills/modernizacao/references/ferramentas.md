# Ferramentas

Baixar ou instalar pede permissão, com nome, origem e tamanho. Licenças conferidas em 2026-12-23; "ver o arquivo" = o GitHub não identifica sozinho.

## 1. Compilador de 32 bits (para a base)

`i686-w64-mingw32-g++`, `cmake`, `ninja` no PATH, ou `MOD_CXX=caminho/do/g++`.

- llvm-mingw: `https://github.com/mstorsjo/llvm-mingw/releases`, pacote `ucrt-x86_64` (já traz o alvo i686). Descompactar e pôr `bin` no PATH.
- ou MSYS2, com o pacote de compilador `mingw-w64-i686` e o prefixo `mingw32`.
- Git para Windows: traz o Git Bash, que roda os `.sh`.
- Python 3.10+ com `pip install pillow numpy`. `reconhece`, `painel`, `ritmo`, `delta` e `monta` dispensam os dois.
- `python scripts/testa_tudo.py` confere programas e shaders; com `--base`, compila a base numa pasta temporária. Fora dele: `jogar.py`, `mudo.py` (precisam de um jogo aberto) e o notebook (precisa de placa).

## 2. Programas desta skill

| Programa | Faz |
|---|---|
| `scripts/reconhece.py` | raio-x da pasta do jogo |
| `scripts/painel.py` | exigências, estado e provas |
| `scripts/jogar.py`, `mudo.py` | jogar escondido, sem som, com fotos |
| `scripts/compara.py` | diferença ponto a ponto, folha de fotos |
| `scripts/fontes.py` | folha de fontes na caixa real |
| `scripts/arte.py` | prova da leitura, pacote, volta e conferência de arte |
| `scripts/ampliar.py`, `assets/colab/ampliar.ipynb` | 2x e 4x por modelo |
| `scripts/ritmo.py` | tempos de quadro, A contra B |
| `assets/instalador/monta.py` | instalador por diferenças |
| `scripts/testa_tudo.py` | prova todos acima |

O uso de cada um está nas primeiras linhas do arquivo.

## 3. De terceiros

| Para | Ferramenta | Licença |
|---|---|---|
| ver código de máquina | Ghidra | Apache-2.0 |
| depurar | x64dbg | ver o arquivo |
| ver ganchos na memória | pe-sieve | BSD-2 |
| DirectDraw pronto | cnc-ddraw | MIT |
| Direct3D 1–8, Glide | dgVoodoo2 | freeware; ler os termos antes de incluir |
| Direct3D 8–11 em Vulkan | DXVK | Zlib |
| carregar DLL | Ultimate ASI Loader | MIT |
| ganchos | safetyhook; MinHook | BSL-1.0; ver o arquivo |
| tempos de quadro | PresentMon | MIT |
| efeitos por cima, para comparar | ReShade | BSD-3 |
| ampliar e nitidez | FSR 1, CAS | MIT |
| texturas DDS | DirectXTex | MIT |
| rodar modelo de imagem | spandrel | MIT |
| DOS | DOSBox Staging | ver o arquivo |
| aventuras antigas | ScummVM | GPL-3.0 |
| referência de tela larga | WidescreenFixesPack | GPL-3.0: ler, não copiar para código de outra licença |

Antes de escrever do zero: procurar se já há correção para o jogo (PCGamingWiki, GitHub, fóruns). Aproveitar o conhecimento, conferir a licença, dar o crédito, e não misturar dois mods no mesmo ponto.
