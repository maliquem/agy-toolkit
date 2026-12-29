"""Ritmo dos quadros: média, 1% pior, maior engasgo, e A contra B em pares alternados. Só biblioteca padrão.

python ritmo.py arquivo [arquivo ...]                 um resumo por arquivo
python ritmo.py --pares A1 B1 A2 B2 A3 B3             A = sem o recurso, B = com. Medir nessa ordem, alternando, tira o aquecimento da máquina da conta
python ritmo.py --teste
Entra CSV do PresentMon (MsBetweenPresents, FrameTime ou MsBetweenDisplayChange) ou texto com um tempo em ms por linha.
Janela escondida não serve para medir: o Windows não a compõe e o tempo do Present sai falso.
"""
import csv, statistics as st, sys, tempfile
from pathlib import Path


def tempos(p):
    linhas = Path(p).read_text("utf-8-sig", "replace").splitlines()
    cab = next(csv.reader(linhas[:1]), [])
    for nome in ("MsBetweenPresents", "FrameTime", "msBetweenPresents", "MsBetweenDisplayChange", "msBetweenDisplayChange"):
        if nome in cab:
            v = [r[nome] for r in csv.DictReader(linhas)]
            break
    else:
        v = linhas
    r = []
    for x in v:
        try:
            r.append(float(x))
        except (TypeError, ValueError):
            pass
    r = [x for x in r if 0 < x < 60000]
    if len(r) < 100:
        sys.exit(f"{p}: só {len(r)} quadros; medir pelo menos 100, melhor 60 s")
    return r


def conta(t):
    o = sorted(t, reverse=True)
    pior = o[:max(1, len(o) // 100)]
    m = st.median(t)
    return {"quadros": len(t), "fps": 1000 / st.fmean(t), "ms": st.fmean(t), "1% pior (ms)": st.fmean(pior), "maior (ms)": o[0], "engasgos": sum(x > 2 * m and x > m + 8 for x in t)}


def linha(n, c):
    return f"{n}: {c['fps']:.1f} fps, média {c['ms']:.2f} ms, 1% pior {c['1% pior (ms)']:.2f} ms, maior {c['maior (ms)']:.1f} ms, engasgos {c['engasgos']} em {c['quadros']}"


def pares(arqs):
    if len(arqs) < 4 or len(arqs) % 2:
        sys.exit("pelo menos 2 pares: A1 B1 A2 B2")
    c = [conta(tempos(p)) for p in arqs]
    dif = [b["ms"] - a["ms"] for a, b in zip(c[::2], c[1::2])]
    ruido = max(max(x["ms"] for x in g) - min(x["ms"] for x in g) for g in (c[::2], c[1::2]))
    m = st.fmean(dif)
    certo = all(x > 0 for x in dif) or all(x < 0 for x in dif)
    veredito = f"B {'custa' if m > 0 else 'ganha'} {abs(m):.3f} ms por quadro" if certo and abs(m) > ruido / 2 else "dentro do ruído: não dá para dizer que mudou"
    return [linha(p, x) for p, x in zip(arqs, c)] + [f"B - A por par: {', '.join(f'{x:+.3f}' for x in dif)} ms; variação entre medidas iguais {ruido:.3f} ms", veredito]


def teste():
    with tempfile.TemporaryDirectory() as t:
        t = Path(t)
        (t / "a").write_text("\n".join(["16.0"] * 99 + ["50"]))
        c = conta(tempos(t / "a"))
        assert c["engasgos"] == 1 and c["maior (ms)"] == 50 and c["1% pior (ms)"] == 50 and abs(c["ms"] - 16.34) < 1e-6, c
        (t / "p.csv").write_text("Application,FrameTime\n" + "x,10\n" * 200 + "x,NA\n")
        assert conta(tempos(t / "p.csv"))["fps"] == 100
        for n, v in (("a1", 10), ("b1", 11), ("a2", 10.1), ("b2", 11.2), ("c1", 9.9), ("c2", 10.3)):
            (t / n).write_text(f"{v}\n" * 200)
        P = lambda *n: pares([t / x for x in n])[-1]
        assert "custa 1.0" in P("a1", "b1", "a2", "b2") and "ruído" in P("a1", "c1", "a2", "c2")
    print("ok")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    a = sys.argv[1:]
    if a == ["--teste"]:
        teste()
    elif a[:1] == ["--pares"]:
        print("\n".join(pares(a[1:])))
    elif a:
        print("\n".join(linha(p, conta(tempos(p))) for p in a))
    else:
        sys.exit(__doc__)
