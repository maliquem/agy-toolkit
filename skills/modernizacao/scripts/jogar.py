"""Abre um jogo numa área de trabalho invisível e muda, manda teclas e fotografa. Nada aparece na tela da pessoa nem recebe o foco dela.

python jogar.py JOGO.EXE PASTA_DAS_FOTOS passo passo ...        (Pillow; Windows. Só encerra o processo que abriu.)
Passos:
  3.5            espera segundos
  enter esc space up down left right a..z f1..f12 home tab ctrl+f4    tecla; down*2 segura 2 s, repetindo como um teclado
  quadro:nome    foto pedida à DLL da base (mensagem 0x8077): a imagem final, com filtros, no tamanho de MOD_OUT
  foto:nome      foto da janela pelo Windows (sem a DLL; jogo em tela exclusiva costuma sair preto)
  click:x,y  roda:x,y,N        clique e roda em pontos da janela (menus do mod, instalador)
  jogo:x,y  dir:x,y  leva:x,y  clique esquerdo, direito, só mover, em pontos do quadro do jogo (tamanho em MOD_GAME, padrão 640x480)
  pad:HEX,x,y    botões e analógico esquerdo do controle de mentira (arquivo em MOD_PAD)
  semfoco comfoco  o que o jogo recebe num Alt+Tab;  fecha  o X da janela;  altf4
  mem:rva,tam    grava um trecho da memória do jogo (hexadecimal) em <rva>.bin
  liga:rva,bits  acende bits num byte da memória do jogo (hexadecimal): só para uma chave de teste já conhecida
  vivo:ARQUIVO   segue lendo passos que forem acrescentados ao arquivo, até "fim" ou 20 min parado
Ambiente (só a DLL da base entende MOD_*): MOD_OUT=1920x1080, MOD_SPEED=n, MOD_DPI=192, MOD_HDR=1, MOD_LAYERS=1, MOD_WINDOW=1, MOD_DISC=pasta, MOD_INTEGER=1 (acerta jogo: em escala inteira)
Saída: 0 se o jogo seguia aberto no fim, 3 se ele fechou antes.
Sem a DLL, um jogo antigo em tela exclusiva pode mudar a resolução do monitor da pessoa: perguntar antes.
"""
import ctypes as C, os, shutil, sys, tempfile, threading, time
from ctypes import wintypes as W
from pathlib import Path

from PIL import Image

from mudo import mute

if "MOD_PAD" in os.environ:
    os.environ["MOD_PAD"] = os.path.abspath(os.environ["MOD_PAD"])   # a DLL lê a partir da pasta do jogo
DESK = os.environ.get("MOD_DESK", f"mod_{os.getpid()}")       # uma por jogo aberto, senão um fotografa o outro
VK = dict({c: ord(c.upper()) for c in "abcdefghijklmnopqrstuvwxyz"}, enter=13, esc=27, space=32, left=37, up=38, right=39, down=40, tab=9, home=36, delete=46, ctrl=17, alt=18, **{f"f{i}": 111 + i for i in range(1, 13)})
u, k, g = C.WinDLL("user32", use_last_error=True), C.WinDLL("kernel32", use_last_error=True), C.WinDLL("gdi32")
u.CreateDesktopW.restype = u.GetWindowDC.restype = g.CreateCompatibleDC.restype = g.CreateCompatibleBitmap.restype = g.SelectObject.restype = C.c_void_p
k.CreateJobObjectW.restype = C.c_void_p
u.SetProcessDpiAwarenessContext(C.c_void_p(-4))              # senão o Windows multiplica as coordenadas dos cliques pelo zoom da tela
u.RealChildWindowFromPoint.restype, u.RealChildWindowFromPoint.argtypes = W.HWND, [W.HWND, W.POINT]
u.PostMessageW.argtypes, u.MapWindowPoints.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM], [W.HWND, W.HWND, C.c_void_p, W.UINT]


