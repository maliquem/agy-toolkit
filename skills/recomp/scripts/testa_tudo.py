"""Confere a skill inteira: o --teste de cada programa, a lista de exigências e as ligações entre os arquivos. python testa_tudo.py"""
import csv, os, re, subprocess, sys
from pathlib import Path

S = Path(__file__).resolve().parent
R = S.parent


def ligacoes():
    ruim, textos = [], [R / "SKILL.md", *(R / "references").glob("*.md"), *(R / "assets/modelos").glob("*.md")]
    citados = set()
    for f in textos:
        t = f.read_text("utf-8")
        for x in re.findall(r"(?<![\w/-])(?:references|scripts|assets)/[\w./-]+\.\w+", t):
            citados.add(x)
            if not (R / x).is_file():
                ruim.append(f"{f.name} cita {x}, que não existe")
        for x in re.findall(r"SKILL/(\.\./[\w./-]+\.\w+)", t):
            if not (R / x).resolve().is_file():
                ruim.append(f"{f.name} cita {x}, que não existe")
        for x in re.findall(r"(?<!SKILL/)(\.\./modernizacao/[\w./-]+\.\w+)", t):
            if not (R / x).resolve().is_file():
                ruim.append(f"{f.name} cita {x}, que não existe")
        if re.search(r"\b[A-Z]:\\(?!Jogos|src\\?(jogo)?\W|\.\.\.)", t):
            ruim.append(f"{f.name}: caminho de uma máquina só")
    ruim += [f"references/{f.name} não está na tabela da SKILL.md" for f in (R / "references").glob("*.md") if f"references/{f.name}" not in (R / "SKILL.md").read_text("utf-8")]
    return ruim


def exigencias():
    ls = list(csv.DictReader(open(R / "assets/exigencias.tsv", encoding="utf-8"), delimiter="\t", quoting=csv.QUOTE_NONE))
    ids = [r["id"] for r in ls]
    fases = set(re.findall(r"^### (\d+)\.", (R / "SKILL.md").read_text("utf-8"), re.M))
    ruim = [f"id repetido: {i}" for i in {i for i in ids if ids.count(i) > 1}]
    ruim += [f"{r['id']}: fase {r['fase']} não existe na SKILL.md" for r in ls if r["fase"] not in fases]
    return ruim + [f"{r['id']}: linha incompleta" for r in ls if None in r or not all(r.values()) or r["vale"] not in ("todos", "2D", "3D", "tradução")]


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    rs = [("ligações", ligacoes()), ("exigências", exigencias())]
    for p in sorted(S.glob("*.py")):
        if p.name != Path(__file__).name:
            r = subprocess.run([sys.executable, "-B", str(p), "--teste"], capture_output=True, text=True, encoding="utf-8", errors="replace", env={**os.environ, "PYTHONIOENCODING": "utf-8"})
            rs.append((p.name, [] if r.returncode == 0 and r.stdout.strip().endswith("ok") else [(r.stdout + r.stderr)[-1500:]]))
    for nome, ruim in rs:
        print("FALHOU" if ruim else "ok    ", nome, *ruim, sep="\n   " if ruim else " ")
    sys.exit(any(r for _, r in rs))
