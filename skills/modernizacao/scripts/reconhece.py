"""Reconhece um jogo antigo de PC sem abrir nem mudar nada: programa, motor, API de imagem, som, vídeo, proteção, textos, mídia e a rota de entrada sugerida.

python reconhece.py PASTA_DO_JOGO [--saida PASTA]     grava RECONHECIMENTO.md e reconhecimento.json (sem --saida, só mostra)
python reconhece.py --teste
Só leitura, só biblioteca padrão. O que sai aqui é pista: confirmar com o jogo aberto antes de escrever no plano.
"""
import collections, hashlib, json, math, re, struct, sys, tempfile, uuid
from pathlib import Path

IMAGEM = {"ddraw.dll": "DirectDraw", "d3d8.dll": "Direct3D 8", "d3d9.dll": "Direct3D 9", "d3d10.dll": "Direct3D 10", "d3d11.dll": "Direct3D 11", "d3d12.dll": "Direct3D 12",
          "opengl32.dll": "OpenGL", "vulkan-1.dll": "Vulkan", "glide.dll": "Glide", "glide2x.dll": "Glide", "glide3x.dll": "Glide", "sdl.dll": "SDL 1", "sdl2.dll": "SDL 2", "sdl3.dll": "SDL 3", "d3drm.dll": "Direct3D Retained"}
OUTRAS = {"som": {"dsound.dll": "DirectSound", "winmm.dll": "WinMM", "mss32.dll": "Miles", "bass.dll": "BASS", "openal32.dll": "OpenAL", "xaudio2_7.dll": "XAudio2", "fmod": "FMOD", "msacm32.dll": "ACM"},
          "vídeo": {"binkw32.dll": "Bink", "bink2w32.dll": "Bink 2", "smackw32.dll": "Smacker", "avifil32.dll": "AVI", "msvfw32.dll": "Video for Windows", "quartz.dll": "DirectShow", "libvlc.dll": "VLC"},
          "entrada": {"dinput.dll": "DirectInput", "dinput8.dll": "DirectInput 8", "xinput1_3.dll": "XInput", "xinput9_1_0.dll": "XInput", "xinput1_4.dll": "XInput"}}
# (nome, padrão de arquivo, o que fazer)
MOTORES = [("RPG Maker 2000/2003", r"(^|/)rpg_rt\.(exe|ldb)$", "motor pronto: EasyRPG Player ou patches próprios da comunidade"), ("RPG Maker XP/VX/Ace", r"(^|/)rgss\d+\w*\.dll$|\.rgss(ad|2a|3a)$", "motor pronto: mkxp-z"),
           ("RPG Maker MV/MZ", r"js/(rpg|rmmz)_core\.js$", "JavaScript: plugins do próprio motor"), ("Unity", r"(^|/)unityplayer\.dll$|_data/(mainData|globalgamemanagers)$", "BepInEx ou MelonLoader, não esta base"),
           ("Unreal", r"\.(utx|upk|uasset)$|(^|/)engine\.u$", "arquivos .ini do motor e proxy de Direct3D"), ("Ren'Py", r"\.rpyc?$|(^|/)renpy/", "Python aberto: editar o próprio jogo"), ("KiriKiri", r"\.xp3$", "motor de visual novel aberto; proxy só para a janela"),
           ("NScripter", r"(^|/)nscript\.dat$|(^|/)arc\d*\.nsa$", "ONScripter roda o jogo"), ("GameMaker", r"(^|/)data\.win$", "ferramentas próprias do GameMaker"), ("Wolf RPG", r"\.wolf$", "ferramentas próprias do Wolf RPG"),
           ("Macromedia Director", r"\.(dxr|dcr|cxt)$", "vídeo preso a 640x480: wrapper de imagem"), ("Gamebryo", r"\.(nif|kfm)$|(^|/)\w*ni(main|dx9renderer)\w*\.dll$", "proxy de Direct3D 9; HUD em Scaleform se houver .gfx"), ("RenderWare", r"\.(rws|txd|dff)$", "proxy de Direct3D 8 ou 9"),
           ("DOSBox embutido", r"(^|/)dosbox[^/]*\.(exe|conf)$", "jogo de DOS: ver a rota DOS"), ("ScummVM embutido", r"(^|/)scummvm\.exe$", "motor aberto: mudar no ScummVM, não no jogo"), ("Godot", r"\.pck$", "motor moderno aberto"), ("Flash: o jogo inteiro (AIR) ou só o HUD em Scaleform", r"\.(swf|gfx)$", "jogo inteiro: Ruffle ou projetor; só o HUD: escala e fonte mudam nos .swf"),
           ("Source/GoldSrc", r"(^|/)hl2?\.exe$|\.(vpk|gcf)$", "consoles e .cfg do motor"), ("id Tech", r"(^|/)pak\d\.(pak|pk3|pk4)$", "procurar port de código aberto")]
