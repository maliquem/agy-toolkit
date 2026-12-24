"""Procura no pacote o que não pode sair: coisas do jogo, da BIOS e de quem fez. Precisa de numpy.

python confere_pacote.py PACOTE [--disco IMAGEM]...      pasta ou .zip; --disco compara o conteúdo com o disco (pode repetir)
python confere_pacote.py --teste
Sai 1 com qualquer ERRO. Trecho igual ao disco com menos de 2 KB por arquivo vira AVISO: tabela comum de biblioteca aparece nos dois lados.
Não enxerga código recompilado sem os nomes das funções nem dado do jogo recomprimido, convertido ou cifrado (textura em PNG, som em OGG): isso se confere lendo a lista de arquivos.
"""
import io, re, sys, tempfile, zipfile
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from disco import SINC, Erro, Imagem, faixas_do_cue, faz_iso  # noqa: E402

EXT = {".iso", ".cue", ".chd", ".img", ".cso", ".rvz", ".wbfs", ".irx", ".xex", ".xbe", ".dol", ".rel", ".z64", ".n64", ".v64", ".gba", ".sfc", ".smc", ".nes", ".mcd", ".mcr", ".ps2", ".pst", ".p2s", ".rqabuf", ".pdb"}
NOME = [(r"(^|/)(generated|\.git|disc)/", "pasta de trabalho"), (r"(^|/)overlay_captures[^/]*\.json$", "captura de código do jogo"), (r"(^|/)(SCPH|PS\d{2}-|ps2-\d)[^/]*\.(bin|rom\d?)$", "BIOS"),
        (r"(^|/)S[LC][UEPKA][SMJDXT][_-]?\d{3}\.?\d{2}$", "executável do jogo"), (r"(^|/)saves?/.+", "save"), (r"(^|/)(settings|state)\.toml$|(^|/)keybinds\.ini$", "configuração de quem fez")]
CAMINHO = re.compile(rb"[A-Za-z]:[\\/]+(?!Users[\\/]+runner(?:admin)?[\\/])(?:Users|src|dev|projects|home)[\\/]+[\w .\\/-]{2,80}|/(?:home|Users)/(?!runner(?:admin)?/)[\w.-]+/[\w./-]{2,80}", re.I)
FUNCAO = re.compile(rb"(?:func|fn|sub|entry|ovl)_(?:0x)?[0-9A-Fa-f]{8}(?![0-9A-Fa-f])")
MINIMO = 2048


def itens(p):
    """(nome, bytes) de cada arquivo, entrando em .zip dentro de .zip."""
    def zipa(z, pre=""):
        for i in z.infolist():
            if not i.is_dir():
                b = z.read(i)
                yield pre + i.filename.replace("\\", "/"), b
                if b[:4] == b"PK\x03\x04" and i.filename.lower().endswith(".zip"):
                    yield from zipa(zipfile.ZipFile(io.BytesIO(b)), pre + i.filename + "/")
    p = Path(p)
    if p.is_dir():
        for f in sorted(p.rglob("*")):
            if f.is_file():
                yield f.relative_to(p).as_posix(), f.read_bytes()
                if f.suffix.lower() == ".zip" and zipfile.is_zipfile(f):
                    yield from zipa(zipfile.ZipFile(f), f.name + "/")
    else:
        yield from zipa(zipfile.ZipFile(p))