class SI(C.Structure):
    _fields_ = [("cb", W.DWORD), ("r", W.LPWSTR), ("desk", W.LPWSTR), ("title", W.LPWSTR)] + [(n, W.DWORD) for n in "x y w h cx cy fill flags".split()] + \
               [("show", W.WORD), ("cb2", W.WORD), ("r2", C.c_void_p), ("i", W.HANDLE), ("o", W.HANDLE), ("e", W.HANDLE)]


class PI(C.Structure):
    _fields_ = [("proc", W.HANDLE), ("thread", W.HANDLE), ("pid", W.DWORD), ("tid", W.DWORD)]


def windows(desk, pid):
    out = []

    @C.WINFUNCTYPE(W.BOOL, W.HWND, W.LPARAM)
    def cb(h, _):
        p = W.DWORD()
        u.GetWindowThreadProcessId(h, C.byref(p))
        r, t, c = W.RECT(), C.create_unicode_buffer(200), C.create_unicode_buffer(200)
        u.GetClientRect(h, C.byref(r)); u.GetWindowTextW(h, t, 200); u.GetClassNameW(h, c, 200)
        if p.value == pid:
            out.append((r.right * r.bottom, h, r.right, r.bottom, t.value, c.value, bool(u.IsWindowVisible(h))))
        return True
    u.EnumDesktopWindows(C.c_void_p(desk), cb, 0)
    return sorted(out, key=lambda x: (x[6] and x[2] > 100, x[0]), reverse=True)   # a visível na frente


def keep(src, dst):                                  # a DLL grava sem compressão: 8 MB por foto em 1080p
    with Image.open(src) as im:
        im.save(dst, compress_level=1)
    src.unlink()
    return dst


def shot(h, w, hh, path):
    dc = u.GetWindowDC(h)
    mem = g.CreateCompatibleDC(C.c_void_p(dc))
    bmp = g.CreateCompatibleBitmap(C.c_void_p(dc), w, hh)
    g.SelectObject(C.c_void_p(mem), C.c_void_p(bmp))
    u.PrintWindow(h, C.c_void_p(mem), 3)                 # 3 = só a área do jogo, conteúdo completo
    head = (C.c_uint32 * 10)(40, w, C.c_uint32(-hh).value, 1 | 32 << 16)
    buf = C.create_string_buffer(w * hh * 4)
    g.GetDIBits(C.c_void_p(mem), C.c_void_p(bmp), 0, hh, buf, head, 0)
    im = Image.frombuffer("RGB", (w, hh), buf, "raw", "BGRX", 0, 1)
    im.save(path)
    g.DeleteObject(C.c_void_p(bmp)); g.DeleteDC(C.c_void_p(mem)); u.ReleaseDC(h, C.c_void_p(dc))
    return im.getextrema()


