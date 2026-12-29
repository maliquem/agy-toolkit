"""Compara fotos ponto a ponto e monta folhas para mostrar à pessoa. Precisa de Pillow e numpy.

python compara.py A.png B.png [--ignora x,y,w,h]... [--so x,y,w,h] [--mapa dif.png] [--ate N]
        quantos pontos mudaram, maior e média da mudança, onde. Sai 1 se mudar mais de N pontos (padrão 0). --ignora: relógio, água, o que o jogo anima.
python compara.py --folha SAIDA.png [--corte x,y,w,h] [--largura 900] [--colunas 2] "Título=foto.png" ...
        lado a lado com título, em ampliação sem mistura quando a foto é pequena. --corte recorta a mesma parte de todas.
python compara.py --teste
"""
import sys, tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont


def caixa(s):
    x, y, w, h = map(int, s.split(","))
    return x, y, x + w, y + h


def compara(a, b, ignora=(), so=None, mapa=None):
    a, b = Image.open(a).convert("RGB"), Image.open(b).convert("RGB")
    if a.size != b.size:
        sys.exit(f"tamanhos diferentes: {a.size} e {b.size}")
    d = np.abs(np.asarray(a, np.int16) - np.asarray(b, np.int16)).max(2)
    for x, y, x2, y2 in ignora:
        d[y:y2, x:x2] = 0
    if so:
        m = np.zeros_like(d)
        m[so[1]:so[3], so[0]:so[2]] = 1
        d = d * m
    ys, xs = d.nonzero()
    if mapa:
        Image.fromarray(np.where(d[..., None] > 0, np.dstack([np.full_like(d, 255), 255 - d.clip(0, 255), np.zeros_like(d)]), np.asarray(a.convert("L"))[..., None] // 3).astype(np.uint8)).save(mapa)
    return {"pontos": len(xs), "de": d.size, "maior": int(d.max()), "media": float(d.mean()), "onde": (int(xs.min()), int(ys.min()), int(xs.max() - xs.min() + 1), int(ys.max() - ys.min() + 1)) if len(xs) else None}


def folha(saida, fotos, corte=None, largura=900, colunas=2):
    f = ImageFont.load_default(22)
    ims = []
    for t, p in fotos:
        im = Image.open(p).convert("RGB")
        im = im.crop(corte) if corte else im
        k = max(1, largura // im.width)
        ims.append((t, im.resize((im.width * k, im.height * k), 0) if im.width <= largura else im.resize((largura, round(im.height * largura / im.width)), Image.LANCZOS)))
    h = max(i.height for _, i in ims) + 34
    F = Image.new("RGB", (colunas * (largura + 8), -(-len(ims) // colunas) * h), (35, 35, 35))
    d = ImageDraw.Draw(F)
    for n, (t, i) in enumerate(ims):
        x, y = n % colunas * (largura + 8), n // colunas * h
        d.text((x + 6, y + 4), t, fill="white", font=f)
        F.paste(i, (x, y + 32))
    F.save(saida)
    return F.size


def teste():
    with tempfile.TemporaryDirectory() as t:
        t = Path(t)
        a = Image.new("RGB", (60, 40), (10, 20, 30))
        a.save(t / "a.png")
        a.putpixel((5, 6), (10, 20, 40))
        a.putpixel((50, 30), (0, 0, 0))
        a.save(t / "b.png")
        r = compara(t / "a.png", t / "b.png", mapa=t / "m.png")
        assert r["pontos"] == 2 and r["maior"] == 30 and r["onde"] == (5, 6, 46, 25), r
        assert Image.open(t / "m.png").getpixel((50, 30)) == (255, 225, 0)
        assert compara(t / "a.png", t / "b.png", ignora=[(45, 25, 60, 40)])["pontos"] == 1 and compara(t / "a.png", t / "b.png", so=(0, 0, 4, 4))["pontos"] == 0
        assert compara(t / "a.png", t / "a.png")["pontos"] == 0
        assert folha(t / "f.png", [("Um", t / "a.png"), ("Dois", t / "b.png"), ("Três", t / "a.png")], largura=120) == (256, 2 * 114)
    print("ok")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    a, op = sys.argv[1:], {"ignora": []}
    while any(x.startswith("--") and x != "--teste" for x in a):
        i = next(i for i, x in enumerate(a) if x.startswith("--") and x != "--teste")
        k, v = a.pop(i)[2:], a.pop(i)
        op["ignora"].append(caixa(v)) if k == "ignora" else op.__setitem__(k, v)
    if a == ["--teste"]:
        teste()
    elif "folha" in op and a:
        print(folha(op["folha"], [x.split("=", 1) if "=" in x else (Path(x).stem, x) for x in a], caixa(op["corte"]) if "corte" in op else None, int(op.get("largura", 900)), int(op.get("colunas", 2))))
    elif len(a) == 2:
        r = compara(*a, op["ignora"], caixa(op["so"]) if "so" in op else None, op.get("mapa"))
        print(f"{r['pontos']} de {r['de']} pontos mudaram; maior {r['maior']}, média {r['media']:.3f} em 255; onde (x,y,l,a): {r['onde']}")
        sys.exit(r["pontos"] > int(op.get("ate", 0)))
    else:
        sys.exit(__doc__)
