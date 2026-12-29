"""Amplia pacotes de imagens de jogo com modelo de IA. O notebook do Colab é este mesmo arquivo; também roda no PC com placa NVIDIA.

python ampliar.py BASE         BASE/texturas/*.zip -> cenário e interface em 2x (JaNai puro)
                               BASE/arte/*.zip     -> desenhos em 4x, ou 3x acima de 480 pontos (JaNai puro)
                               BASE/macio/*.zip    -> 2x suave (Real-ESRGAN), só para o que ficou duro ou pontilhado no JaNai: grama, areia, pontilhado de paleta
python ampliar.py --teste      sem placa e sem baixar nada
JaNai = IllustrationJaNai V3 denoise, CC BY-NC 4.0: uso não comercial, com crédito. Real-ESRGAN: BSD-3.
Saída em BASE/saida/<texturas|arte|macio>/<pacote>/parte_XXXX.zip. Parou? Rodar de novo continua de onde estava.
Pacotes vêm de arte.py pacote. Precisa de torch, spandrel, numpy e Pillow.
"""
import io, os, sys, time, urllib.request, zipfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

NITIDEZ = {"texturas": 1, "arte": 1, "macio": .65}     # 0 = só bicúbico, 1 = só o modelo
PAD, BLOCO = 32, 384
JANAI = "https://github.com/the-database/MangaJaNai/releases/download/3.0.0/IllustrationJaNai_V3denoise.zip"
MODELOS = {"texturas": JANAI, "arte": JANAI, "macio": "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth"}


def ler(p):
    with Image.open(p) as im:
        return np.asarray(im.convert("RGBA"), np.uint8)


def repete(a):
    """(x, y): a borda casa, ou quase, com a oposta: a textura ladrilha nesse eixo e a emenda não pode aparecer. Limite 3 medido; com 1,5 a emenda das que quase casam crescia."""
    a = a.astype(np.float32)
    if min(a.shape[:2]) < 8:
        return False, False
    x = np.abs(a[:, 0] - a[:, -1]).mean() <= 3 * np.abs(a[:, 0] - a[:, 1]).mean() + 1
    y = np.abs(a[0] - a[-1]).mean() <= 3 * np.abs(a[0] - a[1]).mean() + 1
    return bool(x), bool(y)


def vazar(rgba, wrap):
    """Leva a cor visível para baixo do alfa 0, para não criar contorno escuro. Só quando a cor escondida é lisa: em alguns jogos o alfa é brilho e a cor por baixo aparece."""
    rgb, ok = rgba[..., :3].astype(np.float32), rgba[..., 3] > 0
    if ok.all() or not ok.any() or rgb[~ok].std(axis=0).max() > 6:
        return rgba[..., :3]
    media = rgb[ok].mean(axis=0)
    for _ in range(12):
        s, n = np.zeros_like(rgb), np.zeros(ok.shape, np.float32)
        for eixo, passo in ((0, 1), (0, -1), (1, 1), (1, -1)):
            v = np.roll(ok, passo, eixo)
            if not wrap[1 - eixo]:
                v[(slice(None),) * eixo + (0 if passo == 1 else -1,)] = False
            s += np.roll(rgb, passo, eixo) * v[..., None]
            n += v
        novo = ~ok & (n > 0)
        if not novo.any():
            break
        rgb[novo] = s[novo] / n[novo][:, None]
        ok = ok | novo
    rgb[~ok] = media
    return rgb.round().astype(np.uint8)


def margem(a, wrap, p):
    m = ((0, 0),) * (a.ndim - 2)
    a = np.pad(a, ((0, 0), (p, p)) + m, mode="wrap" if wrap[0] else "edge")
    return np.pad(a, ((p, p), (0, 0)) + m, mode="wrap" if wrap[1] else "edge")


def muda(a, w, h, filtro=Image.Resampling.BICUBIC):
    return np.dstack([np.asarray(Image.fromarray(a[..., c]).resize((w, h), filtro)) for c in range(a.shape[2])])


def cubica(a, wrap, k):
    m = margem(a.astype(np.float32), wrap, 8)
    return muda(m, m.shape[1] * k, m.shape[0] * k)[8 * k:-8 * k, 8 * k:-8 * k]


def rede(rgb, wrap, modelo, escala, k):
    """modelo(bloco uint8) devolve float 0..255 em `escala`x, bloco a bloco com margem; reduz para k."""
    h, w = rgb.shape[:2]
    m, out = margem(rgb, wrap, PAD), np.empty((h * k, w * k, 3), np.float32)
    for y in range(0, h, BLOCO):
        for x in range(0, w, BLOCO):
            bh, bw = min(BLOCO, h - y), min(BLOCO, w - x)
            r = np.asarray(modelo(m[y:y + bh + 2 * PAD, x:x + bw + 2 * PAD]), np.float32)
            if r.shape != ((bh + 2 * PAD) * escala, (bw + 2 * PAD) * escala, 3) or not np.isfinite(r).all():
                raise ValueError("o modelo devolveu valores inválidos")
            if k != escala:
                r = muda(r, (bw + 2 * PAD) * k, (bh + 2 * PAD) * k, Image.Resampling.BOX if escala % k == 0 else Image.Resampling.LANCZOS)
            out[y * k:(y + bh) * k, x * k:(x + bw) * k] = r[PAD * k:(PAD + bh) * k, PAD * k:(PAD + bw) * k]
    return out


