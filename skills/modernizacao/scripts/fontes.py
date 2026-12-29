"""Escolha de fonte: mostra candidatas dentro da caixa de texto real do jogo, na mesma altura, e mede o que não se vê de longe.

python fontes.py FOTO.png --caixa x,y,w,h --texto falas.txt --fontes "a.ttf;b.otf;C:/Windows/Fonts/georgia.ttf" --saida folha.png
       [--altura 24] [--linha 30] [--linhas 3] [--cor f0e6c8] [--sombra 201008] [--limpa x,y] [--colunas 2]
FOTO      foto do jogo com a caixa aberta, na resolução em que se joga; --caixa é a área útil das letras, em pontos da foto
falas.txt uma fala por linha: a mais longa, uma com nomes próprios, uma com números, uma na língua de destino com acentos
--altura  altura da letra maiúscula em pontos: assim todas ficam do mesmo tamanho, e não do mesmo "corpo"
--limpa   ponto da foto com a cor de fundo da caixa, para apagar o texto antigo antes de escrever
python fontes.py --teste

Imprime por fonte: letras que faltam, falas que passam da caixa, linhas usadas, e pares que se confundem. A escolha é da pessoa, pela folha e depois por foto do jogo.
Licença: conferir se a fonte pode ir junto do mod (OFL e domínio público podem; as do Windows não podem ser redistribuídas).
"""
import sys, tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

CONFUNDE = [("I", "l"), ("l", "1"), ("I", "1"), ("O", "0"), ("rn", "m"), ("cl", "d"), ("vv", "w"), ("5", "S"), ("8", "B")]


def desenho(f, s):
    im = Image.new("L", (int(f.getlength(s)) + f.size * 2, f.size * 3))
    ImageDraw.Draw(im).text((f.size, f.size), s, fill=255, font=f)
    c = im.getbbox()
    return np.asarray(im.crop(c), np.float32) if c else np.zeros((1, 1), np.float32)


def abre(arq, corpo):
    """fonte variável abre no primeiro peso, quase sempre o mais fino: pedir o normal"""
    f = ImageFont.truetype(str(arq), corpo)
    try:
        nomes = [n.decode() if isinstance(n, bytes) else n for n in f.get_variation_names()]
        if "Regular" in nomes:
            f.set_variation_by_name("Regular")
    except OSError:
        pass
    return f


def na_altura(arq, altura):
    """corpo em que o H tem `altura` pontos"""
    f = abre(arq, 200)
    return abre(arq, max(4, round(200 * altura / desenho(f, "H").shape[0])))


def faltam(f, texto):
    """letras sem desenho: iguais ao quadradinho de um código que nenhuma fonte tem"""
    vazio = desenho(f, "\U0010fffe")
    return [c for c in sorted(set(texto)) if not c.isspace() and (d := desenho(f, c)).shape == vazio.shape and (d == vazio).all()]


def parecidas(f):
    """pares quase iguais no tamanho de uso: diferença média menor que 12%"""
    r = []
    for a, b in CONFUNDE:
        x, y = desenho(f, a), desenho(f, b)
        if abs(x.shape[1] - y.shape[1]) > max(1, .12 * max(x.shape[1], y.shape[1])) or abs(x.shape[0] - y.shape[0]) > 1:
            continue
        h, w = max(x.shape[0], y.shape[0]), max(x.shape[1], y.shape[1])
        p = [np.pad(q, ((h - q.shape[0], 0), (0, w - q.shape[1]))) for q in (x, y)]
        if np.abs(p[0] - p[1]).sum() < .24 * max(1, (p[0] + p[1]).sum() / 2):
            r.append(f"{a}/{b}")
    if desenho(f, "0").shape[0] < .85 * desenho(f, "H").shape[0]:      # algarismo antigo, da altura da minúscula
        r.append("0/o")
    return r


def quebra(f, texto, largura):
    """quebra pela largura real; palavra maior que a caixa fica sozinha e conta como estouro"""
    linhas, estouro = [""], False
    for p in texto.split():
        t = (linhas[-1] + " " + p).strip()
        if f.getlength(t) <= largura or not linhas[-1]:
            linhas[-1] = t
        else:
            linhas.append(p)
        estouro |= f.getlength(linhas[-1]) > largura
    return linhas, estouro


