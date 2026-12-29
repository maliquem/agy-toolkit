"""Gera ampliar.ipynb a partir de scripts/ampliar.py. Rodar de novo depois de mexer nele."""
import json
from pathlib import Path

INTRO = """# Ampliar imagens de jogo / Upscale game images

1. No Google Drive, criar a pasta `modernizacao` com as pastas `texturas` (cenário, interface, modelos: 2x) e `arte` (retratos, telas pintadas: 4x) dentro. Opcional: `macio`, 2x suave para o que ficou duro ou pontilhado. Pôr nelas os `.zip` feitos por `arte.py pacote`.
2. Ambiente de execução > Alterar o tipo > GPU (L4 ou A100; a T4 serve, mas demora bem mais).
3. Ambiente de execução > Executar tudo, e autorizar o Drive.

Caiu a sessão? Executar tudo de novo: continua de onde parou. Resultado em `modernizacao/saida`.

*In Drive, create `modernizacao/texturas` (2x) and `modernizacao/arte` (4x), optionally `modernizacao/macio` (softer 2x), put the zips there, choose a GPU runtime and run all. If the session drops, run all again.*

Modelos: IllustrationJaNai V3, by the-database (CC BY-NC 4.0: não comercial, com crédito) e, só em `macio`, Real-ESRGAN (BSD-3)."""
FIM = '''#@title 3. Rodar / Run
from google.colab import drive, runtime
drive.mount("/content/drive")
DESLIGAR_NO_FIM = True  #@param {type:"boolean"}
roda("/content/drive/MyDrive/modernizacao")
drive.flush_and_unmount()
if DESLIGAR_NO_FIM:
    runtime.unassign()'''
aqui = Path(__file__).resolve().parent
cel = lambda tipo, s: {"cell_type": tipo, "metadata": {}, "source": s.splitlines(True)} | ({"outputs": [], "execution_count": None} if tipo == "code" else {})
cels = [cel("markdown", INTRO), cel("code", "#@title 1. Preparar / Setup\n%pip install -q spandrel\nimport google.colab"), cel("code", "#@title 2. Funções / Functions\n" + (aqui.parent.parent / "scripts/ampliar.py").read_text("utf-8")), cel("code", FIM)]
(aqui / "ampliar.ipynb").write_text(json.dumps({"nbformat": 4, "nbformat_minor": 0, "metadata": {"accelerator": "GPU", "colab": {"gpuType": "L4"}, "kernelspec": {"name": "python3", "display_name": "Python 3"}}, "cells": cels}, ensure_ascii=False, indent=1), "utf-8")