def alfa(a, wrap, k):
    """Recorte duro (só 0 e 255) vira contorno liso; borda suave continua suave."""
    if a.min() == a.max():
        return np.full((a.shape[0] * k, a.shape[1] * k), a.flat[0], np.uint8)
    duro = np.isin(a, (0, 255)).all()
    if duro and k > 2:                          # em 3x e 4x o recorte ampliado mostra degraus: borra pouco e corta de novo
        p = Image.fromarray(margem(a, (False, False), 8))   # desenho não ladrilha
        g = np.asarray(p.resize((p.width * k, p.height * k), Image.Resampling.NEAREST).filter(ImageFilter.GaussianBlur(k * .7)), np.float32)
        g = (g[8 * k:-8 * k, 8 * k:-8 * k] - 127.5) * 3 + 127.5
    else:
        g = cubica(a[..., None], wrap, k)[..., 0]
        if duro:
            g = (g - 127.5) * k + 127.5
    return g.clip(0, 255).round().astype(np.uint8)


def ampliar(rgba, modelo, escala, k, nitidez):
    wrap = repete(rgba)                         # com o alfa: peça solta não ladrilha
    rgb = vazar(rgba, wrap)
    suave, duro = cubica(rgb, wrap, k), rede(rgb, wrap, modelo, escala, k)
    h, w = suave.shape[:2]                      # a cor geral volta à do original: corrige só a baixa frequência
    duro += muda(muda(suave - duro, max(1, w // (8 * k)), max(1, h // (8 * k))), w, h)
    return np.dstack([(suave + nitidez * (duro - suave)).clip(0, 255).round().astype(np.uint8), alfa(rgba[..., 3], wrap, k)])


def carrega(modo):
    import torch
    from spandrel import ModelLoader
    if not torch.cuda.is_available():
        sys.exit("Sem placa NVIDIA disponível. No Colab: Ambiente de execução > Alterar o tipo > GPU.")
    pasta = Path.home() / ".cache/modernizacao"
    pasta.mkdir(parents=True, exist_ok=True)
    arq = pasta / MODELOS[modo].rsplit("/", 1)[1]
    if not arq.is_file():
        urllib.request.urlretrieve(MODELOS[modo], arq.with_suffix(".tmp"))
        os.replace(arq.with_suffix(".tmp"), arq)
    if arq.suffix == ".zip":
        with zipfile.ZipFile(arq) as z:         # o "limpo": 4x, DAT2
            nome = next(n for n in z.namelist() if Path(n).name.startswith("4x_") and "_DAT2_" in n)
            arq = Path(z.extract(nome, pasta))
    r = ModelLoader().load_from_file(str(arq)).cuda().eval()
    janai = MODELOS[modo] == JANAI              # o DAT2 não aceita meia precisão comum (fp16): bf16, ou inteira na T4
    tipo = (torch.bfloat16 if torch.cuda.get_device_capability()[0] >= 8 else torch.float32) if janai else torch.half if r.supports_half else torch.float32
    r = r.to(tipo)

    @torch.inference_mode()
    def modelo(bloco):
        if (bloco == bloco[0, 0]).all():        # vazio do mapa: nada a ampliar
            return bloco.repeat(r.scale, 0).repeat(r.scale, 1)
        t = torch.from_numpy(bloco.copy()).cuda().permute(2, 0, 1)[None].float() / 255
        return (r(t.to(tipo))[0].float().clamp(0, 1) * 255).permute(1, 2, 0).cpu().numpy()
    print(f"{torch.cuda.get_device_name(0)} | modelo {arq.name}", flush=True)
    return modelo, r.scale


def roda(base, carrega=carrega, lote=200):
    base, erros, achou = Path(base), [], False
    for modo in MODELOS:
        pacotes = sorted((base / modo).glob("*.zip"), key=lambda p: p.stat().st_size)
        m = None
        for P in pacotes:
            achou = True
            with zipfile.ZipFile(P) as z:
                S = base / "saida" / modo / P.stem
                S.mkdir(parents=True, exist_ok=True)
                prontas = set()
                for p in S.glob("parte_*.zip"):
                    with zipfile.ZipFile(p) as q:
                        prontas |= set(q.namelist())
                todas = sorted(n for n in z.namelist() if n.lower().endswith(".png"))
                falta = [n for n in todas if n not in prontas]
                print(f"\n{modo}/{P.stem}: {len(todas)} imagens, faltam {len(falta)}", flush=True)
                if falta and not m:
                    m = carrega(modo)
                peso, t0, feito = sum(z.getinfo(n).file_size for n in falta) or 1, time.time(), 0
                for i in range(0, len(falta), lote):
                    n0 = 1 + max((int(p.stem[6:]) for p in S.glob("parte_*.zip")), default=0)
                    tmp = S / f"parte_{n0:04d}.tmp"
                    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_STORED) as s:
                        for n in falta[i:i + lote]:
                            try:
                                a = ler(io.BytesIO(z.read(n)))
                                k = 2 if modo != "arte" else 4 if max(a.shape[:2]) <= 480 else 3
                                b = io.BytesIO()
                                Image.fromarray(ampliar(a, *m, k, NITIDEZ[modo])).save(b, "PNG", compress_level=6)
                                s.writestr(n, b.getvalue())
                            except Exception as e:
                                erros.append(f"{modo}/{P.stem} | {n}: {e!r}")
                            feito += z.getinfo(n).file_size
                    os.replace(tmp, tmp.with_suffix(".zip"))
                    minutos = (time.time() - t0) / 60
                    print(f"{min(i + lote, len(falta))}/{len(falta)} | {minutos:.0f} min | faltam uns {minutos * (peso - feito) / feito:.0f} min", flush=True)
    if not achou:
        sys.exit(f"Nenhum .zip em {base}/texturas, {base}/arte nem {base}/macio")
    print("\nPronto: baixar a pasta saida." if not erros else f"\n{len(erros)} com erro; rodar de novo tenta só essas:\n" + "\n".join(erros[:20]))
    return erros


def teste():
    import tempfile
    falso = lambda b: b.repeat(4, 0).repeat(4, 1).astype(np.float32) + 9          # modelo de mentira com desvio de cor
    r = np.random.default_rng(1)
    a = np.dstack([r.integers(60, 190, (70, 450, 3), np.uint8), np.full((70, 450), 255, np.uint8)])
    a[:20, :30, 3] = 0
    a[:20, :30, :3] = 0
    for k in (2, 3, 4):
        g = ampliar(a, falso, 4, k, .65)
        assert g.shape == (70 * k, 450 * k, 4)
        volta = muda(g[..., :3].astype(np.float32), 450, 70, Image.Resampling.BOX)
        assert abs((volta - a[..., :3])[25:, 35:].mean()) < 1, k                   # a cor geral é a do original
        assert g[3 * k:15 * k, 3 * k:25 * k, 3].max() == 0 and g[25 * k:, :, 3].min() == 255
        assert g[5 * k, 28 * k, :3].min() > 40                                     # a cor vazou para baixo do transparente
    rampa = np.dstack([np.arange(64, dtype=np.uint8)[None].repeat(64, 0) * 3] * 4)
    onda = np.dstack([(127 + 100 * np.sin(np.arange(64) * np.pi / 32)).astype(np.uint8)[None].repeat(64, 0)] * 4)
    assert repete(rampa) == (False, True) and repete(onda) == (True, True)
    g = ampliar(onda, falso, 4, 2, .65)[..., :3].astype(int)
    assert abs(g[:, 0] - g[:, -1]).max() <= abs(np.diff(g, axis=1)).max() + 1                 # a emenda não aparece
    with tempfile.TemporaryDirectory() as d:
        d = Path(d)
        for modo in MODELOS:
            (d / modo).mkdir()
            with zipfile.ZipFile(d / modo / "x.zip", "w") as z:
                for i in range(5):
                    b = io.BytesIO()
                    Image.fromarray(a[:40, :40 + i]).save(b, "PNG")
                    z.writestr(f"p/{i}.png", b.getvalue())
                z.writestr("p/ruim.png", b"nada")
        assert len(roda(d, lambda m: (falso, 4), 2)) == 3
        assert len(roda(d, lambda m: (falso, 4), 2)) == 3                          # de novo: só as que faltam
        for modo, k in (("texturas", 2), ("arte", 4), ("macio", 2)):
            n = [x for p in (d / "saida" / modo / "x").glob("*.zip") for x in zipfile.ZipFile(p).namelist()]
            assert sorted(n) == [f"p/{i}.png" for i in range(5)], n
            p = next(p for p in (d / "saida" / modo / "x").glob("*.zip") if "p/3.png" in zipfile.ZipFile(p).namelist())
            assert Image.open(io.BytesIO(zipfile.ZipFile(p).read("p/3.png"))).size == (43 * k, 40 * k)
    print("ok")


if __name__ == "__main__" and "google.colab" not in sys.modules:
    sys.stdout.reconfigure(encoding="utf-8")
    if sys.argv[1:] == ["--teste"]:
        teste()
    elif len(sys.argv) == 2:
        sys.exit(bool(roda(sys.argv[1])))
    else:
        sys.exit(__doc__)