PROTECAO = [("StarForce", rb"\.sforce|StarForce|protect\.dll"), ("SafeDisc", rb"BoG_ \*90\.0|stxt774|stxt371|secdrv\.sys|drvmgt\.dll"), ("SecuROM", rb"\.securom|SecuROM|CMS16\.DLL|CMT_95"), ("LaserLock", rb"LASERLOK|:\\\\LASERLOK"),
            ("Steam stub", rb"\.bind\0"), ("Themida/WinLicense", rb"\.themida|\.winlice"), ("VMProtect", rb"\.vmp0"), ("UPX (só compactado)", rb"UPX0\0"), ("ASPack (só compactado)", rb"\.aspack\0"), ("PECompact (só compactado)", rb"PEC2")]
ENVOLTORIOS = {"dgvoodoo.conf": "dgVoodoo2", "cnc-ddraw config.exe": "cnc-ddraw", "ddraw.ini": "cnc-ddraw ou parecido", "dxvk.conf": "DXVK", "reshade.ini": "ReShade", "dxwrapper.ini": "DxWrapper", "dxwnd.ini": "DxWnd", "aqrit.cfg": "Aqrit ddraw", "sound.dll": "", "d3d9.ini": "algum proxy de Direct3D 9"}
MAGIA = [("DDS", b"DDS "), ("PNG", b"\x89PNG"), ("BMP", b"BM"), ("JPG", b"\xff\xd8\xff"), ("GIF", b"GIF8"), ("PSD", b"8BPS"), ("RIFF", b"RIFF"), ("OGG", b"OggS"), ("Bink", b"BIK"), ("Bink 2", b"KB2"), ("Smacker", b"SMK"), ("MPEG", b"\0\0\x01\xba"),
         ("MP3", b"ID3"), ("MIDI", b"MThd"), ("ZIP", b"PK\3\4"), ("RAR", b"Rar!"), ("CAB", b"MSCF"), ("InstallShield", b"ISc("), ("TrueType", b"\0\1\0\0\0"), ("OpenType", b"OTTO")]
GUIDS = {"DirectDraw 2": "b3a6f3e0-2b43-11cf-a2de-00aa00b93356", "DirectDraw 4": "9c59509a-39bd-11d1-8c4a-00c04fd930c5", "DirectDraw 7": "15e65ec0-3b9c-11d2-b92f-00609797ea5b", "Direct3D 1": "3bba0080-2421-11cf-a31a-00aa00b93356",
         "Direct3D 2": "6aae1ec1-662a-11d0-889d-00aa00bbb76a", "Direct3D 3": "bb223240-e72b-11d0-a9b4-00aa00c0993e", "Direct3D 7": "f5049e77-4861-11d2-a407-00a0c90629a8"}
# nomes do Windows dentro da pasta do jogo: wrapper ou mod, não o jogo
DO_SISTEMA = {*IMAGEM, "dxgi.dll", "winmm.dll", "version.dll", "dinput.dll", "dinput8.dll", "dsound.dll", "winhttp.dll", "xinput1_3.dll"} - {"sdl.dll", "sdl2.dll", "sdl3.dll", "glide.dll", "glide2x.dll", "glide3x.dll"}
INTERMEDIARIA = re.compile(r"(^|/)(sdl|libvlc|glide|d3dx|bink|smack|mss|fmod|bass|avcodec|steam_api|quartz)", re.I)    # usam a API por conta própria: não dizem como o jogo desenha
TEXTO = {".txt", ".ini", ".cfg", ".csv", ".tsv", ".json", ".xml", ".lua", ".msg", ".evt", ".scp", ".script", ".dat", ".str", ".tbl", ".ks", ".js"}


