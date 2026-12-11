"""Image inspection and labeled contact sheet helper for dev-toolbox MCP."""
import functools
import json
import math
import os
import sys

pylib = os.path.join(os.path.expanduser("~"), ".claude", "scripts", "pylib")
if os.path.isdir(pylib) and pylib not in sys.path:
    sys.path.insert(0, pylib)

from PIL import Image, ImageChops, ImageDraw  # noqa: E402


def image_has_alpha(im):
    return "A" in im.mode or (im.mode == "P" and "transparency" in im.info)


def inspect_one(path, compare_to=None, tol=16, diff_out=None):
    st = os.stat(path)
    with Image.open(path) as im:
        width, height = im.size
        mode = im.mode
        has_alpha = image_has_alpha(im)
        info = {
            "path": path,
            "width": width,
            "height": height,
            "mode": mode,
            "sizeBytes": st.st_size,
            "hasAlpha": bool(has_alpha),
        }
        if has_alpha:
            rgba = im.convert("RGBA")
            alpha = rgba.getchannel("A")
            amin, amax = alpha.getextrema()
            hist = alpha.histogram()
            total = max(1, width * height)
            trans = hist[0]
            opaque = hist[255]
            semi = total - trans - opaque
            info["alphaMin"] = amin
            info["alphaMax"] = amax
            info["transparentPct"] = round(100.0 * trans / total, 2)
            info["semiTransparentPct"] = round(100.0 * semi / total, 2)
            info["opaquePct"] = round(100.0 * opaque / total, 2)
            info["nonTransparentBbox"] = list(alpha.getbbox()) if alpha.getbbox() else None

        if compare_to:
            with Image.open(compare_to) as ref:
                if ref.size != im.size:
                    info["compare"] = {
                        "sameSize": False,
                        "refSize": list(ref.size),
                        "diffPct": 100.0,
                    }
                else:
                    cmp_mode = "RGBA" if (has_alpha or image_has_alpha(ref)) else "RGB"
                    a = im.convert(cmp_mode)
                    b = ref.convert(cmp_mode)
                    diff = ImageChops.difference(a, b)
                    # Per-channel maximum across all bands (R, G, B[, A]) in C via ImageChops.lighter
                    max_band = functools.reduce(ImageChops.lighter, diff.split())
                    mask = max_band.point(lambda v: 255 if v > tol else 0)
                    bad = mask.histogram()[255]
                    total = max(1, width * height)
                    diff_pct = round(100.0 * bad / total, 4)
                    info["compare"] = {
                        "sameSize": True,
                        "mode": cmp_mode,
                        "tol": tol,
                        "diffPixels": bad,
                        "diffPct": diff_pct,
                    }
                    if diff_out:
                        os.makedirs(os.path.dirname(os.path.abspath(diff_out)), exist_ok=True)
                        base = a.convert("L").point(lambda v: v // 3).convert("RGB")
                        red = Image.new("RGB", (width, height), (255, 40, 40))
                        base.paste(red, (0, 0), mask)
                        base.save(diff_out)
                        info["compare"]["diffImage"] = diff_out
        return info


def make_checkerboard(w, h, cell=12):
    bg = Image.new("RGB", (w, h), (38, 42, 48))
    draw = ImageDraw.Draw(bg)
    for y in range(0, h, cell):
        for x in range(0, w, cell):
            if ((x // cell) + (y // cell)) % 2 == 1:
                draw.rectangle([x, y, min(w - 1, x + cell - 1), min(h - 1, y + cell - 1)], fill=(54, 60, 68))
    return bg


def build_contact_sheet(req):
    raw_paths = req.get("paths", [])
    missing = [p for p in raw_paths if not os.path.isfile(p)]
    valid_all = [p for p in raw_paths if os.path.isfile(p)]
    truncated_count = max(0, len(valid_all) - 16)
    paths = valid_all[:16]
    if not paths:
        raise ValueError(f"Nenhuma imagem válida encontrada em `paths` (ausentes: {len(missing)}).")

    out_path = req["outputPath"]
    cols = int(req.get("cols") or 0)
    if cols <= 0:
        cols = min(4, max(1, math.ceil(math.sqrt(len(paths)))))
    rows = math.ceil(len(paths) / cols)
    max_width = max(320, min(2048, int(req.get("maxWidth") or 1280)))
    labels = req.get("labels", True)
    checker = req.get("checkerboard", True)

    pad = 8
    label_h = 20 if labels else 0
    cell_w = max(96, (max_width - pad * (cols + 1)) // cols)
    cell_h = max(96, int(req.get("tileMax") or min(cell_w, 320)))

    sheet_w = pad + cols * (cell_w + pad)
    sheet_h = pad + rows * (cell_h + label_h + pad)
    sheet = Image.new("RGB", (sheet_w, sheet_h), (20, 22, 26))
    draw = ImageDraw.Draw(sheet)
    checker_tile = make_checkerboard(cell_w, cell_h) if checker else None

    items = []
    for idx, p in enumerate(paths):
        r, c = divmod(idx, cols)
        ox = pad + c * (cell_w + pad)
        oy = pad + r * (cell_h + label_h + pad)
        if checker_tile is not None:
            sheet.paste(checker_tile, (ox, oy))
        else:
            draw.rectangle([ox, oy, ox + cell_w - 1, oy + cell_h - 1], fill=(32, 35, 40))

        with Image.open(p) as im:
            ow, oh = im.size
            scale = min(cell_w / max(1, ow), cell_h / max(1, oh), 1.0)
            nw, nh = max(1, round(ow * scale)), max(1, round(oh * scale))
            resized = im.convert("RGBA").resize((nw, nh), Image.LANCZOS)
            px = ox + (cell_w - nw) // 2
            py = oy + (cell_h - nh) // 2
            sheet.paste(resized, (px, py), resized)
            items.append({"index": idx + 1, "name": os.path.basename(p), "orig": f"{ow}x{oh}"})

        if labels:
            tag = f"#{idx + 1} {os.path.basename(p)}"
            if len(tag) > max(12, cell_w // 7):
                tag = tag[: max(10, cell_w // 7) - 2] + ".."
            draw.rectangle([ox, oy + cell_h, ox + cell_w - 1, oy + cell_h + label_h - 1], fill=(12, 14, 18))
            draw.text((ox + 4, oy + cell_h + 4), tag, fill=(235, 240, 248))

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    sheet.save(out_path)
    return {
        "outputPath": out_path,
        "width": sheet_w,
        "height": sheet_h,
        "sizeBytes": os.stat(out_path).st_size,
        "count": len(items),
        "grid": f"{cols}x{rows}",
        "missing": missing,
        "truncated": truncated_count,
        "items": items,
    }


def main():
    req = json.loads(sys.stdin.read() or "{}")
    op = req.get("op")
    if op == "inspect":
        paths = req.get("paths") or []
        if isinstance(paths, str):
            paths = [paths]
        paths = paths[:24]
        compare_to = req.get("compareTo")
        tol = int(req.get("tol", 16))
        diff_out = req.get("diffOut")
        results = []
        for idx, p in enumerate(paths):
            results.append(inspect_one(p, compare_to if idx == 0 else None, tol, diff_out if idx == 0 else None))
        print(json.dumps({"count": len(results), "images": results}, ensure_ascii=False))
    elif op == "contact_sheet":
        print(json.dumps(build_contact_sheet(req), ensure_ascii=False))
    else:
        raise ValueError(f"Operação inválida: {op}")


if __name__ == "__main__":
    main()
