"""Reduz uma imagem ou compara duas, usando o mesmo código do img_inspect.

    python -I imagem.py reduzir entrada.png saida.png --max 1000
    python -I imagem.py comparar atual.png referencia.png --tol 16 --limiar 0.1 [--dif diferenca.png]

comparar sai com 0 se a parte diferente (em %) ficou dentro do limiar, e com 1 se passou ou o tamanho mudou.
"""
import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "dev-toolbox" / "bin"))
from img_helper import inspect_one, save_image  # noqa: E402


def main():
    for s in (sys.stdout, sys.stderr):
        s.reconfigure(encoding="utf-8")  # com -I o Python ignora PYTHONUTF8
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="acao", required=True)
    r = sub.add_parser("reduzir")
    r.add_argument("entrada")
    r.add_argument("saida")
    r.add_argument("--max", type=int, default=1000)
    c = sub.add_parser("comparar")
    c.add_argument("atual")
    c.add_argument("referencia")
    c.add_argument("--tol", type=int, default=16)
    c.add_argument("--limiar", type=float, default=0.1)
    c.add_argument("--dif")
    a = p.parse_args()

    if a.acao == "reduzir":
        w, h = save_image(a.entrada, a.saida, max_edge=a.max)
        print(f"{a.saida} ({w}x{h})")
        return 0
    info = inspect_one(a.atual, a.referencia, a.tol, a.dif)
    cmp = info["compare"]
    if not cmp["sameSize"]:
        print(f"FALHOU: tamanho {info['width']}x{info['height']}, referência {'x'.join(map(str, cmp['refSize']))}")
        return 1
    passou = cmp["diffPct"] <= a.limiar
    print(f"{'ok' if passou else 'FALHOU'}: {cmp['diffPct']}% diferente (limiar {a.limiar}%, tolerância {a.tol})")
    return 0 if passou else 1


if __name__ == "__main__":
    sys.exit(main())