def pe(b):
    """O que interessa de um executável ou DLL; None se não for PE."""
    if b[:2] != b"MZ" or len(b) < 64:
        return None
    o = struct.unpack_from("<I", b, 60)[0]
    if b[o:o + 4] != b"PE\0\0":
        return {"tipo": "NE (Windows de 16 bits)" if b[o:o + 2] == b"NE" else "LE/LX" if b[o:o + 2] in (b"LE", b"LX") else "MZ (DOS)", "importa": {}, "bits": 16}
    maq, nsec, data, _, _, topt, car = struct.unpack_from("<HHIIIHH", b, o + 4)
    opt = o + 24
    mais = struct.unpack_from("<H", b, opt)[0] == 0x20B
    dirs = opt + (112 if mais else 96)
    base = struct.unpack_from("<Q" if mais else "<I", b, opt + (24 if mais else 28))[0]
    secs = []
    for i in range(nsec):
        p = opt + topt + 40 * i
        nome, vs, va, rs, ro = struct.unpack_from("<8sIIII", b, p)
        secs.append((nome.rstrip(b"\0").decode("latin1"), va, max(vs, rs), ro, rs, struct.unpack_from("<I", b, p + 36)[0]))

    def off(rva):
        for _, va, tam, ro, rs, _ in secs:
            if va <= rva < va + tam and rva - va < rs:
                return ro + rva - va

    def texto(rva):
        q = off(rva)
        return "" if q is None else b[q:b.find(b"\0", q)].decode("latin1")
    importa = {}
    for indice, passo, campo, nomes in ((1, 20, 12, 0), (13, 32, 4, 16)):                 # normais e atrasadas
        rva = struct.unpack_from("<I", b, dirs + 8 * indice)[0] if dirs + 8 * indice + 8 <= opt + topt else 0
        q = off(rva) if rva else None
        while q is not None and q + passo <= len(b):
            dll = struct.unpack_from("<I", b, q + campo)[0]
            if not dll:
                break
            lista = struct.unpack_from("<I", b, q + nomes)[0] or struct.unpack_from("<I", b, q + 16)[0]
            fs, t, larg = [], off(lista), 8 if mais else 4
            while t is not None and t + larg <= len(b) and len(fs) < 4000:
                v = int.from_bytes(b[t:t + larg], "little")
                if not v:
                    break
                fs.append(f"#{v & 0xFFFF}" if v >> (larg * 8 - 1) else texto((v & 0x7FFFFFFF) + 2))
                t += larg
            nome = texto(dll).lower()
            if nome:
                importa[nome] = fs
            q += passo
    codigo = [(b[ro:ro + rs], n) for n, _, _, ro, rs, c in secs if c & 0x20000000 and rs]

    def entropia(x):
        n = len(x)
        return -sum(v / n * math.log2(v / n) for v in collections.Counter(x).values()) if n else 0
    return {"tipo": "PE", "bits": 64 if maq == 0x8664 else 32, "data": data, "base": hex(base), "grande": bool(car & 0x20), "dll": bool(car & 0x2000), "importa": importa, "secoes": [s[0] for s in secs],
            "entropia": round(max((entropia(c[:1 << 20]) for c, _ in codigo), default=0), 2),
            "tamanhos": {str(v): sum(c.count(struct.pack("<I", v)) for c, _ in codigo) for v in (320, 200, 240, 640, 480, 800, 600, 1024, 768, 1280)}}


