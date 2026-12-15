"""Roda um roteiro num jogo recompilado, em janela oculta e no mudo, e fecha só a instância que abriu.

    python -I jogo.py --porta 4377 roteiro <exe> "esperar 300" "apertar start" "foto tela.png" [--som] [--renderer R] [--saves PASTA]
    python -I jogo.py --porta 4377 fechar

Passos:
    esperar 120 | esperar 2s      quadros (60 por segundo) ou segundos
    apertar start [quadros]       junta botões com "+": apertar up+cross 6 (padrão 6 quadros)
    foto [--modo M] tela.png      M: present (o que o jogador vê, padrão), hires (resolução interna), vram (só PS1).
                                  No Vulkan do PS1 não há present: a foto sai em hires, com aviso

O runtime é descoberto pelo exe: psxrecomp (PS1) é dirigido pelo TCP de depuração (exe compilado com
PSX_DEBUG_TOOLS=ON); PS2Recomp, pelos arquivos PS2X_INPUT_SIM e PS2X_PRESENT_DUMP_REQ.
Saves: no PS1 o jogo usa uma pasta temporária (com a cópia de --saves, se dada). O PS2Recomp não tem como
trocar o memory card: o roteiro usa o mc0 real, então não grave o jogo nele.
"""
import argparse
import ctypes
import json
import mmap
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

PORTA_DELA = 4370
# Bits do controle digital do PS1 (máscara invertida: 0 = apertado).
BOTOES = ["select", "l3", "r3", "start", "up", "right", "down", "left",
          "l2", "r2", "l1", "r1", "triangle", "circle", "cross", "square"]
PAD_PS2 = dict(zip(BOTOES, ["back", "leftstick", "rightstick", "start", "dpup", "dpright", "dpdown", "dpleft",
                            "lefttrigger", "righttrigger", "leftshoulder", "rightshoulder", "y", "b", "a", "x"]))


class Erro(Exception):
    pass


def ler_passo(texto, ps2):
    """('esperar', quadros) | ('apertar', [botões], quadros) | ('foto', modo, destino)"""
    nome, _, resto = texto.strip().partition(" ")
    nome, resto = nome.lower(), resto.strip()
    if nome == "esperar":
        m = re.fullmatch(r"(\d+(?:\.\d+)?)(s?)", resto)
        if m and (m[2] or "." not in m[1]):
            return "esperar", round(float(m[1]) * (60 if m[2] else 1))
    elif nome == "apertar":
        m = re.fullmatch(r"(\S+)(?:\s+(\d+))?", resto)
        if m:
            botoes = m[1].split("+")
            ruins = [b for b in botoes if b.lower() not in BOTOES and not (ps2 and ":" in b)]
            if ruins:
                raise Erro(f"botão desconhecido em \"{texto}\": {', '.join(ruins)}. Use: {' '.join(BOTOES)}"
                           + (" ou um código do PS2X_INPUT_SIM (key:F, pad:a)" if ps2 else ""))
            return "apertar", [b if ":" in b else b.lower() for b in botoes], max(1, int(m[2] or 6))
    elif nome == "foto":
        m = re.search(r"--modo(?:=|\s+)(\S+)", resto)
        modo = m[1] if m else "present"
        destino = re.sub(r"--modo(?:=|\s+)\S+", "", resto).strip().strip("\"'")
        if modo not in ("present", "hires", "vram") or (ps2 and modo == "vram"):
            raise Erro(f"modo de foto inválido em \"{texto}\"")
        if destino:
            return "foto", modo, Path(destino).resolve()
    raise Erro(f"passo inválido: \"{texto}\" (use esperar N, apertar BOTÃO [N] ou foto [--modo M] arquivo.png)")


def imagem_do_pid(pid):
    """Caminho do exe do processo, ou None se ele já saiu. Evita fechar outro processo que herdou o PID."""
    k = ctypes.windll.kernel32
    k.OpenProcess.restype = ctypes.c_void_p
    h = k.OpenProcess(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
    if not h:
        return None
    try:
        buf, n = ctypes.create_unicode_buffer(1024), ctypes.c_ulong(1024)
        return buf.value if k.QueryFullProcessImageNameW(ctypes.c_void_p(h), 0, buf, ctypes.byref(n)) else None
    finally:
        k.CloseHandle(ctypes.c_void_p(h))


def matar(pid):
    subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True)


def ficha(porta):
    return Path(tempfile.gettempdir()) / f"recomp-jogo-{porta}.json"