def folha(foto, caixa, falas, fontes, saida, altura=24, linha=None, linhas=3, cor="f0e6c8", sombra=None, limpa=None, colunas=2):
    im = Image.open(foto).convert("RGB")
    x, y, w, h = caixa
    linha = linha or h // linhas
    mg = max(16, altura)
    corte = (max(0, x - mg), max(0, y - mg), min(im.width, x + w + mg), min(im.height, y + h + mg))
    base = im.crop(corte)
    if limpa:
        base.paste(im.getpixel(limpa), (x - corte[0], y - corte[1], x - corte[0] + w, y - corte[1] + h))
    rot, rel, cartas = ImageFont.load_default(18), [], []
    for a in fontes:
        f = na_altura(a, altura)
        q = [(t, *quebra(f, t, w)) for t in falas]
        fora = [t for t, l, e in q if e or len(l) > linhas]
        fal, par = faltam(f, "".join(falas) + "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.,!?'\"-:;()"), parecidas(f)
        nome = " ".join(f.getname()) if f.getname()[0] else Path(a).stem
        rel.append(dict(nome=nome, corpo=f.size, faltam=fal, fora=fora, linhas=sum(len(l) for _, l, _ in q), parecidas=par, largura=sum(f.getlength(t) for t in falas)))
        quadros = []
        for t, l, _ in q:
            c = base.copy()
            d = ImageDraw.Draw(c)
            for i, s in enumerate(l[:linhas]):
                p = (x - corte[0], y - corte[1] + i * linha + (linha - altura) // 2 - f.getbbox("H")[1])
                if sombra:
                    d.text((p[0] + max(1, altura // 12), p[1] + max(1, altura // 12)), s, fill="#" + sombra, font=f)
                d.text(p, s, fill="#" + cor, font=f)
            quadros.append(c)
        C = Image.new("RGB", (base.width, 28 + len(quadros) * (base.height + 6)), (35, 35, 35))
        ImageDraw.Draw(C).text((4, 3), f"{len(cartas) + 1}. {nome}" + ("  [passa da caixa]" if fora else "") + ("  [faltam letras]" if fal else ""), fill="white", font=rot)
        for i, c in enumerate(quadros):
            C.paste(c, (0, 28 + i * (base.height + 6)))
        cartas.append(C)
    H = cartas[0].height + 12
    F = Image.new("RGB", (colunas * (cartas[0].width + 12), -(-len(cartas) // colunas) * H), (15, 15, 15))
    for i, c in enumerate(cartas):
        F.paste(c, (i % colunas * (c.width + 12), i // colunas * H))
    F.save(saida)
    return rel


def teste():
    W = Path("C:/Windows/Fonts")
    with tempfile.TemporaryDirectory() as t:
        t = Path(t)
        foto = Image.new("RGB", (800, 400), (30, 40, 90))
        ImageDraw.Draw(foto).rectangle((100, 250, 700, 380), fill=(10, 10, 30))
        foto.save(t / "f.png")
        falas = ["The quick brown fox jumps over the lazy dog while eleven illusory lights fill the hall.", "Não há ação sem coração, disse João às 10:45."]
        r = folha(t / "f.png", (120, 262, 560, 108), falas, [W / "arial.ttf", W / "georgia.ttf", W / "consola.ttf"], t / "s.png", altura=20, limpa=(110, 260), sombra="000000")
        assert Image.open(t / "s.png").width > 1100 and [x["nome"].split()[0] for x in r] == ["Arial", "Georgia", "Consolas"]
        assert "I/l" in r[0]["parecidas"] and "I/l" not in r[2]["parecidas"], r
        assert not any(x["fora"] or x["faltam"] for x in r[:2]), r
        assert folha(t / "f.png", (120, 262, 160, 60), falas, [W / "arial.ttf"], t / "s.png", altura=20, linhas=2)[0]["fora"] == falas
        f = na_altura(W / "arial.ttf", 20)
        assert faltam(f, "aé漢") == ["漢"] and abs(desenho(f, "H").shape[0] - 20) <= 1
        assert quebra(f, "supercalifragilistico", 50)[1] and quebra(f, "a b", 500) == (["a b"], False)
    print("ok")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    a, op = sys.argv[1:], {}
    while any(x.startswith("--") and x != "--teste" for x in a):
        i = next(i for i, x in enumerate(a) if x.startswith("--") and x != "--teste")
        k = a.pop(i)[2:]                    # antes do valor: na mesma linha o Python tiraria o valor primeiro
        op[k] = a.pop(i)
    if a == ["--teste"]:
        teste()
    elif len(a) == 1 and {"caixa", "texto", "fontes", "saida"} <= set(op):
        nums = lambda s: tuple(map(int, s.split(",")))
        falas = [l.strip() for l in Path(op["texto"]).read_text("utf-8-sig").splitlines() if l.strip()]
        k = {c: int(op[c]) for c in ("altura", "linha", "linhas", "colunas") if c in op} | {c: op[c].lstrip("#") for c in ("cor", "sombra") if c in op}
        for i, r in enumerate(folha(a[0], nums(op["caixa"]), falas, [x for x in op["fontes"].split(";") if x], op["saida"], limpa=nums(op["limpa"]) if "limpa" in op else None, **k), 1):
            print(f"{i}. {r['nome']} (corpo {r['corpo']}): {r['linhas']} linhas, largura total {r['largura']:.0f}; passam da caixa {len(r['fora'])} de {len(falas)}; faltam {' '.join(r['faltam']) or 'nenhuma'}; confundem {' '.join(r['parecidas']) or 'nenhum par'}")
    else:
        sys.exit(__doc__)
