"""Monta o instalador: compara a pasta original com a pasta pronta e leva só as diferenças.

python monta.py instalador.json       gera o Setup.exe        (modelo do arquivo: instalador.exemplo.json)
python monta.py --teste               instala, atualiza, interrompe, recusa e desinstala numa pasta de mentira
Só Windows: usa o csc.exe que já vem com ele. Caminhos do .json são relativos a ele.
"""
import fnmatch, hashlib, io, json, mmap, os, shutil, stat, subprocess, sys, tempfile, zipfile
from pathlib import Path

from delta import apply, make

AQUI = Path(__file__).resolve().parent
CSC = Path(os.environ.get("WINDIR", "C:/Windows")) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
SAVES = ["save*/*", "*.sav", "savedata*/*"]                # nunca entram, mesmo que a pasta pronta tenha
sha = lambda b: hashlib.sha256(b).hexdigest()
bate = lambda rel, padroes: any(fnmatch.fnmatch(rel.lower(), p.lower()) for p in padroes)


def abre(p):
    if p.stat().st_size < 100_000_000:
        return p.read_bytes()
    with open(p, "rb") as f:
        return mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)


def mudados(base, j):
    """(caminho, original ou None, novo, cópia de) de cada arquivo diferente; o que é novo e não foi declarado só gera aviso."""
    o, n = base / j["original"], base / j["pronto"]
    for p in (o, n):
        if not p.is_dir():
            sys.exit(f"não achei a pasta {p}")
    if not (o / j["exe"]).is_file():
        sys.exit(f"{j['exe']} não está em {o}")
    saves, apaga = SAVES + j.get("saves", []), j.get("limpa", []) + j.get("gerados", [])
    nomes = [p.relative_to(b).as_posix() for b in (o, n) for p in b.rglob("*") if p.is_file()]
    for r in [r for r in nomes if bate(r, saves)] + [p.replace("*", "1") for p in saves]:
        if bate(r, apaga):
            sys.exit(f"\"limpa\" ou \"gerados\" apagaria um save: {r}")
    for p in o.rglob("*"):
        if p.is_file() and bate(p.relative_to(o).as_posix(), j.get("gerados", [])):
            sys.exit(f"\"gerados\" apagaria um arquivo do jogo ao remover: {p.relative_to(o).as_posix()}")
    fora = SAVES + j.get("saves", []) + j.get("ignora", []) + j.get("gerados", []) + j.get("limpa", [])
    copias = j.get("copias", {})
    for p in sorted(n.rglob("*")):
        rel = p.relative_to(n).as_posix()
        if not p.is_file():
            continue
        if bate(rel, fora):
            if bate(rel, SAVES + j.get("saves", [])) and (o / rel).is_file() and (o / rel).read_bytes() != p.read_bytes():
                print(f"AVISO: {rel} mudou, mas parece save e ficou de fora; se é um modelo de save traduzido, levar com outro nome")
            continue
        novo, velho = abre(p), abre(o / rel) if (o / rel).is_file() else None
        if velho is not None:
            if len(velho) != len(novo) or velho[:] != novo[:]:
                yield rel, velho, novo, None
        elif rel in copias:
            if (o / copias[rel]).read_bytes() != novo[:]:
                sys.exit(f"{rel} não é igual a {copias[rel]}")
            yield rel, None, novo, copias[rel]
        elif bate(rel, j.get("novos", [])):
            yield rel, None, novo, None
        else:
            print(f"AVISO: {rel} é novo e não está em \"novos\": ficou de fora")


