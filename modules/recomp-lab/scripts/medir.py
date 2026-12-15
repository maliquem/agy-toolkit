"""Mede um comando N vezes, ou compara A e B alternados (ABAB), e diz se a diferença é real.

    python -I medir.py -n 10 --aquecer 1 [--json saida.json] [--cwd PASTA] -- programa arg1 arg2
    python -I medir.py -n 10 --a "programa --velho" --b "programa --novo" [--regex "fps ([0-9.]+)"] [--maior-melhor]

Sem --regex mede o tempo de parede em segundos. Com --regex, o número vem da saída do comando (grupo 1, ou o trecho
inteiro); --pegar escolhe entre vários: ultimo (padrão), media ou mediana. Uma execução que falha para a medição.
"""
import argparse
import json
import math
import os
import re
import statistics
import subprocess
import sys
import time
from pathlib import Path

PEGAR = {"ultimo": lambda v: v[-1], "media": statistics.fmean, "mediana": statistics.median}


def rodar(cmd, a, log):
    inicio = time.perf_counter()
    # --a/--b são linhas de comando escritas por quem mede: o shell permite "set X=1 && programa".
    r = subprocess.run(cmd, cwd=a.cwd, shell=isinstance(cmd, str), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                       stderr=subprocess.STDOUT)
    segundos = time.perf_counter() - inicio
    saida = r.stdout.decode("utf-8", "replace")
    log.write(f"$ {cmd}\n{saida}\n[codigo {r.returncode}, {segundos:.4f} s]\n\n")
    if r.returncode:
        sys.exit(f"erro: o comando saiu com código {r.returncode}: {cmd}\n{saida[-800:]}")
    if not a.regex:
        return segundos
    textos = [m[1] if m.re.groups else m[0] for m in re.finditer(a.regex, saida)]
    try:
        achados = [float(t.replace(",", ".")) for t in textos if t]
    except ValueError as e:
        sys.exit(f"erro: o regex {a.regex!r} pegou algo que não é número ({e}) na saída de: {cmd}")
    if not achados:
        sys.exit(f"erro: o regex {a.regex!r} não achou número na saída de: {cmd}\n{saida[-800:]}")
    return PEGAR[a.pegar](achados)


def resumo(v):
    mediana = statistics.median(v)
    desvio = statistics.median(abs(x - mediana) for x in v)
    return {"n": len(v), "mediana": mediana, "media": statistics.fmean(v), "min": min(v), "max": max(v),
            "ruido_pct": round(100 * desvio / abs(mediana), 2) if mediana else None, "valores": v}


def mann_whitney(a, b):
    """p bicaudal pela aproximação normal, com correção de empates e de continuidade."""
    # shortcut: aproximação normal, imprecisa com menos de 8 por lado; usar a distribuição exata se isso importar.
    n, m, todos = len(a), len(b), sorted(a + b)
    posto = {x: todos.index(x) + (todos.count(x) + 1) / 2 for x in set(todos)}
    u = sum(posto[x] for x in a) - n * (n + 1) / 2
    t = n + m
    empates = sum(c**3 - c for c in (todos.count(x) for x in set(todos)))
    var = n * m / 12 * ((t + 1) - empates / (t * (t - 1)))
    if var <= 0:
        return 1.0
    z = max(0.0, abs(u - n * m / 2) - 0.5) / math.sqrt(var)
    return math.erfc(z / math.sqrt(2))


def comparar(a, b, maior_melhor):
    ma, mb = statistics.median(a), statistics.median(b)
    p = mann_whitney(a, b)
    if p >= 0.05 or ma == mb:
        veredito = "dentro do ruído"
    else:
        veredito = "B melhor" if (mb > ma) == maior_melhor else "B pior"
    return {"diferenca_pct": round(100 * (mb - ma) / abs(ma), 2) if ma else None, "p": round(p, 4), "veredito": veredito}


def main():
    for s in (sys.stdout, sys.stderr):
        s.reconfigure(encoding="utf-8")  # com -I o Python ignora PYTHONUTF8
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("-n", type=int, default=10)
    p.add_argument("--aquecer", type=int, default=1)
    p.add_argument("--json")
    p.add_argument("--regex")
    p.add_argument("--pegar", choices=PEGAR, default="ultimo")
    p.add_argument("--maior-melhor", action="store_true")
    p.add_argument("--cwd")
    p.add_argument("--a")
    p.add_argument("--b")
    p.add_argument("comando", nargs="*")
    a = p.parse_args()
    if a.n < 1 or bool(a.a) != bool(a.b) or bool(a.a) == bool(a.comando):
        p.error("informe --a e --b, ou -- comando (e -n de 1 para cima)")

    lados = {"A": a.a, "B": a.b} if a.a else {"A": a.comando}
    valores = {lado: [] for lado in lados}
    with open(Path(a.json).with_suffix(".log") if a.json else os.devnull, "w", encoding="utf-8") as log:
        for i in range(a.aquecer + a.n):
            for lado, cmd in lados.items():
                v = rodar(cmd, a, log)
                if i >= a.aquecer:
                    valores[lado].append(v)
    saida = {lado: resumo(v) for lado, v in valores.items()}
    if "B" in saida:
        saida["comparacao"] = comparar(valores["A"], valores["B"], a.maior_melhor)
    if a.json:
        Path(a.json).write_text(json.dumps(saida, ensure_ascii=False, indent=1), encoding="utf-8")
    for lado in lados:
        r = saida[lado]
        print(f"{lado}: mediana {r['mediana']:.6g} (min {r['min']:.6g}, max {r['max']:.6g}, ruído {r['ruido_pct']}%, n {r['n']})")
    if "comparacao" in saida:
        c = saida["comparacao"]
        print(f"B contra A: {c['diferenca_pct']}% (p {c['p']}): {c['veredito']}")


if __name__ == "__main__":
    main()
