# modernizacao

**PT.** Skill para Claude Code e Antigravity que moderniza jogos antigos de PC a partir da pasta do jogo: resolução alta, tela larga, controle, menu próprio, filtros, movimento suave, arte ampliada, fonte nova, testes e instalador. Com `tradução`, usa o [GameTrans](https://github.com/maliquem/gametrans).

**EN.** A skill for Claude Code and Antigravity that modernizes old PC games from the game folder: high resolution, widescreen, gamepad, in-game menu, filters, smooth motion, upscaled art, new font, tests and an installer that can be undone. With `tradução` (translation), it uses [GameTrans](https://github.com/maliquem/gametrans). The guides are in Portuguese; the agent answers in your language.

## Instalar / Install

Copiar esta pasta para / Copy this folder to:

- Claude Code: `%USERPROFILE%\.claude\skills\modernizacao`
- Antigravity: `%USERPROFILE%\.gemini\config\skills\modernizacao`

## Usar / Use

```
/modernizacao "C:\Games\My Game"
/modernizacao "C:\Games\My Game" tradução
```

## Precisa de / Needs

Windows 10 ou 11, Python 3.10+ (`pip install pillow numpy`). Para compilar a base / to build the base: Git Bash, um compilador de 32 bits, cmake, ninja (`references/ferramentas.md`). Conferir os programas / check the scripts: `python scripts/testa_tudo.py`.

Você precisa ter o jogo. Nada dele vai no pacote. / You need your own copy of the game. Nothing from it is included.

## Licenças de terceiros / Third-party

FSR 1 (AMD, MIT; aviso em `assets/kit-ddraw/common/LICENSE-FSR1.txt`). CRT: Timothy Lottes, domínio público / public domain. Os modelos de imagem são baixados na hora, com a licença de cada um: IllustrationJaNai V3, by the-database (CC BY-NC 4.0) e Real-ESRGAN (BSD-3).
