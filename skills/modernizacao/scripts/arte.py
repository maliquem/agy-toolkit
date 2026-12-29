"""Arte e texturas: separa, empacota sem repetir, recebe, volta ao jogo e confere. Precisa de Pillow e numpy.

Entrada: PNG já extraídos do jogo, em 1x, com o caminho do arquivo do jogo (o formato de cada jogo é trabalho da sessão).

python arte.py leitura PASTA [LARGURAxALTURA]
        o jogo foi lido certo? Roda antes de tudo, sobre os mapas montados em 1x (tamanho do bloco) e sobre telas e retratos (sem tamanho).
        Mede o salto de cor na divisa dos blocos contra o de dentro, e o salto entre linhas contra o entre colunas. Sai 1 se a mediana for suspeita
python arte.py pacote PASTA SAIDA.zip [--fora "sprites/*;fontes/*"]
        uma entrada por imagem diferente; grava SAIDA.tsv ao lado com repetidas, tamanho e tipo de alfa. Fica de fora: lado menor que 16, cor única e o que --fora pedir.
python arte.py recebe PASTA_COM_PARTES SAIDA.tsv DESTINO
        abre os parte_*.zip, confere soma e tamanho, devolve cada imagem a todos os caminhos dela
python arte.py volta ORIGINAIS AMPLIADAS DESTINO [--cenario "mapas/*"] [--letras letras.tsv]
        põe no destino, e sai 1 se faltar alguma. Com --cenario (só se a pessoa escolheu granulado): corrige listras e devolve o granulado do original no que casar; letras.tsv = arquivo, x, y, largura, altura em pontos 1x que ficam lisos
python arte.py confere ORIGINAIS AMPLIADAS [--folha folha.png]
        cor, alfa e textura inventada de cada imagem, piores primeiro; sai 1 se houver suspeita ou faltar imagem
python arte.py dobro ORIGINAIS DESTINO [vezes]
        ampliação de mentira, ponto repetido: com ela no jogo, a tela tem de sair idêntica à de 1x. É a prova do encaixe antes de gastar com arte
python arte.py --teste
"""
import csv, fnmatch, hashlib, io, os, sys, tempfile, zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

BOX, CUB = Image.Resampling.BOX, Image.Resampling.BICUBIC
DIVISA, LINHAS = 1.4, 1.7
Image.MAX_IMAGE_PIXELS = None
bate = lambda n, p: any(fnmatch.fnmatch(n.lower(), x.strip().lower()) for x in p.split(";") if x.strip())
lista = lambda pasta: {p.relative_to(pasta).as_posix(): p for p in sorted(Path(pasta).rglob("*.png"))}
rgba = lambda p: Image.open(p).convert("RGBA")
cinza = lambda im: np.asarray(im.convert("RGB").convert("L"), np.float32)