def main(exe, outdir, *steps):
    exe = Path(exe).resolve()
    assert exe.is_file(), exe
    cwd, out = exe.parent, Path(outdir)
    out.mkdir(parents=True, exist_ok=True)
    shots = Path(tempfile.mkdtemp(prefix="mod_"))            # só deste jogo; depois a foto vai para outdir
    desk = u.CreateDesktopW(DESK, None, None, 0, 0x10000000, None)
    assert desk and u.SetThreadDesktop(C.c_void_p(desk)), C.get_last_error()
    os.environ.update(MOD_HEADLESS="1", MOD_SHOT_DIR=str(shots))
    si, pi = SI(desk=DESK), PI()
    si.cb = C.sizeof(si)
    job = k.CreateJobObjectW(None, None)
    lim = (C.c_byte * 144)()
    C.cast(lim, C.POINTER(C.c_uint32))[4] = 0x2000       # encerra o jogo junto com este script
    assert k.SetInformationJobObject(C.c_void_p(job), 9, lim, 144), C.get_last_error()
    assert k.CreateProcessW(str(exe), None, None, None, False, 0x4, None, str(cwd), C.byref(si), C.byref(pi)), C.get_last_error()
    assert k.AssignProcessToJobObject(C.c_void_p(job), pi.proc)
    k.ResumeThread(pi.thread)
    print("pid", pi.pid)
    done = threading.Event()

    def hush():                                          # a sessão de som só existe depois que o jogo abre o áudio
        while not done.wait(0.05):
            mute(pi.pid)
    threading.Thread(target=hush, daemon=True).start()
    def live(steps):                                     # vivo:ARQUIVO -> executa as linhas que forem acrescentadas nele, até "fim" ou 20 min parado
        for s in steps:
            if not s.startswith("vivo:"):
                yield s
                continue
            at, idle = 0, time.time()
            while time.time() - idle < 1200:
                text = open(s[5:], encoding="utf-8").read()
                if (end := text.rfind("\n") + 1) > at:
                    todo, at = text[at:end].split(), end
                    if "fim" in todo:
                        return
                    yield from todo
                    print("== pronto", at, flush=True)
                    idle = time.time()
                time.sleep(0.2)

    try:
        for s in [*live(steps), "0"] if not any(x.startswith("vivo:") for x in steps) else live(steps):
            code = W.DWORD()
            k.GetExitCodeProcess(pi.proc, C.byref(code))
            if code.value != 259:
                print("o jogo fechou, código", hex(code.value))
                return 3
            ws = windows(desk, pi.pid)
            if s.replace(".", "").isdigit():
                time.sleep(float(s))
            elif s.startswith("mem:"):                   # mem:rva,tamanho em hexadecimal -> grava <rva>.bin
                rva, size = (int(v, 16) for v in s[4:].split(","))
                base, buf = C.c_void_p(), C.create_string_buffer(size)
                assert C.WinDLL("psapi").EnumProcessModules(C.c_void_p(pi.proc), C.byref(base), 8, C.byref(W.DWORD()))
                assert k.ReadProcessMemory(C.c_void_p(pi.proc), C.c_void_p(base.value + rva), buf, C.c_size_t(size), None), C.get_last_error()
                (out / f"{rva:x}.bin").write_bytes(base.value.to_bytes(8, "little") + buf.raw)
            elif s.startswith("liga:"):                  # liga:rva,bits em hexadecimal -> acende os bits do byte
                rva, bits = (int(v, 16) for v in s[5:].split(","))
                base, b = C.c_void_p(), C.c_ubyte()
                assert C.WinDLL("psapi").EnumProcessModules(C.c_void_p(pi.proc), C.byref(base), 8, C.byref(W.DWORD()))
                assert k.ReadProcessMemory(C.c_void_p(pi.proc), C.c_void_p(base.value + rva), C.byref(b), C.c_size_t(1), None), C.get_last_error()
                b.value |= bits
                assert k.WriteProcessMemory(C.c_void_p(pi.proc), C.c_void_p(base.value + rva), C.byref(b), C.c_size_t(1), None), C.get_last_error()
            elif not ws:
                print(s, "sem janela")
            elif s.startswith("quadro:"):                # com a DLL de runtime/: o quadro do próprio jogo
                for f in shots.glob("frame_*.png"):
                    f.unlink()
                for w in ws:
                    u.PostMessageW(w[1], 0x8077, 0, 0)
                for _ in range(20):                      # em 4K a gravação demora mais
                    time.sleep(0.5)
                    try:
                        print(s, keep(next(shots.glob("frame_*.png")).rename(shots / "pronto.png"), out / (s[7:] + ".png")))   # rename falha enquanto a DLL grava; sem ele, leria pela metade
                        for f in ("raw", "layers", "scenery", "plain") if "MOD_LAYERS" in os.environ else ():
                            if (shots / (f + ".png")).exists():
                                keep(shots / (f + ".png"), out / f"{s[7:]}.{f}.png")
                        break
                    except (StopIteration, PermissionError):
                        pass
                else:
                    print(s, "sem quadro")
            elif s == "fecha":                           # o X da janela
                u.PostMessageW(ws[0][1], 0x10, 0, 0)
            elif s.startswith("altf4"):
                if s[6:]:
                    u.PostMessageW(ws[0][1], 0x100, 116, 0x3F0001)
                    time.sleep(int(s[6:]) / 1000)
                u.PostMessageW(ws[0][1], 0x104, 115, 0x203E0001)
            elif s.startswith("roda:"):
                x, y, n = map(int, s[5:].split(","))
                for _ in range(abs(n)):
                    u.PostMessageW(ws[0][1], 0x20A, (120 if n > 0 else -120) % 65536 << 16, y << 16 | x)
                    time.sleep(0.08)
            elif s in ("semfoco", "comfoco"):            # o que o jogo recebe num Alt+Tab
                on = s == "comfoco"
                u.PostMessageW(ws[0][1], 0x1C, on, 0)
                u.PostMessageW(ws[0][1], 0x06, on, 0)
                u.PostMessageW(ws[0][1], 0x07 if on else 0x08, 0, 0)
            elif s.startswith("pad:"):                   # botões do controle de mentira (MOD_PAD), em hexadecimal
                new = Path(os.environ["MOD_PAD"] + ".novo")
                new.write_text(s[4:].replace(",", " "))
                for _ in range(50):                      # troca de uma vez: lido pela metade, o jogo acharia que o controle saiu
                    try:
                        new.replace(os.environ["MOD_PAD"])
                        break
                    except PermissionError:
                        time.sleep(0.005)
            elif s.startswith("foto:"):
                print(s, ws[0][2:], shot(ws[0][1], ws[0][2], ws[0][3], out / (s[5:] + ".png")))
                for w in ws[1:]:
                    print("   outra janela:", w[2:])
            elif s.startswith(("click:", "jogo:", "dir:", "leva:")):
                x, y = map(int, s.split(":")[1].split(","))
                if not s.startswith("click:"):           # ponto do quadro do jogo; com MOD_OUT a imagem está centrada na tela
                    w, hh = map(int, (os.environ.get("MOD_OUT") or f"{ws[0][2]}x{ws[0][3]}").split("x"))
                    gw, gh = map(int, os.environ.get("MOD_GAME", "640x480").split("x"))
                    z = min(w / gw, hh / gh)
                    if os.environ.get("MOD_INTEGER"):    # screen_filter=integer na configuração
                        z = int(z)
                    x, y = round((w - gw * z) / 2 + (x + 0.5) * z), round((hh - gh * z) / 2 + (y + 0.5) * z)
                h = u.RealChildWindowFromPoint(ws[0][1], W.POINT(x, y)) or ws[0][1]
                name = C.create_unicode_buffer(50)
                u.GetClassNameW(h, name, 50)
                h = ws[0][1] if name.value == "Static" else h   # rótulos deixam o clique passar para o diálogo
                pt = W.POINT(x, y)
                u.MapWindowPoints(ws[0][1], h, C.byref(pt), 1)
                x, y = pt.x, pt.y
                for m, wp in ((0x200, 0),) if s.startswith("leva:") else ((0x200, 0), (0x204, 2), (0x205, 0)) if s.startswith("dir:") else ((0x200, 0), (0x201, 1), (0x202, 0)):
                    u.PostMessageW(h, m, wp, y << 16 | x)
                    time.sleep(0.08)
            else:
                s, _, hold = s.partition("*")            # down*2.5 segura a tecla
                keys = [(VK[x], u.MapVirtualKeyW(VK[x], 0) << 16 | (37 <= VK[x] <= 40) << 24) for x in s.split("+")]     # ctrl+f4
                for vk, sc in keys:
                    u.PostMessageW(ws[0][1], 0x100, vk, sc | 1)
                    t = time.time()
                    time.sleep(min(float(hold or 0.08), 0.5))
                    while time.time() - t < float(hold or 0):      # o teclado repete a tecla segurada
                        u.PostMessageW(ws[0][1], 0x100, vk, sc | 0x40000001)
                        time.sleep(0.033)
                for vk, sc in keys[::-1]:
                    u.PostMessageW(ws[0][1], 0x101, vk, sc | 0xC0000001)
                time.sleep(0.15)
    finally:
        done.set()
        k.TerminateProcess(pi.proc, 0)
        k.WaitForSingleObject(pi.proc, 5000)
        shutil.rmtree(shots, ignore_errors=True)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
    sys.exit(main(*sys.argv[1:]) if len(sys.argv) > 2 else print(__doc__))
