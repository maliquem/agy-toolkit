"""Painel de exigências de um recomp: o que falta, o que está provado e com quê. Só aceita "sim" com arquivo de prova.

python painel.py novo ARQ.tsv --tipo 2D|3D|2D+3D [--traducao]       cria a partir de assets/exigencias.tsv
python painel.py marca ARQ.tsv ID estado [--prova a.png;b.txt] [--nota "..."] [--ok "quem, data"]
        estados: falta, fazendo, nao_provado, parcial, sim, nao_se_aplica, espera_pessoa
python painel.py situacao ARQ.tsv [--exe jogo.exe]                   resumo e próximos itens; com --exe avisa prova mais velha que o programa
python painel.py --teste
"sim" e "parcial" pedem --prova com arquivo que existe (caminho relativo ao .tsv); "nao_se_aplica" pede --nota com o motivo medido.
"""
import csv, os, sys, tempfile, time
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent / "assets/exigencias.tsv"
COL = ["id", "fase", "item", "prova_pedida", "estado", "prova", "nota", "ok"]
ESTADOS = ["sim", "parcial", "nao_provado", "fazendo", "falta", "espera_pessoa", "nao_se_aplica"]


def le(p):
    with open(p, encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f, delimiter="\t", quoting=csv.QUOTE_NONE))


def grava(p, linhas):
    t = Path(str(p) + ".novo")
    limpo = lambda v: " ".join(str(v or "").split())
    t.write_text("\n".join("\t".join(limpo(r.get(c)) for c in COL) for r in [dict(zip(COL, COL)), *linhas]) + "\n", "utf-8")
    os.replace(t, p)


def novo(p, tipo, traducao=False):
    p = Path(p)
    if p.exists():
        sys.exit(f"{p} já existe: usar marca ou situacao")
    tipos = {"todos", *tipo.upper().split("+")} | ({"tradução"} if traducao else set())
    if not tipos & {"2D", "3D"}:
        sys.exit("--tipo: 2D, 3D ou 2D+3D")
    p.parent.mkdir(parents=True, exist_ok=True)
    grava(p, [dict(id=r["id"], fase=r["fase"], item=r["item"], prova_pedida=r["prova"], estado="falta") for r in le(BASE) if r["vale"] in tipos])


def marca(p, qual, estado, prova="", nota="", ok=""):
    if estado not in ESTADOS:
        sys.exit("estado: " + ", ".join(ESTADOS))
    linhas = le(p)
    r = next((r for r in linhas if r["id"].lower() == qual.lower()), None)
    if not r:
        sys.exit(f"{qual} não está em {p}")
    prova = prova or r["prova"]
    provas = [x.strip() for x in prova.split(";") if x.strip()]
    falta = [x for x in provas if not (Path(p).parent / x).is_file() or not (Path(p).parent / x).stat().st_size]
    if falta and estado in ("sim", "parcial"):
        sys.exit("prova que não existe ou está vazia: " + "; ".join(falta))
    if estado in ("sim", "parcial") and not provas:
        sys.exit(f'{qual}: "{estado}" pede --prova. Sem prova, o estado é nao_provado. Prova pedida: {r["prova_pedida"]}')
    if estado == "nao_se_aplica" and not (nota or r["nota"]):
        sys.exit(f"{qual}: nao_se_aplica pede --nota com o motivo medido")
    r.update(estado=estado, prova=";".join(provas), nota=nota or r["nota"], ok=ok or r["ok"])
    grava(p, linhas)


def situacao(p, exe=None):
    linhas, saida = le(p), []
    n = {e: sum(r["estado"] == e for r in linhas) for e in ESTADOS}
    saida.append(f"{len(linhas)} itens: " + ", ".join(f"{v} {k}" for k, v in n.items() if v))
    for r in linhas:
        for x in filter(None, r["prova"].split(";")):
            q = Path(p).parent / x
            if not q.is_file():
                saida.append(f"PROVA SUMIU  {r['id']}: {x}")
            elif exe and r["estado"] == "sim" and q.stat().st_mtime < Path(exe).stat().st_mtime:
                saida.append(f"PROVA ANTIGA {r['id']}: {x} é de antes do programa atual; conferir se a mudança alcança o item")
    aberto = [r for r in linhas if r["estado"] not in ("sim", "nao_se_aplica")]
    for r in [r for r in aberto if r["estado"] == "espera_pessoa"]:
        saida.append(f"ESPERA       {r['id']}: {r['item'][:90]} | {r['nota']}")
    fila = [r for r in aberto if r["estado"] != "espera_pessoa"]
    if fila:
        fase = min(int(r["fase"]) for r in fila)
        saida.append(f"Próximos (fase {fase}):")
        saida += [f"  {r['id']:4}{r['estado']:12} {r['item'][:110]} | prova: {r['prova_pedida']}" for r in fila if int(r["fase"]) == fase]
    elif not aberto:
        saida.append("Nada aberto.")
    return "\n".join(saida)


def teste():
    def recusa(*a, **k):
        try:
            marca(*a, **k)
        except SystemExit:
            return True
    with tempfile.TemporaryDirectory() as t:
        p, f, d = Path(t) / "docs/e.tsv", Path(t) / "docs/a.png", Path(t) / "x.exe"
        novo(p, "2D")
        ids = [r["id"] for r in le(p)]
        assert "A11" in ids and "A17" not in ids and "T1" not in ids and len(ids) == len(set(ids))
        assert recusa(p, "A1", "sim") and recusa(p, "A1", "sim", prova="a.png") and recusa(p, "A1", "nao_se_aplica") and recusa(p, "ZZ", "falta") and recusa(p, "A1", "ok")
        f.write_bytes(b"x")
        marca(p, "a1", "sim", prova="a.png", nota="com\ttab e\nlinha")
        a1 = next(r for r in le(p) if r["id"] == "A1")
        assert a1["estado"] == "sim" and a1["nota"] == "com tab e linha" and len(le(p)) == len(ids)
        d.write_bytes(b"x")
        os.utime(f, (time.time() - 99, time.time() - 99))
        assert "PROVA ANTIGA A1" in situacao(p, d) and "PROVA" not in situacao(p)
        f.unlink()
        assert "PROVA SUMIU" in situacao(p) and recusa(p, "A1", "sim")
        marca(p, "A1", "falta")
    print("ok")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8"), sys.stderr.reconfigure(encoding="utf-8")
    a = sys.argv[1:]
    op = {}
    if "--help" in a or a and a[-1].startswith("--") and a[-1] not in ("--teste", "--traducao"):
        sys.exit(__doc__)
    while any(x.startswith("--") and x != "--teste" for x in a):
        i = next(i for i, x in enumerate(a) if x.startswith("--") and x != "--teste")
        k = a.pop(i)[2:]
        op[k] = True if k == "traducao" else a.pop(i)
    if a == ["--teste"]:
        teste()
    elif a[:1] == ["novo"] and len(a) == 2:
        novo(a[1], op.get("tipo", ""), "traducao" in op)
        print(situacao(a[1]))
    elif a[:1] == ["marca"] and len(a) == 4:
        marca(*a[1:], **op)
    elif a[:1] == ["situacao"] and len(a) == 2:
        print(situacao(a[1], op.get("exe")))
    else:
        sys.exit(__doc__)