def todos(f, xs):
    with ThreadPoolExecutor(max(1, (os.cpu_count() or 4) // 2)) as t:
        return list(t.map(f, xs))


def grava(p, linhas):
    with open(p, "w", encoding="utf-8", newline="") as f:
        csv.writer(f, delimiter="\t", lineterminator="\n").writerows(linhas)


def tipo_alfa(a):
    v = np.unique(a)
    return "nenhum" if v.min() == 255 else f"fixo {v[0]}" if len(v) == 1 else "recorte" if set(v.tolist()) <= {0, 255} else "suave"


def salto(im, bloco=None):
    """(divisa / dentro do bloco, linhas / colunas). Perto de 1 = lido certo. Fica fora: transparente, bloco de cor única e, sem bloco, área lisa."""
    a = np.asarray(im)
    c, ok = a[..., :3].astype(np.float32).mean(2), a[..., 3] > 0
    if bloco:
        w, h = bloco
        H, W = c.shape[0] // h * h, c.shape[1] // w * w
        if not (H and W):
            return None
        c, ok = c[:H, :W], ok[:H, :W]
        b = c.reshape(H // h, h, W // w, w)
        ok = ok & (np.ptp(b, axis=(1, 3)) >= 1).repeat(h, 0).repeat(w, 1)
    v, n = np.zeros((2, 2)), np.zeros((2, 2))                   # [coluna, linha][dentro, divisa]
    for e in (0, 1):                                            # e = 0: de uma coluna para a outra
        x, k = (c, ok) if e else (c.T, ok.T)
        d, m = np.abs(np.diff(x, axis=0)), k[1:] & k[:-1]
        i = np.arange(len(d)) % bloco[e] == bloco[e] - 1 if bloco else np.zeros(len(d), bool)
        for j, f in enumerate((~i, i)):
            v[e, j], n[e, j] = d[f][m[f]].sum(), m[f].sum()
    if n[:, 0].min() < 500 or v[:, 0].sum() / n[:, 0].sum() < .5:
        return None
    m = v / np.maximum(n, 1) + .01
    return (v[:, 1].sum() / n[:, 1].sum() + .01) / (v[:, 0].sum() / n[:, 0].sum() + .01) if n[:, 1].sum() else 1., m[1, 0] / m[0, 0]


def leitura(pasta, bloco=None):
    """Limites medidos em 27/12/2026 em jogos com o erro e o conserto conhecidos: ver references/extracao.md, seção 2."""
    b = tuple(map(int, bloco.lower().split("x"))) if bloco else None
    r = [(n, *x) for n, x in todos(lambda i: (i[0], salto(rgba(i[1]), b)), lista(pasta).items()) if x]
    if not r:
        sys.exit("nada para medir: pasta sem PNG, ou só imagens lisas e pequenas")
    d, l = (float(np.median([x[i] for x in r])) for i in (1, 2))
    r.sort(key=lambda x: -max(x[1], x[2], 1 / x[2]))
    ruim = []
    if b and d > DIVISA:
        ruim.append("os blocos não casam com os vizinhos: começo dos blocos, número da célula (bloco ou bloco + 1) ou ordem das células")
    if not 1 / LINHAS < l < LINHAS:
        ruim.append("linhas embaralhadas: largura da linha, ou bloco que não é retangular (losango)")
    print(f"{len(r)} medidas; mediana: divisa {d:.2f}" * bool(b) + f"{len(r)} medidas; mediana:" * (not b) + f" linhas/colunas {l:.2f}")
    print("\n".join(["LEITURA SUSPEITA: " + x for x in ruim] or ["parece certa; ainda assim comparar três mapas com fotos do jogo"]))
    for n, x, y in r[:8]:
        print(f"  divisa {x:5.2f}  linhas/colunas {y:5.2f}  {n}")
    return not ruim


def pacote(pasta, saida, fora=""):
    grupos, motivo = {}, []
    for n, p in lista(pasta).items():
        im = rgba(p)
        a = np.asarray(im)
        m = "fora" if bate(n, fora) else "menor que 16" if min(im.size) < 16 else "cor única" if (a == a[0, 0]).all() else ""
        if m:
            motivo.append((n, m))
        else:
            grupos.setdefault(hashlib.sha256(repr(im.size).encode() + a.tobytes()).digest(), []).append((n, p, im.size, tipo_alfa(a[..., 3])))
    if not grupos:
        sys.exit("nenhuma imagem para empacotar")
    linhas = [("arquivo", "largura", "altura", "alfa", "iguais")]
    with zipfile.ZipFile(saida, "w", zipfile.ZIP_STORED) as z:
        for g in grupos.values():
            n, p, t, al = g[0]
            z.write(p, n)
            linhas.append((n, *t, al, ";".join(x[0] for x in g[1:])))
    grava(Path(saida).with_suffix(".tsv"), linhas)
    print(f"{len(grupos)} imagens, {sum(len(g) - 1 for g in grupos.values())} repetidas, {len(motivo)} de fora; {Path(saida).stat().st_size / 1e6:.0f} MB")
    for m in sorted({m for _, m in motivo}):
        q = [n for n, x in motivo if x == m]
        print(f"  {m}: {len(q)}, por exemplo {', '.join(q[:3])}")


def recebe(pasta, tsv, destino):
    with open(tsv, encoding="utf-8-sig", newline="") as f:
        M = {r["arquivo"]: r for r in csv.DictReader(f, delimiter="\t")}
    zips, veio, ruim = sorted(Path(pasta).rglob("parte_*.zip")), set(), []
    if not zips:
        sys.exit("nenhum parte_*.zip nessa pasta")
    for p in zips:
        with zipfile.ZipFile(p) as z:
            if z.testzip():
                sys.exit(f"{p} veio estragado: baixar de novo")
            for n in z.namelist():
                if n not in M:
                    continue
                b, r = z.read(n), M[n]
                w, h = Image.open(io.BytesIO(b)).size
                k = w / int(r["largura"])
                if k != int(k) or k < 2 or h != int(r["altura"]) * k:
                    ruim.append(f"{n}: {w}x{h} não é múltiplo de {r['largura']}x{r['altura']}")
                    continue
                veio.add(n)
                for c in [n, *filter(None, r["iguais"].split(";"))]:
                    d = Path(destino) / c
                    if Path(destino).resolve() not in d.resolve().parents:
                        sys.exit(f"caminho fora do destino: {c}")
                    d.parent.mkdir(parents=True, exist_ok=True)
                    d.write_bytes(b)
    falta = [n for n in M if n not in veio]
    print(f"{len(zips)} zips; {len(veio)} de {len(M)} imagens; tamanho errado {len(ruim)}; faltam {len(falta)}")
    print("\n".join([*ruim[:10], *("falta " + n for n in falta[:10])]))
    return not (falta or ruim)


def media(a, r):
    """média móvel de raio r"""
    for e in (0, 1):
        c = np.cumsum(np.pad(a.astype(np.float64), [(r + 1, r) if k == e else (0, 0) for k in (0, 1)], mode="edge"), axis=e)
        n, k = c.shape[e], 2 * r + 1
        a = (np.take(c, range(k, n), e) - np.take(c, range(n - k), e)) / k
    return a.astype(np.float32)


def dentro(im):
    """1 onde a imagem é opaca e longe do recorte"""
    return np.asarray(Image.fromarray(np.where(np.asarray(im)[..., 3] > 250, 255, 0).astype(np.uint8)).filter(ImageFilter.MinFilter(5)), np.float32) / 255


def doma(o, g, de=1.05, ate=1.25):
    """Trama fina: o modelo inventa listras com mais contraste que o original. Onde o contraste fino passa de `de` vezes o do original, volta aos poucos ao original ampliado."""
    s, v = g.resize(o.size, BOX), dentro(o)

    def forca(i):
        c = cinza(i)
        h = (c - media(c, 2)) * v
        return np.sqrt(np.maximum(0, media(h * h, 8) / np.maximum(media(v, 8), .05)))
    a, b = forca(o), forca(s)
    w = np.where((b > 2) & (v > 0), np.clip((b / (a + .5) - de) / (ate - de), 0, 1), 0)
    if not w.max():
        return g
    w = np.asarray(Image.fromarray(media(w, 3)).resize(g.size, Image.Resampling.BILINEAR))[..., None].clip(0, 1)
    c = np.dstack([np.asarray(q.resize(g.size, CUB), np.float32) for q in o.convert("RGB").split()])
    r = Image.fromarray((np.asarray(g.convert("RGB"), np.float32) * (1 - w) + c * w).round().clip(0, 255).astype(np.uint8))
    r.putalpha(g.getchannel("A"))
    return r


def granulado(o, g, k=.6, fora=(), folga=6):
    """Devolve 60% do detalhe que a ampliação alisou. Letras (fora) ficam lisas."""
    a = np.asarray(o, np.float32)
    perda = (a[..., :3] - np.asarray(g.convert("RGB").resize(o.size, BOX), np.float32)) * (a[..., 3:] > 0)
    for x, y, w, h in fora:
        perda[max(0, y - folga):max(0, y + h + folga), max(0, x - folga):max(0, x + w + folga)] = 0
    perda = np.dstack([np.asarray(Image.fromarray(perda[..., c]).resize(g.size, CUB)) for c in range(3)])
    r = Image.fromarray((np.asarray(g.convert("RGB")) + k * perda).clip(0, 255).round().astype(np.uint8))
    r.putalpha(g.getchannel("A"))
    return r


def pares(o, g):
    O, G = lista(o), lista(g)
    falta = [n for n in O if n not in G]
    if falta:
        print(f"{len(falta)} sem versão ampliada, por exemplo {', '.join(falta[:3])}")
    if not set(O) & set(G):
        sys.exit("nenhum nome em comum entre as pastas")
    return [(n, O[n], G[n]) for n in O if n in G], falta


def volta(o, g, destino, cenario="", letras=None):
    L = {}
    if letras:
        with open(letras, encoding="utf-8-sig", newline="") as f:
            for r in csv.reader(f, delimiter="\t"):
                if r[1:2] and r[1].lstrip("-").isdigit():
                    L.setdefault(r[0], []).append(tuple(map(int, r[1:5])))

    def um(x):
        n, a, b = x
        im = rgba(b)
        if bate(n, cenario):
            q = rgba(a)
            im = granulado(q, doma(q, im), fora=L.get(n, ()))
        d = Path(destino) / n
        d.parent.mkdir(parents=True, exist_ok=True)
        im.save(d)
        return bate(n, cenario)
    P, falta = pares(o, g)
    r = todos(um, P)
    print(f"{len(r)} gravadas, {sum(r)} com granulado")
    return not falta


def blocos(a, n):
    h, w = a.shape[0] // n * n, a.shape[1] // n * n
    return a[:h, :w].reshape(h // n, n, w // n, n).swapaxes(1, 2)


def mede(o, g):
    """(diferença de cor média, de alfa média, textura inventada em área lisa) em 0..255 e vezes"""
    k = g.width // o.width
    a, s = np.asarray(o, np.float32), np.asarray(g.resize(o.size, BOX), np.float32)
    v = dentro(o)
    cor = float(np.abs((a - s)[..., :3].mean(2) * v).sum() / max(1, v.sum()))
    alfa = float(np.abs(a[..., 3] - np.asarray(g.getchannel("A").resize(o.size, BOX), np.float32)).mean())
    if min(o.size) < 32:
        return cor, alfa, 0.
    fino = lambda i: (lambda c: c - media(c, 2))(cinza(i))
    V, n = v.repeat(k, 0).repeat(k, 1), 32 * k
    rms = lambda f, m, t: np.sqrt((blocos(f, t) ** 2 * blocos(m, t)).sum((2, 3)) / np.maximum(1, blocos(m, t).sum((2, 3))))
    liso = (rms(fino(o), v, 32) < 2.3) & (blocos(v, 32).sum((2, 3)) > 300)
    b, c = rms(fino(g), V, n), rms(fino(o.resize(g.size, CUB)), V, n)
    return cor, alfa, float(np.where(liso & (b > 1.2), b / (c + .5), 0).max())


def confere(o, g, folha=None):
    def um(x):
        n, a, b = x
        a, b = rgba(a), rgba(b)
        if b.width % a.width or b.width // a.width != b.height / a.height:
            return n, 999., 999., 999.
        return n, *mede(a, b)
    P, falta = pares(o, g)
    r = sorted(todos(um, P), key=lambda r: -max(r[1] / 6, r[2] / 6, r[3] / 1.8))
    ruins = [x for x in r if x[1] > 6 or x[2] > 6 or x[3] > 1.8]
    print(f"{len(r)} conferidas, {len(ruins)} suspeitas (cor > 6, alfa > 6 ou textura inventada > 1,8 vez; 999 = tamanho errado)")
    for n, c, a, t in r[:max(10, min(40, len(ruins)))]:
        print(f"  cor {c:6.2f}  alfa {a:6.2f}  inventada {t:5.2f}  {n}")
    if folha:
        D, c = {n: (a, b) for n, a, b in P}, 300
        F = Image.new("RGB", (2 * c + 8, (c + 8) * min(12, len(r))), (110, 110, 110))
        for i, (n, *_) in enumerate(r[:12]):
            for j, p in enumerate(D[n]):
                im = rgba(p)
                im.thumbnail((c, c))
                F.paste(im, (j * (c + 8), i * (c + 8)), im)
        F.save(folha)
    return not (ruins or falta)


def dobro(o, destino, k=2):
    L = lista(o)
    for n, p in L.items():
        im, d = Image.open(p), Path(destino) / n
        d.parent.mkdir(parents=True, exist_ok=True)
        im.resize((im.width * k, im.height * k), Image.Resampling.NEAREST).save(d)
    print(f"{len(L)} em {k}x")


def teste():
    r = np.random.default_rng(1)
    with tempfile.TemporaryDirectory() as t:
        t = Path(t)
        o = t / "o"
        (o / "mapas").mkdir(parents=True)
        (o / "ui").mkdir()
        chao = np.asarray(Image.fromarray(r.integers(0, 255, (96, 128, 3), np.uint8)).filter(ImageFilter.GaussianBlur(.8)))
        Image.fromarray(chao).save(o / "mapas/chao.png")
        Image.fromarray(chao).save(o / "mapas/igual.png")
        liso = np.full((96, 96, 4), (120, 90, 60, 255), np.uint8)
        liso[:30, :30, 3] = 0
        Image.fromarray(liso).save(o / "ui/painel.png")
        Image.new("RGB", (64, 64), (1, 2, 3)).save(o / "ui/cor.png")
        Image.fromarray(chao[:8, :8]).save(o / "ui/mini.png")
        Image.fromarray(chao[:40, :40]).save(o / "ui/sprite.png")
        pacote(o, t / "p.zip", "*sprite*")
        assert sorted(zipfile.ZipFile(t / "p.zip").namelist()) == ["mapas/chao.png", "ui/painel.png"]
        dobro(o, t / "d")
        assert (np.asarray(Image.open(t / "d/mapas/chao.png"))[::2, ::2] == chao).all()
        (t / "s").mkdir()
        with zipfile.ZipFile(t / "s/parte_0001.zip", "w") as z:
            for n in ("mapas/chao.png", "ui/painel.png"):
                im = Image.open(o / n)
                b = io.BytesIO()
                im.filter(ImageFilter.GaussianBlur(1)).resize((im.width * 2, im.height * 2), CUB).save(b, "PNG")
                z.writestr(n, b.getvalue())
        assert recebe(t / "s", t / "p.tsv", t / "g") and (t / "g/mapas/igual.png").is_file()
        with zipfile.ZipFile(t / "s/parte_0002.zip", "w") as z:
            z.writestr("ui/painel.png", (o / "ui/painel.png").read_bytes())
        assert not recebe(t / "s", t / "p.tsv", t / "g2")
        (t / "l.tsv").write_text("arquivo\tx\ty\tl\ta\nmapas/chao.png\t40\t40\t30\t20\n")
        assert not volta(o, t / "g", t / "v", "mapas/*", t / "l.tsv")               # faltam as que o pacote deixou de fora
        f = lambda p: cinza(rgba(p).resize((128, 96), BOX))
        a, g, v = f(o / "mapas/chao.png"), f(t / "g/mapas/chao.png"), f(t / "v/mapas/chao.png")
        assert np.abs(a - v).mean() < .6 * np.abs(a - g).mean()                     # o granulado aproxima do original
        assert np.abs(v - g)[44:56, 44:66].max() <= 1                               # e não toca nas letras
        assert (np.asarray(rgba(t / "v/ui/painel.png")) == np.asarray(rgba(t / "g/ui/painel.png"))).all()
        O, G = rgba(o / "ui/painel.png"), np.asarray(rgba(o / "ui/painel.png").resize((192, 192), CUB)).copy()
        assert mede(O, Image.fromarray(G))[2] < 1.8 and mede(O, Image.fromarray(G))[0] < 1
        G[80:, 80::4, :3] += 9
        assert mede(O, Image.fromarray(G))[2] > 1.8                                 # listra inventada em área lisa é achada
        G[..., :3] = 200
        assert mede(O, Image.fromarray(G))[0] > 6
        assert confere(o, t / "d", t / "f.png") and (t / "f.png").is_file()
        # leitura: mapa contínuo cortado em blocos de 8; errar o número do bloco ou a largura da linha tem de aparecer
        m = np.asarray(Image.fromarray(r.integers(0, 255, (256, 256, 3), np.uint8)).filter(ImageFilter.GaussianBlur(6)), np.float32)
        m = ((m - m.min()) * 255 / np.ptp(m)).astype(np.uint8)
        b = m.reshape(32, 8, 32, 8, 3).swapaxes(1, 2).reshape(-1, 8, 8, 3)
        junta = lambda b: b.reshape(32, 32, 8, 8, 3).swapaxes(1, 2).reshape(256, 256, 3)
        for nome, a, bloco, certo in (("bom", m, "8x8", 1), ("numero", junta(b[r.permutation(1024)]), "8x8", 0), ("largura", np.resize(m.reshape(-1, 3), (256, 248, 3)), None, 0)):
            (t / nome).mkdir()
            Image.fromarray(a).save(t / nome / "a.png")
            assert leitura(t / nome, bloco) == bool(certo), nome
    print("ok")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    a, op = sys.argv[1:], {}
    while any(x.startswith("--") and x != "--teste" for x in a):
        i = next(i for i, x in enumerate(a) if x.startswith("--") and x != "--teste")
        k = a.pop(i)[2:]                    # antes do valor: na mesma linha o Python tiraria o valor primeiro
        op[k] = a.pop(i)
    n = len(a) - 1
    if a == ["--teste"]:
        teste()
    elif a[:1] == ["pacote"] and n == 2:
        pacote(*a[1:], **op)
    elif a[:1] == ["recebe"] and n == 3:
        sys.exit(not recebe(*a[1:]))
    elif a[:1] == ["volta"] and n == 3:
        sys.exit(not volta(*a[1:], **op))
    elif a[:1] == ["leitura"] and n in (1, 2):
        sys.exit(not leitura(*a[1:]))
    elif a[:1] == ["confere"] and n == 2:
        sys.exit(not confere(*a[1:], **op))
    elif a[:1] == ["dobro"] and n in (2, 3):
        dobro(a[1], a[2], int(a[3]) if n == 3 else 2)
    else:
        sys.exit(__doc__)
