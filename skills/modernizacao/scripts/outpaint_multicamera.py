"""Motor generalizado de outpainting 16:9 multicâmera e fechamento de becos sem saída.

Suporta salas com múltiplas câmeras pré-renderizadas 4:3 (posicionamento simétrico
``centered`` ou assimétrico ``flush_left`` / ``flush_right``), mapas opcionais de
profundidade/caminhabilidade em 16 bits, Bíblia da Sala compartilhada, proteção
``WALL_ALREADY_CLOSED``, projeção projetiva de marcos entre câmeras, âncoras de
fechamento em perspectiva amostradas da própria cena, acabamento HD 0,00 px,
auditoria 3-Gate (A/B/C) normalizada por luminância com retry seletivo e vitrine
HTML interativa autocontida.

Uso:
  python -B outpaint_multicamera.py prepara <config.json|pasta_originais> --saida <pasta_trabalho>
  python -B outpaint_multicamera.py acabamento <pasta_trabalho> [--raw <pasta_raw>] [--destino <pasta_finished>]
  python -B outpaint_multicamera.py audita <pasta_trabalho> [--tentativa N] [--max-tentativas 2] [--prepara-retry]
  python -B outpaint_multicamera.py vitrine <pasta_trabalho> --html <saida.html> [--compacto <preview.html>]
  python -B outpaint_multicamera.py --teste
"""
from __future__ import annotations

import argparse
import base64
import html as html_lib
import io
import json
import math
import os
import sys
import tempfile
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

Image.MAX_IMAGE_PIXELS = None

LANCZOS = Image.Resampling.LANCZOS
BILINEAR = Image.Resampling.BILINEAR

DEFAULT_NB3_SIZE = (1344, 756)
DEFAULT_TARGET_SIZE = (1920, 1080)
CHROMA_CANDIDATES = (
    (255, 0, 255),  # #FF00FF preferred
    (0, 255, 255),  # #00FFFF
    (0, 255, 0),    # #00FF00
    (255, 255, 0),  # #FFFF00
)
RAW_IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff")

GATE_A_THRESHOLD = 0.52
GATE_B_THRESHOLD = 0.55
GATE_B_MAX_CORNER_LEAK = 0.10
GATE_B_MAX_TAN_EXCESS = 0.015
GATE_C_MAX_CENTER_MAE = 4.5
GATE_C_MAX_BORDER_MAE = 6.5
GATE_C_MAX_BLEED_RATIO = 0.001
GATE_C_MAX_SEAM_DELTA = 22.0
GATE_C_MAX_WING_LUMA_STD = 3.5
WING_DRIFT_CLAMP_PCT = 6.0

HTML_MAIN_BUDGET_BYTES = 1_300_000
HTML_COMPACT_BUDGET_BYTES = 260_000
HTML_MAX_LINE_CHARS = 132


# ---------------------------------------------------------------------------
# Safe I/O and validation helpers
# ---------------------------------------------------------------------------


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text("utf-8-sig"))


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp_", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.replace(tmp_path, path)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _atomic_write_text(path: Path, text: str) -> None:
    _atomic_write_bytes(path, text.encode("utf-8"))


def _atomic_write_json(path: Path, payload: Any) -> None:
    _atomic_write_text(path, json.dumps(payload, indent=2, ensure_ascii=False) + "\n")


def _validate_camera_id(cam_id: str) -> str:
    cid = str(cam_id).strip()
    if not cid or cid in (".", "..") or "/" in cid or "\\" in cid or "\x00" in cid or ".." in cid:
        raise ValueError(f"Invalid camera id: {cam_id!r}")
    return cid


def _safe_script_json(obj: Any) -> str:
    """Serialize JSON safe for embedding inside <script> (escapes <, >, &)."""
    s = json.dumps(obj, ensure_ascii=True, separators=(",", ":"))
    return s.replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")


def _escape_html_max_len(text: str, max_chars: int) -> str:
    """HTML-escape text while guaranteeing output length <= max_chars without splitting entities."""
    out: list[str] = []
    used = 0
    for ch in str(text):
        esc = html_lib.escape(ch, quote=True)
        if used + len(esc) > max_chars:
            break
        out.append(esc)
        used += len(esc)
    return "".join(out)


# ---------------------------------------------------------------------------
# Color, luminance, gradients, and projective geometry primitives
# ---------------------------------------------------------------------------


def rgb_to_luma255(rgb: np.ndarray) -> np.ndarray:
    """Rec.709 luminance in [0.0, 255.0] from an (..., 3) array."""
    arr = rgb.astype(np.float32, copy=False)
    return 0.2126 * arr[..., 0] + 0.7152 * arr[..., 1] + 0.0722 * arr[..., 2]


def rgb_to_luma_pct(rgb: np.ndarray) -> np.ndarray:
    """Rec.709 luminance in [0.0, 100.0]."""
    return rgb_to_luma255(rgb) * (100.0 / 255.0)


def rgb_to_hex(rgb: tuple[int, int, int] | list[int]) -> str:
    r, g, b = (int(max(0, min(255, round(v)))) for v in rgb)
    return f"#{r:02X}{g:02X}{b:02X}"