def monta(cfg, base):
    linhas, conf = [], []
    limpo = lambda *c: conf.append("\t".join(str(x).replace("\t", " ").replace("\n", " ") for x in c))
    if "idioma2" in cfg:
        limpo("lang2", *cfg["idioma2"])
    for k, v in {"title": cfg["titulo"], **cfg.get("textos", {})}.items():
        limpo("text", k, *v)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for j in cfg["jogos"]:
            limpo("game", j["id"], j["nome"], j["exe"], j.get("steam", ""))
            for t, k in (("clean", "limpa"), ("made", "gerados")):
                for p in j.get(k, []):
                    limpo(t, j["id"], p)
            for rel, velho, novo, fonte in mudados(base, j):
                tem = novo if fonte else velho if velho is not None else b""      # cópia: a base é o original, na máquina da pessoa
                d = make(tem, novo)
                if sha(apply(tem, d)) != sha(novo):
                    sys.exit(f"diferença de {rel} não refaz o arquivo")
                z.writestr(f"{len(linhas)}.bin", d)
                linhas.append("\t".join((j["id"], rel, "-" if velho is None else sha(velho), sha(novo), str(len(novo)), *([fonte] if fonte else []))))
                nota = "  <- quase tudo é byte novo: conferir se não está levando conteúdo do jogo" if velho is not None and len(d) > 1_000_000 and len(d) > len(novo) // 2 else ""
                print(f"{j['id']} {rel}: {len(velho or b'')} -> {len(novo)}, diferença {len(d)}{nota}")
        if not linhas:
            sys.exit("nada mudou entre as pastas")
        z.writestr("files.txt", "\n".join(linhas))
        z.writestr("config.txt", "\n".join(conf))
    exe = base / cfg["saida"]
    exe.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as t:
        p = Path(t) / "payload.zip"
        p.write_bytes(buf.getvalue())
        r = subprocess.run([str(CSC), "/nologo", "/target:winexe", "/optimize", "/platform:anycpu", f"/out:{exe}", f"/win32manifest:{AQUI / 'app.manifest'}", *([f"/win32icon:{base / cfg['icone']}"] if cfg.get("icone") else []),
                            "/r:System.IO.Compression.dll", "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", f"/resource:{p},payload", str(AQUI / "Setup.cs")], capture_output=True, text=True, errors="replace")
    if r.returncode:
        sys.exit(r.stdout + r.stderr)
    print(f"{exe}: {exe.stat().st_size} bytes, {len(linhas)} arquivos, sha256 {sha(exe.read_bytes())}")
    return exe