def codificacao(b):
    """Página de código mais provável de um texto, ou None. Pela frequência das letras comuns de cada língua, porque quase tudo decodifica em GBK."""
    if b[:3] == b"\xef\xbb\xbf":
        return "utf-8"
    if b[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return "utf-16"
    if sum(c > 127 for c in b) < 40:
        return None
    binario = b.count(0) > len(b) // 50      # tabela de ponteiros com falas no meio: só os trechos que decodificam inteiros
    trechos = [m for m in re.split(rb"[\x00-\x08\x0b\x0c\x0e-\x1f]+", b) if len(m) >= 8 and sum(c > 127 for c in m) >= 6] if binario else []
    melhor, nota = None, 0.0
    comuns = {"utf-8": None, "cp932": "のをにはがでとたしてい", "gbk": "的了是我不一有在人这你", "big5": "的了是我不一有在人這你", "cp949": "이다는을가에의고하나지"}
    for cp, letras in comuns.items():
        t = b.decode(cp, "ignore")
        if binario:
            t = ""
            for m in trechos:
                try:
                    t += m.decode(cp)
                except UnicodeDecodeError:
                    pass
            if cp == "utf-8":
                if len([c for c in t if ord(c) > 0x2E00]) > 40:
                    return "utf-8"
                continue
        if cp == "utf-8":
            try:
                b[:-4].decode(cp)
                return "utf-8"
            except UnicodeDecodeError:
                continue
        alto = [c for c in t if ord(c) > 0x2E00]
        v = sum(c in letras for c in alto) / max(1, len(alto))
        if len(alto) > 20 and v > nota:
            melhor, nota = cp, v
    return melhor if nota > 0.04 else None


def rota(r):
    """(rota, motivo) em ordem de preferência."""
    im, p = set(r["imagem"]) or set(r["talvez"]), r["principal"]
    saidas = []
    for m, _, dica in r["motores"]:
        saidas.append((f"motor conhecido: {m}", dica))
    if any(m.startswith(("DOSBox", "ScummVM")) for m, *_ in r["motores"]):
        return saidas
    if p and p["bits"] == 16:
        saidas.append(("DOS ou Windows de 16 bits", "DOSBox Staging ou port aberto; entrada por opengl32.dll ao lado do emulador"))
    if "Direct3D 9" in im:
        saidas.append(("proxy de d3d9.dll", "dispositivo interceptado; efeitos depois da cena 3D e antes da interface"))
    elif "Direct3D 8" in im:
        saidas.append(("proxy de d3d8.dll com ponte para Direct3D 9", "o 8 não tem profundidade legível nem ps_3_0; DXVK também cobre o 8"))
    elif "DirectDraw" in im:
        if r["tem_3d"]:
            saidas.append(("ddraw.dll com Direct3D antigo", "pede Direct3D 1 a 7: ver se é cena 3D de verdade ou só retângulos na placa. 3D: dgVoodoo2 para ver rodando e proxy próprio que traduz para Direct3D 11. Só retângulos: assets/kit-ddraw pode servir de começo"))
        else:
            saidas.append(("assets/kit-ddraw", "a base pronta serve se o jogo desenha em 640x480 de 8 ou 16 bits; outro tamanho pede mexer no presenter" + ("; cita DirectDraw 7, que a base ainda não responde e que costuma vir com Direct3D 7: ver se há cena 3D" if "DirectDraw 7" in r["versoes"] else "")))
    if im & {"SDL 1", "SDL 2", "SDL 3"}:
        saidas.append(("trocar a SDL pela nossa que repassa à original", "SDL2.dll nossa + SDL2_orig.dll copiada do jogo da própria pessoa"))
    if im & {"Direct3D 10", "Direct3D 11", "Direct3D 12", "Vulkan"}:
        saidas.append(("proxy de dxgi.dll ou d3d11.dll", "jogo já moderno: quase sempre só janela, controle e efeitos"))
    elif "OpenGL" in im and not saidas:
        saidas.append(("proxy de opengl32.dll", "troca o SwapBuffers"))
    if not im and p and p["bits"] == 32:
        saidas.append(("GDI", "imagem por StretchDIBits/BitBlt: DLL carregada por winmm.dll, version.dll ou dinput8.dll e troca de importação"))
    for n in r["protecao"]:
        if "compactado" in n:
            saidas.append((f"{n}: código só aparece na memória", "ganchos depois da descompactação; nunca no arquivo"))
        elif not n.startswith("Steam stub"):
            saidas.append((f"{n}: não alterar o executável", "ganchos só em DLLs não protegidas ao lado; se nada couber sem mexer na proteção, parar e avisar a pessoa"))
    return saidas


def reconhece(pasta):
    pasta = Path(pasta).resolve()
    arqs = [p for p in pasta.rglob("*") if p.is_file()]
    assert arqs, f"{pasta} está vazia"
    rel = {p: p.relative_to(pasta).as_posix() for p in arqs}
    r = {"pasta": pasta.name, "arquivos": len(arqs), "bytes": sum(p.stat().st_size for p in arqs)}
    exes, dlls, presentes = [], {}, []
    for p in arqs:
        if p.suffix.lower() in (".exe", ".dll", ".com", ".bin", ".icd") and p.stat().st_size < 300 << 20:
            b = p.read_bytes()
            i = pe(b)
            if not i:
                continue
            i.update(arquivo=rel[p], tamanho=len(b), sha256=hashlib.sha256(b).hexdigest(), protecao=[n for n, q in PROTECAO if re.search(q, b)], versoes=[n for n, g in GUIDS.items() if uuid.UUID(g).bytes_le in b],
                     cadeias=sorted({m.decode("latin1").lower() for m in re.findall(rb"(?i)\b[\w\-]{3,20}\.dll\b", b)} | {m.decode() for m in re.findall(rb"Direct(?:Draw|3D|Input|Sound)\w*Create\w*", b)}))
            if i.get("dll"):
                (presentes.append(rel[p]) if p.name.lower() in DO_SISTEMA else dlls.__setitem__(rel[p], i))
            else:
                exes.append(i)
    fora = re.compile(r"unins|setup|inst(all|\.exe)|config|launch|crash|redist|dxsetup|vcredist|patch|update|regist|dxwnd|sysinfo|support", re.I)
    exes.sort(key=lambda i: (bool(fora.search(i["arquivo"])), i["arquivo"].count("/"), -len(set(i["importa"]) & set(IMAGEM)), -i["tamanho"]))
    r["programas"], r["principal"] = exes, exes[0] if exes else None
    p = r["principal"]
    # o motor pode morar numa DLL do jogo: só as que o programa importa ou cita, e as delas
    usadas, fila = [], [p] if p else []
    por_nome = {Path(k).name.lower(): v for k, v in dlls.items()}
    while fila:
        i = fila.pop()
        usadas.append(i)
        for n in {*i["importa"], *i["cadeias"]}:
            d = por_nome.pop(n, None)
            if d:
                fila.append(d)
    r["modulos"] = [i["arquivo"] for i in usadas]
    acha = lambda tab: sorted({v for i in usadas for n in {*i["importa"], *i["cadeias"]} for k, v in tab.items() if n.startswith(k)})
    r["imagem"], r["talvez"] = {}, {}
    for i in usadas:
        if i is not p and INTERMEDIARIA.search(i["arquivo"]):
            continue
        for k, v in IMAGEM.items():                                         # importada é certeza; só citada pode ser teste de versão
            if k in i["importa"]:
                r["imagem"].setdefault(v, []).append(i["arquivo"])
            elif k in i["cadeias"]:
                r["talvez"].setdefault(v, []).append(i["arquivo"])
    r["talvez"] = {k: v for k, v in r["talvez"].items() if k not in r["imagem"]}
    r["versoes"] = sorted({v for i in usadas if i is p or not INTERMEDIARIA.search(i["arquivo"]) for v in i["versoes"]})
    r["presentes"] = presentes
    for c, t in OUTRAS.items():
        r[c] = acha(t)
    r["cadeias"] = sorted({c for i in usadas for c in i["cadeias"] if not c.endswith(".dll")})
    r["tem_3d"] = any(v.startswith("Direct3D") for v in r["versoes"])
    r["protecao"] = [f"{q} em {i['arquivo']}" for i in usadas for q in i["protecao"]]
    r["motores"] = [(m, next(n for n in rel.values() if re.search(q, n, re.I)), d) for m, q, d in MOTORES if any(re.search(q, n, re.I) for n in rel.values())]
    nomes = {n.lower().rsplit("/", 1)[-1] for n in rel.values()}
    r["envoltorios"] = sorted({v for k, v in ENVOLTORIOS.items() if v and k in nomes})
    ext, magia, cps, textos = collections.defaultdict(lambda: [0, 0]), collections.Counter(), collections.Counter(), []
    for q in arqs:
        e = ext[q.suffix.lower() or "(sem)"]
        t = q.stat().st_size
        e[0] += 1
        e[1] += t
        with q.open("rb") as f:
            c = f.read(16)
        for n, m in MAGIA:
            if c.startswith(m):
                magia[f"{n} em {q.suffix.lower() or '(sem)'}"] += 1
                break
        if q.suffix.lower() in TEXTO and t < 4 << 20 and sum(cps.values()) < 400:
            v = codificacao(q.read_bytes()[:1 << 16])
            if v:
                cps[v] += 1
                textos.append((rel[q], v))
    r["extensoes"] = {k: v for k, v in sorted(ext.items(), key=lambda x: -x[1][1])[:25]}
    r["formatos"], r["codificacoes"] = dict(magia.most_common(20)), dict(cps.most_common())
    cod = b"".join((pasta / m).read_bytes() for m in r["modulos"]).lower()
    cita = lambda n: any(n.encode(c) in cod for c in ("latin1", "utf-16-le")) if n.isascii() else True
    r["textos"] = [n for n, _ in textos[:12]]
    r["textos_nao_citados"] = [n for n, _ in textos if not cita(Path(n).name.lower())][:12]
    r["saves"] = [n for n in rel.values() if re.search(r"(^|/)save|\.(sav|save)$", n, re.I)][:12]
    r["rotas"] = rota(r)
    return r


def relatorio(r):
    p, L = r["principal"], []
    d = lambda t, v: L.append(f"- {t}: {v}")
    L += [f"# Reconhecimento: {r['pasta']}", "Estado: leitura automática dos arquivos; nada foi aberto nem mudado. Cada linha é pista até ser vista com o jogo rodando.", "Próximo passo: confirmar API de imagem, resolução e turnos por segundo com o jogo aberto; depois MOTOR.md (SKILL.md, fase 3).", "", "## 1. Programa"]
    if p:
        d("arquivo", f"{p['arquivo']} ({p['tamanho']} bytes, {p['bits']} bits, {p['tipo']})")
        d("sha256", p["sha256"])
        if p["tipo"] == "PE":
            d("base", f"{p['base']}; memória acima de 2 GB: {'sim' if p['grande'] else 'não (marca LARGE_ADDRESS_AWARE ausente)' if p['bits'] == 32 else 'sim'}")
            d("código", f"entropia {p['entropia']}" + (" (acima de 7,2: compactado ou cifrado)" if p["entropia"] > 7.2 else ""))
            d("tamanhos fixos no código (quantas vezes; pista fraca)", ", ".join(f"{k}: {v}" for k, v in p["tamanhos"].items() if v))
        d("módulos do jogo", ", ".join(r["modulos"]))
        if len(r["programas"]) > 1:
            d("outros programas", ", ".join(i["arquivo"] for i in r["programas"][1:12]))
    else:
        d("arquivo", "nenhum programa encontrado: pasta de dados, disco ou jogo de console?")
    L += ["", "## 2. Motor e bibliotecas"]
    for m, f, _ in r["motores"]:
        d("motor", f"{m} (por {f})")
    for a, m in r["imagem"].items():
        d("imagem", f"{a}: {', '.join(m)}")
    for a, m in r["talvez"].items():
        d("imagem, só citada no texto do arquivo", f"{a}: {', '.join(m)}")
    if r["versoes"]:
        d("interfaces antigas que o código conhece", ", ".join(r["versoes"]))
    if not r["imagem"] and not r["talvez"] and p:
        d("imagem", "nenhuma API conhecida: GDI, ou biblioteca dentro do programa")
    for c in OUTRAS:
        d(c, ", ".join(r[c]) or "nada reconhecido")
    d("proteção", ", ".join(r["protecao"]) or "nenhuma assinatura conhecida")
    d("wrapper ou mod já na pasta", ", ".join([*r["envoltorios"], *r["presentes"]]) or "nenhum")
    L += ["", "## 3. Arquivos", f"- total: {r['arquivos']} arquivos, {r['bytes'] / 1e6:.0f} MB"]
    d("por extensão", "; ".join(f"{k} {n} ({t / 1e6:.1f} MB)" for k, (n, t) in r["extensoes"].items()))
    d("formatos pelo conteúdo", "; ".join(f"{k}: {v}" for k, v in r["formatos"].items()) or "nenhum conhecido (formatos próprios do jogo)")
    d("textos soltos, por página de código", "; ".join(f"{k}: {v}" for k, v in r["codificacoes"].items()) or "nenhum: textos dentro do programa ou de pacotes")
    if r["textos"]:
        d("arquivos com esses textos", ", ".join(r["textos"]))
    if r["textos_nao_citados"]:
        d("**nome não aparece no programa**", ", ".join(r["textos_nao_citados"]) + " (pode ser montado na hora ou estar em lista de outro arquivo; provar que o jogo lê antes de traduzir)")
    d("saves", ", ".join(r["saves"]) or "nenhum")
    L += ["", "## 4. Rotas sugeridas"] + [f"- {a}: {b}" for a, b in r["rotas"] or [("nenhuma", "investigar à mão")]]
    return "\n".join(L) + "\n"


def teste():
    with tempfile.TemporaryDirectory() as t:
        t = Path(t)
        # um PE de 32 bits mínimo que importa DDRAW.dll
        imp = 0x1000
        corpo = bytearray(0x400)
        struct.pack_into("<5I", corpo, 0, imp + 0x40, 0, 0, imp + 0x60, imp + 0x40)
        struct.pack_into("<2I", corpo, 0x40, imp + 0x80, 0)
        corpo[0x60:0x6A] = b"DDRAW.dll\0"
        corpo[0x80:0x95] = b"\0\0DirectDrawCreate\0\0\0"
        corpo[0x100:0x108] = struct.pack("<2I", 640, 480)
        cab = bytearray(0x200)
        cab[:2] = b"MZ"
        struct.pack_into("<I", cab, 60, 0x80)
        struct.pack_into("<4sHHIIIHH", cab, 0x80, b"PE\0\0", 0x14C, 1, 0, 0, 0, 224, 0x102)
        struct.pack_into("<H", cab, 0x98, 0x10B)
        struct.pack_into("<I", cab, 0x98 + 28, 0x400000)
        struct.pack_into("<2I", cab, 0x98 + 96 + 8, imp, 40)
        struct.pack_into("<8sIIII", cab, 0x98 + 224, b".text", 0x400, 0x1000, 0x400, 0x200)
        struct.pack_into("<I", cab, 0x98 + 224 + 36, 0x60000020)
        (t / "Jogo.exe").write_bytes(cab + corpo)
        (t / "setup.exe").write_bytes(cab + corpo + bytes(99999))
        (t / "fala.txt").write_bytes("的了是我不一有在人這你說話".encode("big5") * 20)
        (t / "tela.img").write_bytes(b"DDS " + bytes(20))
        r = reconhece(t)
        assert r["principal"]["arquivo"] == "Jogo.exe" and r["principal"]["importa"] == {"ddraw.dll": ["DirectDrawCreate"]}, r["principal"]
        assert r["principal"]["tamanhos"]["640"] == 1 and list(r["imagem"]) == ["DirectDraw"] and r["rotas"][0][0] == "assets/kit-ddraw", r["rotas"]
        assert r["codificacoes"] == {"big5": 1} and r["formatos"] == {"DDS em .img": 1}, (r["codificacoes"], r["formatos"])
        assert "assets/kit-ddraw" in relatorio(r)
        assert r["textos_nao_citados"] == ["fala.txt"]
        (t / "Jogo.exe").write_bytes(b"MZ" + bytes(200))
        assert reconhece(t)["programas"]
    assert codificacao("のをにはがでとたしていのをには".encode("cp932") * 9) == "cp932" and codificacao(b"plain text" * 50) is None
    falas = b"".join(struct.pack("<I", i) for i in range(20)) + b"\0".join("浜辺の少年「父さんの船が帰ってこないんだ。いっしょに灯台まで来てくれないか?」".encode("cp932") for _ in range(4))
    assert codificacao(falas) == "cp932" and codificacao(bytes((i * i * 7 + i // 3) & 255 for i in range(60000)) + bytes(9000)) is None
    print("ok")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    if "--teste" in sys.argv:
        teste()
    elif len(sys.argv) < 2:
        sys.exit(__doc__)
    else:
        r = reconhece(sys.argv[1])
        print(relatorio(r))
        if "--saida" in sys.argv:
            s = Path(sys.argv[sys.argv.index("--saida") + 1])
            s.mkdir(parents=True, exist_ok=True)
            (s / "RECONHECIMENTO.md").write_text(relatorio(r), "utf-8")
            (s / "reconhecimento.json").write_text(json.dumps(r, ensure_ascii=False, indent=1), "utf-8")