def sobel_gradients(gray: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Vectorized 3x3 Sobel gradients (gx, gy, magnitude) scaled to 0..255 range."""
    g = np.pad(gray.astype(np.float32, copy=False), 1, mode="edge")
    gx = (
        -g[:-2, :-2] + g[:-2, 2:]
        - 2.0 * g[1:-1, :-2] + 2.0 * g[1:-1, 2:]
        - g[2:, :-2] + g[2:, 2:]
    ) * 0.25
    gy = (
        -g[:-2, :-2] - 2.0 * g[:-2, 1:-1] - g[:-2, 2:]
        + g[2:, :-2] + 2.0 * g[2:, 1:-1] + g[2:, 2:]
    ) * 0.25
    mag = np.hypot(gx, gy)
    return gx, gy, mag


def box_smooth_1d(arr: np.ndarray, radius: int) -> np.ndarray:
    """Fast 1D edge-padded box filter along axis 0."""
    if radius <= 0 or arr.shape[0] <= 1:
        return arr.astype(np.float32, copy=True)
    pad_spec = [(radius, radius)] + [(0, 0)] * (arr.ndim - 1)
    padded = np.pad(arr.astype(np.float32, copy=False), pad_spec, mode="edge")
    csum = np.cumsum(padded, axis=0, dtype=np.float64)
    zeros = np.zeros((1,) + padded.shape[1:], dtype=np.float64)
    csum = np.concatenate([zeros, csum], axis=0)
    win = 2 * radius + 1
    out = (csum[win:] - csum[:-win]) / float(win)
    return out.astype(np.float32)


def pick_conflict_free_chroma(images_rgb: list[np.ndarray]) -> tuple[int, int, int]:
    """Select #FF00FF unless present in source images; otherwise pick lowest-conflict pure chroma."""
    best = CHROMA_CANDIDATES[0]
    best_ratio = 1.0
    for cand in CHROMA_CANDIDATES:
        c = np.array(cand, dtype=np.float32)
        total = 0
        hits = 0
        for img in images_rgb:
            sub = img[::4, ::4].astype(np.float32)
            dist = np.linalg.norm(sub - c, axis=-1)
            hits += int(np.count_nonzero(dist < 42.0))
            total += int(dist.size)
        ratio = hits / max(1, total)
        if cand == CHROMA_CANDIDATES[0] and ratio <= 0.0005:
            return cand
        if ratio < best_ratio:
            best_ratio = ratio
            best = cand
    return best


def compute_placement_box(
    src_w: int,
    src_h: int,
    canvas_w: int,
    canvas_h: int,
    placement: str = "centered",
) -> dict[str, Any]:
    """Compute exact integer placement rectangle for a narrower frame inside a 16:9 canvas."""
    if src_w < 16 or src_h < 16:
        raise ValueError(f"Source frame too small ({src_w}x{src_h}); minimum is 16x16.")
    src_aspect = src_w / float(src_h)
    tgt_aspect = canvas_w / float(max(1, canvas_h))
    if src_aspect > tgt_aspect + 0.02:
        raise ValueError(
            f"Source aspect ratio ({src_aspect:.3f}) exceeds target canvas aspect ({tgt_aspect:.3f}); "
            "cannot outpaint wider-than-target source without horizontal distortion."
        )
    core_w = min(canvas_w, max(1, int(round(canvas_h * src_aspect))))
    if placement == "flush_left":
        x0 = 0
    elif placement == "flush_right":
        x0 = canvas_w - core_w
    elif placement == "centered":
        x0 = (canvas_w - core_w) // 2
    else:
        raise ValueError(f"Unsupported placement: {placement!r}")
    x1 = x0 + core_w
    return {
        "placement": placement,
        "canvas_w": int(canvas_w),
        "canvas_h": int(canvas_h),
        "center_box": [int(x0), 0, int(x1), int(canvas_h)],
        "core_w": int(core_w),
        "left_wing_w": int(x0),
        "right_wing_w": int(canvas_w - x1),
    }


def _hartley_normalize(pts: list[tuple[float, float]]) -> tuple[np.ndarray, np.ndarray] | None:
    """Compute isotropic Hartley similarity transform T mapping pts to zero mean, mean radius sqrt(2)."""
    arr = np.asarray(pts, dtype=np.float64)
    mean = arr.mean(axis=0)
    shifted = arr - mean
    mean_dist = float(np.mean(np.hypot(shifted[:, 0], shifted[:, 1])))
    if mean_dist < 1e-8:
        return None
    s = math.sqrt(2.0) / mean_dist
    T = np.array(
        [[s, 0.0, -s * mean[0]], [0.0, s, -s * mean[1]], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    norm_pts = shifted * s
    return norm_pts, T


def solve_homography(
    src_pts: list[tuple[float, float]],
    dst_pts: list[tuple[float, float]],
) -> np.ndarray | None:
    """Solve Hartley-normalized 3x3 projective homography H mapping src_pts -> dst_pts (4 point pairs)."""
    if len(src_pts) != 4 or len(dst_pts) != 4:
        return None
    n_src = _hartley_normalize(src_pts)
    n_dst = _hartley_normalize(dst_pts)
    if n_src is None or n_dst is None:
        return None
    s_pts, T_src = n_src
    d_pts, T_dst = n_dst

    A = np.zeros((8, 8), dtype=np.float64)
    b = np.zeros((8,), dtype=np.float64)
    for i in range(4):
        x, y = float(s_pts[i, 0]), float(s_pts[i, 1])
        u, v = float(d_pts[i, 0]), float(d_pts[i, 1])
        A[2 * i] = [x, y, 1.0, 0.0, 0.0, 0.0, -u * x, -u * y]
        b[2 * i] = u
        A[2 * i + 1] = [0.0, 0.0, 0.0, x, y, 1.0, -v * x, -v * y]
        b[2 * i + 1] = v
    try:
        if np.linalg.cond(A) > 1e10:
            return None
        h = np.linalg.solve(A, b)
        H_norm = np.array(
            [[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], 1.0]],
            dtype=np.float64,
        )
        H = np.linalg.inv(T_dst) @ H_norm @ T_src
    except np.linalg.LinAlgError:
        return None
    if abs(H[2, 2]) > 1e-12:
        H = H / H[2, 2]
    return H


def warp_patch_projective(
    src_rgb: np.ndarray,
    src_quad: list[tuple[float, float]],
    dst_quad: list[tuple[float, float]],
    out_w: int,
    out_h: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Warp src_rgb from src_quad to dst_quad into an (out_h, out_w) canvas via inverse bilinear sampling."""
    canvas = np.zeros((out_h, out_w, 3), dtype=np.float32)
    mask = np.zeros((out_h, out_w), dtype=bool)
    sh, sw = src_rgb.shape[:2]
    if sh < 2 or sw < 2 or out_w < 1 or out_h < 1:
        return canvas.astype(np.uint8), mask

    H_inv = solve_homography(dst_quad, src_quad)
    if H_inv is None:
        return canvas.astype(np.uint8), mask

    xs = [p[0] for p in dst_quad]
    ys = [p[1] for p in dst_quad]
    bx0 = max(0, int(math.floor(min(xs))))
    bx1 = min(out_w, int(math.ceil(max(xs))) + 1)
    by0 = max(0, int(math.floor(min(ys))))
    by1 = min(out_h, int(math.ceil(max(ys))) + 1)
    if bx1 <= bx0 or by1 <= by0:
        return canvas.astype(np.uint8), mask

    gy, gx = np.mgrid[by0:by1, bx0:bx1]
    denom = H_inv[2, 0] * gx + H_inv[2, 1] * gy + H_inv[2, 2]
    valid_d = np.abs(denom) > 1e-8
    safe_d = np.where(valid_d, denom, 1.0)
    sx = (H_inv[0, 0] * gx + H_inv[0, 1] * gy + H_inv[0, 2]) / safe_d
    sy = (H_inv[1, 0] * gx + H_inv[1, 1] * gy + H_inv[1, 2]) / safe_d

    eps = 1e-3
    sx_min = max(0.0, min(p[0] for p in src_quad))
    sx_max = min(float(sw - 1), max(p[0] for p in src_quad))
    sy_min = max(0.0, min(p[1] for p in src_quad))
    sy_max = min(float(sh - 1), max(p[1] for p in src_quad))

    # Point-in-convex-quad test on dst_quad (handles both CW and CCW orientation)
    all_pos = np.ones_like(gx, dtype=bool)
    all_neg = np.ones_like(gx, dtype=bool)
    for i in range(4):
        x1, y1 = dst_quad[i]
        x2, y2 = dst_quad[(i + 1) % 4]
        cross = (x2 - x1) * (gy - y1) - (y2 - y1) * (gx - x1)
        all_pos &= cross >= -1e-3
        all_neg &= cross <= 1e-3
    poly_inside = all_pos | all_neg

    inside = (
        valid_d
        & poly_inside
        & (sx >= sx_min - eps)
        & (sx <= sx_max + eps)
        & (sy >= sy_min - eps)
        & (sy <= sy_max + eps)
    )
    if not np.any(inside):
        return canvas.astype(np.uint8), mask

    sx_c = np.clip(sx[inside], 0.0, float(sw - 1) - 1e-5)
    sy_c = np.clip(sy[inside], 0.0, float(sh - 1) - 1e-5)
    ix = np.clip(np.floor(sx_c).astype(np.int32), 0, sw - 2)
    iy = np.clip(np.floor(sy_c).astype(np.int32), 0, sh - 2)
    fx = np.clip(sx_c - ix, 0.0, 1.0)[..., None]
    fy = np.clip(sy_c - iy, 0.0, 1.0)[..., None]

    src_f = src_rgb.astype(np.float32, copy=False)
    c00 = src_f[iy, ix]
    c10 = src_f[iy, ix + 1]
    c01 = src_f[iy + 1, ix]
    c11 = src_f[iy + 1, ix + 1]
    sampled = (
        c00 * (1.0 - fx) * (1.0 - fy)
        + c10 * fx * (1.0 - fy)
        + c01 * (1.0 - fx) * fy
        + c11 * fx * fy
    )

    sub_canvas = canvas[by0:by1, bx0:bx1]
    sub_mask = mask[by0:by1, bx0:bx1]
    sub_canvas[inside] = sampled
    sub_mask[inside] = True
    return np.clip(np.round(canvas), 0, 255).astype(np.uint8), mask


def load_rgb(path: Path) -> np.ndarray:
    with Image.open(path) as im:
        arr = np.asarray(im.convert("RGB"), dtype=np.uint8)
    if arr.shape[0] < 16 or arr.shape[1] < 16:
        raise ValueError(f"Image {path} is too small ({arr.shape[1]}x{arr.shape[0]}); minimum is 16x16.")
    return arr


def load_depth16(path: Path, target_shape: tuple[int, int] | None = None) -> np.ndarray:
    """Load a 16-bit (or 8-bit) depth/walkability map normalized safely to float32 [0.0, 1.0]."""
    with Image.open(path) as im:
        is_16bit = im.mode.startswith("I")
        raw = np.asarray(im)
    if raw.ndim == 3:
        raw = raw[..., 0]
    arr = raw.astype(np.float32)
    if target_shape is not None and (arr.shape[0] != target_shape[0] or arr.shape[1] != target_shape[1]):
        # Convert to floating-point mode "F" before bilinear resize so I;16 never raises ValueError
        arr = np.asarray(
            Image.fromarray(arr, mode="F").resize((target_shape[1], target_shape[0]), BILINEAR),
            dtype=np.float32,
        )
    denom = 65535.0 if (is_16bit or raw.dtype == np.uint16 or float(raw.max()) > 255.0) else 255.0
    return np.clip(arr / denom, 0.0, 1.0)


# ---------------------------------------------------------------------------
# Module 0: Room Bible & Neighbor Correlation
# ---------------------------------------------------------------------------


def extract_room_bible(camera_rgbs: dict[str, np.ndarray], n_swatches: int = 6) -> dict[str, Any]:
    """Extract dominant room palette swatches (hex + Rec.709 luma_pct) and P10/P50/P90 anchors."""
    if not camera_rgbs:
        raise ValueError("Cannot extract Room Bible from an empty camera dictionary.")

    sampled_pixels: list[np.ndarray] = []
    per_camera_luma: dict[str, dict[str, float]] = {}

    for cam_id, rgb in camera_rgbs.items():
        luma_pct = rgb_to_luma_pct(rgb)
        p10, p50, p90 = [float(v) for v in np.percentile(luma_pct, [10, 50, 90])]
        upper_mid = luma_pct[: max(1, int(rgb.shape[0] * 0.67)), :]
        wall_p10, wall_p50, wall_p90 = [float(v) for v in np.percentile(upper_mid, [10, 50, 90])]
        per_camera_luma[cam_id] = {
            "p10_pct": round(p10, 2),
            "p50_pct": round(p50, 2),
            "p90_pct": round(p90, 2),
            "wall_p10_pct": round(wall_p10, 2),
            "wall_p50_pct": round(wall_p50, 2),
            "wall_p90_pct": round(wall_p90, 2),
            "wall_p10_255": round(wall_p10 * 2.55, 2),
            "wall_p90_255": round(wall_p90 * 2.55, 2),
        }
        step_y = max(1, rgb.shape[0] // 96)
        step_x = max(1, rgb.shape[1] // 128)
        sampled_pixels.append(rgb[::step_y, ::step_x].reshape(-1, 3))

    all_px = np.concatenate(sampled_pixels, axis=0)
    all_luma_pct = rgb_to_luma_pct(all_px)
    room_p10, room_p50, room_p90 = [float(v) for v in np.percentile(all_luma_pct, [10, 50, 90])]

    # Deterministic 4-bit quantization + greedy diverse cluster selection + k-means polish
    q = (all_px >> 4).astype(np.int32)
    keys = (q[:, 0] << 8) | (q[:, 1] << 4) | q[:, 2]
    uniq_keys, counts = np.unique(keys, return_counts=True)
    order = np.argsort(-counts)

    centers: list[np.ndarray] = []
    selected_keys: set[int] = set()
    for idx in order:
        k = int(uniq_keys[idx])
        c = np.array([((k >> 8) & 15) * 16 + 8, ((k >> 4) & 15) * 16 + 8, (k & 15) * 16 + 8], dtype=np.float32)
        if not centers or min(float(np.linalg.norm(c - prev)) for prev in centers) >= 24.0:
            centers.append(c)
            selected_keys.add(k)
        if len(centers) >= n_swatches:
            break
    if len(centers) < min(n_swatches, len(order)):
        for idx in order:
            k = int(uniq_keys[idx])
            if k in selected_keys:
                continue
            centers.append(
                np.array([((k >> 8) & 15) * 16 + 8, ((k >> 4) & 15) * 16 + 8, (k & 15) * 16 + 8], dtype=np.float32)
            )
            selected_keys.add(k)
            if len(centers) >= min(n_swatches, len(order)):
                break

    pts = all_px.astype(np.float32)
    C = np.stack(centers, axis=0)
    for _ in range(8):
        dists = np.sum((pts[:, None, :] - C[None, :, :]) ** 2, axis=-1)
        labels = np.argmin(dists, axis=1)
        new_C = C.copy()
        for ci in range(len(C)):
            sel = pts[labels == ci]
            if len(sel) > 0:
                new_C[ci] = sel.mean(axis=0)
        if np.max(np.abs(new_C - C)) < 0.5:
            C = new_C
            break
        C = new_C

    dists = np.sum((pts[:, None, :] - C[None, :, :]) ** 2, axis=-1)
    labels = np.argmin(dists, axis=1)
    swatches: list[dict[str, Any]] = []
    total_pts = max(1, len(pts))
    for ci in range(len(C)):
        cnt = int(np.count_nonzero(labels == ci))
        if cnt == 0:
            continue
        rgb_int = [int(max(0, min(255, round(v)))) for v in C[ci]]
        lpct = float(rgb_to_luma_pct(np.array(rgb_int, dtype=np.float32)))
        swatches.append(
            {
                "hex": rgb_to_hex(rgb_int),
                "rgb": rgb_int,
                "luma_pct": round(lpct, 2),
                "weight_pct": round(100.0 * cnt / total_pts, 2),
            }
        )
    swatches.sort(key=lambda s: (-s["weight_pct"], s["luma_pct"]))

    return {
        "swatches": swatches,
        "room_luma_p10_pct": round(room_p10, 2),
        "room_luma_p50_pct": round(room_p50, 2),
        "room_luma_p90_pct": round(room_p90, 2),
        "per_camera_luma": per_camera_luma,
    }


def analyze_border_bands(
    rgb: np.ndarray,
    side: str,
    depth16: np.ndarray | None = None,
    strip_w: int = 16,
) -> dict[str, Any]:
    """Compute 3-band (upper, mid, lower) border statistics along a 16px edge strip."""
    h, w = rgb.shape[:2]
    sw = max(4, min(strip_w, max(4, w // 4)))
    strip = rgb[:, :sw] if side == "left" else rgb[:, w - sw :]
    luma255 = rgb_to_luma255(strip)
    luma_pct = luma255 * (100.0 / 255.0)
    gx, gy, mag = sobel_gradients(luma255)
    d_strip = None
    if depth16 is not None:
        d_strip = depth16[:, :sw] if side == "left" else depth16[:, w - sw :]

    b1 = max(1, h // 3)
    b2 = max(b1 + 1, (2 * h) // 3)
    ranges = {"upper": (0, b1), "mid": (b1, b2), "lower": (b2, h)}
    bands: dict[str, Any] = {}
    for name, (y0, y1) in ranges.items():
        sub_rgb = strip[y0:y1]
        sub_lp = luma_pct[y0:y1]
        sub_gx = np.abs(gx[y0:y1])
        sub_gy = np.abs(gy[y0:y1])
        sub_mag = mag[y0:y1]
        gx_m = float(sub_gx.mean())
        gy_m = float(sub_gy.mean())
        denom = gx_m + gy_m + 1e-6
        p10, p50, p90 = [float(v) for v in np.percentile(sub_lp, [10, 50, 90])]
        entry: dict[str, Any] = {
            "luma_mean_pct": round(float(sub_lp.mean()), 2),
            "luma_p10_pct": round(p10, 2),
            "luma_p50_pct": round(p50, 2),
            "luma_p90_pct": round(p90, 2),
            "rgb_mean": [round(float(v), 2) for v in sub_rgb.reshape(-1, 3).mean(axis=0)],
            "sobel_mean": round(float(sub_mag.mean()), 2),
            "vert_ratio": round(gx_m / denom, 3),
            "horiz_ratio": round(gy_m / denom, 3),
        }
        if d_strip is not None:
            ds = d_strip[y0:y1]
            entry["depth_mean"] = round(float(ds.mean()), 4)
            entry["depth_near_ratio"] = round(float(np.mean(ds < 0.30)), 4)
            entry["depth_walkable_ratio"] = round(float(np.mean((ds >= 0.30) & (ds <= 0.85))), 4)
        bands[name] = entry
    return {"side": side, "strip_w": int(sw), "bands": bands}


def check_wall_already_closed(
    rgb: np.ndarray,
    side: str,
    depth16: np.ndarray | None = None,
    topology_hint: str = "auto",
) -> dict[str, Any]:
    """Pre-check whether the 4:3 edge is already sealed by a wall or foreground prop."""
    if topology_hint == "closed_wall":
        return {
            "closed": True,
            "reason": "explicit_closed_wall",
            "confidence": 1.0,
            "foreground_prop_detected": False,
            "edge_wall_continuity": 1.0,
        }
    if topology_hint in ("dead_end_floor", "open_exit"):
        return {
            "closed": False,
            "reason": f"explicit_{topology_hint}",
            "confidence": 1.0,
            "foreground_prop_detected": False,
            "edge_wall_continuity": 0.0,
        }

    h, w = rgb.shape[:2]
    stats = analyze_border_bands(rgb, side, depth16=depth16, strip_w=16)
    upper = stats["bands"]["upper"]
    mid = stats["bands"]["mid"]
    lower = stats["bands"]["lower"]

    # 1. Depth16 near foreground occluder spanning mid+lower border
    if depth16 is not None:
        near_mid = mid.get("depth_near_ratio", 0.0)
        near_low = lower.get("depth_near_ratio", 0.0)
        if near_mid >= 0.45 and near_low >= 0.45:
            return {
                "closed": True,
                "reason": "depth_foreground_occluder",
                "confidence": round(min(1.0, 0.5 * (near_mid + near_low) + 0.25), 3),
                "foreground_prop_detected": True,
                "edge_wall_continuity": 0.95,
            }

    # 2. Foreground prop / solid structural pillar protruding across edge vs adjacent interior
    sw = max(4, min(20, max(4, w // 12)))
    if side == "left":
        edge_patch = rgb[:, :sw].astype(np.float32)
        inner_end = min(w, sw * 3)
        inner_patch = rgb[:, sw:inner_end].astype(np.float32)
    else:
        edge_patch = rgb[:, w - sw :].astype(np.float32)
        inner_start = max(0, w - sw * 3)
        inner_patch = rgb[:, inner_start : w - sw].astype(np.float32)

    mid_low_y0 = int(h * 0.25)
    edge_ml = edge_patch[mid_low_y0:]
    inner_ml = inner_patch[mid_low_y0:] if inner_patch.shape[1] > 0 else edge_ml
    edge_ml_luma = rgb_to_luma255(edge_ml)
    gx_e, gy_e, _ = sobel_gradients(edge_ml_luma)
    vert_ratio_ml = float(np.abs(gx_e).mean() / (np.abs(gx_e).mean() + np.abs(gy_e).mean() + 1e-6))

    edge_row_rgb = edge_ml.mean(axis=1)
    inner_row_rgb = inner_ml.mean(axis=1)
    row_jump = np.linalg.norm(edge_row_rgb - inner_row_rgb, axis=-1)
    prop_span_ratio = float(np.mean(row_jump > 26.0))

    mid_rgb = np.array(mid["rgb_mean"], dtype=np.float32)
    low_rgb = np.array(lower["rgb_mean"], dtype=np.float32)
    upper_rgb = np.array(upper["rgb_mean"], dtype=np.float32)
    mid_low_rgb_diff = float(np.linalg.norm(mid_rgb - low_rgb))
    up_low_rgb_diff = float(np.linalg.norm(upper_rgb - low_rgb))
    mid_low_luma_diff = abs(mid["luma_mean_pct"] - lower["luma_mean_pct"])

    edge_wall_continuity = max(0.0, 1.0 - min(1.0, (mid_low_rgb_diff / 40.0 + mid_low_luma_diff / 14.0) * 0.5))

    if prop_span_ratio >= 0.58 and vert_ratio_ml >= 0.52 and mid_low_rgb_diff <= 28.0:
        return {
            "closed": True,
            "reason": "foreground_prop_or_pillar_at_edge",
            "confidence": round(min(1.0, 0.5 * prop_span_ratio + 0.5 * vert_ratio_ml), 3),
            "foreground_prop_detected": True,
            "edge_wall_continuity": round(edge_wall_continuity, 3),
        }

    if (
        mid_low_rgb_diff <= 16.0
        and up_low_rgb_diff <= 24.0
        and mid_low_luma_diff <= 4.5
        and lower["horiz_ratio"] < 0.62
        and (depth16 is None or lower.get("depth_walkable_ratio", 0.0) < 0.45)
    ):
        return {
            "closed": True,
            "reason": "continuous_wall_to_bottom",
            "confidence": round(edge_wall_continuity, 3),
            "foreground_prop_detected": False,
            "edge_wall_continuity": round(edge_wall_continuity, 3),
        }

    return {
        "closed": False,
        "reason": "open_lower_floor_border",
        "confidence": round(1.0 - edge_wall_continuity, 3),
        "foreground_prop_detected": False,
        "edge_wall_continuity": round(edge_wall_continuity, 3),
    }


def classify_side_topology(
    rgb: np.ndarray,
    side: str,
    wing_w: int,
    depth16: np.ndarray | None = None,
    topology_hint: str = "auto",
) -> tuple[str, dict[str, Any]]:
    """Resolve effective topology ('none'|'closed_wall'|'dead_end_floor'|'open_exit') and pre-check."""
    if wing_w <= 0:
        return "none", {
            "closed": True,
            "reason": "no_wing_flush_edge",
            "confidence": 1.0,
            "foreground_prop_detected": False,
            "edge_wall_continuity": 1.0,
        }
    pre = check_wall_already_closed(rgb, side, depth16=depth16, topology_hint=topology_hint)
    if topology_hint in ("closed_wall", "dead_end_floor", "open_exit"):
        return topology_hint, pre
    if pre["closed"]:
        return "closed_wall", pre
    return "dead_end_floor", pre


def strip_correlation(strip_a: np.ndarray, strip_b: np.ndarray) -> dict[str, float]:
    """Compute zero-mean luminance NCC and chromatic similarity between two border strips."""
    target_h = 256
    target_w = 24
    im_a = np.asarray(Image.fromarray(strip_a).resize((target_w, target_h), BILINEAR), dtype=np.float32)
    im_b = np.asarray(Image.fromarray(strip_b).resize((target_w, target_h), BILINEAR), dtype=np.float32)

    la = rgb_to_luma255(im_a).reshape(-1)
    lb = rgb_to_luma255(im_b).reshape(-1)
    la_z = la - la.mean()
    lb_z = lb - lb.mean()
    denom = float(np.linalg.norm(la_z) * np.linalg.norm(lb_z))
    if denom < 1e-6:
        ncc = 1.0 if float(np.abs(la.mean() - lb.mean())) < 8.0 else 0.0
    else:
        ncc = float(np.dot(la_z, lb_z) / denom)

    chroma_diff = float(np.mean(np.abs(im_a - im_b)))
    chroma_sim = max(0.0, 1.0 - chroma_diff / 128.0)
    combined = 0.65 * max(0.0, ncc) + 0.35 * chroma_sim
    return {
        "ncc": round(ncc, 4),
        "chroma_sim": round(chroma_sim, 4),
        "score": round(combined, 4),
    }


def correlate_room_neighbors(camera_rgbs: dict[str, np.ndarray]) -> list[dict[str, Any]]:
    """Compute cross-camera border-strip NCC + chroma similarity across all camera pairs."""
    cam_ids = list(camera_rgbs.keys())
    strips: dict[tuple[str, str], np.ndarray] = {}
    for cid, rgb in camera_rgbs.items():
        sw = max(4, min(24, max(4, rgb.shape[1] // 10)))
        strips[(cid, "left")] = rgb[:, :sw]
        strips[(cid, "right")] = rgb[:, -sw:]

    relations: list[dict[str, Any]] = []
    for i, ca in enumerate(cam_ids):
        for j, cb in enumerate(cam_ids):
            if i == j:
                continue
            for sa, sb in (("right", "left"), ("left", "right"), ("left", "left"), ("right", "right")):
                m = strip_correlation(strips[(ca, sa)], strips[(cb, sb)])
                relations.append(
                    {
                        "source_camera": cb,
                        "source_side": sb,
                        "target_camera": ca,
                        "target_side": sa,
                        **m,
                    }
                )
    relations.sort(key=lambda r: (-r["score"], r["target_camera"], r["source_camera"]))
    return relations


# ---------------------------------------------------------------------------
# Module 1 & 2: Landmark projection & scene-sampled perspective dead-end anchor
# ---------------------------------------------------------------------------


def resolve_pitch_class(cam_cfg: dict[str, Any], rgb: np.ndarray) -> tuple[str, float]:
    """Resolve camera pitch class ('oblique_eye_level' < 40 deg vs 'steep_topdown' >= 40 deg)."""
    if cam_cfg.get("pitch_class") in ("oblique_eye_level", "steep_topdown"):
        pc = str(cam_cfg["pitch_class"])
        deg = float(cam_cfg.get("pitch_deg", 22.0 if pc == "oblique_eye_level" else 52.0))
        return pc, deg
    if "pitch_deg" in cam_cfg and cam_cfg["pitch_deg"] is not None:
        deg = float(cam_cfg["pitch_deg"])
        return ("steep_topdown" if deg >= 40.0 else "oblique_eye_level"), deg
    luma = rgb_to_luma255(rgb)
    gx, gy, _ = sobel_gradients(luma)
    mid_gy = float(np.abs(gy[rgb.shape[0] // 3 :]).mean())
    mid_gx = float(np.abs(gx[rgb.shape[0] // 3 :]).mean())
    horiz_dom = mid_gy / (mid_gx + mid_gy + 1e-6)
    if horiz_dom > 0.68:
        return "steep_topdown", 48.0
    return "oblique_eye_level", 24.0


def compute_seam_gap_px(
    wing_w: int,
    canvas_w: int,
    attempt: int,
    retry_reason: str | None = None,
) -> int:
    """Compute #FF00FF seam fusion gap: 72px (Attempt 1/2, Gate C, or pole/tan), 44px (Attempt >= 3 Gate B leak)."""
    if wing_w <= 0:
        return 0
    if wing_w < 16:
        # Very narrow wing (near-16:9 source): fill whole wing as pure chroma without outer stamp
        return int(wing_w)
    if retry_reason == "gate_b_leak" and attempt >= 3:
        base_gap = 44
    elif retry_reason is None and attempt >= 3:
        base_gap = 44
    else:
        base_gap = 72
    scaled = int(round(base_gap * (canvas_w / float(DEFAULT_NB3_SIZE[0]))))
    max_gap = max(8, wing_w - max(16, wing_w // 4))
    return min(int(wing_w), max(8, min(scaled, max_gap)))


def sample_structural_wall_patch(
    rgb: np.ndarray,
    side: str,
    wall_p10_255: float,
    wall_p90_255: float,
) -> np.ndarray:
    """Sample real weathered architectural wall/wainscoting texture from the camera's own upper/mid border."""
    h, w = rgb.shape[:2]
    sw = max(8, min(96, max(8, w // 6)))
    y_end = max(8, int(h * 0.68))
    if side == "left":
        region = rgb[:y_end, :sw].copy()
    else:
        region = rgb[:y_end, w - sw :].copy()

    f = region.astype(np.float32)
    luma = rgb_to_luma255(f)
    tan_mask = (f[..., 0] > f[..., 1] + 12.0) & (f[..., 1] > f[..., 2] + 12.0) & (luma > max(wall_p90_255 + 8.0, 96.0))
    if np.any(tan_mask):
        neutral_cap = min(max(wall_p90_255, 24.0), 100.0)
        scale = np.clip(neutral_cap / np.maximum(luma, 1.0), 0.25, 0.80)
        f[tan_mask] = f[tan_mask] * scale[tan_mask, None]
        f[tan_mask, 0] *= 0.88
        f[tan_mask, 1] *= 0.94
        luma = rgb_to_luma255(f)

    cap = max(wall_p90_255, wall_p10_255 + 8.0, 12.0)
    over = luma > cap
    if np.any(over):
        ratio = np.clip(cap / np.maximum(luma, 1.0), 0.3, 1.0)
        f[over] *= ratio[over, None]

    patch = np.clip(np.round(f), 0, 255).astype(np.uint8)
    lower_ext = patch[::-1]
    wainscot = np.clip(lower_ext.astype(np.float32) * 0.84, 0, 255).astype(np.uint8)
    full_patch = np.concatenate([patch, wainscot[: max(0, h - patch.shape[0])]], axis=0)
    return full_patch[:h]


def build_perspective_enclosure_anchor(
    src_rgb_nb3: np.ndarray,
    side: str,
    wing_w: int,
    gap_px: int,
    pitch_class: str,
    wall_p10_255: float,
    wall_p90_255: float,
) -> tuple[np.ndarray, np.ndarray]:
    """Place a perspective-sheared, scene-sampled wall anchor strictly in the outer wing beyond gap_px."""
    h = src_rgb_nb3.shape[0]
    anchor_w = wing_w - gap_px
    if anchor_w < 12:
        return np.zeros((h, wing_w, 3), dtype=np.uint8), np.zeros((h, wing_w), dtype=bool)

    patch = sample_structural_wall_patch(src_rgb_nb3, side, wall_p10_255, wall_p90_255)
    ph, pw = patch.shape[:2]

    if pitch_class == "steep_topdown":
        top_shear = int(round(h * 0.04))
        bot_inward = int(round(h * 0.14))
    else:
        top_shear = int(round(h * 0.02))
        bot_inward = int(round(h * 0.07))

    src_quad = [
        (0.0, 0.0),
        (float(pw - 1), 0.0),
        (float(pw - 1), float(ph - 1)),
        (0.0, float(ph - 1)),
    ]
    if side == "left":
        dst_quad = [
            (0.0, 0.0),
            (float(anchor_w - 1), float(top_shear)),
            (float(anchor_w - 1), float(h - 1 - bot_inward)),
            (0.0, float(h - 1)),
        ]
    else:
        x_start = float(gap_px)
        x_end = float(wing_w - 1)
        dst_quad = [
            (x_start, float(top_shear)),
            (x_end, 0.0),
            (x_end, float(h - 1)),
            (x_start, float(h - 1 - bot_inward)),
        ]

    warped, mask = warp_patch_projective(patch, src_quad, dst_quad, wing_w, h)
    xs = np.linspace(0.0, 1.0, wing_w, dtype=np.float32)
    outer_t = (1.0 - xs) if side == "left" else xs
    falloff = (1.0 - 0.14 * outer_t)[None, :, None]
    warped_f = np.clip(warped.astype(np.float32) * falloff, 0, 255).astype(np.uint8)
    return warped_f, mask


def _resolve_bbox_px(bbox: list[float], w: int, h: int) -> tuple[int, int, int, int]:
    """Accept normalized [0..1] or pixel coordinates [x0, y0, x1, y1]."""
    x0, y0, x1, y1 = [float(v) for v in bbox]
    if max(abs(x0), abs(y0), abs(x1), abs(y1)) <= 1.001:
        ix0, iy0 = int(round(x0 * w)), int(round(y0 * h))
        ix1, iy1 = int(round(x1 * w)), int(round(y1 * h))
    else:
        ix0, iy0, ix1, iy1 = int(round(x0)), int(round(y0)), int(round(x1)), int(round(y1))
    ix0, ix1 = sorted((max(0, min(w - 1, ix0)), max(1, min(w, ix1))))
    iy0, iy1 = sorted((max(0, min(h - 1, iy0)), max(1, min(h, iy1))))
    return ix0, iy0, max(ix0 + 1, min(w, ix1)), max(iy0 + 1, min(h, iy1))


def project_landmark_into_plate(
    plate_rgb: np.ndarray,
    src_rgb: np.ndarray,
    lm_spec: dict[str, Any],
    nb3_geom: dict[str, Any],
    tgt_geom: dict[str, Any],
    gap_px: int,
    ref_out_path: Path | None,
) -> dict[str, Any] | None:
    """Project a neighbor-camera landmark into the outer wing guide and save its Gate A ROI reference."""
    sh, sw = src_rgb.shape[:2]
    nb3_w, nb3_h = nb3_geom["canvas_w"], nb3_geom["canvas_h"]
    tgt_w, tgt_h = tgt_geom["canvas_w"], tgt_geom["canvas_h"]
    side = str(lm_spec.get("target_side", "right"))
    cx0, _, cx1, _ = nb3_geom["center_box"]

    if side == "left":
        wing_min_x = 0
        wing_max_x = cx0 - gap_px
    else:
        wing_min_x = cx1 + gap_px
        wing_max_x = nb3_w
    if wing_max_x - wing_min_x < 12:
        return None

    if lm_spec.get("src_quad"):
        src_quad = [
            (
                float(p[0]) * sw if float(p[0]) <= 1.001 else float(p[0]),
                float(p[1]) * sh if float(p[1]) <= 1.001 else float(p[1]),
            )
            for p in lm_spec["src_quad"]
        ]
        sx0 = max(0, int(math.floor(min(p[0] for p in src_quad))))
        sy0 = max(0, int(math.floor(min(p[1] for p in src_quad))))
        sx1 = min(sw, max(sx0 + 2, int(math.ceil(max(p[0] for p in src_quad)))))
        sy1 = min(sh, max(sy0 + 2, int(math.ceil(max(p[1] for p in src_quad)))))
    else:
        sx0, sy0, sx1, sy1 = _resolve_bbox_px(lm_spec.get("source_bbox", [0.0, 0.12, 0.25, 0.64]), sw, sh)
        src_quad = [
            (float(sx0), float(sy0)),
            (float(sx1 - 1), float(sy0)),
            (float(sx1 - 1), float(sy1 - 1)),
            (float(sx0), float(sy1 - 1)),
        ]

    if lm_spec.get("dst_quad"):
        raw_dq = [
            (
                float(p[0]) * nb3_w if float(p[0]) <= 1.001 else float(p[0]),
                float(p[1]) * nb3_h if float(p[1]) <= 1.001 else float(p[1]),
            )
            for p in lm_spec["dst_quad"]
        ]
        dst_quad = [
            (max(float(wing_min_x), min(float(wing_max_x - 1), p[0])), max(0.0, min(float(nb3_h - 1), p[1])))
            for p in raw_dq
        ]
    elif lm_spec.get("target_bbox"):
        tx0, ty0, tx1, ty1 = _resolve_bbox_px(lm_spec["target_bbox"], nb3_w, nb3_h)
        tx0 = max(wing_min_x, min(wing_max_x - 2, tx0))
        tx1 = max(tx0 + 2, min(wing_max_x, tx1))
        dst_quad = [
            (float(tx0), float(ty0)),
            (float(tx1 - 1), float(ty0)),
            (float(tx1 - 1), float(ty1 - 1)),
            (float(tx0), float(ty1 - 1)),
        ]
    else:
        ty0, ty1 = int(round(nb3_h * 0.12)), int(round(nb3_h * 0.64))
        dst_quad = [
            (float(wing_min_x), float(ty0)),
            (float(wing_max_x - 1), float(ty0)),
            (float(wing_max_x - 1), float(ty1)),
            (float(wing_min_x), float(ty1)),
        ]

    dx0 = max(wing_min_x, int(math.floor(min(p[0] for p in dst_quad))))
    dy0 = max(0, int(math.floor(min(p[1] for p in dst_quad))))
    dx1 = min(wing_max_x, max(dx0 + 2, int(math.ceil(max(p[0] for p in dst_quad))) + 1))
    dy1 = min(nb3_h, max(dy0 + 2, int(math.ceil(max(p[1] for p in dst_quad))) + 1))

    warped, mask = warp_patch_projective(src_rgb, src_quad, dst_quad, nb3_w, nb3_h)
    opacity = float(lm_spec.get("opacity", 1.0))

    if np.any(mask):
        if opacity >= 0.999:
            plate_rgb[mask] = warped[mask]
        else:
            blended = plate_rgb[mask].astype(np.float32) * (1.0 - opacity) + warped[mask].astype(np.float32) * opacity
            plate_rgb[mask] = np.clip(np.round(blended), 0, 255).astype(np.uint8)
        ref_patch = warped[dy0:dy1, dx0:dx1]
    else:
        # Clean axis-aligned fallback if quad was degenerate — never write an all-black Gate A ref
        fallback = np.asarray(
            Image.fromarray(src_rgb[sy0:sy1, sx0:sx1]).resize((dx1 - dx0, dy1 - dy0), BILINEAR),
            dtype=np.uint8,
        )
        if opacity >= 0.999:
            plate_rgb[dy0:dy1, dx0:dx1] = fallback
        else:
            blended = (
                plate_rgb[dy0:dy1, dx0:dx1].astype(np.float32) * (1.0 - opacity)
                + fallback.astype(np.float32) * opacity
            )
            plate_rgb[dy0:dy1, dx0:dx1] = np.clip(np.round(blended), 0, 255).astype(np.uint8)
        ref_patch = fallback

    ref_name = ""
    if ref_out_path is not None:
        ref_out_path.parent.mkdir(parents=True, exist_ok=True)
        Image.fromarray(ref_patch).save(ref_out_path)
        ref_name = str(ref_out_path.name)

    scale_x = tgt_w / float(nb3_w)
    scale_y = tgt_h / float(nb3_h)
    tgt_roi = [
        int(round(dx0 * scale_x)),
        int(round(dy0 * scale_y)),
        int(round(dx1 * scale_x)),
        int(round(dy1 * scale_y)),
    ]
    return {
        "id": str(lm_spec.get("id", f"lm_{lm_spec.get('source_camera', 'nbr')}_{side}")),
        "source_camera": str(lm_spec.get("source_camera", "")),
        "target_side": side,
        "description": str(lm_spec.get("description", "neighbor-camera architectural landmark")),
        "nb3_roi": [dx0, dy0, dx1, dy1],
        "target_roi": tgt_roi,
        "reference_patch": ref_name,
        "ref_rgb_mean": [round(float(v), 2) for v in ref_patch.reshape(-1, 3).mean(axis=0)],
    }


def build_nb3_prompt(
    room_id: str,
    game_name: str,
    style_anchor: str,
    cam_id: str,
    pitch_class: str,
    pitch_deg: float,
    chroma_hex: str,
    room_bible: dict[str, Any],
    left_topology: str,
    right_topology: str,
    left_pre: dict[str, Any],
    right_pre: dict[str, Any],
    landmarks_info: list[dict[str, Any]],
    attempt: int = 1,
    boundary_lock: bool = False,
    retry_failures: list[str] | None = None,
) -> str:
    """Build strict English NB3 outpainting prompt encoding Room Bible, continuity, and architectural bans."""
    swatch_str = ", ".join(f"{s['hex']} (Y={s['luma_pct']:.1f}%)" for s in room_bible["swatches"][:6])
    p10 = room_bible["room_luma_p10_pct"]
    p50 = room_bible["room_luma_p50_pct"]
    p90 = room_bible["room_luma_p90_pct"]

    lines: list[str] = [
        f"16:9 widescreen architectural outpainting for {game_name} room '{room_id}', camera '{cam_id}'.",
        f"Replace ONLY the solid {chroma_hex} mask regions while seamlessly integrating the outer guide anchors into the room.",
        "Preserve the original 4:3 frame pixel-for-pixel with 0.00 px shift; NO text, NO watermark, NO characters, NO UI.",
    ]
    if style_anchor:
        lines.append(f"STYLE ANCHOR: {style_anchor}")

    pitch_desc = (
        f"steep top-down camera ({pitch_deg:.0f} deg downward pitch)"
        if pitch_class == "steep_topdown"
        else f"oblique eye-level camera ({pitch_deg:.0f} deg pitch)"
    )
    lines.append(f"CAMERA GEOMETRY: {pitch_desc}. Match exact perspective convergence, shadow angle, and weathering.")
    lines.append(
        f"ROOM BIBLE PALETTE & EXPOSURE LOCK: dominant swatches [{swatch_str}]; "
        f"Rec.709 luminance anchors P10={p10:.1f}%, P50={p50:.1f}%, P90={p90:.1f}%."
    )

    for side, topo, pre in (("LEFT", left_topology, left_pre), ("RIGHT", right_topology, right_pre)):
        if topo == "none":
            lines.append(f"{side} EDGE: flush 4:3 edge (no wing expansion on this side).")
        elif topo == "closed_wall":
            extra = "foreground prop/pillar touching the border" if pre.get("foreground_prop_detected") else "existing closed wall"
            lines.append(
                f"{side} WING (WALL_ALREADY_CLOSED): preserve the {extra} completely intact without slicing or covering it; "
                "continue the exterior/adjacent wall mass naturally into the wing."
            )
        elif topo == "dead_end_floor":
            lines.append(
                f"{side} WING (DEAD-END WALKABLE-SPACE LOCK): seal the walkable floor cleanly with a 100% scene-integrated "
                "angled perspective continuation of the room's own dark wainscoting, weathered wall, lattice, or architectural "
                "screen. NEVER extend walkable floor planks/tiles/stairs outward, and NEVER invent fake exits, doorways, "
                "corridors, or open hallways."
            )
        else:
            lines.append(
                f"{side} WING (OPEN EXIT): continue the visible opening and framing walls coherently with room lighting."
            )

    if landmarks_info:
        lm_desc = "; ".join(
            f"{lm['target_side'].upper()} wing matches camera '{lm['source_camera']}' ({lm['description']})"
            for lm in landmarks_info
        )
        lines.append(f"CROSS-CAMERA LANDMARK CONTINUITY: {lm_desc}. Preserve exact shape, perspective, and materials.")

    lines.append(
        "HARD ARCHITECTURAL BANS: STRICT BAN on freestanding 90-degree vertical poles, columns, pillars, or posts "
        "standing at or hugging the 4:3 seam; STRICT BAN on bright unweathered tan/orange wood splinters or flat "
        "synthetic panels. Every enclosing structure must be a 100% scene-integrated angled perspective wall, "
        "wainscoting, or screen continuation matching the camera's exact pitch and weathered palette."
    )

    if boundary_lock:
        lines.append(
            "CRITICAL 4:3 BOUNDARY LOCK: Do NOT alter, shift, soften, or bleed across ANY pixel inside the 4:3 "
            "boundary (8px inner seam margin must remain 100% untouched)."
        )
    if retry_failures:
        lines.append(
            f"ATTEMPT {attempt} TARGETED FIXES: resolve {', '.join(retry_failures)} with zero residual chroma bleed."
        )
    return " ".join(lines)


def render_guide_overlay(
    plate_rgb: np.ndarray,
    nb3_geom: dict[str, Any],
    left_topo: str,
    right_topo: str,
    left_gap: int,
    right_gap: int,
    landmarks_info: list[dict[str, Any]],
) -> Image.Image:
    """Render annotated guide PNG highlighting 4:3 seams, fusion gaps, Gate A ROIs, and topologies."""
    im = Image.fromarray(plate_rgb.copy())
    draw = ImageDraw.Draw(im)
    h = im.height
    cx0, _, cx1, _ = nb3_geom["center_box"]

    if cx0 > 0:
        draw.line([(cx0, 0), (cx0, h - 1)], fill=(0, 220, 255), width=2)
        if left_gap > 0 and cx0 - left_gap > 0:
            draw.line([(cx0 - left_gap, 0), (cx0 - left_gap, h - 1)], fill=(255, 220, 0), width=1)
        draw.rectangle([(4, 4), (min(cx0 - 2, 160), 26)], fill=(12, 16, 24))
        draw.text((8, 8), f"L:{left_topo}", fill=(240, 244, 250))

    if cx1 < im.width:
        draw.line([(cx1, 0), (cx1, h - 1)], fill=(0, 220, 255), width=2)
        if right_gap > 0 and cx1 + right_gap < im.width:
            draw.line([(cx1 + right_gap, 0), (cx1 + right_gap, h - 1)], fill=(255, 220, 0), width=1)
        bx0 = min(im.width - 156, cx1 + 4)
        draw.rectangle([(bx0, 4), (im.width - 4, 26)], fill=(12, 16, 24))
        draw.text((bx0 + 4, 8), f"R:{right_topo}", fill=(240, 244, 250))

    for lm in landmarks_info:
        x0, y0, x1, y1 = lm["nb3_roi"]
        draw.rectangle([(x0, y0), (x1, y1)], outline=(64, 255, 128), width=2)
        draw.text((x0 + 4, max(28, y0 + 4)), f"A:{lm['id']}", fill=(64, 255, 128))
    return im


def load_room_spec(input_path: Path) -> tuple[dict[str, Any], Path]:
    """Load a room JSON configuration or auto-discover sorted 4:3 PNGs in a directory."""
    if input_path.is_dir():
        all_pngs = sorted(input_path.glob("*.png"))
        depth_map: dict[str, Path] = {}
        pngs: list[Path] = []
        for p in all_pngs:
            stem_l = p.stem.lower()
            if stem_l.endswith("_depth16"):
                depth_map[stem_l[:-8]] = p
            elif stem_l.endswith("_depth"):
                depth_map[stem_l[:-6]] = p
            else:
                pngs.append(p)
        if not pngs:
            raise FileNotFoundError(f"No PNG cameras found in directory: {input_path}")
        cameras = []
        for p in pngs:
            cid = _validate_camera_id(p.stem)
            entry: dict[str, Any] = {
                "id": cid,
                "input": str(p.resolve()),
                "placement": "centered",
                "left_topology": "auto",
                "right_topology": "auto",
            }
            if cid.lower() in depth_map:
                entry["depth16"] = str(depth_map[cid.lower()].resolve())
            cameras.append(entry)
        spec = {
            "room_id": input_path.name,
            "game_name": "Generic Game",
            "style_anchor": "",
            "nb3_size": list(DEFAULT_NB3_SIZE),
            "target_size": list(DEFAULT_TARGET_SIZE),
            "cameras": cameras,
        }
        return spec, input_path

    raw = _read_json(input_path)
    base_dir = input_path.parent
    raw.setdefault("room_id", input_path.stem)
    raw.setdefault("game_name", "Generic Game")
    raw.setdefault("style_anchor", "")
    raw.setdefault("nb3_size", list(DEFAULT_NB3_SIZE))
    raw.setdefault("target_size", list(DEFAULT_TARGET_SIZE))
    if not raw.get("cameras"):
        raise ValueError(f"Room spec {input_path} contains no cameras.")
    return raw, base_dir


def _resolve_input_file(p_str: str, base_dir: Path) -> Path:
    p = Path(p_str)
    if p.is_absolute():
        return p
    cand = (base_dir / p).resolve()
    return cand if cand.exists() else p.resolve()


def _compose_camera_plate(
    cam_cfg: dict[str, Any],
    cam_rgb: np.ndarray,
    all_camera_rgbs: dict[str, np.ndarray],
    room_bible: dict[str, Any],
    chroma_rgb: tuple[int, int, int],
    nb3_size: tuple[int, int],
    target_size: tuple[int, int],
    left_topo: str,
    right_topo: str,
    left_pre: dict[str, Any],
    right_pre: dict[str, Any],
    pitch_class: str,
    pitch_deg: float,
    landmarks_specs: list[dict[str, Any]],
    work_dir: Path,
    room_id: str,
    game_name: str,
    style_anchor: str,
    attempt: int = 1,
    retry_reason: str | None = None,
    retry_failures: list[str] | None = None,
    preserve_ref_patches: bool = False,
) -> tuple[np.ndarray, Image.Image, dict[str, Any], dict[str, Any]]:
    """Build one camera's 16:9 NB3 fonte plate, guide overlay, profile metadata, and queue item."""
    cam_id = _validate_camera_id(str(cam_cfg["id"]))
    nb3_w, nb3_h = nb3_size
    tgt_w, tgt_h = target_size
    placement = str(cam_cfg.get("placement", "centered"))
    nb3_geom = compute_placement_box(cam_rgb.shape[1], cam_rgb.shape[0], nb3_w, nb3_h, placement)
    tgt_geom = compute_placement_box(cam_rgb.shape[1], cam_rgb.shape[0], tgt_w, tgt_h, placement)

    cx0, _, cx1, _ = nb3_geom["center_box"]
    core_w = nb3_geom["core_w"]
    core_nb3 = np.asarray(Image.fromarray(cam_rgb).resize((core_w, nb3_h), LANCZOS), dtype=np.uint8)

    plate = np.empty((nb3_h, nb3_w, 3), dtype=np.uint8)
    plate[:, :] = np.array(chroma_rgb, dtype=np.uint8)
    plate[:, cx0:cx1] = core_nb3

    cam_luma = room_bible["per_camera_luma"][cam_id]
    wall_p10_255 = cam_luma["wall_p10_255"]
    wall_p90_255 = cam_luma["wall_p90_255"]

    left_gap = compute_seam_gap_px(nb3_geom["left_wing_w"], nb3_w, attempt, retry_reason)
    right_gap = compute_seam_gap_px(nb3_geom["right_wing_w"], nb3_w, attempt, retry_reason)

    # Module 2: outer-wing scene-sampled perspective dead-end anchors
    if left_topo == "dead_end_floor" and not left_pre["closed"] and nb3_geom["left_wing_w"] - left_gap >= 12:
        anchor, mask = build_perspective_enclosure_anchor(
            core_nb3, "left", nb3_geom["left_wing_w"], left_gap, pitch_class, wall_p10_255, wall_p90_255
        )
        wing_view = plate[:, :cx0]
        wing_view[mask] = anchor[mask]

    if right_topo == "dead_end_floor" and not right_pre["closed"] and nb3_geom["right_wing_w"] - right_gap >= 12:
        anchor, mask = build_perspective_enclosure_anchor(
            core_nb3, "right", nb3_geom["right_wing_w"], right_gap, pitch_class, wall_p10_255, wall_p90_255
        )
        wing_view = plate[:, cx1:]
        wing_view[mask] = anchor[mask]

    # Module 1: cross-camera landmark projection (strictly in outer wing beyond seam gap)
    landmarks_info: list[dict[str, Any]] = []
    ref_dir = work_dir / "guides" / "landmarks"
    for idx, lm in enumerate(landmarks_specs):
        src_cid = str(lm.get("source_camera", ""))
        if src_cid not in all_camera_rgbs:
            continue
        side = str(lm.get("target_side", "right"))
        if (side == "left" and nb3_geom["left_wing_w"] <= 0) or (side == "right" and nb3_geom["right_wing_w"] <= 0):
            continue
        if (side == "left" and left_pre["closed"]) or (side == "right" and right_pre["closed"]):
            continue
        gap_use = left_gap if side == "left" else right_gap
        ref_path = None if preserve_ref_patches else (ref_dir / f"{cam_id}_lm{idx}_{src_cid}_{side}.png")
        info = project_landmark_into_plate(
            plate, all_camera_rgbs[src_cid], lm, nb3_geom, tgt_geom, gap_use, ref_path
        )
        if info is not None:
            landmarks_info.append(info)

    chroma_hex = rgb_to_hex(chroma_rgb)
    boundary_lock = retry_reason == "gate_c"
    prompt = build_nb3_prompt(
        room_id=room_id,
        game_name=game_name,
        style_anchor=style_anchor,
        cam_id=cam_id,
        pitch_class=pitch_class,
        pitch_deg=pitch_deg,
        chroma_hex=chroma_hex,
        room_bible=room_bible,
        left_topology=left_topo,
        right_topology=right_topo,
        left_pre=left_pre,
        right_pre=right_pre,
        landmarks_info=landmarks_info,
        attempt=attempt,
        boundary_lock=boundary_lock,
        retry_failures=retry_failures,
    )

    guide_im = render_guide_overlay(plate, nb3_geom, left_topo, right_topo, left_gap, right_gap, landmarks_info)

    suffix = "" if attempt <= 1 else f"_t{attempt}"
    fonte_rel = f"fontes/{cam_id}{suffix}.png"
    guide_rel = f"guides/{cam_id}{suffix}_guide.png"

    cam_meta = {
        "id": cam_id,
        "input": str(cam_cfg["_resolved_input"]),
        "depth16": str(cam_cfg["_resolved_depth16"]) if cam_cfg.get("_resolved_depth16") else None,
        "upscaled_center": str(cam_cfg["_resolved_upscaled"]) if cam_cfg.get("_resolved_upscaled") else None,
        "placement": placement,
        "pitch_class": pitch_class,
        "pitch_deg": round(pitch_deg, 2),
        "left_topology": left_topo,
        "right_topology": right_topo,
        "left_wall_precheck": left_pre,
        "right_wall_precheck": right_pre,
        "left_seam_gap_px": int(left_gap),
        "right_seam_gap_px": int(right_gap),
        "nb3_geometry": nb3_geom,
        "target_geometry": tgt_geom,
        "landmarks": landmarks_info,
        "landmarks_specs": landmarks_specs,
        "fonte_path": fonte_rel,
        "guide_path": guide_rel,
        "attempt": int(attempt),
        "boundary_lock": bool(boundary_lock),
        "prompt": prompt,
    }

    queue_item = {
        "id": f"{room_id}__{cam_id}__t{attempt}",
        "room_id": room_id,
        "camera_id": cam_id,
        "attempt": int(attempt),
        "source_path": str((work_dir / fonte_rel).resolve()),
        "input_path": str((work_dir / fonte_rel).resolve()),
        "guide_path": str((work_dir / guide_rel).resolve()),
        "output_name": f"{cam_id}.png",
        "aspect_ratio": "16:9",
        "nb3_size": [nb3_w, nb3_h],
        "target_size": [tgt_w, tgt_h],
        "chroma_hex": chroma_hex,
        "prompt": prompt,
        "metadata": {
            "placement": placement,
            "pitch_class": pitch_class,
            "left_topology": left_topo,
            "right_topology": right_topo,
            "left_seam_gap_px": int(left_gap),
            "right_seam_gap_px": int(right_gap),
            "boundary_lock": bool(boundary_lock),
            "retry_reason": retry_reason,
            "retry_failures": retry_failures or [],
        },
    }
    return plate, guide_im, cam_meta, queue_item


def prepara(entrada: str | Path, saida: str | Path) -> dict[str, Any]:
    """Run Modules 0, 1, and 2: generate Room Bible, plates, guides, and NB3 queue items."""
    in_path = Path(entrada)
    work_dir = Path(saida)
    work_dir.mkdir(parents=True, exist_ok=True)
    (work_dir / "fontes").mkdir(parents=True, exist_ok=True)
    (work_dir / "guides").mkdir(parents=True, exist_ok=True)

    spec, base_dir = load_room_spec(in_path)
    nb3_size = (int(spec["nb3_size"][0]), int(spec["nb3_size"][1]))
    target_size = (int(spec["target_size"][0]), int(spec["target_size"][1]))

    camera_rgbs: dict[str, np.ndarray] = {}
    camera_depths: dict[str, np.ndarray | None] = {}
    resolved_cams: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    for c in spec["cameras"]:
        cid = _validate_camera_id(str(c["id"]))
        if cid in seen_ids:
            raise ValueError(f"Duplicate camera id in room spec: {cid!r}")
        seen_ids.add(cid)
        img_path = _resolve_input_file(str(c["input"]), base_dir)
        rgb = load_rgb(img_path)
        camera_rgbs[cid] = rgb
        depth_arr = None
        d_path = None
        if c.get("depth16"):
            d_path = _resolve_input_file(str(c["depth16"]), base_dir)
            depth_arr = load_depth16(d_path, target_shape=rgb.shape[:2])
        camera_depths[cid] = depth_arr
        up_path = _resolve_input_file(str(c["upscaled_center"]), base_dir) if c.get("upscaled_center") else None
        cc = dict(c)
        cc["id"] = cid
        cc["_resolved_input"] = img_path
        cc["_resolved_depth16"] = d_path
        cc["_resolved_upscaled"] = up_path
        resolved_cams.append(cc)

    room_bible = extract_room_bible(camera_rgbs)
    chroma_rgb = pick_conflict_free_chroma(list(camera_rgbs.values()))
    neighbor_corr = correlate_room_neighbors(camera_rgbs)

    best_neighbor: dict[tuple[str, str], dict[str, Any]] = {}
    for rel in neighbor_corr:
        key = (rel["target_camera"], rel["target_side"])
        if key not in best_neighbor and rel["source_side"] != rel["target_side"]:
            best_neighbor[key] = rel

    cameras_profile: list[dict[str, Any]] = []
    queue_items: list[dict[str, Any]] = []

    for cc in resolved_cams:
        cid = str(cc["id"])
        rgb = camera_rgbs[cid]
        depth16 = camera_depths[cid]
        placement = str(cc.get("placement", "centered"))
        nb3_geom = compute_placement_box(rgb.shape[1], rgb.shape[0], nb3_size[0], nb3_size[1], placement)
        pitch_class, pitch_deg = resolve_pitch_class(cc, rgb)

        left_topo, left_pre = classify_side_topology(
            rgb, "left", nb3_geom["left_wing_w"], depth16=depth16, topology_hint=str(cc.get("left_topology", "auto"))
        )
        right_topo, right_pre = classify_side_topology(
            rgb, "right", nb3_geom["right_wing_w"], depth16=depth16, topology_hint=str(cc.get("right_topology", "auto"))
        )

        border_stats = {
            "left": analyze_border_bands(rgb, "left", depth16=depth16),
            "right": analyze_border_bands(rgb, "right", depth16=depth16),
        }

        lm_specs = list(cc.get("landmarks") or [])
        if not lm_specs:
            # Restrict auto-landmarks strictly to open_exit wings (never paste neighbor floor into dead_end_floor)
            for side, topo, pre, ww in (
                ("left", left_topo, left_pre, nb3_geom["left_wing_w"]),
                ("right", right_topo, right_pre, nb3_geom["right_wing_w"]),
            ):
                if ww <= 0 or pre["closed"] or topo != "open_exit":
                    continue
                rel = best_neighbor.get((cid, side))
                if rel and rel["score"] >= 0.72:
                    src_side = rel["source_side"]
                    src_bbox = [0.0, 0.12, 0.22, 0.64] if src_side == "left" else [0.78, 0.12, 1.0, 0.64]
                    lm_specs.append(
                        {
                            "id": f"auto_{rel['source_camera']}_{side}",
                            "source_camera": rel["source_camera"],
                            "source_bbox": src_bbox,
                            "target_side": side,
                            "description": f"auto-matched border continuation from {rel['source_camera']} (score={rel['score']:.2f})",
                        }
                    )

        plate, guide_im, cam_meta, q_item = _compose_camera_plate(
            cam_cfg=cc,
            cam_rgb=rgb,
            all_camera_rgbs=camera_rgbs,
            room_bible=room_bible,
            chroma_rgb=chroma_rgb,
            nb3_size=nb3_size,
            target_size=target_size,
            left_topo=left_topo,
            right_topo=right_topo,
            left_pre=left_pre,
            right_pre=right_pre,
            pitch_class=pitch_class,
            pitch_deg=pitch_deg,
            landmarks_specs=lm_specs,
            work_dir=work_dir,
            room_id=str(spec["room_id"]),
            game_name=str(spec["game_name"]),
            style_anchor=str(spec["style_anchor"]),
            attempt=1,
        )
        cam_meta["border_stats"] = border_stats
        Image.fromarray(plate).save(work_dir / cam_meta["fonte_path"])
        guide_im.save(work_dir / cam_meta["guide_path"])
        cameras_profile.append(cam_meta)
        queue_items.append(q_item)

    profile = {
        "schema_version": 1,
        "room_id": str(spec["room_id"]),
        "game_name": str(spec["game_name"]),
        "style_anchor": str(spec["style_anchor"]),
        "nb3_size": list(nb3_size),
        "target_size": list(target_size),
        "chroma_rgb": list(chroma_rgb),
        "chroma_hex": rgb_to_hex(chroma_rgb),
        "room_bible": room_bible,
        "neighbor_correlations": neighbor_corr[:24],
        "cameras": cameras_profile,
    }
    _atomic_write_json(work_dir / "room_profile.json", profile)
    _atomic_write_json(work_dir / "queue_items.json", queue_items)
    return profile


# ---------------------------------------------------------------------------
# Finishing pipeline (acabamento)
# ---------------------------------------------------------------------------


def _despill_and_trim_wing(
    wing: np.ndarray,
    side: str,
    chroma_rgb: tuple[int, int, int],
    trim_px: int = 2,
) -> tuple[np.ndarray, int]:
    """Neutralize residual chroma bleed in a wing and trim 2px seam fringe."""
    out = wing.astype(np.float32, copy=True)
    h, w = out.shape[:2]
    if w == 0:
        return wing.copy(), 0

    c = np.array(chroma_rgb, dtype=np.float32)
    dist = np.linalg.norm(out - c, axis=-1)
    bleed_mask = dist < 68.0
    if chroma_rgb == (255, 0, 255):
        mag_excess = np.minimum(out[..., 0], out[..., 2]) - out[..., 1]
        bleed_mask |= mag_excess > 32.0

    despill_count = int(np.count_nonzero(bleed_mask))
    if despill_count > 0:
        if chroma_rgb == (255, 0, 255):
            g = out[..., 1]
            cap = np.minimum(out[..., 0], out[..., 2])
            excess = np.maximum(0.0, cap - g)
            out[bleed_mask, 0] = np.clip(out[bleed_mask, 0] - excess[bleed_mask] * 0.85, 0, 255)
            out[bleed_mask, 2] = np.clip(out[bleed_mask, 2] - excess[bleed_mask] * 0.85, 0, 255)
        else:
            y_val = rgb_to_luma255(out)
            out[bleed_mask] = 0.25 * out[bleed_mask] + 0.75 * y_val[bleed_mask, None]

    t = min(trim_px, max(0, w - 2))
    if t > 0:
        if side == "left":
            src_col = out[:, w - t - 1 : w - t]
            out[:, w - t :] = src_col
        else:
            src_col = out[:, t : t + 1]
            out[:, :t] = src_col
    return np.clip(np.round(out), 0, 255).astype(np.uint8), despill_count


def _feather_match_seam(
    wing: np.ndarray,
    center_rgb: np.ndarray,
    side: str,
    feather_px: int = 24,
) -> np.ndarray:
    """Match wing seam luminance & color to the 4:3 center edge with a 24px cosine feather."""
    h, w = wing.shape[:2]
    if w == 0:
        return wing.copy()
    strip = min(6, w, center_rgb.shape[1])
    if side == "left":
        c_edge = center_rgb[:, :strip].astype(np.float32).mean(axis=1)
        w_edge = wing[:, w - strip :].astype(np.float32).mean(axis=1)
    else:
        c_edge = center_rgb[:, -strip:].astype(np.float32).mean(axis=1)
        w_edge = wing[:, :strip].astype(np.float32).mean(axis=1)

    delta_y = box_smooth_1d(c_edge - w_edge, radius=min(15, max(1, h // 48)))
    delta_y = np.clip(delta_y, -38.0, 38.0)

    f_len = min(feather_px, w)
    ramp = 0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, f_len, dtype=np.float32)))
    out = wing.astype(np.float32, copy=True)
    if side == "left":
        out[:, w - f_len :] += delta_y[:, None, :] * ramp[None, ::-1, None]
    else:
        out[:, :f_len] += delta_y[:, None, :] * ramp[None, :, None]
    return np.clip(np.round(out), 0, 255).astype(np.uint8)


def _find_raw_render(raw_dir: Path, cam_id: str) -> Path:
    if not raw_dir.is_dir():
        raise FileNotFoundError(f"Raw NB3 directory not found: {raw_dir}")
    for ext in RAW_IMAGE_EXTS:
        cand = raw_dir / f"{cam_id}{ext}"
        if cand.is_file():
            return cand
    # Case-insensitive exact stem match over image extensions (no glob metacharacter injection)
    cid_l = cam_id.lower()
    for p in sorted(raw_dir.iterdir()):
        if p.is_file() and p.stem.lower() == cid_l and p.suffix.lower() in RAW_IMAGE_EXTS:
            return p
    raise FileNotFoundError(f"Raw NB3 render not found for camera '{cam_id}' in {raw_dir}")


def _measure_center_errors(
    canvas: np.ndarray,
    center_hd: np.ndarray,
    cx0: int,
    cx1: int,
    tgt_w: int,
) -> tuple[float, float]:
    """Compute full 4:3 center MAE and 8px inner-border MAE along active wing seams."""
    cur_center = canvas[:, cx0:cx1].astype(np.float32)
    ref_center = center_hd.astype(np.float32)
    center_mae = float(np.mean(np.abs(cur_center - ref_center)))

    border_w = min(8, cur_center.shape[1])
    border_errs: list[np.ndarray] = []
    if cx0 > 0:
        border_errs.append(np.abs(cur_center[:, :border_w] - ref_center[:, :border_w]).reshape(-1))
    if cx1 < tgt_w:
        border_errs.append(np.abs(cur_center[:, -border_w:] - ref_center[:, -border_w:]).reshape(-1))
    center_border_mae = float(np.concatenate(border_errs).mean()) if border_errs else center_mae
    return center_mae, center_border_mae


def _wing_mean_luma_pct(canvas: np.ndarray, cx0: int, cx1: int, tgt_w: int) -> float:
    parts = []
    if cx0 > 0:
        parts.append(rgb_to_luma_pct(canvas[:, :cx0]).reshape(-1))
    if cx1 < tgt_w:
        parts.append(rgb_to_luma_pct(canvas[:, cx1:]).reshape(-1))
    return float(np.concatenate(parts).mean()) if parts else 0.0


def _apply_feathered_wing_shift(canvas: np.ndarray, cx0: int, cx1: int, tgt_w: int, delta_255: float) -> None:
    if cx0 > 0:
        w_l = canvas[:, :cx0].astype(np.float32)
        ramp_l = np.ones((cx0,), dtype=np.float32)
        fl = min(24, cx0)
        ramp_l[-fl:] = 0.5 * (1.0 - np.cos(np.linspace(math.pi, 0.0, fl, dtype=np.float32)))
        canvas[:, :cx0] = np.clip(np.round(w_l + delta_255 * ramp_l[None, :, None]), 0, 255).astype(np.uint8)
    if cx1 < tgt_w:
        rw_w = tgt_w - cx1
        w_r = canvas[:, cx1:].astype(np.float32)
        ramp_r = np.ones((rw_w,), dtype=np.float32)
        fr = min(24, rw_w)
        ramp_r[:fr] = 0.5 * (1.0 - np.cos(np.linspace(0.0, math.pi, fr, dtype=np.float32)))
        canvas[:, cx1:] = np.clip(np.round(w_r + delta_255 * ramp_r[None, :, None]), 0, 255).astype(np.uint8)


def acabamento(
    pasta_trabalho: str | Path,
    raw_dir: str | Path | None = None,
    destino: str | Path | None = None,
) -> dict[str, Any]:
    """Post-process raw NB3 renders into 0.00 px center-aligned 16:9 HD PNGs with wing drift clamp."""
    work_dir = Path(pasta_trabalho)
    profile = _read_json(work_dir / "room_profile.json")
    r_dir = Path(raw_dir) if raw_dir else work_dir / "raw"
    out_dir = Path(destino) if destino else work_dir / "finished"
    out_dir.mkdir(parents=True, exist_ok=True)

    tgt_w, tgt_h = int(profile["target_size"][0]), int(profile["target_size"][1])
    chroma_rgb = tuple(int(v) for v in profile["chroma_rgb"])

    staged: list[dict[str, Any]] = []
    for cam in profile["cameras"]:
        cid = _validate_camera_id(str(cam["id"]))
        raw_path = _find_raw_render(r_dir, cid)
        with Image.open(raw_path) as raw_open:
            raw_im = raw_open.convert("RGB")
            if raw_im.size != (tgt_w, tgt_h):
                raw_im = raw_im.resize((tgt_w, tgt_h), LANCZOS)
            canvas = np.asarray(raw_im, dtype=np.uint8).copy()

        center_src_path = Path(cam["upscaled_center"]) if cam.get("upscaled_center") else Path(cam["input"])
        cx0, _, cx1, _ = cam["target_geometry"]["center_box"]
        core_w = cx1 - cx0
        with Image.open(center_src_path) as cim:
            center_hd = np.asarray(cim.convert("RGB").resize((core_w, tgt_h), LANCZOS), dtype=np.uint8)

        # Measure raw NB3 center & 8px border intrusion BEFORE locking center_hd
        raw_center_mae, raw_border_mae = _measure_center_errors(canvas, center_hd, cx0, cx1, tgt_w)

        despill_px = 0
        if cx0 > 0:
            lw, d_l = _despill_and_trim_wing(canvas[:, :cx0], "left", chroma_rgb, trim_px=2)
            lw = _feather_match_seam(lw, center_hd, "left", feather_px=24)
            canvas[:, :cx0] = lw
            despill_px += d_l
        if cx1 < tgt_w:
            rw, d_r = _despill_and_trim_wing(canvas[:, cx1:], "right", chroma_rgb, trim_px=2)
            rw = _feather_match_seam(rw, center_hd, "right", feather_px=24)
            canvas[:, cx1:] = rw
            despill_px += d_r

        # Lock 4:3 center exact pixel-for-pixel (0.00 px shift)
        canvas[:, cx0:cx1] = center_hd

        has_wings = cx0 > 0 or cx1 < tgt_w
        wing_luma_before = _wing_mean_luma_pct(canvas, cx0, cx1, tgt_w) if has_wings else 0.0

        staged.append(
            {
                "cam": cam,
                "canvas": canvas,
                "center_hd": center_hd,
                "cx0": cx0,
                "cx1": cx1,
                "has_wings": has_wings,
                "despill_px": despill_px,
                "raw_center_mae": raw_center_mae,
                "raw_border_mae": raw_border_mae,
                "wing_luma_before": wing_luma_before,
                "drift_clamped": False,
            }
        )

    # Cross-camera wing luminance drift clamp: enforce BOTH <= 6.0% offset AND room std <= 3.5%
    winged = [s for s in staged if s["has_wings"]]
    median_luma = float(np.median([s["wing_luma_before"] for s in winged])) if winged else 0.0
    if len(winged) >= 2:
        for _ in range(3):
            cur_lumas = np.array([_wing_mean_luma_pct(s["canvas"], s["cx0"], s["cx1"], tgt_w) for s in winged], dtype=np.float64)
            med = float(np.median(cur_lumas))
            drifts = cur_lumas - med
            cur_std = float(np.std(cur_lumas))
            if float(np.max(np.abs(drifts))) <= WING_DRIFT_CLAMP_PCT and cur_std <= GATE_C_MAX_WING_LUMA_STD:
                break
            # First clamp any extreme offset to <= WING_DRIFT_CLAMP_PCT, then scale offsets to hit target std
            target_drifts = np.clip(drifts, -WING_DRIFT_CLAMP_PCT, WING_DRIFT_CLAMP_PCT)
            td_std = float(np.std(med + target_drifts))
            if td_std > GATE_C_MAX_WING_LUMA_STD * 0.90:
                target_drifts = target_drifts * ((GATE_C_MAX_WING_LUMA_STD * 0.85) / max(td_std, 1e-6))
            for s, cur_wl, t_drift in zip(winged, cur_lumas, target_drifts):
                target_wl = med + float(t_drift)
                if abs(target_wl - float(cur_wl)) >= 0.15:
                    _apply_feathered_wing_shift(s["canvas"], s["cx0"], s["cx1"], tgt_w, (target_wl - float(cur_wl)) * 2.55)
                    s["drift_clamped"] = True

    cam_metrics: dict[str, Any] = {}
    final_wing_lumas: list[float] = []
    for s in staged:
        cam = s["cam"]
        cid = str(cam["id"])
        canvas = s["canvas"]
        cx0, cx1 = s["cx0"], s["cx1"]
        wing_luma_after = _wing_mean_luma_pct(canvas, cx0, cx1, tgt_w) if s["has_wings"] else 0.0
        if s["has_wings"]:
            final_wing_lumas.append(wing_luma_after)

        fin_center_mae, fin_border_mae = _measure_center_errors(canvas, s["center_hd"], cx0, cx1, tgt_w)
        out_path = out_dir / f"{cid}.png"
        Image.fromarray(canvas).save(out_path, compress_level=6)
        cam_metrics[cid] = {
            "output_path": str(out_path.resolve()),
            "center_shift_px": 0.0,
            "center_mae": round(fin_center_mae, 4),
            "center_border_mae": round(fin_border_mae, 4),
            "raw_center_mae": round(float(s["raw_center_mae"]), 4),
            "raw_center_border_mae": round(float(s["raw_border_mae"]), 4),
            "despill_px": int(s["despill_px"]),
            "wing_luma_before_pct": round(float(s["wing_luma_before"]), 2),
            "wing_luma_after_pct": round(wing_luma_after, 2),
            "drift_clamped": bool(s["drift_clamped"]),
        }

    metrics = {
        "room_id": profile["room_id"],
        "target_size": [tgt_w, tgt_h],
        "median_wing_luma_before_pct": round(median_luma, 2),
        "cross_camera_wing_luma_std_pct": round(float(np.std(final_wing_lumas)) if len(final_wing_lumas) > 1 else 0.0, 3),
        "cameras": cam_metrics,
    }
    _atomic_write_json(work_dir / "metrics.json", metrics)
    return metrics


# ---------------------------------------------------------------------------
# Luma-Normalized 3-Gate Verification (audita) & selective retry
# ---------------------------------------------------------------------------


def evaluate_gate_a(
    finished_rgb: np.ndarray,
    cam_meta: dict[str, Any],
    work_dir: Path,
) -> dict[str, Any]:
    """Gate A (>= 0.52): projected landmark gradient + chroma correlation in target ROIs."""
    landmarks = cam_meta.get("landmarks") or []
    if not landmarks:
        return {"status": "N/A", "pass": True, "score": None, "rois": []}

    ref_dir = work_dir / "guides" / "landmarks"
    roi_results: list[dict[str, Any]] = []
    h, w = finished_rgb.shape[:2]
    for lm in landmarks:
        x0, y0, x1, y1 = [int(v) for v in lm["target_roi"]]
        x0 = max(0, min(w - 1, x0))
        y0 = max(0, min(h - 1, y0))
        x1 = max(x0 + 1, min(w, x1))
        y1 = max(y0 + 1, min(h, y1))
        crop = finished_rgb[y0:y1, x0:x1]
        ref_path = ref_dir / lm["reference_patch"]
        with Image.open(ref_path) as ref_open:
            ref_im = np.asarray(
                ref_open.convert("RGB").resize((crop.shape[1], crop.shape[0]), BILINEAR),
                dtype=np.float32,
            )
        crop_f = crop.astype(np.float32)

        _, _, mag_ref = sobel_gradients(rgb_to_luma255(ref_im))
        _, _, mag_cur = sobel_gradients(rgb_to_luma255(crop_f))
        vr = (mag_ref - mag_ref.mean()).reshape(-1)
        vc = (mag_cur - mag_cur.mean()).reshape(-1)
        denom = float(np.linalg.norm(vr) * np.linalg.norm(vc))
        if denom < 1e-6:
            grad_ncc = 1.0 if float(np.abs(mag_ref.mean() - mag_cur.mean())) < 3.0 else 0.0
        else:
            grad_ncc = max(0.0, float(np.dot(vr, vc) / denom))

        chroma_diff = float(np.mean(np.abs(ref_im - crop_f)))
        chroma_sim = max(0.0, 1.0 - chroma_diff / 96.0)
        roi_score = 0.55 * grad_ncc + 0.45 * chroma_sim
        roi_results.append(
            {
                "id": lm["id"],
                "grad_ncc": round(grad_ncc, 4),
                "chroma_sim": round(chroma_sim, 4),
                "score": round(roi_score, 4),
                "pass": roi_score >= GATE_A_THRESHOLD,
            }
        )

    min_score = min(r["score"] for r in roi_results)
    passed = min_score >= GATE_A_THRESHOLD
    return {
        "status": "PASS" if passed else "FAIL",
        "pass": passed,
        "score": round(min_score, 4),
        "rois": roi_results,
    }


def detect_vertical_seam_pole(
    wing_rgb: np.ndarray,
    side: str,
    local_dr: float,
    landmarks: list[dict[str, Any]] | None = None,
    wing_x_offset: int = 0,
) -> dict[str, Any]:
    """O(H*W) detector for narrow freestanding 90-degree vertical pole/column artifacts hugging the 4:3 seam."""
    h, w = wing_rgb.shape[:2]
    if w < 16 or h < 32:
        return {"anti_pole_pass": True, "anti_pole_score": 1.0, "pole_detected": False, "pole_span": 0.0}

    # Build wing-local non-landmark mask so legitimate Gate A vertical landmarks are never flagged as seam poles
    non_lm = np.ones((h, w), dtype=bool)
    for lm in (landmarks or []):
        if lm.get("target_side") != side:
            continue
        lx0, ly0, lx1, ly1 = [int(v) for v in lm["target_roi"]]
        rx0 = max(0, min(w, lx0 - wing_x_offset))
        rx1 = max(0, min(w, lx1 - wing_x_offset))
        ry0 = max(0, min(h, ly0))
        ry1 = max(0, min(h, ly1))
        if rx1 > rx0 and ry1 > ry0:
            non_lm[ry0:ry1, rx0:rx1] = False

    # Orient so x=0 is the 4:3 seam and x increases outward
    if side == "left":
        oriented = wing_rgb[:, ::-1, :]
        oriented_valid = non_lm[:, ::-1]
    else:
        oriented = wing_rgb
        oriented_valid = non_lm

    y0, y1 = int(h * 0.15), int(h * 0.95)
    band = oriented[y0:y1, :, :].astype(np.float32)
    valid_band = oriented_valid[y0:y1, :]
    bh = band.shape[0]
    luma = rgb_to_luma255(band)
    gx, gy, _ = sobel_gradients(luma)
    abs_gx = np.abs(gx) * valid_band
    abs_gy = np.abs(gy) * valid_band

    seam_zone_w = min(w, max(48, int(round(w * 0.42))))
    edge_thresh = max(6.0, 0.28 * local_dr)
    vert_col_mask = (abs_gx[:, :seam_zone_w] > edge_thresh) & (abs_gx[:, :seam_zone_w] > 1.7 * abs_gy[:, :seam_zone_w])
    vert_span = vert_col_mask.mean(axis=0)  # (seam_zone_w,)

    # Precompute O(H*W) per-column RGB mean & prefix sums for O(1) range queries
    col_rgb = band.mean(axis=0)  # (w, 3)
    ps_rgb = np.zeros((w + 1, 3), dtype=np.float64)
    ps_rgb[1:] = np.cumsum(col_rgb, axis=0, dtype=np.float64)

    col_gx = abs_gx.mean(axis=0)
    col_gy = abs_gy.mean(axis=0)
    ps_gx = np.zeros((w + 1,), dtype=np.float64)
    ps_gy = np.zeros((w + 1,), dtype=np.float64)
    ps_gx[1:] = np.cumsum(col_gx, dtype=np.float64)
    ps_gy[1:] = np.cumsum(col_gy, dtype=np.float64)

    def _range_rgb(a: int, b: int) -> np.ndarray:
        a, b = max(0, a), min(w, b)
        if b <= a:
            return col_rgb[min(w - 1, a)]
        return (ps_rgb[b] - ps_rgb[a]) / float(b - a)

    def _range_mean(ps: np.ndarray, a: int, b: int) -> float:
        a, b = max(0, a), min(w, b)
        return float((ps[b] - ps[a]) / float(max(1, b - a)))

    min_pw = max(4, int(round(w * 0.025)))
    max_pw = min(max(min_pw + 4, int(round(w * 0.28))), seam_zone_w - 6)
    max_start = min(max(2, int(round(w * 0.18))), max(2, seam_zone_w - min_pw - 4))

    # Candidate outer edge columns with strong vertical continuity (eliminates step-gap blind spots at 4K)
    outer_candidates = [int(x) for x in np.flatnonzero(vert_span >= 0.48) if x >= min_pw and x + 6 < w]
    if not outer_candidates:
        return {"anti_pole_pass": True, "anti_pole_score": 1.0, "pole_detected": False, "pole_span": 0.0}

    inner_edge_cols = set(int(x) for x in np.flatnonzero(vert_span >= 0.42) if x <= max_start)
    # Seam-hugging starts [0..2] plus detected strong inner vertical edges
    start_candidates = sorted(inner_edge_cols | {0, 1, 2})

    worst_strength = 0.0
    pole_detected = False
    pole_bounds = None

    for x_end in outer_candidates:
        outer_win = vert_span[max(0, x_end - 2) : min(seam_zone_w, x_end + 3)]
        outer_edge_span = float(outer_win.max()) if outer_win.size else 0.0
        if outer_edge_span < 0.50:
            continue

        # Verify 90-degree vertical straightness once per candidate outer edge column
        ex0, ex1 = max(0, x_end - 5), min(w, x_end + 6)
        edge_strip = abs_gx[:, ex0:ex1]
        active_rows = edge_strip.max(axis=1) > edge_thresh
        if int(np.count_nonzero(active_rows)) < int(0.45 * bh):
            continue
        row_peaks = np.argmax(edge_strip, axis=1).astype(np.float32)
        if float(np.std(row_peaks[active_rows])) > 2.2:
            continue

        flank_r_rgb = _range_rgb(x_end + 3, min(w, x_end + 28))
        boundary_gx = _range_mean(ps_gx, max(0, x_end - 1), min(w, x_end + 2))

        for x_start in start_candidates:
            pw = x_end - x_start
            if pw < min_pw or pw > max_pw:
                continue

            pole_rgb = _range_rgb(x_start, x_end)
            outer_contrast = float(np.linalg.norm(pole_rgb - flank_r_rgb))
            if outer_contrast < max(16.0, 0.42 * local_dr):
                continue

            if x_start >= 3:
                inner_win = vert_span[max(0, x_start - 2) : min(seam_zone_w, x_start + 3)]
                inner_edge_span = float(inner_win.max()) if inner_win.size else 0.0
                flank_l_rgb = _range_rgb(max(0, x_start - 16), x_start)
                inner_contrast = float(np.linalg.norm(pole_rgb - flank_l_rgb))
                if inner_edge_span < 0.45 or inner_contrast < max(14.0, 0.35 * local_dr):
                    continue

            interior_gy = _range_mean(ps_gy, x_start + 1, max(x_start + 2, x_end - 1))
            if boundary_gx <= 1.5 * interior_gy:
                continue

            strength = min(1.0, 0.55 * outer_edge_span + 0.45 * min(1.0, outer_contrast / max(36.0, local_dr)))
            if strength > worst_strength:
                worst_strength = strength
                pole_detected = True
                pole_bounds = [int(x_start), int(x_end)]

    anti_pole_score = max(0.0, 1.0 - worst_strength) if pole_detected else 1.0
    anti_pole_pass = not pole_detected
    return {
        "anti_pole_pass": anti_pole_pass,
        "anti_pole_score": round(anti_pole_score, 4),
        "pole_detected": pole_detected,
        "pole_span": round(worst_strength, 4),
        "pole_bounds_from_seam": pole_bounds,
    }


def evaluate_gate_b_side(
    finished_rgb: np.ndarray,
    center_hd: np.ndarray,
    side: str,
    cx0: int,
    cx1: int,
    room_bible: dict[str, Any],
    cam_luma: dict[str, float],
    landmarks: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Evaluate luma-normalized Gate B dead-end floor enclosure on one wing side."""
    h, w = finished_rgb.shape[:2]
    wing = finished_rgb[:, :cx0] if side == "left" else finished_rgb[:, cx1:]
    ww = wing.shape[1]
    if ww < 8:
        return {"status": "N/A", "pass": True, "score": 1.0, "failures": []}

    wing_f = wing.astype(np.float32)
    wing_luma255 = rgb_to_luma255(wing_f)
    wing_luma_pct = float((wing_luma255 * (100.0 / 255.0)).mean())

    wall_p10 = float(cam_luma["wall_p10_255"])
    wall_p90 = float(cam_luma["wall_p90_255"])
    local_dr = max(wall_p90 - wall_p10, 6.0)

    y_low = int(h * 0.67)
    strip_w = max(8, min(32, max(8, center_hd.shape[1] // 8)))
    floor_src = (
        center_hd[y_low:, :strip_w].astype(np.float32)
        if side == "left"
        else center_hd[y_low:, -strip_w:].astype(np.float32)
    )
    floor_rgb_mean = floor_src.reshape(-1, 3).mean(axis=0)
    floor_luma_mean = float(rgb_to_luma255(floor_src).mean())
    floor_luma_std = max(10.0, float(rgb_to_luma255(floor_src).std()))

    outer_w = max(4, int(round(ww * 0.70)))
    corner = wing_f[y_low:, :outer_w] if side == "left" else wing_f[y_low:, ww - outer_w :]
    corner_luma = rgb_to_luma255(corner)
    c_gx, c_gy, _ = sobel_gradients(corner_luma)
    c_abs_gx = np.abs(c_gx)
    c_abs_gy = np.abs(c_gy)

    rgb_dist_floor = np.linalg.norm(corner - floor_rgb_mean[None, None, :], axis=-1)
    luma_dist_floor = np.abs(corner_luma - floor_luma_mean)
    luma_tol = max(14.0, min(28.0, 0.30 * local_dr + 0.5 * floor_luma_std))
    color_matches_floor = (rgb_dist_floor <= 34.0) & (luma_dist_floor <= luma_tol)
    if floor_luma_mean > 14.0:
        color_matches_floor &= corner_luma >= 9.0
    floor_plane_orient = (c_abs_gy >= 0.70 * c_abs_gx) | ((c_abs_gx < 4.0) & (c_abs_gy < 4.0))
    corner_floor_leak = float(np.mean(color_matches_floor & floor_plane_orient))

    plank_suppression = max(0.0, 1.0 - min(1.0, corner_floor_leak / 0.30))

    # Bright unweathered tan wood splinter excess (excluding verified Gate A landmark ROIs)
    tan_thresh_luma = max(wall_p90 + 18.0, 108.0)
    tan_mask = (
        (wing_f[..., 0] > wing_f[..., 1] + 12.0)
        & (wing_f[..., 1] > wing_f[..., 2] + 12.0)
        & (wing_f[..., 0] > wing_f[..., 2] + 28.0)
        & (wing_luma255 > tan_thresh_luma)
    )
    non_lm_mask = np.ones((h, ww), dtype=bool)
    wing_x_offset = 0 if side == "left" else cx1
    for lm in (landmarks or []):
        if lm.get("target_side") != side:
            continue
        lx0, ly0, lx1, ly1 = [int(v) for v in lm["target_roi"]]
        rx0 = max(0, min(ww, lx0 - wing_x_offset))
        rx1 = max(0, min(ww, lx1 - wing_x_offset))
        ry0 = max(0, min(h, ly0))
        ry1 = max(0, min(h, ly1))
        if rx1 > rx0 and ry1 > ry0:
            non_lm_mask[ry0:ry1, rx0:rx1] = False
    denom_tan = max(1, int(np.count_nonzero(non_lm_mask)))
    tan_excess = float(np.count_nonzero(tan_mask & non_lm_mask)) / float(denom_tan)

    # Anti-pole check (excluding verified Gate A landmark ROIs)
    pole_res = detect_vertical_seam_pole(wing, side, local_dr, landmarks=landmarks, wing_x_offset=wing_x_offset)
    anti_pole_score = float(pole_res["anti_pole_score"])
    anti_pole_pass = bool(pole_res["anti_pole_pass"])

    upper_src = (
        center_hd[:y_low, :strip_w].astype(np.float32)
        if side == "left"
        else center_hd[:y_low, -strip_w:].astype(np.float32)
    )
    upper_wall_luma_pct = float(rgb_to_luma_pct(upper_src).mean())
    ref_colors = [np.array(s["rgb"], dtype=np.float32) for s in room_bible["swatches"]]
    ref_colors.append(upper_src.reshape(-1, 3).mean(axis=0))
    ref_mat = np.stack(ref_colors, axis=0)

    sub_wing = wing_f[::4, ::4].reshape(-1, 3)
    dists_to_palette = np.linalg.norm(sub_wing[:, None, :] - ref_mat[None, :, :], axis=-1).min(axis=1)
    mean_palette_dist = float(dists_to_palette.mean())
    scene_integration = max(0.0, 1.0 - max(0.0, mean_palette_dist - 12.0) / 95.0)

    # Reject completely flat dead-black pillarbox wings on lit scenes
    flat_black_pillarbox = (
        wing_luma_pct < 0.25
        and float(wing_luma255.std()) < 0.25
        and upper_wall_luma_pct > 2.0
    )

    _, _, wing_mag = sobel_gradients(wing_luma255)
    norm_grad = float(np.percentile(wing_mag, 75)) / local_dr
    structural_signal = min(1.0, norm_grad / 0.14)
    perspective_enclosure = 0.0 if flat_black_pillarbox else (0.60 * plank_suppression + 0.40 * structural_signal)

    # Deep-shadow nocturnal wall credit: ONLY when the camera's own structural wall is nocturnal
    is_nocturnal_camera = float(cam_luma["wall_p50_pct"]) <= 12.0 and upper_wall_luma_pct <= 12.0
    nocturnal_credit = (
        is_nocturnal_camera
        and not flat_black_pillarbox
        and wing_luma_pct < 3.5
        and corner_floor_leak <= GATE_B_MAX_CORNER_LEAK
        and tan_excess <= 0.01
        and scene_integration >= 0.85
        and anti_pole_pass
    )
    if nocturnal_credit:
        perspective_enclosure = max(perspective_enclosure, 0.86)

    raw_score = (
        0.25 * plank_suppression
        + 0.25 * perspective_enclosure
        + 0.20 * anti_pole_score
        + 0.20 * scene_integration
        + 0.10 * max(0.0, 1.0 - corner_floor_leak / 0.15)
        - min(0.60, tan_excess * 12.0)
        - (0.65 if flat_black_pillarbox else 0.0)
    )
    score = max(0.0, min(1.0, raw_score))

    failures: list[str] = []
    if flat_black_pillarbox:
        failures.append("flat_black_pillarbox_wing")
    if corner_floor_leak > GATE_B_MAX_CORNER_LEAK:
        failures.append("corner_floor_leak")
    if not anti_pole_pass:
        failures.append("vertical_seam_pole")
    if tan_excess > GATE_B_MAX_TAN_EXCESS:
        failures.append("tan_splinter_excess")
    if score < GATE_B_THRESHOLD and not failures:
        failures.append("low_perspective_enclosure")

    passed = (
        not flat_black_pillarbox
        and score >= GATE_B_THRESHOLD
        and corner_floor_leak <= GATE_B_MAX_CORNER_LEAK
        and anti_pole_pass
        and tan_excess <= GATE_B_MAX_TAN_EXCESS
    )
    return {
        "side": side,
        "status": "PASS" if passed else "FAIL",
        "pass": passed,
        "score": round(score, 4),
        "wing_luma_pct": round(wing_luma_pct, 2),
        "local_dr": round(local_dr, 2),
        "plank_suppression": round(plank_suppression, 4),
        "perspective_enclosure": round(perspective_enclosure, 4),
        "corner_floor_leak": round(corner_floor_leak, 4),
        "tan_excess": round(tan_excess, 4),
        "anti_pole_score": round(anti_pole_score, 4),
        "anti_pole_pass": anti_pole_pass,
        "scene_integration": round(scene_integration, 4),
        "nocturnal_enclosure_credit": nocturnal_credit,
        "failures": failures,
    }


def evaluate_gate_c_camera(
    finished_rgb: np.ndarray,
    center_hd: np.ndarray,
    cam_meta: dict[str, Any],
    chroma_rgb: tuple[int, int, int],
    raw_metrics: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Evaluate per-camera Gate C metrics (finished + raw NB3 center/8px-border MAE, bleed, seam delta)."""
    h, w = finished_rgb.shape[:2]
    cx0, _, cx1, _ = cam_meta["target_geometry"]["center_box"]
    fin_center_mae, fin_border_mae = _measure_center_errors(finished_rgb, center_hd, cx0, cx1, w)
    raw_center_mae = float(raw_metrics["raw_center_mae"]) if (raw_metrics and "raw_center_mae" in raw_metrics) else 0.0
    raw_border_mae = (
        float(raw_metrics["raw_center_border_mae"])
        if (raw_metrics and "raw_center_border_mae" in raw_metrics)
        else 0.0
    )
    center_mae = max(fin_center_mae, raw_center_mae)
    center_border_mae = max(fin_border_mae, raw_border_mae)

    cur_center = finished_rgb[:, cx0:cx1].astype(np.float32)
    c_arr = np.array(chroma_rgb, dtype=np.float32)
    wing_bleed_hits = 0
    wing_total_px = 0
    wing_lumas: list[np.ndarray] = []
    seam_deltas: list[float] = []

    def _seam_delta(inner_strip: np.ndarray, outer_strip: np.ndarray) -> float:
        tile_h = max(8, min(24, max(8, h // 24)))
        n_tiles = max(1, h // tile_h)
        in_t = inner_strip[: n_tiles * tile_h].reshape(n_tiles, tile_h, -1, 3).mean(axis=(1, 2))
        out_t = outer_strip[: n_tiles * tile_h].reshape(n_tiles, tile_h, -1, 3).mean(axis=(1, 2))
        diffs = np.mean(np.abs(in_t - out_t), axis=-1)
        return float(np.percentile(diffs, 95))

    if cx0 > 0:
        lw = finished_rgb[:, :cx0].astype(np.float32)
        wing_bleed_hits += int(np.count_nonzero(np.linalg.norm(lw - c_arr, axis=-1) < 38.0))
        wing_total_px += int(lw.shape[0] * lw.shape[1])
        wing_lumas.append(rgb_to_luma_pct(lw).reshape(-1))
        seam_deltas.append(_seam_delta(cur_center[:, :3], lw[:, -3:]))
    if cx1 < w:
        rw = finished_rgb[:, cx1:].astype(np.float32)
        wing_bleed_hits += int(np.count_nonzero(np.linalg.norm(rw - c_arr, axis=-1) < 38.0))
        wing_total_px += int(rw.shape[0] * rw.shape[1])
        wing_lumas.append(rgb_to_luma_pct(rw).reshape(-1))
        seam_deltas.append(_seam_delta(cur_center[:, -3:], rw[:, :3]))

    wing_bleed_ratio = wing_bleed_hits / max(1, wing_total_px)
    max_seam_delta = max(seam_deltas) if seam_deltas else 0.0
    wing_luma_mean = float(np.concatenate(wing_lumas).mean()) if wing_lumas else 0.0

    failures: list[str] = []
    if center_mae > GATE_C_MAX_CENTER_MAE:
        failures.append("center_mae_exceeded")
    if center_border_mae > GATE_C_MAX_BORDER_MAE:
        failures.append("center_border_intrusion")
    if wing_bleed_ratio > GATE_C_MAX_BLEED_RATIO:
        failures.append("wing_chroma_bleed")
    if max_seam_delta > GATE_C_MAX_SEAM_DELTA:
        failures.append("seam_delta_exceeded")

    return {
        "pass": len(failures) == 0,
        "center_mae": round(center_mae, 4),
        "center_border_mae": round(center_border_mae, 4),
        "finished_center_mae": round(fin_center_mae, 4),
        "finished_center_border_mae": round(fin_border_mae, 4),
        "raw_center_mae": round(raw_center_mae, 4),
        "raw_center_border_mae": round(raw_border_mae, 4),
        "wing_bleed_ratio": round(wing_bleed_ratio, 6),
        "max_seam_delta_rgb": round(max_seam_delta, 3),
        "wing_luma_pct": round(wing_luma_mean, 2),
        "failures": failures,
    }


def _generate_selective_retries(
    work_dir: Path,
    profile: dict[str, Any],
    cam_reports: dict[str, Any],
    tentativa: int,
) -> list[dict[str, Any]]:
    """Regenerate escalated fontes/ + queue_items_retry.json ONLY for failed cameras."""
    next_attempt = tentativa + 1
    nb3_size = (int(profile["nb3_size"][0]), int(profile["nb3_size"][1]))
    target_size = (int(profile["target_size"][0]), int(profile["target_size"][1]))
    chroma_rgb = tuple(int(v) for v in profile["chroma_rgb"])

    all_camera_rgbs = {str(c["id"]): load_rgb(Path(c["input"])) for c in profile["cameras"]}
    retry_items: list[dict[str, Any]] = []

    for cam in profile["cameras"]:
        cid = str(cam["id"])
        rep = cam_reports[cid]
        if rep["overall_pass"]:
            continue

        gate_c_fail = not rep["gate_c"]["pass"]
        gate_b_fail = not rep["gate_b"]["pass"]
        gate_a_fail = not rep["gate_a"]["pass"]

        retry_failures: list[str] = []
        if gate_c_fail:
            retry_failures.extend(rep["gate_c"]["failures"])
        if gate_b_fail:
            retry_failures.extend(rep["gate_b"]["failures"])
        if gate_a_fail:
            retry_failures.append("landmark_continuity_mismatch")

        # Gate C border intrusion gets 72px seam gap + CRITICAL 4:3 BOUNDARY LOCK;
        # Gate B corner leak / low enclosure gets 44px on Attempt >= 3;
        # vertical_seam_pole / tan_splinter_excess keeps 72px breathing room away from 4:3 seam.
        b_fails = set(rep["gate_b"]["failures"])
        c_fails = set(rep["gate_c"]["failures"])
        if gate_c_fail and ("center_border_intrusion" in c_fails or "center_mae_exceeded" in c_fails):
            retry_reason = "gate_c"
        elif gate_b_fail and (
            "corner_floor_leak" in b_fails
            or "low_perspective_enclosure" in b_fails
            or "flat_black_pillarbox_wing" in b_fails
        ):
            retry_reason = "gate_b_leak"
        elif gate_b_fail:
            retry_reason = "gate_b_seam"
        else:
            retry_reason = "gate_a"

        cc = dict(cam)
        cc["_resolved_input"] = Path(cam["input"])
        cc["_resolved_depth16"] = Path(cam["depth16"]) if cam.get("depth16") else None
        cc["_resolved_upscaled"] = Path(cam["upscaled_center"]) if cam.get("upscaled_center") else None

        plate, guide_im, cam_meta, q_item = _compose_camera_plate(
            cam_cfg=cc,
            cam_rgb=all_camera_rgbs[cid],
            all_camera_rgbs=all_camera_rgbs,
            room_bible=profile["room_bible"],
            chroma_rgb=chroma_rgb,
            nb3_size=nb3_size,
            target_size=target_size,
            left_topo=cam["left_topology"],
            right_topo=cam["right_topology"],
            left_pre=cam["left_wall_precheck"],
            right_pre=cam["right_wall_precheck"],
            pitch_class=cam["pitch_class"],
            pitch_deg=float(cam["pitch_deg"]),
            landmarks_specs=cam.get("landmarks_specs") or [],
            work_dir=work_dir,
            room_id=profile["room_id"],
            game_name=profile["game_name"],
            style_anchor=profile["style_anchor"],
            attempt=next_attempt,
            retry_reason=retry_reason,
            retry_failures=retry_failures,
            preserve_ref_patches=True,
        )
        Image.fromarray(plate).save(work_dir / cam_meta["fonte_path"])
        guide_im.save(work_dir / cam_meta["guide_path"])
        retry_items.append(q_item)

    _atomic_write_json(work_dir / "queue_items_retry.json", retry_items)
    return retry_items


def audita(
    pasta_trabalho: str | Path,
    tentativa: int = 1,
    max_tentativas: int = 2,
    prepara_retry: bool = False,
    finished_dir: str | Path | None = None,
) -> dict[str, Any]:
    """Run luma-normalized 3-Gate (A/B/C) verification and optional failure-gated retry prep."""
    work_dir = Path(pasta_trabalho)
    profile = _read_json(work_dir / "room_profile.json")
    metrics_file = work_dir / "metrics.json"
    metrics_cams = (_read_json(metrics_file).get("cameras") or {}) if metrics_file.is_file() else {}
    f_dir = Path(finished_dir) if finished_dir else work_dir / "finished"
    tgt_w, tgt_h = int(profile["target_size"][0]), int(profile["target_size"][1])
    chroma_rgb = tuple(int(v) for v in profile["chroma_rgb"])

    cam_reports: dict[str, Any] = {}
    winged_cam_lumas: dict[str, float] = {}

    for cam in profile["cameras"]:
        cid = _validate_camera_id(str(cam["id"]))
        fin_path = f_dir / f"{cid}.png"
        if not fin_path.is_file():
            raise FileNotFoundError(f"Finished 16:9 image missing for camera '{cid}': {fin_path}")
        fin_rgb = load_rgb(fin_path)
        if fin_rgb.shape[:2] != (tgt_h, tgt_w):
            fin_rgb = np.asarray(Image.fromarray(fin_rgb).resize((tgt_w, tgt_h), LANCZOS), dtype=np.uint8)

        center_src_path = Path(cam["upscaled_center"]) if cam.get("upscaled_center") else Path(cam["input"])
        cx0, _, cx1, _ = cam["target_geometry"]["center_box"]
        core_w = cx1 - cx0
        with Image.open(center_src_path) as cim:
            center_hd = np.asarray(cim.convert("RGB").resize((core_w, tgt_h), LANCZOS), dtype=np.uint8)

        gate_a = evaluate_gate_a(fin_rgb, cam, work_dir)

        b_sides: list[dict[str, Any]] = []
        cam_luma = profile["room_bible"]["per_camera_luma"][cid]
        if cam["left_topology"] == "dead_end_floor" and not cam["left_wall_precheck"]["closed"] and cx0 > 0:
            b_sides.append(
                evaluate_gate_b_side(
                    fin_rgb, center_hd, "left", cx0, cx1, profile["room_bible"], cam_luma, cam.get("landmarks")
                )
            )
        if cam["right_topology"] == "dead_end_floor" and not cam["right_wall_precheck"]["closed"] and cx1 < tgt_w:
            b_sides.append(
                evaluate_gate_b_side(
                    fin_rgb, center_hd, "right", cx0, cx1, profile["room_bible"], cam_luma, cam.get("landmarks")
                )
            )

        if not b_sides:
            gate_b = {"status": "N/A", "pass": True, "score": None, "sides": [], "failures": []}
        else:
            b_pass = all(s["pass"] for s in b_sides)
            b_score = min(s["score"] for s in b_sides)
            b_fails = sorted({f for s in b_sides for f in s["failures"]})
            gate_b = {
                "status": "PASS" if b_pass else "FAIL",
                "pass": b_pass,
                "score": round(b_score, 4),
                "sides": b_sides,
                "failures": b_fails,
            }

        gate_c = evaluate_gate_c_camera(fin_rgb, center_hd, cam, chroma_rgb, raw_metrics=metrics_cams.get(cid))
        if cx0 > 0 or cx1 < tgt_w:
            winged_cam_lumas[cid] = gate_c["wing_luma_pct"]

        cam_reports[cid] = {
            "camera_id": cid,
            "finished_path": str(fin_path.resolve()),
            "gate_a": gate_a,
            "gate_b": gate_b,
            "gate_c": gate_c,
            "overall_pass": bool(gate_a["pass"] and gate_b["pass"] and gate_c["pass"]),
        }

    wing_lumas = list(winged_cam_lumas.values())
    wing_luma_std = float(np.std(wing_lumas)) if len(wing_lumas) > 1 else 0.0
    room_coherence_pass = wing_luma_std <= GATE_C_MAX_WING_LUMA_STD
    if not room_coherence_pass:
        med_wl = float(np.median(wing_lumas))
        outliers = [cid for cid, wl in winged_cam_lumas.items() if abs(wl - med_wl) > GATE_C_MAX_WING_LUMA_STD]
        if not outliers:
            # All equal distance from median (e.g. 2 cameras): pick camera furthest from room P50
            room_p50 = float(profile["room_bible"]["room_luma_p50_pct"])
            outliers = [max(winged_cam_lumas.keys(), key=lambda c: abs(winged_cam_lumas[c] - room_p50))]
        for cid in outliers:
            rep = cam_reports[cid]
            rep["gate_c"]["failures"].append("cross_camera_wing_luma_std_exceeded")
            rep["gate_c"]["pass"] = False
            rep["overall_pass"] = False

    for rep in cam_reports.values():
        rep["gate_c"]["status"] = "PASS" if rep["gate_c"]["pass"] else "FAIL"

    failed_ids = [cid for cid, r in cam_reports.items() if not r["overall_pass"]]
    retry_items: list[dict[str, Any]] = []
    if prepara_retry and failed_ids:
        retry_items = _generate_selective_retries(work_dir, profile, cam_reports, tentativa)

    report = {
        "room_id": profile["room_id"],
        "attempt": int(tentativa),
        "max_attempts": int(max_tentativas),
        "retry_budget_exceeded": bool(tentativa >= max_tentativas and len(failed_ids) > 0),
        "overall_pass": len(failed_ids) == 0,
        "failed_cameras": failed_ids,
        "room_wing_luma_std_pct": round(wing_luma_std, 3),
        "room_wing_luma_std_pass": room_coherence_pass,
        "retry_prepared_count": len(retry_items),
        "cameras": cam_reports,
    }
    _atomic_write_json(work_dir / "audit_report.json", report)
    return report


# ---------------------------------------------------------------------------
# Interactive HTML Showcase (vitrine) — <1.3 MB main, <260 KB compact, <=132 chars/line
# ---------------------------------------------------------------------------


def _encode_jpeg_chunks(im: Image.Image, max_w: int, quality: int, chunk_len: int = 88) -> list[str]:
    if im.width > max_w:
        new_h = max(1, int(round(im.height * (max_w / float(im.width)))))
        im = im.resize((max_w, new_h), LANCZOS)
    buf = io.BytesIO()
    im.convert("RGB").save(buf, format="JPEG", quality=quality, optimize=True)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return [b64[i : i + chunk_len] for i in range(0, len(b64), chunk_len)]


def _build_43_pillarbox(src_path: Path, tgt_geom: dict[str, Any]) -> Image.Image:
    w, h = int(tgt_geom["canvas_w"]), int(tgt_geom["canvas_h"])
    cx0, _, cx1, _ = tgt_geom["center_box"]
    core_w = cx1 - cx0
    canvas = Image.new("RGB", (w, h), (10, 12, 16))
    with Image.open(src_path) as im:
        core = im.convert("RGB").resize((core_w, h), LANCZOS)
    canvas.paste(core, (cx0, 0))
    return canvas


def _render_vitrine_html(
    profile: dict[str, Any],
    audit: dict[str, Any] | None,
    work_dir: Path,
    max_w: int,
    quality: int,
) -> str:
    """Render self-contained XSS-safe Portuguese dark-theme HTML showcase with every line <= 132 chars."""
    room_title = _escape_html_max_len(str(profile["room_id"]), 60)
    game_title = _escape_html_max_len(str(profile["game_name"]), 80)
    bible = profile["room_bible"]
    tgt_w, tgt_h = int(profile["target_size"][0]), int(profile["target_size"][1])

    img_blocks: list[str] = []
    cam_payloads: list[dict[str, Any]] = []
    fin_dir = work_dir / "finished"

    for idx, cam in enumerate(profile["cameras"]):
        cid = str(cam["id"])
        fin_path = fin_dir / f"{cid}.png"
        src_img_path = fin_path if fin_path.is_file() else (work_dir / cam["fonte_path"])
        with Image.open(src_img_path) as fin_open:
            fin_chunks = _encode_jpeg_chunks(fin_open.convert("RGB"), max_w=max_w, quality=quality)
        orig_im = _build_43_pillarbox(Path(cam["input"]), cam["target_geometry"])
        orig_chunks = _encode_jpeg_chunks(orig_im, max_w=max_w, quality=max(42, quality - 6))
        orig_im.close()

        # Short numeric keys guarantee IMGS lines never exceed 132 chars regardless of camera id length/accents
        key_fin = f"c{idx}_169"
        key_orig = f"c{idx}_43"
        for k, chunks in ((key_fin, fin_chunks), (key_orig, orig_chunks)):
            img_blocks.append(f'  "{k}": [')
            img_blocks.append('    "data:image/jpeg;base64,",')
            for ch in chunks:
                img_blocks.append(f'    "{ch}",')
            img_blocks.append("  ].join(''),")

        cx0, _, cx1, _ = cam["target_geometry"]["center_box"]
        rep = (audit or {}).get("cameras", {}).get(cid)
        cam_payloads.append(
            {
                "id": cid,
                "key169": key_fin,
                "key43": key_orig,
                "placement": cam["placement"],
                "pitch": cam["pitch_class"],
                "leftTopo": cam["left_topology"],
                "rightTopo": cam["right_topology"],
                "leftClosed": bool(cam["left_wall_precheck"]["closed"]),
                "rightClosed": bool(cam["right_wall_precheck"]["closed"]),
                "x0Pct": round(100.0 * cx0 / tgt_w, 3),
                "x1Pct": round(100.0 * cx1 / tgt_w, 3),
                "landmarks": [
                    {
                        "id": lm["id"],
                        "x": round(100.0 * lm["target_roi"][0] / tgt_w, 2),
                        "y": round(100.0 * lm["target_roi"][1] / tgt_h, 2),
                        "w": round(100.0 * (lm["target_roi"][2] - lm["target_roi"][0]) / tgt_w, 2),
                        "h": round(100.0 * (lm["target_roi"][3] - lm["target_roi"][1]) / tgt_h, 2),
                    }
                    for lm in (cam.get("landmarks") or [])
                ],
                "audit": rep,
            }
        )

    swatch_html_lines: list[str] = []
    for sw in bible["swatches"][:6]:
        hx = _escape_html_max_len(sw["hex"], 12)
        lp = f"{sw['luma_pct']:.1f}%"
        swatch_html_lines.append(
            f'      <span class="sw"><i style="background:{hx}"></i>{hx} ({lp})</span>'
        )

    std_val = f"{audit['room_wing_luma_std_pct']:.2f}%" if audit else "N/A"
    overall_txt = "APROVADO" if (audit and audit.get("overall_pass")) else ("PENDENTE" if not audit else "REVISAR")
    overall_cls = "ok" if overall_txt == "APROVADO" else ("warn" if overall_txt == "PENDENTE" else "bad")

    # Compact wrapped JSON safe against </script> breakout and guaranteed <= 132 chars/line
    meta_lines = ["const CAMS = ["]
    for cp in cam_payloads:
        raw_j = _safe_script_json(cp)
        step = 48
        for i in range(0, len(raw_j), step):
            piece = raw_j[i : i + step]
            prefix = "  JSON.parse(" if i == 0 else "    + "
            suffix = ")," if i + step >= len(raw_j) else ""
            meta_lines.append(f"{prefix}{_safe_script_json(piece)}{suffix}")
    meta_lines.append("];")

    lines = [
        "<!DOCTYPE html>",
        '<html lang="pt-BR">',
        "<head>",
        '<meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width,initial-scale=1">',
        f"<title>Vitrine 16:9 - {room_title}</title>",
        "<style>",
        ":root{--bg:#0d1016;--card:#151a24;--line:#283142;--fg:#e8edf5;--mut:#95a2b8;",
        "  --ok:#3ddc84;--bad:#ff5c77;--warn:#f5b942;--acc:#4cc9f0}",
        "*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);",
        "  font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif}",
        "header{padding:16px 20px;border-bottom:1px solid var(--line);background:#111620}",
        "h1{margin:0 0 6px;font-size:18px}.sub{color:var(--mut);font-size:13px}",
        ".bar{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;align-items:center}",
        ".sw{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border-radius:6px;",
        "  background:var(--card);border:1px solid var(--line);font-variant-numeric:tabular-nums}",
        ".sw i{display:inline-block;width:12px;height:12px;border-radius:3px;",
        "  border:1px solid rgba(255,255,255,.25)}",
        ".badge{padding:2px 8px;border-radius:99px;font-weight:600;font-size:12px;",
        "  font-variant-numeric:tabular-nums}",
        ".ok{background:#123824;color:var(--ok)}.bad{background:#3d141d;color:var(--bad)}",
        ".warn{background:#3a2d10;color:var(--warn)}",
        "main{padding:16px 20px;display:grid;gap:18px;max-width:1440px;margin:0 auto}",
        ".card{background:var(--card);border:1px solid var(--line);border-radius:10px;",
        "  overflow:hidden}",
        ".top{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;",
        "  padding:12px 14px;border-bottom:1px solid var(--line);align-items:center}",
        ".btns{display:flex;flex-wrap:wrap;gap:6px}",
        "button{background:#1d2433;color:var(--fg);border:1px solid var(--line);",
        "  border-radius:6px;padding:5px 10px;cursor:pointer;font-size:12px}",
        "button.on{background:var(--acc);color:#091018;border-color:var(--acc);font-weight:600}",
        ".stage{position:relative;width:100%;aspect-ratio:16/9;background:#080a0e;",
        "  overflow:hidden;user-select:none}",
        ".stage img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain}",
        ".clip43{position:absolute;inset:0;overflow:hidden;pointer-events:none}",
        ".divider{position:absolute;top:0;bottom:0;width:2px;background:var(--acc);",
        "  pointer-events:none;box-shadow:0 0 8px rgba(76,201,240,.8)}",
        ".slider{width:100%;margin:0;display:block;accent-color:var(--acc)}",
        ".ov{position:absolute;inset:0;pointer-events:none}",
        ".seam{position:absolute;top:0;bottom:0;border-left:2px dashed rgba(76,201,240,.85)}",
        ".roi{position:absolute;border:2px solid var(--ok);background:rgba(61,220,132,.12);",
        "  font-size:11px;color:#d8ffea;padding:2px 4px}",
        ".zone{position:absolute;top:0;bottom:0;background:rgba(245,185,66,.12);",
        "  border:1px solid rgba(245,185,66,.5);font-size:11px;padding:6px;color:#ffe6a8}",
        ".tele{display:flex;flex-wrap:wrap;gap:8px;padding:10px 14px;font-size:12px;",
        "  border-top:1px solid var(--line);font-variant-numeric:tabular-nums}",
        ".kv{background:#10141d;padding:4px 8px;border-radius:6px;border:1px solid var(--line)}",
        "</style>",
        "</head>",
        "<body>",
        "<header>",
        f"  <h1>Vitrine 16:9 Multicamera: {room_title}</h1>",
        f'  <div class="sub">{game_title} |',
        f'    P10={bible["room_luma_p10_pct"]:.1f}% | P50={bible["room_luma_p50_pct"]:.1f}% |',
        f'    P90={bible["room_luma_p90_pct"]:.1f}% | Desvio asas={std_val}',
        f'    <span class="badge {overall_cls}">{overall_txt}</span>',
        "  </div>",
        '  <div class="bar">',
        *swatch_html_lines,
        "  </div>",
        "</header>",
        '<main id="app"></main>',
        "<script>",
        "const IMGS = {",
        *img_blocks,
        "};",
        *meta_lines,
        "const app = document.getElementById('app');",
        "const E = {'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'};",
        "function esc(s){return String(s==null?'':s).replace(/[&<>\"']/g,m=>E[m]);}",
        "function badge(st){const c=st==='PASS'?'ok':(st==='N/A'?'warn':'bad');",
        "  return `<span class='badge ${c}'>${esc(st||'N/A')}</span>`;}",
        "for (const cam of CAMS) {",
        "  const card = document.createElement('section'); card.className = 'card';",
        "  let mode = '169', showGuides = true, split = 50;",
        "  const a = cam.audit;",
        "  const ga = a ? a.gate_a : null, gb = a ? a.gate_b : null, gc = a ? a.gate_c : null;",
        "  const cid = esc(cam.id);",
        "  card.innerHTML = `",
        "    <div class='top'>",
        "      <div><strong>${cid}</strong> <span class='sub'>(${esc(cam.placement)}, ${esc(cam.pitch)},",
        "        E:${esc(cam.leftTopo)} / D:${esc(cam.rightTopo)})</span></div>",
        "      <div class='btns'>",
        "        <button data-m='169' class='on'>16:9</button>",
        "        <button data-m='curtain'>Cortina 4:3 vs 16:9</button>",
        "        <button data-m='roi'>Marcos &amp; Bloqueios</button>",
        "        <button data-g='1' class='on'>Guias 4:3</button>",
        "      </div>",
        "    </div>",
        "    <div class='stage'>",
        "      <img class='i169' src='${IMGS[cam.key169]}' alt='${cid} 16:9'>",
        "      <div class='clip43' style='display:none'>",
        "        <img class='i43' src='${IMGS[cam.key43]}' alt='${cid} 4:3'>",
        "      </div>",
        "      <div class='divider' style='display:none;left:50%'></div>",
        "      <div class='ov'></div>",
        "    </div>",
        "    <input class='slider' type='range' min='0' max='100' value='50' style='display:none'>",
        "    <div class='tele'>",
        "      <div class='kv'>Portao A: ${ga ? badge(ga.status)+' '+esc(ga.score??'N/A') : 'N/A'}</div>",
        "      <div class='kv'>Portao B: ${gb ? badge(gb.status)+' '+esc(gb.score??'N/A') : 'N/A'}</div>",
        "      <div class='kv'>Portao C: ${gc ? badge(gc.status)+' MAE='+esc(gc.center_mae) : 'N/A'}</div>",
        "      <div class='kv'>Borda 8px: ${gc ? esc(gc.center_border_mae) : 'N/A'}</div>",
        "      <div class='kv'>Emenda RGB: ${gc ? esc(gc.max_seam_delta_rgb) : 'N/A'}</div>",
        "      <div class='kv'>Bleed: ${gc ? (gc.wing_bleed_ratio*100).toFixed(3)+'%' : 'N/A'}</div>",
        "    </div>`;",
        "  const ov = card.querySelector('.ov'), clip = card.querySelector('.clip43');",
        "  const div = card.querySelector('.divider'), sl = card.querySelector('.slider');",
        "  function redraw() {",
        "    let h = '';",
        "    if (showGuides) {",
        "      if (cam.x0Pct > 0) h += `<div class='seam' style='left:${cam.x0Pct}%'></div>`;",
        "      if (cam.x1Pct < 100) h += `<div class='seam' style='left:${cam.x1Pct}%'></div>`;",
        "    }",
        "    if (mode === 'roi') {",
        "      if (cam.x0Pct > 0) {",
        "        const lbl = esc(cam.leftClosed ? 'WALL_ALREADY_CLOSED' : cam.leftTopo);",
        "        h += `<div class='zone' style='left:0;width:${cam.x0Pct}%'>${lbl}</div>`;",
        "      }",
        "      if (cam.x1Pct < 100) {",
        "        const lbl = esc(cam.rightClosed ? 'WALL_ALREADY_CLOSED' : cam.rightTopo);",
        "        h += `<div class='zone' style='left:${cam.x1Pct}%;width:${100-cam.x1Pct}%'>${lbl}</div>`;",
        "      }",
        "      for (const lm of cam.landmarks) {",
        "        h += `<div class='roi' style='left:${lm.x}%;top:${lm.y}%;width:${lm.w}%;height:${lm.h}%'>",
        "          Gate A: ${esc(lm.id)}</div>`;",
        "      }",
        "    }",
        "    ov.innerHTML = h;",
        "    const isC = mode === 'curtain';",
        "    clip.style.display = isC ? 'block' : 'none';",
        "    div.style.display = isC ? 'block' : 'none';",
        "    sl.style.display = isC ? 'block' : 'none';",
        "    if (isC) {",
        "      clip.style.clipPath = `inset(0 ${100 - split}% 0 0)`;",
        "      div.style.left = `${split}%`;",
        "    }",
        "  }",
        "  sl.addEventListener('input', () => { split = Number(sl.value); redraw(); });",
        "  card.querySelectorAll('button[data-m]').forEach(b => b.addEventListener('click', () => {",
        "    mode = b.dataset.m;",
        "    card.querySelectorAll('button[data-m]').forEach(x => x.classList.toggle('on', x === b));",
        "    redraw();",
        "  }));",
        "  const gbBtn = card.querySelector('button[data-g]');",
        "  gbBtn.addEventListener('click', () => {",
        "    showGuides = !showGuides; gbBtn.classList.toggle('on', showGuides); redraw();",
        "  });",
        "  redraw(); app.appendChild(card);",
        "}",
        "</script>",
        "</body>",
        "</html>",
    ]
    return "\n".join(lines) + "\n"


def _write_budgeted_html(
    profile: dict[str, Any],
    audit: dict[str, Any] | None,
    work_dir: Path,
    out_path: Path,
    budget_bytes: int,
    start_w: int,
    start_q: int,
) -> dict[str, Any]:
    """Render and shrink JPEG dimensions/quality deterministically until under budget_bytes."""
    w, q = start_w, start_q
    html_text = ""
    raw_bytes = b""
    for _ in range(14):
        html_text = _render_vitrine_html(profile, audit, work_dir, max_w=w, quality=q)
        raw_bytes = html_text.encode("utf-8")
        if len(raw_bytes) <= budget_bytes:
            break
        w = max(160, int(w * 0.78))
        q = max(26, q - 6)
    _atomic_write_bytes(out_path, raw_bytes)
    max_line = max((len(ln) for ln in html_text.splitlines()), default=0)
    return {
        "path": str(out_path.resolve()),
        "bytes": len(raw_bytes),
        "budget_bytes": budget_bytes,
        "over_budget": len(raw_bytes) > budget_bytes,
        "max_line_chars": max_line,
    }


def vitrine(
    pasta_trabalho: str | Path,
    html_path: str | Path,
    compacto_path: str | Path | None = None,
) -> dict[str, Any]:
    """Generate main (<1.3 MB) and optional compact (<260 KB) interactive Portuguese HTML showcases."""
    work_dir = Path(pasta_trabalho)
    profile = _read_json(work_dir / "room_profile.json")
    audit_file = work_dir / "audit_report.json"
    audit = _read_json(audit_file) if audit_file.is_file() else None

    res: dict[str, Any] = {
        "main": _write_budgeted_html(
            profile, audit, work_dir, Path(html_path), HTML_MAIN_BUDGET_BYTES, start_w=1280, start_q=82
        )
    }
    if compacto_path:
        res["compact"] = _write_budgeted_html(
            profile, audit, work_dir, Path(compacto_path), HTML_COMPACT_BUDGET_BYTES, start_w=680, start_q=64
        )
    return res


# ---------------------------------------------------------------------------
# Deterministic self-tests (--teste)
# ---------------------------------------------------------------------------


def _make_room_scene(
    w: int = 320,
    h: int = 240,
    *,
    wall_rgb=(42, 46, 54),
    floor_rgb=(96, 86, 74),
    prop_left: bool = False,
) -> np.ndarray:
    """Create a synthetic 4:3 interior room with architectural wall (upper 2/3) and plank floor (lower 1/3)."""
    img = np.zeros((h, w, 3), dtype=np.uint8)
    y_floor = int(h * 0.67)
    yy, xx = np.mgrid[0:h, 0:w]
    wall_tex = (np.sin(xx * 0.14) * 5.0 + np.cos(yy * 0.18) * 4.0).astype(np.float32)
    for c in range(3):
        img[:y_floor, :, c] = np.clip(wall_rgb[c] + wall_tex[:y_floor], 0, 255).astype(np.uint8)
    plank = (np.sin(yy[y_floor:] * 0.55) * 9.0 + np.cos(xx[y_floor:] * 0.06) * 3.0).astype(np.float32)
    for c in range(3):
        img[y_floor:, :, c] = np.clip(floor_rgb[c] + plank, 0, 255).astype(np.uint8)
    img[36:140, w - 72 : w - 12] = np.array([128, 108, 72], dtype=np.uint8)
    img[50:126, w - 60 : w - 24] = np.array([185, 165, 110], dtype=np.uint8)
    img[84:92, w - 60 : w - 24] = np.array([50, 42, 34], dtype=np.uint8)
    img[50:126, w - 44 : w - 38] = np.array([50, 42, 34], dtype=np.uint8)

    if prop_left:
        img[24:h, :24] = np.array([72, 76, 84], dtype=np.uint8)
        img[24:h, 20:24] = np.array([18, 20, 24], dtype=np.uint8)
    return img


def _build_angled_wall_wing(h: int, wing_w: int, side: str, base_rgb=(40, 44, 52), nocturnal: bool = False) -> np.ndarray:
    """Synthesize a clean, scene-integrated perspective-angled wall enclosure."""
    yy, xx = np.mgrid[0:h, 0:wing_w]
    out = np.zeros((h, wing_w, 3), dtype=np.float32)
    t_out = (1.0 - xx / max(1.0, wing_w - 1.0)) if side == "left" else (xx / max(1.0, wing_w - 1.0))
    if nocturnal:
        for c, v in enumerate((3.2, 3.4, 3.9)):
            out[..., c] = v + 0.6 * np.sin((xx + yy * 0.45) * 0.08)
    else:
        diag = np.sin(xx * 0.06 + yy * 0.10) * 5.0 + np.cos(yy * 0.05) * 4.0
        shading = 1.0 - 0.22 * t_out
        for c in range(3):
            out[..., c] = base_rgb[c] * shading + diag
        baseboard_y = h * 0.88 - t_out * h * 0.10
        below = yy >= baseboard_y
        out[below] *= 0.68
    return np.clip(np.round(out), 0, 255).astype(np.uint8)


def teste() -> None:
    """Run deterministic self-tests covering all 7 required capabilities plus edge regressions and print 'ok'."""
    with tempfile.TemporaryDirectory(prefix="outpaint_mc_") as tmp:
        root = Path(tmp)
        orig_dir = root / "originais"
        orig_dir.mkdir()

        # Regression: Hartley-normalized homography on narrow 4K right-wing quad
        src_q = [(0.0, 0.0), (120.0, 0.0), (120.0, 400.0), (0.0, 400.0)]
        dst_q = [(3520.0, 240.0), (3830.0, 200.0), (3830.0, 1850.0), (3520.0, 1790.0)]
        H_4k = solve_homography(src_q, dst_q)
        assert H_4k is not None and np.isfinite(H_4k).all()

        # 1. Multi-camera lit room with asymmetric flush_left/flush_right, foreground prop, and mismatched-res depth16
        cam1 = _make_room_scene(320, 240, prop_left=True)
        cam2 = _make_room_scene(320, 240, prop_left=False)
        cam2[:, :24] = cam1[:, -24:]
        cam3 = _make_room_scene(320, 240, wall_rgb=(40, 44, 52), floor_rgb=(92, 84, 72), prop_left=False)

        p1, p2, p3 = orig_dir / "cam_a.png", orig_dir / "cam_b.png", orig_dir / "cam_c.png"
        Image.fromarray(cam1).save(p1)
        Image.fromarray(cam2).save(p2)
        Image.fromarray(cam3).save(p3)

        # Mismatched resolution (160x120) 16-bit depth map with low-value near occluder (<= 255)
        depth2 = np.full((120, 160), 42000, dtype=np.uint16)
        depth2[30:120, -10:] = 180  # near foreground prop (even <= 255 must normalize by 65535)
        d2_path = orig_dir / "CAM_B_depth16.png"
        Image.fromarray(depth2).save(d2_path)

        # Verify pure low-value (<255) 16-bit depth map stays near (~0.003), never inverted to ~0.7
        d_low_path = root / "low_depth16.png"
        Image.fromarray(np.full((64, 64), 180, dtype=np.uint16)).save(d_low_path)
        d_low_loaded = load_depth16(d_low_path, target_shape=(128, 128))
        assert float(d_low_loaded.mean()) < 0.01

        # Directory auto-discovery check (case-insensitive depth pairing, zero floor auto-landmarks on dead_end_floor)
        dir_work = root / "work_dir_auto"
        prof_auto = prepara(orig_dir, dir_work)
        assert len(prof_auto["cameras"]) == 3
        assert len(prof_auto["room_bible"]["swatches"]) >= 3
        assert any(r["score"] > 0.85 for r in prof_auto["neighbor_correlations"])
        auto_by_id = {c["id"]: c for c in prof_auto["cameras"]}
        assert auto_by_id["cam_b"]["depth16"] is not None
        assert auto_by_id["cam_c"]["landmarks"] == []

        cfg = {
            "room_id": "drum_tower_test_'<script>\"&" + ("x" * 90),
            "game_name": "Synthetic Temple & \"Shrine\" </script>",
            "style_anchor": "pre-rendered weathered dark timber and stone",
            "nb3_size": [672, 378],
            "target_size": [960, 540],
            "cameras": [
                {
                    "id": "cam_a",
                    "input": str(p1),
                    "placement": "centered",
                    "pitch_deg": 24.0,
                    "left_topology": "auto",  # foreground prop -> WALL_ALREADY_CLOSED
                    "right_topology": "dead_end_floor",
                    "landmarks": [
                        {
                            "id": "lantern_window",
                            "source_camera": "cam_b",
                            "source_bbox": [0.76, 0.15, 0.96, 0.58],
                            "target_side": "right",
                            "target_bbox": [0.89, 0.18, 0.99, 0.60],
                            "description": "ornate temple lantern window",
                        }
                    ],
                },
                {
                    "id": "cam_b",
                    "input": str(p2),
                    "depth16": str(d2_path),
                    "placement": "flush_left",
                    "pitch_deg": 52.0,  # steep_topdown
                    "right_topology": "auto",  # depth16 occluder -> WALL_ALREADY_CLOSED
                },
                {
                    "id": "cam_c",
                    "input": str(p3),
                    "placement": "flush_right",
                    "pitch_class": "oblique_eye_level",
                    "left_topology": "dead_end_floor",
                },
            ],
        }
        cfg_path = root / "room.json"
        cfg_path.write_text(json.dumps(cfg, indent=2), "utf-8")

        work = root / "work"
        prof = prepara(cfg_path, work)
        cams_by_id = {c["id"]: c for c in prof["cameras"]}

        # Test (1) & (2): asymmetric placement + WALL_ALREADY_CLOSED foreground prop + mismatched depth16
        assert cams_by_id["cam_a"]["left_wall_precheck"]["closed"] is True
        assert cams_by_id["cam_a"]["left_topology"] == "closed_wall"
        assert cams_by_id["cam_b"]["target_geometry"]["left_wing_w"] == 0
        assert cams_by_id["cam_b"]["right_wall_precheck"]["closed"] is True
        assert cams_by_id["cam_b"]["right_wall_precheck"]["reason"] == "depth_foreground_occluder"
        assert cams_by_id["cam_b"]["pitch_class"] == "steep_topdown"
        assert cams_by_id["cam_c"]["target_geometry"]["right_wing_w"] == 0
        assert cams_by_id["cam_a"]["right_seam_gap_px"] == 36  # 72 * (672/1344)

        prompt_a = cams_by_id["cam_a"]["prompt"]
        assert "STRICT BAN on freestanding 90-degree vertical poles" in prompt_a
        assert "bright unweathered tan" in prompt_a
        assert "ROOM BIBLE PALETTE" in prompt_a

        # Build raw renders (cam_b deliberately brighter to verify cross-camera drift clamp <= 3.5% std)
        raw_dir = work / "raw"
        raw_dir.mkdir()
        tgt_w, tgt_h = 960, 540
        for cid, src_arr in (("cam_a", cam1), ("cam_b", cam2), ("cam_c", cam3)):
            cmeta = cams_by_id[cid]
            cx0, _, cx1, _ = cmeta["target_geometry"]["center_box"]
            core = np.asarray(Image.fromarray(src_arr).resize((cx1 - cx0, tgt_h), LANCZOS), dtype=np.uint8)
            fin = np.zeros((tgt_h, tgt_w, 3), dtype=np.uint8)
            fin[:, cx0:cx1] = core
            wing_base = (78, 82, 90) if cid == "cam_b" else (42, 46, 54)
            if cx0 > 0:
                fin[:, :cx0] = _build_angled_wall_wing(tgt_h, cx0, "left", base_rgb=wing_base)
            if cx1 < tgt_w:
                fin[:, cx1:] = _build_angled_wall_wing(tgt_h, tgt_w - cx1, "right", base_rgb=wing_base)
            if cid == "cam_a":
                lm = cmeta["landmarks"][0]
                lx0, ly0, lx1, ly1 = lm["target_roi"]
                ref_p = work / "guides" / "landmarks" / lm["reference_patch"]
                with Image.open(ref_p) as rim:
                    lm_im = np.asarray(rim.convert("RGB").resize((lx1 - lx0, ly1 - ly0), LANCZOS))
                fin[ly0:ly1, lx0:lx1] = lm_im
                fin[:, cx1 : cx1 + 2] = np.array([255, 0, 255], dtype=np.uint8)
            Image.fromarray(fin).save(raw_dir / f"{cid}.png")

        # Test (7a): acabamento 0.00 px alignment, despill & cross-camera drift clamp
        met = acabamento(work)
        assert met["cameras"]["cam_a"]["center_shift_px"] == 0.0
        assert met["cameras"]["cam_a"]["center_mae"] == 0.0
        assert met["cameras"]["cam_a"]["despill_px"] > 0
        assert met["cameras"]["cam_b"]["drift_clamped"] is True
        assert met["cross_camera_wing_luma_std_pct"] <= GATE_C_MAX_WING_LUMA_STD

        # Test (3a) & (5a): PASS on lit perspective wall and Gate A landmark
        rep_pass = audita(work, tentativa=1)
        assert rep_pass["cameras"]["cam_a"]["gate_a"]["pass"] is True
        assert rep_pass["cameras"]["cam_a"]["gate_a"]["score"] >= GATE_A_THRESHOLD
        assert rep_pass["cameras"]["cam_a"]["gate_b"]["pass"] is True
        assert rep_pass["cameras"]["cam_a"]["gate_c"]["pass"] is True
        assert rep_pass["overall_pass"] is True

        # Regression: pure-black pillarbox wing on lit scene MUST FAIL Gate B (never get nocturnal credit)
        fin_a_path = work / "finished" / "cam_a.png"
        fin_a_orig = load_rgb(fin_a_path)
        cx0_a, _, cx1_a, _ = cams_by_id["cam_a"]["target_geometry"]["center_box"]
        fin_a_black = fin_a_orig.copy()
        fin_a_black[:, cx1_a:] = 0
        Image.fromarray(fin_a_black).save(fin_a_path)
        rep_black = audita(work, tentativa=1)
        assert rep_black["cameras"]["cam_a"]["gate_b"]["pass"] is False
        assert "flat_black_pillarbox_wing" in rep_black["cameras"]["cam_a"]["gate_b"]["failures"]

        # Test (5b): Deep-shadow (~1.3% luma) nocturnal wainscoting deterministic PASS (and still rejects poles)
        noct_dir = root / "noct_orig"
        noct_dir.mkdir()
        cam_n = _make_room_scene(320, 240, wall_rgb=(4, 5, 6), floor_rgb=(36, 32, 28), prop_left=False)
        pn = noct_dir / "noct_01.png"
        Image.fromarray(cam_n).save(pn)
        noct_cfg = {
            "room_id": "nocturnal_shrine",
            "nb3_size": [672, 378],
            "target_size": [960, 540],
            "cameras": [
                {
                    "id": "noct_01",
                    "input": str(pn),
                    "placement": "flush_right",
                    "pitch_class": "oblique_eye_level",
                    "left_topology": "dead_end_floor",
                }
            ],
        }
        ncfg_p = root / "noct.json"
        ncfg_p.write_text(json.dumps(noct_cfg), "utf-8")
        noct_work = root / "noct_work"
        nprof = prepara(ncfg_p, noct_work)
        ncx0, _, ncx1, _ = nprof["cameras"][0]["target_geometry"]["center_box"]
        nraw = noct_work / "raw"
        nraw.mkdir()
        nfin = np.zeros((tgt_h, tgt_w, 3), dtype=np.uint8)
        nfin[:, ncx0:ncx1] = np.asarray(Image.fromarray(cam_n).resize((ncx1 - ncx0, tgt_h), LANCZOS))
        nfin[:, :ncx0] = _build_angled_wall_wing(tgt_h, ncx0, "left", nocturnal=True)
        Image.fromarray(nfin).save(nraw / "noct_01.png")
        acabamento(noct_work)
        nrep = audita(noct_work, tentativa=1)
        noct_b = nrep["cameras"]["noct_01"]["gate_b"]
        assert noct_b["pass"] is True
        assert noct_b["sides"][0]["nocturnal_enclosure_credit"] is True
        assert noct_b["sides"][0]["wing_luma_pct"] < 3.5

        # Nocturnal scene MUST still reject a freestanding 90-degree vertical seam pole
        nfin_pole = load_rgb(noct_work / "finished" / "noct_01.png").copy()
        nfin_pole[30 : tgt_h - 10, ncx0 - 22 : ncx0 - 6] = np.array([70, 68, 64], dtype=np.uint8)
        Image.fromarray(nfin_pole).save(noct_work / "finished" / "noct_01.png")
        nrep_pole = audita(noct_work, tentativa=1)
        assert nrep_pole["cameras"]["noct_01"]["gate_b"]["pass"] is False
        assert "vertical_seam_pole" in nrep_pole["cameras"]["noct_01"]["gate_b"]["failures"]

        # Test (3b): Missing/corrupted landmark FAILS Gate A
        fin_a_bad_lm = fin_a_orig.copy()
        lx0, ly0, lx1, ly1 = cams_by_id["cam_a"]["landmarks"][0]["target_roi"]
        fin_a_bad_lm[ly0:ly1, lx0:lx1] = np.array([15, 18, 22], dtype=np.uint8)
        Image.fromarray(fin_a_bad_lm).save(fin_a_path)
        rep_bad_a = audita(work, tentativa=1)
        assert rep_bad_a["cameras"]["cam_a"]["gate_a"]["pass"] is False

        # Test (4a) & (6a): Gate B rejects open floor leak -> Attempt 2->3 escalates to 44px (scaled=22px)
        fin_a_leak = fin_a_orig.copy()
        y_low = int(tgt_h * 0.67)
        fin_a_leak[y_low:, cx1_a:] = np.array([96, 86, 74], dtype=np.uint8)
        Image.fromarray(fin_a_leak).save(fin_a_path)
        rep_leak = audita(work, tentativa=2, prepara_retry=True)
        assert rep_leak["cameras"]["cam_a"]["gate_b"]["pass"] is False
        assert "corner_floor_leak" in rep_leak["cameras"]["cam_a"]["gate_b"]["failures"]
        retry_q = _read_json(work / "queue_items_retry.json")
        assert [item["camera_id"] for item in retry_q] == ["cam_a"]
        assert retry_q[0]["attempt"] == 3
        assert retry_q[0]["metadata"]["right_seam_gap_px"] == 22  # 44 * (672/1344)
        assert retry_q[0]["metadata"]["boundary_lock"] is False

        # Test (4b): Gate B rejects freestanding 90-degree vertical pole & keeps 72px (scaled=36px) on retry
        fin_a_pole = fin_a_orig.copy()
        fin_a_pole[30 : tgt_h - 10, cx1_a + 6 : cx1_a + 22] = np.array([155, 145, 130], dtype=np.uint8)
        Image.fromarray(fin_a_pole).save(fin_a_path)
        rep_pole = audita(work, tentativa=2, prepara_retry=True)
        assert rep_pole["cameras"]["cam_a"]["gate_b"]["pass"] is False
        assert "vertical_seam_pole" in rep_pole["cameras"]["cam_a"]["gate_b"]["failures"]
        retry_pole = _read_json(work / "queue_items_retry.json")
        assert retry_pole[0]["metadata"]["right_seam_gap_px"] == 36  # stays 72px scaled for seam poles

        # Test (4c): Gate B rejects bright unweathered tan wood splinters
        fin_a_tan = fin_a_orig.copy()
        fin_a_tan[80:460, cx1_a + 12 : tgt_w - 8] = np.array([218, 178, 122], dtype=np.uint8)
        Image.fromarray(fin_a_tan).save(fin_a_path)
        rep_tan = audita(work, tentativa=1)
        assert rep_tan["cameras"]["cam_a"]["gate_b"]["pass"] is False
        assert "tan_splinter_excess" in rep_tan["cameras"]["cam_a"]["gate_b"]["failures"]

        # Test (6b): Real raw NB3 border intrusion flows through acabamento -> audita -> 72px + CRITICAL 4:3 BOUNDARY LOCK
        raw_a_path = raw_dir / "cam_a.png"
        raw_a_clean = load_rgb(raw_a_path)
        raw_a_intrude = raw_a_clean.copy()
        raw_a_intrude[:, cx1_a - 8 : cx1_a] = np.array([240, 240, 240], dtype=np.uint8)
        Image.fromarray(raw_a_intrude).save(raw_a_path)
        acabamento(work)
        rep_gc = audita(work, tentativa=2, prepara_retry=True)
        assert rep_gc["cameras"]["cam_a"]["gate_c"]["pass"] is False
        assert rep_gc["cameras"]["cam_a"]["gate_c"]["raw_center_border_mae"] > GATE_C_MAX_BORDER_MAE
        assert "center_border_intrusion" in rep_gc["cameras"]["cam_a"]["gate_c"]["failures"]
        retry_gc = _read_json(work / "queue_items_retry.json")
        assert [item["camera_id"] for item in retry_gc] == ["cam_a"]
        assert retry_gc[0]["metadata"]["right_seam_gap_px"] == 36  # 72 * (672/1344)
        assert retry_gc[0]["metadata"]["boundary_lock"] is True
        assert "CRITICAL 4:3 BOUNDARY LOCK" in retry_gc[0]["prompt"]

        # Restore clean raw cam_a, re-run acabamento + audita + vitrine HTML showcase & XSS/line-length checks
        Image.fromarray(raw_a_clean).save(raw_a_path)
        acabamento(work)
        audita(work, tentativa=1)
        v_res = vitrine(work, work / "vitrine.html", work / "vitrine_compacto.html")
        assert v_res["main"]["bytes"] < HTML_MAIN_BUDGET_BYTES
        assert v_res["main"]["max_line_chars"] <= HTML_MAX_LINE_CHARS
        assert v_res["compact"]["bytes"] < HTML_COMPACT_BUDGET_BYTES
        assert v_res["compact"]["max_line_chars"] <= HTML_MAX_LINE_CHARS
        html_src = (work / "vitrine.html").read_text("utf-8")
        assert "Cortina 4:3 vs 16:9" in html_src
        assert "Marcos &amp; Bloqueios" in html_src
        assert "Guias 4:3" in html_src
        script_body = html_src.split("<script>", 1)[1].rsplit("</script>", 1)[0]
        assert "</script>" not in script_body

    print("ok")


# ---------------------------------------------------------------------------
# CLI entrypoint
# ---------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    args_list = sys.argv[1:] if argv is None else argv
    if args_list == ["--teste"]:
        teste()
        return 0

    parser = argparse.ArgumentParser(
        prog="outpaint_multicamera.py",
        description="Motor generalizado de outpainting 16:9 multicamera e fechamento de becos sem saida.",
    )
    parser.add_argument("--teste", action="store_true", help="Executa bateria deterministica de autotestes.")
    sub = parser.add_subparsers(dest="cmd")

    p_prep = sub.add_parser("prepara", help="Gera Biblia da Sala, guias, placas fontes/ e queue_items.json.")
    p_prep.add_argument("entrada", help="Arquivo config.json da sala ou pasta com PNGs 4:3.")
    p_prep.add_argument("--saida", required=True, help="Pasta de trabalho de saida.")

    p_acab = sub.add_parser("acabamento", help="Acabamento HD 16:9 com alinhamento central 0,00 px.")
    p_acab.add_argument("pasta_trabalho", help="Pasta de trabalho criada por prepara.")
    p_acab.add_argument("--raw", default=None, help="Pasta com saidas brutas do NB3 (padrao: <trabalho>/raw).")
    p_acab.add_argument("--destino", default=None, help="Pasta de destino (padrao: <trabalho>/finished).")

    p_aud = sub.add_parser("audita", help="Auditoria 3-Gate (A/B/C) normalizada por luminancia.")
    p_aud.add_argument("pasta_trabalho", help="Pasta de trabalho.")
    p_aud.add_argument("--tentativa", type=int, default=1, help="Numero da tentativa atual (padrao: 1).")
    p_aud.add_argument("--max-tentativas", type=int, default=2, help="Limite padrao de tentativas (3 para escalada Gate B).")
    p_aud.add_argument("--prepara-retry", action="store_true", help="Regera fontes/ e queue_items_retry.json so para falhas.")
    p_aud.add_argument("--destino", default=None, help="Pasta das imagens finalizadas (padrao: <trabalho>/finished).")

    p_vit = sub.add_parser("vitrine", help="Gera vitrine HTML interativa em portugues (<1,3 MB).")
    p_vit.add_argument("pasta_trabalho", help="Pasta de trabalho.")
    p_vit.add_argument("--html", required=True, help="Caminho do arquivo HTML principal.")
    p_vit.add_argument("--compacto", default=None, help="Caminho opcional da versao compacta (<260 KB).")

    ns = parser.parse_args(args_list)
    if ns.teste:
        teste()
        return 0
    if ns.cmd == "prepara":
        prof = prepara(ns.entrada, ns.saida)
        print(f"ok prepara: {prof['room_id']} ({len(prof['cameras'])} cameras)")
        return 0
    if ns.cmd == "acabamento":
        met = acabamento(ns.pasta_trabalho, raw_dir=ns.raw, destino=ns.destino)
        print(f"ok acabamento: {met['room_id']} (std asas={met['cross_camera_wing_luma_std_pct']}%)")
        return 0
    if ns.cmd == "audita":
        rep = audita(
            ns.pasta_trabalho,
            tentativa=ns.tentativa,
            max_tentativas=ns.max_tentativas,
            prepara_retry=ns.prepara_retry,
            finished_dir=ns.destino,
        )
        status = "PASS" if rep["overall_pass"] else f"FAIL ({', '.join(rep['failed_cameras'])})"
        print(f"audita t{rep['attempt']}: {status}")
        return 0 if rep["overall_pass"] else 1
    if ns.cmd == "vitrine":
        res = vitrine(ns.pasta_trabalho, ns.html, compacto_path=ns.compacto)
        print(f"ok vitrine: {res['main']['bytes']} bytes (max_linha={res['main']['max_line_chars']})")
        return 0
    parser.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())