def teste():
    import ctypes
    raiz = Path(tempfile.mkdtemp(prefix="instalador_"))
    try:
        o, n, d = raiz / "original", raiz / "pronto", raiz / "jogo com espaço e ação 日本"
        poe = lambda b, m: [((b / k).parent.mkdir(parents=True, exist_ok=True), (b / k).write_bytes(v)) for k, v in m.items()]
        ve = lambda: {p.relative_to(d).as_posix(): p.read_bytes() for p in d.rglob("*") if p.is_file() and "_mod_" not in str(p)}
        velho = {"jogo.exe": b"MZ" + bytes(range(256)) * 400, "sub/A.DAT": b"abc" * 9000, "B.DAT": b""}
        mod = {"jogo.exe": b"MZ" + bytes(range(256)) * 300 + b"novo" + bytes(range(256)) * 100, "sub/A.DAT": b"abc" * 5000 + b"xyz", "B.DAT": b"cheio" * 99, "ddraw.dll": b"dll" * 50, "copia.DAT": velho["sub/A.DAT"], "fontes/nova/a.ttf": b"pasta que o jogo nao tem"}
        cfg = {"saida": "Setup.exe", "titulo": ["Test", "Teste"], "idioma2": ["pt", "Português"], "jogos": [{"id": "a", "nome": "Jogo A", "exe": "jogo.exe", "original": "original", "pronto": "pronto", "novos": ["ddraw.dll", "fontes/*"],
               "copias": {"copia.DAT": "sub/A.DAT"}, "limpa": ["Data/*.cm"], "gerados": ["mod.ini"]}, {"id": "b", "nome": "Jogo B", "exe": "outro.exe", "original": "original2", "pronto": "pronto2"}]}
        poe(raiz / "original2", {"outro.exe": b"x" * 99}); poe(raiz / "pronto2", {"outro.exe": b"y" * 99})
        poe(o, velho)

        def faz(m):
            shutil.rmtree(n, ignore_errors=True)
            poe(n, {**velho, **m, "save/1.sav": b"meu", "solto.txt": b"?"})
            return monta(cfg, raiz)

        def roda(acao, pare=None):
            r = subprocess.run([str(raiz / "Setup.exe"), acao, "a", str(d)], capture_output=True, env={**os.environ, **({"SETUP_STOP_AT": str(pare)} if pare else {})})
            return r.returncode, r.stdout.decode("cp850", "replace").strip()

        faz(mod)
        ini = {**velho, "save/1.sav": b"save", "Data/fica.txt": b"fica"}
        fim = {**ini, **mod}
        poe(d, ini)
        poe(d, {"Data/7.cm": b"velho"})
        assert roda("status") == (0, "original") and roda("install") == (0, "installed") and ve() == fim, roda("status")
        assert roda("install") == (0, "installed") and ve() == fim
        poe(d, {"mod.ini": b"ajustes", "Data/8.cm": b"velho"})
        assert roda("uninstall") == (0, "original") and ve() == ini and not (d / "_mod_backup").exists()
        assert roda("uninstall")[0] == 1 and ve() == ini
        # queda de energia em cada passo: instalar de novo termina, desinstalar de novo devolve
        for k in range(1, 2 * len(mod) + 1):
            roda("install", k)
            assert roda("install") == (0, "installed") and ve() == fim, k
            roda("uninstall", min(k, len(mod)))
            assert roda("uninstall")[0] in (0, 1) and ve() == ini, k
            roda("install", k)
            assert roda("uninstall")[0] in (0, 1) and ve() == ini, k         # parou no meio e a pessoa desistiu
            assert roda("install") == (0, "installed") and roda("uninstall") == (0, "original") and ve() == ini, k
        # versão nova por cima, e versão nova que deixou de mudar um arquivo
        roda("install")
        v2 = {**mod, "sub/A.DAT": b"segunda versao" * 80}
        faz(v2)
        assert roda("status") == (0, "other") and roda("install") == (0, "installed") and ve() == {**ini, **v2}
        faz({k: v for k, v in v2.items() if k != "B.DAT"})
        assert roda("install")[0] == 0 and roda("uninstall")[0] == 0 and ve() == ini
        # o que a pessoa mudou depois não se perde; arquivo de outro mod com o mesmo nome volta
        faz(mod)
        roda("install")
        poe(d, {"sub/A.DAT": b"mexi aqui"})
        assert roda("uninstall")[0] == 0 and ve() == ini and (d / "_mod_changed_files/sub/A.DAT").read_bytes() == b"mexi aqui"
        poe(d, {"ddraw.dll": b"de outra pessoa"})
        assert roda("install")[0] == 0 and roda("uninstall")[0] == 0 and ve() == {**ini, "ddraw.dll": b"de outra pessoa"}
        (d / "ddraw.dll").unlink()
        # só leitura
        for _ in range(2):
            for k in velho:
                os.chmod(d / k, stat.S_IREAD)
            assert roda("install")[0] == 0 and roda("install")[0] == 0 and roda("uninstall")[0] == 0 and ve() == ini
        for k in velho:
            os.chmod(d / k, stat.S_IWRITE)
        # jogo aberto: nada muda
        k32 = ctypes.windll.kernel32
        k32.CreateFileW.restype = ctypes.c_void_p

        def preso(acao):
            h = k32.CreateFileW(str(d / "jogo.exe"), 0x80000000, 1, None, 3, 0, None)
            r = roda(acao)
            k32.CloseHandle(ctypes.c_void_p(h))
            return r[0]
        assert preso("install") == 1 and ve() == ini and roda("install")[0] == 0 and preso("uninstall") == 1 and ve() == fim and roda("uninstall")[0] == 0 and ve() == ini
        poe(d, {"sub/A.DAT": b"versao desconhecida"})
        assert roda("install")[0] == 1 and ve() == {**ini, "sub/A.DAT": b"versao desconhecida"}
        assert subprocess.run([str(raiz / "Setup.exe"), "status", "b", str(d)]).returncode == 2
        for ruim in ({"limpa": ["*"]}, {"gerados": ["save/*"]}, {"gerados": ["*.DAT"]}):
            try:
                list(mudados(raiz, {**cfg["jogos"][0], **ruim}))
                raise AssertionError(ruim)
            except SystemExit as e:
                assert "apagaria" in str(e), e
        print("ok")
    finally:
        for p in raiz.rglob("*"):
            if p.is_file():
                os.chmod(p, stat.S_IWRITE)
        shutil.rmtree(raiz, ignore_errors=True)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    if sys.argv[1:] == ["--teste"]:
        teste()
    elif len(sys.argv) == 2:
        c = Path(sys.argv[1]).resolve()
        monta(json.loads(c.read_text("utf-8")), c.parent)
    else:
        sys.exit(__doc__)