class Disco:
    """Amostra de 8 bytes a cada passo do disco; o pacote é varrido em toda posição e cada achado é conferido em 64 bytes."""

    def __init__(self, caminho):
        self.im = Imagem(caminho)
        n = self.im.tam // self.im.passo
        self.passo = 64 if n < 500_000 else 256
        ks, ps = [], []
        for s in range(0, n, 2048):
            b = self.im.le(s, 2048 * 2048)
            b = np.frombuffer(b[:len(b) // self.passo * self.passo], np.uint8).reshape(-1, self.passo)[:, :8]
            bom = (np.diff(np.sort(b, 1), axis=1) != 0).sum(1) >= 5  # seis valores diferentes: fora zeros e rampas
            ks.append(np.ascontiguousarray(b[bom]).view("<u8").ravel().copy())
            ps.append(np.flatnonzero(bom) + s * 2048 // self.passo)
        k, p = np.concatenate(ks), np.concatenate(ps)
        o = np.argsort(k, kind="stable")
        self.k, self.p = k[o], p[o]
        self.f = np.zeros(1 << 27, bool)
        self.f[self.h(self.k)] = True

    @staticmethod
    def h(k):
        return (k * np.uint64(0x9E3779B97F4A7C15) >> np.uint64(37)).astype(np.int64)

    def iguais(self, b):
        """(bytes do arquivo que também estão no disco, primeira posição no arquivo, posição no disco)"""
        if len(b) < 64 or not len(self.k):
            return 0, None, None
        a, blocos, onde = np.frombuffer(b, np.uint8), set(), None
        for d in range(8):
            v = np.frombuffer(b, "<u8", (len(b) - d) // 8, d)
            c = np.flatnonzero(self.f[self.h(v)])
            i = np.minimum(np.searchsorted(self.k, v[c]), len(self.k) - 1)
            m = self.k[i] == v[c]
            pos, i = c[m] * 8 + d, i[m]
            for x, y in list(zip(pos.tolist(), i.tolist()))[::max(1, len(pos) // 4000)]:
                for z in range(y, min(y + 8, len(self.k))):
                    if self.k[z] != self.k[y]:
                        break
                    q = int(self.p[z]) * self.passo
                    t = b[x:x + 64]
                    if len(t) == 64 and len(set(t)) >= 16 and self.im.le(q // 2048, q % 2048 + 64)[q % 2048:] == t:
                        blocos.add(x // self.passo)
                        onde = min(onde or (x, q), (x, q))
                        break
        return len(blocos) * self.passo, *(onde or (None, None))


def confere(pacote, discos=()):
    erros, avisos, nomes, n = [], [], [], 0
    # cada faixa do .cue pode ser um arquivo: a música do CD também é do jogo
    discos = [f for d in discos for f in faixas_do_cue(d)]
    ds = [Disco(d) for d in discos]
    for nome, b in itens(pacote):
        n += len(b)
        nomes.append(nome)
        x, livre = Path(nome).suffix.lower(), nome.lower().endswith("openbios.bin")
        if x in EXT:
            erros.append(f"{nome}: tipo que não vai no pacote")
        for r, q in NOME:
            if re.search(r, nome, re.I):
                erros.append(f"{nome}: {q}")
        if b[:8] == b"PS-X EXE" or b[:4] == b"XEX2" or b[:8] == b"MComprHD" or b[:12] == SINC or b[32769:32774] == b"CD001" or b[:4] == b"\x7fELF" and b[18:20] in (b"\x08\0", b"\0\x08", b"\0\x14"):
            erros.append(f"{nome}: conteúdo de executável ou imagem de console")
        if not livre and (b"Sony Computer Entertainment Inc" in b and len(b) in (1 << 19, 1 << 22)):
            erros.append(f"{nome}: BIOS de console")
        if x in (".7z", ".rar", ".gz", ".xz", ".zst", ".cab") or b[:6] in (b"7z\xbc\xaf\x27\x1c", b"Rar!\x1a\x07"):
            avisos.append(f"{nome}: compactado que não foi aberto; extrair e conferir")
        f = len(set(FUNCAO.findall(b)))
        if f > 50:
            erros.append(f"{nome}: {f} nomes de função por endereço: código do jogo recompilado")
        achado = CAMINHO.search(b) or CAMINHO.search(b[::2]) or CAMINHO.search(b[1::2])
        if achado:
            erros.append(f"{nome}: caminho do computador de quem fez: {achado[0][:90].decode('latin-1')}")
        for d, disco in [] if livre else zip(ds, discos):
            t, x0, q = d.iguais(b)
            if t:
                (erros if t >= MINIMO else avisos).append(f"{nome}: cerca de {t} bytes iguais aos de {Path(disco).name} (a partir de 0x{x0:x}; no disco, 0x{q:x})")
    baixo = [Path(x).name.lower() for x in nomes]
    if not any(re.match(r"(licen[sc]e|licen[cç]a|copying|third.?party)", x) for x in baixo):
        erros.append("nenhum arquivo de licença no pacote")
    if not any(re.match(r"third.?party|terceiros|notice|credits|cr[eé]ditos", x) for x in baixo):
        avisos.append("sem lista de licenças de terceiros (THIRD_PARTY.txt): SDL, runtime e fontes pedem")
    if "openbios.bin" in baixo and not any("openbios" in x and "licen" in x for x in baixo):
        erros.append("openbios.bin sem o arquivo de licença dela")
    for d in ds:
        d.im.f.close()
    if not nomes:
        erros.append("pacote vazio")
    if not ds:
        avisos.append("sem --disco: o conteúdo não foi comparado com o jogo")
    return erros, avisos, len(nomes), n


def teste():
    g = np.random.default_rng(1)
    jogo = g.integers(0, 256, 300_000, np.uint8).tobytes()
    with tempfile.TemporaryDirectory() as t:
        t = Path(t)
        for bruto in (False, True):
            (t / "d.bin").write_bytes(faz_iso({"JOGO.DAT": jogo}, bruto))
            p = t / f"p{bruto}"
            (p / "bios").mkdir(parents=True)
            (p / "LICENSE").write_text("MIT")
            (p / "THIRD_PARTY.txt").write_text("SDL")
            (p / "jogo.exe").write_bytes(b"MZ" + g.integers(0, 256, 200_000, np.uint8).tobytes() + b"\0" * 9000)
            assert confere(p, [t / "d.bin"])[:2] == ([], []), confere(p, [t / "d.bin"])
            (p / "a.dat").write_bytes(b"xyz" + jogo[1001:9001])
            (p / "b.dat").write_bytes(b"Q" * 77 + jogo[5000:5600])
            (p / "c.exe").write_bytes(b"\0" * 50 + r"C:\Users\fulano\projeto\x.pdb".encode("utf-16-le") + b"/home/runner/work/llvm/x.cpp" + rb"C:\Users\runneradmin\x\y.rs")
            (p / "d.exe").write_bytes(b"".join(b"func_%08X\0" % i for i in range(60)))
            (p / "SLUS_123.45").write_bytes(b"PS-X EXE")
            (p / "bios/openbios.bin").write_bytes(jogo[:5000])
            with zipfile.ZipFile(p / "z.zip", "w") as z:
                z.write(p / "a.dat", "fundo/a.dat")
            e, a, n, _ = confere(p, [t / "d.bin"])
            assert sorted(x.split(":")[0] for x in e) == ["SLUS_123.45", "SLUS_123.45", "a.dat", "c.exe", "d.exe", "openbios.bin sem o arquivo de licença dela", "z.zip", "z.zip/fundo/a.dat"], e
            assert len(a) == 1 and a[0].startswith("b.dat") and n == 11, (a, n)
            q = t / f"q{bruto}"
            q.mkdir()
            (q / "LICENSE").write_text("x"), (q / "NOTICE").write_text("x")
            (q / "r.exe").write_bytes(rb"C:\Users\runneradmin\x\y.rs")
            (q / "rom.dat").write_bytes(b"Sony Computer Entertainment Inc.".ljust(1 << 19, b"\1"))
            (q / "m.dat").write_bytes(jogo[7:9000][::-1])
            (q / "n.7z").write_bytes(b"7z\xbc\xaf\x27\x1c")
            (t / "som.bin").write_bytes(jogo[::-1])
            (t / "d.cue").write_text('FILE "d.bin" BINARY\n TRACK 01 MODE2/2352\nFILE "som.bin" BINARY\n TRACK 02 AUDIO\n')
            e, a, _, _ = confere(q, [t / "d.cue"])
            assert sorted(x.split(":")[0] for x in e) == ["m.dat", "rom.dat"] and a[0].startswith("n.7z"), (e, a)
            (t / "d.chd").write_bytes(b"MComprHD" + jogo)
            try:
                confere(q, [t / "d.chd"])
                raise AssertionError("aceitou CHD")
            except Erro:
                pass
            with zipfile.ZipFile(t / "p.zip", "w") as z:
                z.write(p / "a.dat", "a.dat")
            assert len(confere(t / "p.zip", [t / "d.bin"])[0]) == 2
    print("ok")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8"), sys.stderr.reconfigure(encoding="utf-8")
    a, ds = sys.argv[1:], []
    while "--disco" in a[:-1]:
        i = a.index("--disco")
        a.pop(i)
        ds.append(a.pop(i))
    if a == ["--teste"]:
        teste()
    elif len(a) == 1 and Path(a[0]).exists():
        try:
            e, v, n, t = confere(a[0], ds)
        except (Erro, OSError, zipfile.BadZipFile) as x:
            sys.exit(f"erro: {x}")
        print(*("ERRO   " + x for x in e), *("AVISO  " + x for x in v), f"{n} arquivos, {t} bytes: {len(e)} erros, {len(v)} avisos", sep="\n")
        sys.exit(bool(e))
    else:
        sys.exit(__doc__)
