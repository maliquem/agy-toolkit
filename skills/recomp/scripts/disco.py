"""Raio-X de imagem de console, só leitura: console, executáveis, módulos, vídeos e o que vai dar trabalho. Só biblioteca padrão.

python disco.py raiox IMAGEM [--saida PASTA] [--fundo] [--soma]
        .cue, .bin, .iso, .img, ROM ou executável. --saida grava RAIOX.md e raiox.json. --fundo procura código dentro dos pacotes grandes (lê tudo).
        --soma calcula o SHA-1 da imagem.
python disco.py extrai IMAGEM PASTA [--so "*.IRX;SYSTEM.CNF"]      a PASTA tem de estar vazia ou não existir
python disco.py --teste
"""
import array, fnmatch, hashlib, json, re, struct, sys, tempfile
from collections import Counter
from pathlib import Path

SINC = b"\0" + b"\xff" * 10 + b"\0"
JR_RA = struct.pack("<I", 0x03E00008)
VIDEO = {".STR", ".PSS", ".XA", ".IKI", ".SFD", ".MPG", ".M2V", ".DSI", ".BIK", ".THP", ".MOV", ".PMF"}
COMPACTADA = {b"MComprHD": "CHD (chdman extractcd ou extractdvd)", b"CISO": "CSO/CISO", b"RVZ\x01": "RVZ (Dolphin, converter para ISO)", b"WIA\x01": "WIA (Dolphin)", b"WBFS": "WBFS"}


class Erro(Exception):
    pass


def le_cue(p):
    b = Path(p).read_bytes()
    try:
        return b.decode("utf-8-sig")
    except UnicodeDecodeError:
        return b.decode("cp1252", "replace")


def faixas_do_cue(p):
    """Todos os arquivos que o .cue cita: um por faixa, em muitas cópias."""
    p = Path(p)
    nomes = [a or b for a, b in re.findall(r'^\s*FILE\s+(?:"([^"]+)"|(\S+))', le_cue(p), re.I | re.M)] if p.suffix.lower() == ".cue" else [p.name]
    return [p.parent / n for n in dict.fromkeys(nomes)]