def fechar(porta, matar_vivo=True):
    """Limpa o que um roteiro interrompido deixou nesta porta e fecha o jogo dele, e só ele. Devolve se estava vivo."""
    f = ficha(porta)
    try:
        d = json.loads(f.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    vivo = bool(d["imagem"]) and imagem_do_pid(d["pid"]) == d["imagem"]
    if vivo:
        if not matar_vivo:
            return True
        matar(d["pid"])
    shutil.rmtree(d["pasta"], ignore_errors=True)
    f.unlink(missing_ok=True)
    return vivo


class Jogo:
    def __init__(self, a, pasta):
        self.porta, self.pasta, self.log = a.porta, pasta, pasta / "jogo.log"
        self.env = dict(os.environ)
        if not a.som:
            self.env.update(SDL_AUDIODRIVER="dummy", SDL_AUDIO_DRIVER="dummy")  # SDL2 e SDL3
        self.cmd = [a.exe, "--hidden-window"]

    def abrir(self):
        with open(self.log, "wb") as saida:
            self.proc = subprocess.Popen(self.cmd, env=self.env, stdin=subprocess.DEVNULL, stdout=saida,
                                         stderr=subprocess.STDOUT)
        ficha(self.porta).write_text(json.dumps(
            {"pid": self.proc.pid, "imagem": imagem_do_pid(self.proc.pid), "pasta": str(self.pasta)}), encoding="utf-8")

    def vivo(self):
        if self.proc.poll() is not None:
            raise Erro(f"o jogo fechou sozinho (código {self.proc.returncode})")

    def ate(self, condicao, segundos, erro):
        fim = time.monotonic() + segundos
        while not condicao():
            self.vivo()
            if time.monotonic() > fim:
                raise Erro(erro)
            time.sleep(0.02)

    def sair(self):
        if self.proc.poll() is None:
            matar(self.proc.pid)
        self.proc.wait(10)


class Ps1(Jogo):
    def __init__(self, a, pasta):
        super().__init__(a, pasta)
        with socket.socket() as s:
            s.settimeout(1)
            if s.connect_ex(("127.0.0.1", a.porta)) == 0:
                raise Erro(f"a porta {a.porta} já está em uso por outro programa; escolha outra")
        saves = pasta / "saves"
        if a.saves:
            shutil.copytree(a.saves, saves)
        else:
            saves.mkdir()
        self.cmd += ["--no-launcher", "--debug-port", str(a.porta), "--memcard-dir", str(saves)]
        if a.renderer:
            self.cmd += ["--renderer", a.renderer]

    def tcp(self, cmd, **campos):
        with socket.create_connection(("127.0.0.1", self.porta), timeout=30) as s:
            s.sendall((json.dumps({"id": 1, "cmd": cmd, **campos}, ensure_ascii=False) + "\n").encode())
            resposta = b""
            while not resposta.endswith(b"\n"):
                parte = s.recv(65536)
                if not parte:
                    break
                resposta += parte
        r = json.loads(resposta or b"{}")
        if not r.get("ok"):
            raise Erro(f"o jogo recusou {cmd}: {r.get('error', 'sem resposta')}")
        return r

    def quadro(self):
        return int(self.tcp("frame")["frame"])

    def pronto(self):
        def responde():
            try:
                self.quadro()
                return True
            except OSError:
                return False
        self.ate(responde, 60, f"o jogo não abriu a porta {self.porta} em 60 s (o exe precisa de PSX_DEBUG_TOOLS=ON)")

    def esperar(self, n):
        ultimo = self.quadro()
        alvo, mudou = ultimo + n, time.monotonic()
        while ultimo < alvo:
            self.vivo()
            time.sleep(0.01)
            q = self.quadro()
            if q != ultimo:
                ultimo, mudou = q, time.monotonic()
            elif time.monotonic() - mudou > 30:
                raise Erro(f"o jogo parou no quadro {q} (esperando o {alvo})")

    def apertar(self, botoes, n):
        mascara = 0xFFFF
        for b in botoes:
            mascara &= ~(1 << BOTOES.index(b))
        self.tcp("press", buttons=mascara, frames=n)
        self.esperar(n + 4)  # o jogo precisa ver o botão solto antes do próximo

    def foto(self, modo, png):
        caminho = png.as_posix()
        if modo != "present":
            self.tcp("screenshot_file" if modo == "vram" else "screenshot_hires", path=caminho)
            return
        antes = self.tcp("present_shot_seq")["seq"]
        try:
            self.tcp("present_shot", path=caminho)
        except Erro:  # o renderer Vulkan não tem essa captura
            self.tcp("screenshot_hires", path=caminho)
            print("aviso: este renderer não captura a tela final; foto tirada na resolução interna (hires)")
            return
        self.ate(lambda: self.tcp("present_shot_seq")["seq"] != antes, 10, "a foto não saiu em 10 s")

    def sair(self):
        try:
            self.tcp("quit")
            self.proc.wait(10)
        except (OSError, Erro, ValueError, subprocess.TimeoutExpired):
            pass
        super().sair()


class Ps2(Jogo):
    def __init__(self, a, pasta):
        super().__init__(a, pasta)
        if a.saves or a.renderer:
            raise Erro("--saves e --renderer só valem para jogos de PS1 (o PS2Recomp não tem essas opções)")
        self.botoes, self.pedido = pasta / "botoes.txt", pasta / "foto.txt"
        self.botoes.write_text("", encoding="utf-8")
        self.env.update(PS2X_INPUT_SIM=str(self.botoes), PS2X_PRESENT_DUMP_REQ=str(self.pedido))
        # Sem PS2X_CONFIG, a janela oculta usa os padrões (4:3, SDR) e não grava as preferências dela.
        self.env.pop("PS2X_CONFIG", None)

    def pronto(self):
        self.ate(lambda: b"[input] simulation from" in self.log.read_bytes(), 60, "o jogo não iniciou em 60 s")

    def esperar(self, n):
        # shortcut: sem contador de quadros no PS2Recomp, conta tempo a 60 por segundo; trocar quando houver um.
        fim = time.monotonic() + n / 60
        while (falta := fim - time.monotonic()) > 0:
            self.vivo()
            time.sleep(min(falta, 0.2))

    def apertar(self, botoes, n):
        for texto in (" ".join(b if ":" in b else "pad:" + PAD_PS2[b] for b in botoes), ""):
            self.botoes.write_text(texto, encoding="utf-8")
            self.esperar(max(n, 6))  # o jogo lê o arquivo a cada 30 ms

    def foto(self, modo, png):
        base = self.pasta / f"foto-{time.monotonic_ns()}"
        novo = self.pasta / "pedido.tmp"
        novo.write_text(base.as_posix(), encoding="utf-8")
        os.replace(novo, self.pedido)  # troca atômica: o jogo apaga pedido vazio
        self.ate(lambda: not self.pedido.exists(), 10, "a foto não saiu em 10 s")
        fotos = {m: Path(f"{base}.{m}.ppm") for m in ("present", "scene")}
        fonte = fotos["scene" if modo == "hires" else "present"]
        fonte = fonte if fonte.exists() else next((f for f in fotos.values() if f.exists()), None)
        if not fonte:
            raise Erro("o jogo não gravou a foto")
        sys.path.insert(0, str(Path.home() / ".claude" / "scripts" / "pylib"))
        from PIL import Image
        with Image.open(fonte) as im:
            im.save(png)


def roteiro(a):
    exe = Path(a.exe).resolve()
    if not exe.is_file():
        raise Erro(f"executável não encontrado: {exe}")
    a.exe = str(exe)
    with open(exe, "rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as m:
        ps2 = m.find(b"PS2X_INPUT_SIM") >= 0
    passos = [ler_passo(p, ps2) for p in a.passos]
    if fechar(a.porta, matar_vivo=False):
        raise Erro(f"já há um roteiro com jogo aberto na porta {a.porta}; use outra porta ou `fechar`")
    pasta = Path(tempfile.mkdtemp(prefix="recomp-jogo-"))
    jogo = None
    try:
        jogo = (Ps2 if ps2 else Ps1)(a, pasta)
        jogo.abrir()
        jogo.pronto()
        for texto, (nome, *args) in zip(a.passos, passos):
            if nome == "foto":
                destino = args[1]
                temp = pasta / "foto.png"  # caminho simples: o runtime não aceita acento nem mais de 511 letras
                temp.unlink(missing_ok=True)
                jogo.foto(args[0], temp)
                if not temp.is_file():
                    raise Erro("o jogo não gravou a foto")
                destino.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(temp, destino)
            else:
                getattr(jogo, nome)(*args)
            print(f"ok: {texto}", flush=True)
    except (Erro, OSError, KeyError, ValueError) as e:
        print(f"erro: {e}", file=sys.stderr)
        if jogo and jogo.log.is_file():
            fim = jogo.log.read_text(encoding="utf-8", errors="replace").splitlines()[-15:]
            print("-- fim do log do jogo:", *fim, sep="\n", file=sys.stderr)
        return 1
    finally:
        if jogo and hasattr(jogo, "proc"):
            jogo.sair()
            ficha(a.porta).unlink(missing_ok=True)
        shutil.rmtree(pasta, ignore_errors=True)
    return 0


def main():
    for s in (sys.stdout, sys.stderr):
        s.reconfigure(encoding="utf-8")  # com -I o Python ignora PYTHONUTF8
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--porta", type=int, default=4377)
    sub = p.add_subparsers(dest="acao", required=True)
    r = sub.add_parser("roteiro")
    r.add_argument("exe")
    r.add_argument("passos", nargs="+")
    r.add_argument("--som", action="store_true")
    r.add_argument("--renderer")
    r.add_argument("--saves")
    sub.add_parser("fechar")
    a = p.parse_args()
    if a.porta == PORTA_DELA:
        p.error(f"a porta {PORTA_DELA} é reservada ao jogo da usuária")
    if a.acao == "fechar":
        print("jogo fechado" if fechar(a.porta) else "nenhum jogo deste script nesta porta")
        return 0
    try:
        return roteiro(a)
    except Erro as e:
        print(f"erro: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
