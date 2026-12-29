"""Confere o pacote inteiro da skill em paralelo: ligações, exigências, o --teste de cada programa e a compilação dos shaders. python testa_tudo.py [--base]
--base também compila assets/kit-ddraw e roda o autoteste dela (precisa do compilador de references/ferramentas.md; ~2 min)."""
import csv, ctypes, os, re, shutil, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

S = Path(__file__).resolve().parent
R = S.parent
A = R / "assets"


def ligacoes():
    ruim = []
    textos = [R / "SKILL.md", *(R / "references").glob("*.md"), *(R / "assets/modelos").glob("*.md")]
    for f in textos:
        t = f.read_text("utf-8")
        for x in re.findall(r"(?<![\w/-])(?:references|scripts|assets)/[\w./-]+\.\w+", t):
            if not (R / x).is_file():
                ruim.append(f"{f.name} cita {x}, que não existe")
        if re.search(r"\b[A-Z]:\\(?!Jogos|src\\?(jogo)?\W|Users\\\W|\.\.\.)", t):
            ruim.append(f"{f.name}: caminho de uma máquina só")
    skill_md = (R / "SKILL.md").read_text("utf-8")
    ruim += [f"references/{f.name} não está na tabela da SKILL.md" for f in (R / "references").glob("*.md") if f"references/{f.name}" not in skill_md]
    return ruim, "ligações"


def exigencias():
    with open(A / "exigencias.tsv", encoding="utf-8") as fh:
        ls = list(csv.DictReader(fh, delimiter="\t", quoting=csv.QUOTE_NONE))
    ids = [r["id"] for r in ls]
    fases = set(re.findall(r"^### (\d+)\.", (R / "SKILL.md").read_text("utf-8"), re.M))
    ruim = [f"id repetido: {i}" for i in {i for i in ids if ids.count(i) > 1}]
    ruim += [f"{r['id']}: fase {r['fase']} não existe na SKILL.md" for r in ls if r["fase"] not in fases]
    ruim += [f"{r['id']}: linha incompleta" for r in ls if None in r or not all(r.values()) or r["vale"] not in ("todos", "2D", "3D", "tradução")]
    exig_md = (R / "references/EXIGENCIAS.md").read_text("utf-8")
    for i in ids:
        if not re.search(rf"\*\*{re.escape(i)}\b", exig_md):
            ruim.append(f"{i}: ausente em references/EXIGENCIAS.md")
    return ruim, "exigências"


def shader(arq, nome, alvo):
    d = ctypes.WinDLL("d3dcompiler_47")
    fonte, cod, erro = arq.read_bytes(), ctypes.c_void_p(), ctypes.c_void_p()
    hr = d.D3DCompile(fonte, ctypes.c_size_t(len(fonte)), None, None, None, nome.encode(), alvo.encode(), 1 << 15, 0, ctypes.byref(cod), ctypes.byref(erro))
    if hr < 0:
        tab = ctypes.cast(ctypes.cast(erro, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
        return ctypes.string_at(ctypes.WINFUNCTYPE(ctypes.c_void_p, ctypes.c_void_p)(tab[3])(erro)).decode(errors="replace") if erro else hex(hr & 0xFFFFFFFF)


def shaders():
    ruim, n = [], 0
    for arq in sorted((A / "shaders-3d").glob("*.hlsl")):
        for nome in re.findall(r"^\s*(?:void|float4)\s+((?:vs|ps)4?_\w+)\s*\(", arq.read_text("utf-8"), re.M):
            e = shader(arq, nome, nome[:2] + ("_4_0" if nome[2] == "4" else "_3_0"))
            n += 1
            if e:
                ruim.append(f"{arq.name} {nome}: {e}")
    return ruim or ([] if n else ["nenhum shader achado"]), f"{n} shaders"


def programa(p):
    r = subprocess.run([sys.executable, "-B", str(p), "--teste"], capture_output=True, text=True, encoding="utf-8", errors="replace", env={**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONDONTWRITEBYTECODE": "1"})
    return ([] if r.returncode == 0 and r.stdout.strip().endswith("ok") else [(r.stdout + r.stderr)[-1500:]]), p.name


def base():
    """Numa cópia em pasta temporária: caminho curto (o CMake para perto de 260 letras) e a skill continua limpa."""
    git = shutil.which("git")
    sh = next((str(p) for p in (Path(git).parents[1] / "bin/sh.exe", Path(git).parents[2] / "bin/sh.exe") if p.exists()), None) if git else None
    with tempfile.TemporaryDirectory(prefix="kit") as d:
        shutil.copytree(A / "kit-ddraw", Path(d) / "k", ignore=shutil.ignore_patterns("build"))
        r = subprocess.run([sh or shutil.which("sh") or "sh", "compila.sh"], cwd=Path(d) / "k", capture_output=True, text=True, errors="replace")
    return ([] if r.returncode == 0 else [(r.stdout + r.stderr)[-1500:]]), "base compilada"


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    ps = [p for p in [*sorted(S.glob("*.py")), A / "instalador/delta.py", A / "instalador/monta.py"] if p.name == "delta.py" or '"--teste"' in p.read_text("utf-8") and p.name != Path(__file__).name]
    with ThreadPoolExecutor(6) as t:
        fs = [t.submit(ligacoes), t.submit(exigencias)] + [t.submit(programa, p) for p in ps] + [t.submit(shaders)] + ([t.submit(base)] if "--base" in sys.argv else [])
        rs = [f.result() for f in fs]
    for ruim, nome in rs:
        print("FALHOU" if ruim else "ok    ", nome, *ruim)
    sys.exit(any(r for r, _ in rs))