class Imagem:
    def __init__(self, p):
        p = Path(p)
        if p.suffix.lower() == ".cue":
            t = le_cue(p)
            faixas = re.findall(r'FILE\s+(?:"([^"]+)"|(\S+))[^\n]*\n\s*TRACK\s+\d+\s+(\S+)', t, re.I)
            dados = next((a or b for a, b, modo in faixas if modo.upper().startswith("MODE")), None)
            if not dados:
                raise Erro(f"{p.name}: nenhuma faixa de dados no .cue")
            self.faixas = len(re.findall(r"^\s*TRACK\s", t, re.I | re.M))
            p = p.parent / dados
            if not p.is_file():
                raise Erro(f"o .cue pede {p.name}, que não está na pasta")
        else:
            self.faixas = None
        self.p, self.f, self.tam = p, open(p, "rb"), p.stat().st_size
        self.passo, self.desvio = 2048, 0
        ini = self.f.read(12)
        for m, nome in COMPACTADA.items():
            if ini.startswith(m):
                self.f.close()
                raise Erro(f"imagem compactada: {nome}. Converter para .iso ou .cue/.bin antes")
        if ini == SINC:
            self.f.seek(16 * 2352)
            s = self.f.read(32)
            self.passo, self.desvio = 2352, 16 if len(s) > 15 and s[15] == 1 else 24
        self.iso = self.le(16, 6)[1:] == b"CD001"

    def cru(self, pos, n):
        self.f.seek(pos)
        return self.f.read(n)

    def le(self, setor, n):
        """n bytes de dados a partir de um setor lógico."""
        if self.passo == 2048:
            return self.cru(setor * 2048, n)
        b = self.cru(setor * self.passo, -(-n // 2048) * self.passo)
        return b"".join(b[i + self.desvio:i + self.desvio + 2048] for i in range(0, len(b), self.passo))[:n]

    def pedacos(self, setor, n, tam=1 << 22):
        while n > 0:
            b = self.le(setor, min(n, tam))
            if not b:
                return
            yield b
            setor, n = setor + tam // 2048, n - len(b)

    def forma2(self, setor, n):
        """Filme e som do CD-XA usam setor de 2324 bytes: lidos como 2048 saem estragados."""
        if self.desvio != 24:
            return False
        return any(self.cru((setor + i) * 2352 + 18, 1)[:1] and self.cru((setor + i) * 2352 + 18, 1)[0] & 0x20 for i in range(min(32, -(-n // 2048))))

    def arquivos(self):
        r = self.le(16, 2048)[156:190]
        saida, vistos = [], set()

        def anda(setor, n, pre, fundo):
            if setor in vistos or fundo > 16:
                return
            vistos.add(setor)
            d, i = self.le(setor, n), 0
            while i < len(d):
                t = d[i]
                if not t:
                    i = (i // 2048 + 1) * 2048
                    continue
                e = d[i:i + t]
                i += t
                if len(e) < 34:
                    continue
                nome = e[33:33 + e[32]].decode("latin-1").split(";")[0]
                if nome in ("\0", "\x01", ""):
                    continue
                s, m = struct.unpack_from("<I", e, 2)[0], struct.unpack_from("<I", e, 10)[0]
                if e[25] & 2:
                    anda(s, m, pre + nome + "/", fundo + 1)
                else:
                    saida.append((pre + nome, s, m))
        anda(struct.unpack_from("<I", r, 2)[0], struct.unpack_from("<I", r, 10)[0], "", 0)
        return saida


def mips(b):
    """Contagens que medem o trabalho num trecho de código MIPS de 32 bits, ordem do PS1 e do PS2."""
    a = array.array("I")
    a.frombytes(b[:len(b) // 4 * 4])
    if sys.byteorder != "little":
        a.byteswap()
    c = Counter()
    for x in a:
        op = x >> 26
        if op == 0:
            f = x & 63
            if f == 8:
                c["retornos" if x >> 21 & 31 == 31 else "saltos_por_registrador"] += 1
            elif f == 9:
                c["chamadas_por_registrador"] += 1
            elif f == 12:
                c["syscalls"] += 1
        elif op == 3:
            c["chamadas_diretas"] += 1
        elif op == 18:
            c["cop2_gte_ou_vu0"] += 1
    return dict(c)


def elf(b):
    """Cabeçalho, seções e símbolos de função de um ELF de 32 bits; None se não for."""
    if b[:4] != b"\x7fELF" or len(b) < 52 or b[4] != 1:
        return None
    o = "<" if b[5] == 1 else ">"
    tipo, maq, _, ent, ph, sh, _, _, pt, pn, st, sn, _ = struct.unpack_from(o + "HHIIIIIHHHHHH", b, 16)
    r = {"formato": "ELF", "maquina": maq, "tipo": hex(tipo), "entrada": hex(ent), "carrega": [], "funcoes_com_nome": 0, "_texto": []}
    for i in range(pn):
        if ph + i * pt + 32 <= len(b):
            t, off, va, _, fs, ms, fl, _ = struct.unpack_from(o + "8I", b, ph + i * pt)
            if t == 1:
                r["carrega"].append({"endereco": hex(va), "arquivo": fs, "memoria": ms, "executa": bool(fl & 1)})
                r["_texto"].append((off, fs))
    for i in range(sn):
        if st >= 40 and sh + i * st + 40 <= len(b):
            _, t, _, _, off, sz, _, _, _, es = struct.unpack_from(o + "10I", b, sh + i * st)
            if t == 2 and es >= 16:
                r["funcoes_com_nome"] += sum(b[off + k + 12] & 15 == 2 for k in range(0, min(sz, len(b) - off) // es * es, es))
    return r


def executavel(b):
    if b[:8] == b"PS-X EXE" and len(b) >= 2048:
        ent, carga, tam = struct.unpack_from("<I", b, 16)[0], *struct.unpack_from("<II", b, 24)
        pilha = struct.unpack_from("<I", b, 48)[0]
        r = {"formato": "PS-X EXE", "entrada": hex(ent), "carga": hex(carga), "tamanho_texto": hex(tam), "pilha": hex(pilha), "codigo": mips(b[2048:2048 + tam])}
        if len(b) - 2048 < tam:
            r["aviso"] = "arquivo menor que o tamanho do cabeçalho"
        return r
    r = elf(b)
    if r:
        texto = r.pop("_texto")
        if r["maquina"] == 8:
            c = Counter()
            for off, n in texto:
                c.update(mips(b[off:off + n]))
            r["codigo"] = dict(c)
    return r


def rom(im):
    """Console pelo cabeçalho, para o que não é ISO9660 de PlayStation. (console, detalhes) ou None."""
    h, s = im.cru(0, 0x800), im.le(0, 0x200)
    txt = lambda b: b.split(b"\0")[0].decode("ascii", "replace").strip()
    ordem = {b"\x80\x37\x12\x40": ".z64, ordem certa", b"\x37\x80\x40\x12": ".v64, bytes trocados de 2 em 2: converter para .z64", b"\x40\x12\x37\x80": ".n64, ordem invertida: converter para .z64"}.get(h[:4])
    if ordem:
        return "N64", {"ordem": ordem, "nome": h[0x20:0x34].decode("ascii", "replace").strip() if h[0] == 0x80 else ""}
    if h[0x1C:0x20] == b"\xc2\x33\x9f\x3d" or h[0x18:0x1C] == b"\x5d\x1c\x9e\xa3":
        return ("GameCube" if h[0x1C:0x20] == b"\xc2\x33\x9f\x3d" else "Wii"), {"id": txt(h[:6] + b"\0"), "nome": txt(h[0x20:0x60])}
    if s.startswith(b"SEGA SEGASATURN"):
        return "Saturn", {"serial": s[0x20:0x2A].decode("ascii", "replace").strip()}
    if s.startswith(b"SEGA SEGAKATANA"):
        return "Dreamcast", {"serial": s[0x40:0x4A].decode("ascii", "replace").strip()}
    if h[0x100:0x104] == b"SEGA":
        return "Mega Drive", {"nome": h[0x150:0x180].decode("ascii", "replace").strip()}
    if h[:4] == b"NES\x1a":
        return "NES", {"mapeador": h[6] >> 4 | h[7] & 0xF0, "PRG_KB": h[4] * 16, "CHR_KB": h[5] * 8}
    if len(h) > 0xBD and h[0xB2] == 0x96 and h[4:8] == b"\x24\xff\xae\x51":
        return "GBA", {"nome": txt(h[0xA0:0xAC] + b"\0"), "id": txt(h[0xAC:0xB0] + b"\0")}
    if h[0x100:0x104] in (b"NCSD", b"NCCH"):
        return "3DS", {}
    if h[0x100:0x104] == b"HEAD" or h[:4] == b"PFS0":
        return "Switch", {}
    if h[:4] == b"XEX2":
        return "Xbox 360", {"executavel": "XEX2"}
    for base in (0, 0x2080000, 0xFD90000, 0x18300000):
        if im.cru(base + 0x10000, 20) == b"MICROSOFT*XBOX*MEDIA":
            return ("Xbox ou Xbox 360"), {"particao": hex(base), "nota": "default.xbe = Xbox; default.xex = Xbox 360"}
    if im.p.suffix.lower() in (".sfc", ".smc"):
        return "SNES", {"cabecalho_de_copiador": im.tam % 1024 == 512}
    e = executavel(h)
    if e:
        e = executavel(im.cru(0, im.tam)) if im.tam < 1 << 26 else e
        return ("PS1" if e["formato"] == "PS-X EXE" else "PS2" if e["maquina"] == 8 else "?"), {"executavel": e}


def raiox(caminho, fundo=False, soma=False):
    im = Imagem(caminho)
    try:
        return analisa(im, fundo, soma)
    finally:
        im.f.close()


def analisa(im, fundo, soma):
    r = {"arquivo": im.p.name, "tamanho": im.tam, "setor": im.passo, "console": None, "avisos": []}
    if im.faixas:
        r["faixas"] = im.faixas
    if soma:
        im.f.seek(0)
        r["sha1"] = hashlib.file_digest(im.f, "sha1").hexdigest()
    if im.passo == 2352 and im.tam % 2352:
        r["avisos"].append("tamanho não é múltiplo de 2352: imagem cortada ou com subcanal")
    if not im.iso:
        achou = rom(im)
        if not achou:
            raise Erro("console não reconhecido: nem ISO9660 nem cabeçalho conhecido")
        r["console"], r["detalhes"] = achou
        return r
    fs = im.arquivos()
    nomes = {n.upper(): (n, s, m) for n, s, m in fs}
    r["arquivos"], r["volume"] = len(fs), im.le(16, 72)[40:72].decode("ascii", "replace").strip()
    fim = max((s + -(-m // 2048) for _, s, m in fs), default=0)
    if fim * im.passo > im.tam:
        r["avisos"].append(f"a lista de arquivos vai além do fim da imagem ({fim * im.passo - im.tam} bytes): imagem cortada ou com arquivos de tamanho falso")
    cnf, boot = nomes.get("SYSTEM.CNF"), None
    if cnf:
        t = im.le(cnf[1], cnf[2]).decode("ascii", "replace")
        chaves = {k.upper(): v.strip() for k, v in re.findall(r"^\s*(\w+)\s*=\s*([^\r\n]+)", t, re.M)}
        r["system_cnf"] = chaves
        b = chaves.get("BOOT2") or chaves.get("BOOT")
        r["console"] = "PS2" if "BOOT2" in chaves else "PS1" if b else None
        if b:
            boot = re.sub(r"^cdrom0?:[\\/]*", "", b.split(";")[0].split()[0], flags=re.I).replace("\\", "/")
    elif "PSX.EXE" in nomes:
        r["console"], boot = "PS1", "PSX.EXE"
    if not r["console"]:
        r["console"] = "PS3" if any(n.startswith("PS3_GAME/") for n in nomes) else "PSP" if any(n.startswith("PSP_GAME/") for n in nomes) else (rom(im) or ("?",))[0]
        r["avisos"].append("sem SYSTEM.CNF de PlayStation: só o básico foi lido")
    if boot:
        m = re.search(r"([A-Z]{4})[_-]?(\d{3})\.?(\d{2})", boot.upper())
        if m:
            r["serial"] = f"{m[1]}-{m[2]}{m[3]}"
            r["regiao"] = {"U": "EUA", "E": "Europa", "P": "Japão", "J": "Japão", "A": "Ásia", "K": "Coreia"}.get(m[1][2], "?")
        if boot.upper() in nomes:
            n, s, t = nomes[boot.upper()]
            b = im.le(s, t)
            r["principal"] = {"nome": n, "tamanho": t, "sha1": hashlib.sha1(b).hexdigest(), **(executavel(b) or {"formato": "desconhecido"})}
        else:
            r["avisos"].append(f"SYSTEM.CNF aponta para {boot}, que não está no disco")
    ext, exes, mods, codigo, dentro, pulados = Counter(), [], [], [], [], []
    for n, s, t in fs:
        x = Path(n).suffix.upper()
        ext[x or "(sem)"] += 1
        if not t or x in VIDEO:
            continue
        ini = im.le(s, 64)
        if ini[:8] == b"PS-X EXE" or ini[:4] == b"\x7fELF":
            e = executavel(im.le(s, min(t, 1 << 26))) or {"formato": "ELF que não é de 32 bits"}
            (mods if x == ".IRX" or e.get("tipo") == "0xff80" else exes).append({"nome": n, "tamanho": t, "sha1": hashlib.sha1(im.le(s, t)).hexdigest(), **e})
        elif re.fullmatch(r"IOPRP\d*\.IMG", Path(n).name, re.I):
            r["sistema_iop"] = n
        elif r["console"] in ("PS1", "PS2") and t > 1 << 22 and not fundo:
            pulados.append(n)
        elif r["console"] in ("PS1", "PS2"):
            pos, janela = 0, Counter()
            for b in im.pedacos(s, t):
                janela.update((m.start() + pos) >> 16 for m in re.finditer(re.escape(JR_RA), b) if m.start() % 4 == 0)
                dentro += [{"nome": n, "posicao": hex(pos + m.start()), "tipo": "PS-X EXE" if m[0][:1] == b"P" else "ELF"} for m in re.finditer(rb"PS-X EXE|\x7fELF\x01\x01\x01", b)]
                pos += len(b)
            # retorno de função a cada 4 KB ou menos, por janela de 64 KB: dado comum não tem isso, e pacote grande não esconde
            densas = sorted(j for j, q in janela.items() if q >= 8 and min(t - (j << 16), 1 << 16) / q <= 4096)
            if densas:
                codigo.append({"nome": n, "tamanho": t, "retornos": sum(janela[j] for j in densas), "codigo_KB": len(densas) * 64, "de": hex(densas[0] << 16), "ate": hex(min(t, densas[-1] + 1 << 16))})
    r.update(extensoes=dict(ext.most_common(20)), executaveis=[e for e in exes if e["nome"].upper() != (boot or "").upper()], modulos=mods, parece_codigo=sorted(codigo, key=lambda c: -c["tamanho"]), dentro_de_pacotes=dentro[:200],
             videos=[n for n, _, _ in fs if Path(n).suffix.upper() in VIDEO][:100], maiores=[{"nome": n, "tamanho": t} for n, _, t in sorted(fs, key=lambda a: -a[2])[:5]])
    p = r.get("principal", {})
    c, av = p.get("codigo", {}), r["avisos"]
    total = sum(t for _, _, t in fs) or 1
    if p.get("formato") == "ELF":
        av.append(f"{p['funcoes_com_nome']} funções com nome no executável: usar" if p["funcoes_com_nome"] else "executável sem nomes de função: limites pelo Ghidra")
    if p.get("formato") == "PS-X EXE" and p["tamanho"] < 300_000 and (exes or codigo):
        av.append("executável de abertura pequeno: o jogo deve estar em outro arquivo, talvez no mesmo endereço")
    if codigo or len(exes) > 1:
        av.append(f"código carregado em pedaços: {len(codigo)} arquivos parecem overlay e {len(r['executaveis'])} são outros executáveis inteiros")
    if pulados:
        av.append(f"{len(pulados)} arquivos com mais de 4 MB não foram abertos por dentro: --fundo procura código neles")
    if r["maiores"] and r["maiores"][0]["tamanho"] > total * .5 and Path(r["maiores"][0]["nome"]).suffix.upper() not in VIDEO:
        av.append(f"{r['maiores'][0]['nome']} tem {r['maiores'][0]['tamanho'] * 100 // total}% do disco: pacote próprio, pode esconder código")
    if c.get("saltos_por_registrador", 0) + c.get("chamadas_por_registrador", 0) > 300:
        av.append(f"{c.get('saltos_por_registrador', 0)} saltos e {c.get('chamadas_por_registrador', 0)} chamadas por registrador: prever tabelas e entradas a descobrir")
    return r


def texto(r):
    L = [f"# Raio-X: {r['arquivo']}", "", f"Console: {r['console']}. Serial: {r.get('serial', '?')}. Região: {r.get('regiao', '?')}. {r['tamanho']} bytes, setor de {r['setor']}" + (f", {r['faixas']} faixa(s) no .cue" if r.get("faixas") else "") + "."]
    L += [f"SHA-1 da imagem: `{r['sha1']}`"] if "sha1" in r else []
    if r["avisos"]:
        L += ["", "## O que pesa", *("- " + a for a in r["avisos"])]
    if "detalhes" in r:
        L += ["", "## Cabeçalho", *(f"- {k}: {v}" for k, v in r["detalhes"].items())]
    if "principal" in r:
        L += ["", "## Executável principal", *(f"- {k}: {v}" for k, v in r["principal"].items())]
    for k, t in (("executaveis", "Outros executáveis"), ("parece_codigo", "Parece código (candidatos a overlay)"), ("modulos", "Módulos do processador de E/S"), ("dentro_de_pacotes", "Executáveis dentro de outros arquivos")):
        if r.get(k):
            L += ["", f"## {t}: {len(r[k])}", *(f"- `{e['nome']}` " + ", ".join(f"{a} {b}" for a, b in e.items() if a not in ("nome", "codigo", "carrega", "maquina")) for e in r[k][:40])]
            L += [f"- e mais {len(r[k]) - 40} em raiox.json"] if len(r[k]) > 40 else []
    if "arquivos" in r:
        L += ["", "## Disco", f"- {r['arquivos']} arquivos: " + ", ".join(f"{n} {e}" for e, n in r["extensoes"].items()), f"- vídeos: {len(r['videos'])}", *([f"- sistema do processador de E/S: `{r['sistema_iop']}`"] if "sistema_iop" in r else []), *(f"- maior: `{m['nome']}` {m['tamanho']}" for m in r["maiores"])]
    return "\n".join(L) + "\n"


def extrai(caminho, destino, so="*"):
    im, destino = Imagem(caminho), Path(destino)
    if not im.iso:
        raise Erro("sem sistema de arquivos ISO9660 para extrair")
    if destino.exists() and any(destino.iterdir()):
        raise Erro(f"{destino} não está vazia")
    padroes, n = [p.strip().upper() for p in so.split(";") if p.strip()], 0
    for nome, s, t in im.arquivos():
        if not any(fnmatch.fnmatch(nome.upper(), p) or fnmatch.fnmatch(nome.upper().rsplit("/", 1)[-1], p) for p in padroes):
            continue
        alvo = destino.joinpath(*(re.sub(r'[<>:"\\|?*\x00-\x1f]', "_", x) for x in nome.split("/") if x not in ("", ".", "..")))
        alvo.parent.mkdir(parents=True, exist_ok=True)
        bruto = im.forma2(s, t)
        feito = 0
        with open(alvo, "wb") as f:
            if bruto:
                for i in range(-(-t // 2048)):
                    feito += 2048 if f.write(im.cru((s + i) * 2352 + 16, 2336)) == 2336 else 0
                feito = min(feito, t)
            else:
                for b in im.pedacos(s, t):
                    f.write(b)
                    feito += len(b)
        if feito < t:
            print(f"CORTADO  {nome}: {feito} de {t} bytes")
        if bruto:
            print(f"CD-XA    {nome}: gravado com 2336 bytes por setor (cabeçalho + dados)")
        n += 1
    im.f.close()
    return n


def faz_iso(arqs, bruto=False):
    """Imagem mínima para o teste: um diretório raiz e os arquivos."""
    def reg(nome, s, n, d=0):
        b = nome.encode("latin-1") if isinstance(nome, str) else nome
        r = bytearray(33 + len(b) + (len(b) + 1) % 2)
        r[0], r[25], r[32] = len(r), d, len(b)
        struct.pack_into("<I", r, 2, s), struct.pack_into("<I", r, 10, n)
        r[33:33 + len(b)] = b
        return bytes(r)
    setor, raiz, corpo = 19, reg(b"\0", 18, 2048, 2) + reg(b"\x01", 18, 2048, 2), b""
    for n, b in arqs.items():
        raiz += reg(n + ";1", setor, len(b))
        corpo += b.ljust(-(-len(b) // 2048) * 2048, b"\0")
        setor += -(-len(b) // 2048)
    pvd = bytearray(b"\x01CD001\x01".ljust(2048, b"\0"))
    pvd[40:72] = b"TESTE".ljust(32)
    pvd[156:190] = reg(b"\0", 18, 2048, 2)
    d = b"\0" * 32768 + bytes(pvd) + b"\0" * 2048 + raiz.ljust(2048, b"\0") + corpo
    return b"".join(SINC + b"\0\0\0\x02" + b"\0" * 8 + d[i:i + 2048] + b"\0" * 280 for i in range(0, len(d), 2048)) if bruto else d


def teste():
    cod = struct.pack("<5I", 0x0C000010, 0, 0x00400008, 0x0040F809, 0x4A000000) + JR_RA * 20
    psx = bytearray(b"PS-X EXE".ljust(2048, b"\0")) + cod.ljust(2048, b"\0")
    struct.pack_into("<I", psx, 16, 0x80011000), struct.pack_into("<II", psx, 24, 0x80010000, 2048)
    sim = struct.pack("<IIIBBH", 0, 0x100000, 8, 0x12, 0, 1) + struct.pack("<IIIBBH", 0, 0, 0, 1, 0, 1)
    e = b"\x7fELF\x01\x01\x01".ljust(16, b"\0") + struct.pack("<HHIIIIIHHHHHH", 2, 8, 1, 0x100008, 52, 300, 0, 52, 32, 1, 40, 1, 0) + struct.pack("<8I", 1, 100, 0x100000, 0, len(cod), 256, 5, 4)
    e = (e.ljust(100, b"\0") + cod).ljust(300, b"\0") + struct.pack("<10I", 0, 2, 0, 0, 340, 32, 0, 0, 4, 16) + sim
    with tempfile.TemporaryDirectory() as t:
        t = Path(t)
        for bruto in (False, True):
            (t / "a.bin").write_bytes(faz_iso({"SYSTEM.CNF": b"BOOT = cdrom:\\SLPS_123.45;1\r\nTCB = 4\r\n", "SLPS_123.45": bytes(psx), "MAPA.OVL": cod * 40, "FOTO.TIM": bytes(range(256)) * 20, "PAC.DAT": b"\0" * 64 + bytes(psx)}, bruto))
            (t / "a.cue").write_text('FILE "a.bin" BINARY\n  TRACK 01 MODE2/2352\n    INDEX 01 00:00:00\n')
            r = raiox(t / ("a.cue" if bruto else "a.bin"))
            assert (r["console"], r["serial"], r["regiao"], r["setor"]) == ("PS1", "SLPS-12345", "Japão", 2352 if bruto else 2048), r
            assert r["principal"]["entrada"] == "0x80011000" and r["principal"]["codigo"] == {"chamadas_diretas": 1, "saltos_por_registrador": 1, "chamadas_por_registrador": 1, "cop2_gte_ou_vu0": 1, "retornos": 20}, r["principal"]
            assert [c["nome"] for c in r["parece_codigo"]] == ["PAC.DAT", "MAPA.OVL"] and r["dentro_de_pacotes"] == [{"nome": "PAC.DAT", "posicao": "0x40", "tipo": "PS-X EXE"}], r
            assert not any("cortada" in a for a in r["avisos"]) and "MAPA.OVL" in texto(r)
            d = t / f"x{bruto}"
            assert extrai(t / "a.bin", d, "slps*;*.tim") == 2 and (d / "SLPS_123.45").read_bytes() == bytes(psx) and (d / "FOTO.TIM").read_bytes() == bytes(range(256)) * 20
        (t / "b.iso").write_bytes(faz_iso({"SYSTEM.CNF": b"BOOT2 = cdrom0:\\SLUS_200.01;1\nVER = 1.00\n", "SLUS_200.01": e, "SOM.IRX": e, "Z.DAT": b"z"})[:-2048])
        r = raiox(t / "b.iso", soma=True)
        assert r["console"] == "PS2" and r["principal"]["funcoes_com_nome"] == 1 and r["principal"]["codigo"]["retornos"] == 20 and [m["nome"] for m in r["modulos"]] == ["SOM.IRX"] and len(r["sha1"]) == 40, r
        assert any("cortada" in a for a in r["avisos"])
        (t / "c.z64").write_bytes(b"\x80\x37\x12\x40".ljust(0x20, b"\0") + b"JOGO".ljust(2000))
        assert raiox(t / "c.z64")["console"] == "N64"
        (t / "g.exe").write_bytes(bytes(psx))
        assert raiox(t / "g.exe")["console"] == "PS1"
        (t / "h.bin").write_bytes(faz_iso({"SYSTEM.CNF": b"BOOT=cdrom:\\slus_123.45;1", "SLUS_123.45": bytes(psx), "GRANDE.DAT": b"\x07" * 3_000_000 + cod * 700 + b"\x07" * 900_000}))
        r = raiox(t / "h.bin", fundo=True)
        assert not r["executaveis"] and [c["nome"] for c in r["parece_codigo"]] == ["GRANDE.DAT"] and int(r["parece_codigo"][0]["de"], 16) <= 3_000_000 < int(r["parece_codigo"][0]["ate"], 16), r
        (t / "música.bin").write_bytes(b"x")
        (t / "i.cue").write_bytes('FILE "música.bin" BINARY\n TRACK 01 AUDIO\nFILE "h.bin" BINARY\n  TRACK 02 MODE1/2048\n'.encode("cp1252"))
        assert raiox(t / "i.cue")["console"] == "PS1" and [f.name for f in faixas_do_cue(t / "i.cue")] == ["música.bin", "h.bin"]
        xa = bytearray(faz_iso({"A.STR": b"\1" * 2048 * 40}, True))
        for i in range(19, 59):
            xa[i * 2352 + 18] = 0x20
        (t / "j.bin").write_bytes(xa[:-2352 * 10])
        assert extrai(t / "j.bin", t / "xj") == 1 and (t / "xj/A.STR").stat().st_size == 30 * 2336
        for nome, b in (("d.chd", b"MComprHD".ljust(4096, b"\0")), ("e.bin", b"\x01" * 4096), ("f.bin", b"")):
            (t / nome).write_bytes(b)
            try:
                raiox(t / nome)
                raise AssertionError(nome)
            except Erro:
                pass
    print("ok")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8"), sys.stderr.reconfigure(encoding="utf-8")
    a, op = sys.argv[1:], {}
    for k in ("--fundo", "--soma"):
        if k in a:
            a.remove(k)
            op[k[2:]] = True
    pares = {}
    for k in ("--saida", "--so"):
        if k in a[:-1]:
            i = a.index(k)
            a.pop(i)
            pares[k[2:]] = a.pop(i)
    try:
        if a == ["--teste"]:
            teste()
        elif a[:1] == ["raiox"] and len(a) == 2:
            r = raiox(a[1], **op)
            if "saida" in pares:
                d = Path(pares["saida"])
                d.mkdir(parents=True, exist_ok=True)
                (d / "RAIOX.md").write_text(texto(r), "utf-8")
                (d / "raiox.json").write_text(json.dumps(r, ensure_ascii=False, indent=1), "utf-8")
            print(texto(r))
        elif a[:1] == ["extrai"] and len(a) == 3:
            print(extrai(a[1], a[2], pares.get("so", "*")), "arquivos")
        else:
            sys.exit(__doc__)
    except (Erro, OSError) as e:
        sys.exit(f"erro: {e}")
