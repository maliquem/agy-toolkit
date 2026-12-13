# Guia de Revisão — Python

Ler junto a `AVISOS.md` quando o diff/área incluir `.py`.

## Armadilhas clássicas da linguagem
- Argumentos padrão mutáveis (`def f(x=[])` ou `{}`) compartilham estado entre chamadas: usar `None`.
- `except:` ou `except Exception: pass` engolindo erro real ou `KeyboardInterrupt`/`SystemExit`.
- Fechamento tardio em closures dentro de loop (`lambda: i` captura referência, não valor).
- Comparação com `None`/`True`/`False` via `is` / `is not`, não `==`.

## Windows, arquivos e subprocessos
- Sempre especificar `encoding="utf-8"` (e `newline=""` em CSV) ao abrir arquivos texto — no Windows o padrão pode ser `cp1252`, quebrando acentos, Shift-JIS ou UTF-8.
- Usar `with open(...)` / context managers para arquivos, imagens PIL, conexões SQLite e locks.
- `subprocess.run`/`Popen`: evitar `shell=True` com entrada externa; passar lista de argumentos, definir `timeout`, checar `returncode` (`check=True` ou validação explícita) e encerrar processo filho em erro/timeout.
- Caminhos: usar `pathlib.Path` ou `os.path.join`/`os.path.normcase`, sem montar caminhos concatenando `/` ou `\` à mão.

## Binários, imagens e dados (recomp / OCR / tradução)
- `struct.unpack`/`pack`: endianness explícita (`<` little-endian para PS1/PS2/x86, `>` big-endian); checar tamanho exato do buffer antes do unpack.
- Pillow (`PIL`): atenção ao modo de cor (`RGBA` vs `RGB` vs `P` paletizado/CLUT) — converter para `RGB` destrói canal alfa; verificar pré-multiplicação/transparência e `Image.close()`/`with Image.open(...)`.
- Divisão inteira `//` vs float `/` e arredondamento em cálculo de coordenadas/UV/offsets.
- Validar JSON/TSV/arquivos parciais ou vazios sem corromper o arquivo de origem (gravar em temp + `os.replace`).
