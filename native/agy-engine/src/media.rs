use hound::{SampleFormat, WavReader, WavSpec, WavWriter};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType as PngFilterType, PngEncoder};
use image::imageops::FilterType;
use image::{ColorType, DynamicImage, GenericImageView, ImageEncoder, ImageFormat, ImageReader, Rgb, RgbImage, RgbaImage};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::Path;

use crate::font::draw_text_rgb;
use crate::protocol::{EngineError, EngineResult};

pub(crate) fn round_decimals(v: f64, places: i32) -> f64 {
    let factor = 10_f64.powi(places);
    (v * factor).round() / factor
}

fn color_type_mode(ct: ColorType) -> &'static str {
    match ct {
        ColorType::L8 | ColorType::L16 => "L",
        ColorType::La8 | ColorType::La16 => "LA",
        ColorType::Rgb8 | ColorType::Rgb16 | ColorType::Rgb32F => "RGB",
        ColorType::Rgba8 | ColorType::Rgba16 | ColorType::Rgba32F => "RGBA",
        _ => "RGBA",
    }
}

pub(crate) fn color_type_has_alpha(ct: ColorType) -> bool {
    matches!(
        ct,
        ColorType::La8 | ColorType::La16 | ColorType::Rgba8 | ColorType::Rgba16 | ColorType::Rgba32F
    )
}

pub(crate) fn open_image(path: &Path) -> EngineResult<DynamicImage> {
    let reader = ImageReader::open(path)?
        .with_guessed_format()
        .map_err(EngineError::Io)?;
    Ok(reader.decode()?)
}

fn crop_region<'a>(im: &'a DynamicImage, region: Option<[i64; 4]>) -> EngineResult<Cow<'a, DynamicImage>> {
    let Some([x, y, w, h]) = region else {
        return Ok(Cow::Borrowed(im));
    };
    let (iw, ih) = im.dimensions();
    if x < 0 || y < 0 || w < 1 || h < 1 || x + w > iw as i64 || y + h > ih as i64 {
        return Err(EngineError::InvalidInput(format!(
            "`region` [{x}, {y}, {w}, {h}] fora da imagem {iw}x{ih} (use [x, y, largura, altura])."
        )));
    }
    Ok(Cow::Owned(im.crop_imm(x as u32, y as u32, w as u32, h as u32)))
}

pub(crate) fn borrow_or_convert_rgba<'a>(im: &'a DynamicImage) -> Cow<'a, RgbaImage> {
    if let Some(rgba) = im.as_rgba8() {
        Cow::Borrowed(rgba)
    } else {
        Cow::Owned(im.to_rgba8())
    }
}

pub(crate) fn is_same_file_path(a: &Path, b: &Path) -> bool {
    if !b.exists() {
        return false;
    }
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => {
            if cfg!(windows) {
                ca.to_string_lossy().eq_ignore_ascii_case(&cb.to_string_lossy())
            } else {
                ca == cb
            }
        }
        _ => false,
    }
}

fn save_dynamic_image_with_png_mode(
    im: &DynamicImage,
    out_path: &Path,
    jpeg_quality: u8,
    fast_png: bool,
) -> EngineResult<()> {
    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let ext = out_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();

    match ext.as_str() {
        "ppm" => {
            let rgb = im.to_rgb8();
            let file = File::create(out_path)?;
            let mut w = BufWriter::new(file);
            write!(w, "P6\n{} {}\n255\n", rgb.width(), rgb.height())?;
            w.write_all(rgb.as_raw())?;
            w.flush()?;
        }
        "jpg" | "jpeg" => {
            let rgb = im.to_rgb8();
            let file = File::create(out_path)?;
            let mut w = BufWriter::new(file);
            let mut enc = JpegEncoder::new_with_quality(&mut w, jpeg_quality);
            enc.encode_image(&rgb)?;
            w.flush()?;
        }
        "bmp" => {
            let rgb = im.to_rgb8();
            rgb.save_with_format(out_path, ImageFormat::Bmp)?;
        }
        "webp" => {
            // image-webp only supports 8-bit RGB/RGBA (fails on L8/La8/16-bit)
            if color_type_has_alpha(im.color()) {
                let rgba = borrow_or_convert_rgba(im);
                rgba.save_with_format(out_path, ImageFormat::WebP)?;
            } else {
                let rgb = im.to_rgb8();
                rgb.save_with_format(out_path, ImageFormat::WebP)?;
            }
        }
        "png" | "" => {
            let file = File::create(out_path)?;
            let mut w = BufWriter::new(file);
            let (comp, filt) = if fast_png {
                (CompressionType::Fast, PngFilterType::Sub)
            } else {
                (CompressionType::Default, PngFilterType::Adaptive)
            };
            let enc = PngEncoder::new_with_quality(&mut w, comp, filt);
            match im.color() {
                ColorType::L8 => {
                    let g = im.to_luma8();
                    enc.write_image(g.as_raw(), g.width(), g.height(), ColorType::L8.into())?;
                }
                ColorType::Rgb8 => {
                    let rgb = im.to_rgb8();
                    enc.write_image(rgb.as_raw(), rgb.width(), rgb.height(), ColorType::Rgb8.into())?;
                }
                _ => {
                    let rgba = im.to_rgba8();
                    enc.write_image(
                        rgba.as_raw(),
                        rgba.width(),
                        rgba.height(),
                        ColorType::Rgba8.into(),
                    )?;
                }
            }
            w.flush()?;
        }
        _ => {
            im.save(out_path)?;
        }
    }
    Ok(())
}

pub(crate) fn save_dynamic_image(im: &DynamicImage, out_path: &Path, jpeg_quality: u8) -> EngineResult<()> {
    save_dynamic_image_with_png_mode(im, out_path, jpeg_quality, false)
}

fn color_stats_rgba(rgba: &RgbaImage, top_n: usize) -> Value {
    let total = (rgba.width() as u64) * (rgba.height() as u64);
    let total_f = total.max(1) as f64;
    let mut sum_r = 0u64;
    let mut sum_g = 0u64;
    let mut sum_b = 0u64;
    let mut sum_a = 0u64;
    let mut counts: HashMap<u32, u64> = HashMap::new();

    for px in rgba.pixels() {
        let [r, g, b, a] = px.0;
        sum_r += r as u64;
        sum_g += g as u64;
        sum_b += b as u64;
        sum_a += a as u64;
        let packed = u32::from_be_bytes([r, g, b, a]);
        *counts.entry(packed).or_insert(0) += 1;
    }

    let distinct = counts.len();
    let mut ranked: Vec<(u64, u32)> = counts.into_iter().map(|(c, n)| (n, c)).collect();
    ranked.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

    let top: Vec<Value> = ranked
        .into_iter()
        .take(top_n)
        .map(|(n, packed)| {
            let [r, g, b, a] = packed.to_be_bytes();
            serde_json::json!({
                "rgba": format!("#{:02x}{:02x}{:02x}{:02x}", r, g, b, a),
                "pct": round_decimals(100.0 * n as f64 / total_f, 2),
            })
        })
        .collect();

    serde_json::json!({
        "mean": [
            round_decimals(sum_r as f64 / total_f, 1),
            round_decimals(sum_g as f64 / total_f, 1),
            round_decimals(sum_b as f64 / total_f, 1),
            round_decimals(sum_a as f64 / total_f, 1),
        ],
        "distinct": distinct,
        "top": top,
    })
}

fn inspect_one(
    path_str: &str,
    compare_to: Option<&str>,
    tol: u8,
    diff_out: Option<&str>,
    region: Option<[i64; 4]>,
    colors: usize,
    keep_cropped: bool,
) -> EngineResult<(Value, Option<DynamicImage>)> {
    let p = Path::new(path_str);
    let st = fs::metadata(p)?;
    let src = open_image(p)?;
    let (orig_w, orig_h) = src.dimensions();
    let mode = color_type_mode(src.color());
    let has_alpha = color_type_has_alpha(src.color());
    let im = crop_region(&src, region)?;
    let (width, height) = im.dimensions();

    let mut info = Map::new();
    info.insert("path".into(), Value::String(path_str.to_string()));
    info.insert("width".into(), Value::from(width));
    info.insert("height".into(), Value::from(height));
    info.insert("mode".into(), Value::String(mode.to_string()));
    info.insert("sizeBytes".into(), Value::from(st.len()));
    info.insert("hasAlpha".into(), Value::Bool(has_alpha));

    if let Some(reg) = region {
        info.insert("region".into(), serde_json::json!(reg));
        info.insert("fullSize".into(), serde_json::json!([orig_w, orig_h]));
    }

    // Lazily obtain RGBA buffer at most once across colors, hasAlpha, and compareTo
    let need_rgba = colors > 0 || has_alpha || compare_to.is_some();
    let cached_rgba = if need_rgba {
        Some(borrow_or_convert_rgba(im.as_ref()))
    } else {
        None
    };

    if colors > 0 {
        info.insert(
            "colors".into(),
            color_stats_rgba(cached_rgba.as_deref().expect("cached_rgba populated"), colors),
        );
    }

    if has_alpha {
        let rgba = cached_rgba.as_deref().expect("cached_rgba populated");
        let total = ((width as u64) * (height as u64)).max(1);
        let mut amin = 255u8;
        let mut amax = 0u8;
        let mut trans = 0u64;
        let mut opaque = 0u64;
        let mut min_x = u32::MAX;
        let mut min_y = u32::MAX;
        let mut max_x = 0u32;
        let mut max_y = 0u32;
        let mut any_non_trans = false;

        for (x, y, px) in rgba.enumerate_pixels() {
            let a = px.0[3];
            if a < amin {
                amin = a;
            }
            if a > amax {
                amax = a;
            }
            if a == 0 {
                trans += 1;
            } else {
                if a == 255 {
                    opaque += 1;
                }
                any_non_trans = true;
                if x < min_x {
                    min_x = x;
                }
                if y < min_y {
                    min_y = y;
                }
                if x > max_x {
                    max_x = x;
                }
                if y > max_y {
                    max_y = y;
                }
            }
        }
        let semi = total.saturating_sub(trans + opaque);
        info.insert("alphaMin".into(), Value::from(amin));
        info.insert("alphaMax".into(), Value::from(amax));
        info.insert(
            "transparentPct".into(),
            Value::from(round_decimals(100.0 * trans as f64 / total as f64, 2)),
        );
        info.insert(
            "semiTransparentPct".into(),
            Value::from(round_decimals(100.0 * semi as f64 / total as f64, 2)),
        );
        info.insert(
            "opaquePct".into(),
            Value::from(round_decimals(100.0 * opaque as f64 / total as f64, 2)),
        );
        if any_non_trans {
            info.insert(
                "nonTransparentBbox".into(),
                serde_json::json!([min_x, min_y, max_x + 1, max_y + 1]),
            );
        } else {
            info.insert("nonTransparentBbox".into(), Value::Null);
        }
    }

    if let Some(cmp_path_str) = compare_to {
        let ref_src = open_image(Path::new(cmp_path_str))?;
        let (ref_orig_w, ref_orig_h) = ref_src.dimensions();
        if region.is_some() && (ref_orig_w != orig_w || ref_orig_h != orig_h) {
            return Err(EngineError::InvalidInput(format!(
                "`region` com tamanhos diferentes: ({orig_w}, {orig_h}) e ({ref_orig_w}, {ref_orig_h})."
            )));
        }
        let ref_has_alpha = color_type_has_alpha(ref_src.color());
        let ref_im = crop_region(&ref_src, region)?;
        let (rw, rh) = ref_im.dimensions();
        if rw != width || rh != height {
            info.insert(
                "compare".into(),
                serde_json::json!({
                    "sameSize": false,
                    "refSize": [rw, rh],
                    "diffPct": 100.0,
                }),
            );
        } else {
            let cmp_rgba = has_alpha || ref_has_alpha;
            let cmp_mode = if cmp_rgba { "RGBA" } else { "RGB" };
            let a_rgba = cached_rgba.as_deref().expect("cached_rgba populated");
            let b_rgba = borrow_or_convert_rgba(ref_im.as_ref());
            let total = ((width as u64) * (height as u64)).max(1);
            let (bad, diff_img) = compute_rgba_diff(
                a_rgba.as_raw(),
                b_rgba.as_raw(),
                width,
                height,
                cmp_rgba,
                tol,
                diff_out.is_some(),
            );

            let diff_pct = round_decimals(100.0 * bad as f64 / total as f64, 4);
            let mut cmp_obj = serde_json::json!({
                "sameSize": true,
                "mode": cmp_mode,
                "tol": tol,
                "diffPixels": bad,
                "diffPct": diff_pct,
            });
            if let (Some(dout), Some(dimg)) = (diff_out, diff_img) {
                let dp = Path::new(dout);
                save_dynamic_image(&DynamicImage::ImageRgb8(dimg), dp, 85)?;
                cmp_obj["diffImage"] = Value::String(dout.to_string());
            }
            info.insert("compare".into(), cmp_obj);
        }
    }

    drop(cached_rgba);
    let owned_im = if keep_cropped {
        match im {
            Cow::Borrowed(_) => Some(src),
            Cow::Owned(cropped) => Some(cropped),
        }
    } else {
        None
    };

    Ok((Value::Object(info), owned_im))
}

pub(crate) fn compute_rgba_diff(
    a_raw: &[u8],
    b_raw: &[u8],
    width: u32,
    height: u32,
    cmp_rgba: bool,
    tol: u8,
    build_diff_img: bool,
) -> (u64, Option<RgbImage>) {
    let px_count = (width as usize).saturating_mul(height as usize);
    let mut bad = 0u64;
    let mut diff_buf = if build_diff_img {
        vec![0u8; px_count.saturating_mul(3)]
    } else {
        Vec::new()
    };

    if build_diff_img {
        for ((pa, pb), out) in a_raw
            .chunks_exact(4)
            .zip(b_raw.chunks_exact(4))
            .zip(diff_buf.chunks_exact_mut(3))
            .take(px_count)
        {
            let dr = pa[0].abs_diff(pb[0]);
            let dg = pa[1].abs_diff(pb[1]);
            let db = pa[2].abs_diff(pb[2]);
            let mut max_d = dr.max(dg).max(db);
            if cmp_rgba {
                max_d = max_d.max(pa[3].abs_diff(pb[3]));
            }
            if max_d > tol {
                bad += 1;
                out[0] = 255;
                out[1] = 40;
                out[2] = 40;
            } else {
                let luma =
                    ((299 * pa[0] as u32 + 587 * pa[1] as u32 + 114 * pa[2] as u32 + 500) / 1000)
                        / 3;
                let v = luma.min(255) as u8;
                out[0] = v;
                out[1] = v;
                out[2] = v;
            }
        }
        let img = RgbImage::from_raw(width, height, diff_buf);
        (bad, img)
    } else {
        for (pa, pb) in a_raw
            .chunks_exact(4)
            .zip(b_raw.chunks_exact(4))
            .take(px_count)
        {
            let dr = pa[0].abs_diff(pb[0]);
            let dg = pa[1].abs_diff(pb[1]);
            let db = pa[2].abs_diff(pb[2]);
            let mut max_d = dr.max(dg).max(db);
            if cmp_rgba {
                max_d = max_d.max(pa[3].abs_diff(pb[3]));
            }
            if max_d > tol {
                bad += 1;
            }
        }
        (bad, None)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImgInspectParams {
    pub paths: Vec<String>,
    #[serde(default)]
    pub compare_to: Option<String>,
    #[serde(default)]
    pub tol: Option<i64>,
    #[serde(default)]
    pub diff_out: Option<String>,
    #[serde(default)]
    pub region: Option<[i64; 4]>,
    #[serde(default)]
    pub colors: Option<usize>,
    #[serde(default)]
    pub save_to: Option<String>,
    #[serde(default)]
    pub max_edge: Option<u32>,
}

pub fn run_img_inspect(params: Value) -> EngineResult<Value> {
    let req: ImgInspectParams = serde_json::from_value(params)?;
    if req.paths.is_empty() {
        return Err(EngineError::InvalidInput(
            "Informe `paths` (lista de caminhos absolutos) ou `path`.".into(),
        ));
    }
    let paths = &req.paths[..req.paths.len().min(24)];
    let tol = req.tol.unwrap_or(16).clamp(0, 255) as u8;
    let colors = req.colors.unwrap_or(0).min(32);

    let mut results = Vec::with_capacity(paths.len());
    let mut first_cropped: Option<DynamicImage> = None;
    let want_save = req.save_to.is_some();

    for (idx, p) in paths.iter().enumerate() {
        let first = idx == 0;
        let (info, cropped) = inspect_one(
            p,
            if first { req.compare_to.as_deref() } else { None },
            tol,
            if first { req.diff_out.as_deref() } else { None },
            req.region,
            colors,
            first && want_save,
        )?;
        if first && want_save {
            first_cropped = cropped;
        }
        results.push(info);
    }

    if let Some(save_to_str) = req.save_to.as_deref() {
        let src_path = Path::new(&paths[0]);
        let dst_path = Path::new(save_to_str);
        if is_same_file_path(src_path, dst_path) {
            return Err(EngineError::InvalidInput(
                "`saveTo` não pode ser a própria imagem de origem.".into(),
            ));
        }
        let mut out_im = first_cropped.expect("paths is non-empty");
        if let Some(max_edge) = req.max_edge.filter(|&m| m > 0) {
            let (w, h) = out_im.dimensions();
            let longest = w.max(h);
            if longest > max_edge {
                let scale = max_edge as f64 / longest as f64;
                let nw = ((w as f64 * scale).round() as u32).max(1);
                let nh = ((h as f64 * scale).round() as u32).max(1);
                out_im = out_im.resize_exact(nw, nh, FilterType::Lanczos3);
            }
        }
        save_dynamic_image(&out_im, dst_path, 85)?;
        let (sw, sh) = out_im.dimensions();
        results[0]["saved"] = serde_json::json!({
            "path": save_to_str,
            "width": sw,
            "height": sh,
        });
    }

    Ok(serde_json::json!({
        "count": results.len(),
        "images": results,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImgContactSheetParams {
    pub paths: Vec<String>,
    pub output_path: String,
    #[serde(default)]
    pub cols: Option<u32>,
    #[serde(default)]
    pub tile_max: Option<u32>,
    #[serde(default)]
    pub max_width: Option<u32>,
    #[serde(default)]
    pub labels: Option<bool>,
    #[serde(default)]
    pub checkerboard: Option<bool>,
}

fn fill_rect(img: &mut RgbImage, x0: u32, y0: u32, w: u32, h: u32, color: [u8; 3]) {
    let max_x = (x0 + w).min(img.width());
    let max_y = (y0 + h).min(img.height());
    for y in y0..max_y {
        for x in x0..max_x {
            img.put_pixel(x, y, Rgb(color));
        }
    }
}

fn fill_checkerboard(img: &mut RgbImage, x0: u32, y0: u32, w: u32, h: u32, cell: u32) {
    let c0 = Rgb([38, 42, 48]);
    let c1 = Rgb([54, 60, 68]);
    let max_x = (x0 + w).min(img.width());
    let max_y = (y0 + h).min(img.height());
    for y in y0..max_y {
        let cy = (y - y0) / cell;
        for x in x0..max_x {
            let cx = (x - x0) / cell;
            img.put_pixel(x, y, if (cx + cy) % 2 == 1 { c1 } else { c0 });
        }
    }
}

fn composite_rgba_over_rgb(dst: &mut RgbImage, src: &image::RgbaImage, dx: u32, dy: u32) {
    let dw = dst.width();
    let dh = dst.height();
    for (sx, sy, px) in src.enumerate_pixels() {
        let tx = dx + sx;
        let ty = dy + sy;
        if tx >= dw || ty >= dh {
            continue;
        }
        let [sr, sg, sb, sa] = px.0;
        if sa == 0 {
            continue;
        }
        if sa == 255 {
            dst.put_pixel(tx, ty, Rgb([sr, sg, sb]));
        } else {
            let bg = dst.get_pixel(tx, ty).0;
            let alpha = sa as u32;
            let inv = 255 - alpha;
            let r = ((sr as u32 * alpha + bg[0] as u32 * inv + 127) / 255) as u8;
            let g = ((sg as u32 * alpha + bg[1] as u32 * inv + 127) / 255) as u8;
            let b = ((sb as u32 * alpha + bg[2] as u32 * inv + 127) / 255) as u8;
            dst.put_pixel(tx, ty, Rgb([r, g, b]));
        }
    }
}

pub fn run_img_contact_sheet(params: Value) -> EngineResult<Value> {
    let req: ImgContactSheetParams = serde_json::from_value(params)?;
    let mut missing = Vec::new();
    let mut valid_all = Vec::new();
    for p in &req.paths {
        if Path::new(p).is_file() {
            valid_all.push(p.clone());
        } else {
            missing.push(p.clone());
        }
    }
    let truncated_count = valid_all.len().saturating_sub(16);
    let paths: Vec<String> = valid_all.into_iter().take(16).collect();
    if paths.is_empty() {
        return Err(EngineError::InvalidInput(format!(
            "Nenhuma imagem válida encontrada em `paths` (ausentes: {}).",
            missing.len()
        )));
    }

    let n = paths.len() as u32;
    let cols = match req.cols.filter(|&c| c > 0) {
        Some(c) => c.clamp(1, 16),
        None => ((n as f64).sqrt().ceil() as u32).clamp(1, 4),
    };
    let rows = (n + cols - 1) / cols;
    let max_width = req.max_width.unwrap_or(1280).clamp(320, 2048);
    let labels = req.labels.unwrap_or(true);
    let checker = req.checkerboard.unwrap_or(true);

    let pad = 8u32;
    let label_h = if labels { 20u32 } else { 0u32 };
    let avail_w = max_width.saturating_sub(pad * (cols + 1));
    let cell_w = (avail_w / cols).max(96);
    let cell_h = req.tile_max.unwrap_or_else(|| cell_w.min(320)).clamp(96, 2048);

    let sheet_w = pad + cols * (cell_w + pad);
    let sheet_h = pad + rows * (cell_h + label_h + pad);
    let mut sheet = RgbImage::from_pixel(sheet_w, sheet_h, Rgb([20, 22, 26]));
    let mut items = Vec::with_capacity(paths.len());

    for (idx, p) in paths.iter().enumerate() {
        let r = (idx as u32) / cols;
        let c = (idx as u32) % cols;
        let ox = pad + c * (cell_w + pad);
        let oy = pad + r * (cell_h + label_h + pad);

        if checker {
            fill_checkerboard(&mut sheet, ox, oy, cell_w, cell_h, 12);
        } else {
            fill_rect(&mut sheet, ox, oy, cell_w, cell_h, [32, 35, 40]);
        }

        let im = open_image(Path::new(p))?;
        let (ow, oh) = im.dimensions();
        let scale = (cell_w as f64 / ow.max(1) as f64)
            .min(cell_h as f64 / oh.max(1) as f64)
            .min(1.0);
        let nw = ((ow as f64 * scale).round() as u32).max(1);
        let nh = ((oh as f64 * scale).round() as u32).max(1);
        let resized = if nw == ow && nh == oh {
            borrow_or_convert_rgba(&im)
        } else {
            Cow::Owned(im.resize_exact(nw, nh, FilterType::Lanczos3).to_rgba8())
        };
        let px = ox + (cell_w.saturating_sub(nw)) / 2;
        let py = oy + (cell_h.saturating_sub(nh)) / 2;
        composite_rgba_over_rgb(&mut sheet, &resized, px, py);

        let name = Path::new(p)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(p)
            .to_string();
        items.push(serde_json::json!({
            "index": idx + 1,
            "name": name,
            "orig": format!("{ow}x{oh}"),
        }));

        if labels {
            let mut tag = format!("#{} {}", idx + 1, name);
            let max_chars = (cell_w as usize / 7).max(12);
            if tag.chars().count() > max_chars {
                let keep = (cell_w as usize / 7).max(10).saturating_sub(2);
                tag = format!("{}..", tag.chars().take(keep).collect::<String>());
            }
            fill_rect(&mut sheet, ox, oy + cell_h, cell_w, label_h, [12, 14, 18]);
            draw_text_rgb(
                &mut sheet,
                ox + 4,
                oy + cell_h + 6,
                ox + cell_w - 2,
                &tag,
                [235, 240, 248],
            );
        }
    }

    let out_p = Path::new(&req.output_path);
    save_dynamic_image(&DynamicImage::ImageRgb8(sheet), out_p, 85)?;
    let size_bytes = fs::metadata(out_p)?.len();

    Ok(serde_json::json!({
        "outputPath": req.output_path,
        "width": sheet_w,
        "height": sheet_h,
        "sizeBytes": size_bytes,
        "count": items.len(),
        "grid": format!("{cols}x{rows}"),
        "missing": missing,
        "truncated": truncated_count,
        "items": items,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaCompressParams {
    pub input_path: String,
    pub output_path: String,
    pub kind: String,
    pub out_ext: String,
    #[serde(default)]
    pub max_edge: Option<u32>,
}

fn gcd_u32(mut a: u32, mut b: u32) -> u32 {
    while b != 0 {
        let t = a % b;
        a = b;
        b = t;
    }
    a.max(1)
}

/// Anti-aliased Blackman-windowed sinc polyphase FIR resampler (zero trig in inner loop).
fn resample_mono_sinc(samples: &[f32], src_rate: u32, dst_rate: u32) -> Vec<f32> {
    if samples.is_empty() || src_rate == 0 || dst_rate == 0 {
        return Vec::new();
    }
    if src_rate == dst_rate {
        return samples.to_vec();
    }
    let ratio = dst_rate as f64 / src_rate as f64;
    let out_len = ((samples.len() as f64 * ratio).round() as usize).max(1);
    let cutoff = (0.92 * ratio.min(1.0)).min(1.0);
    let lobes = 4.0_f64;
    let half_support = (lobes / cutoff).ceil() as isize;
    let taps = (2 * half_support + 1) as usize;
    let inv_ratio = src_rate as f64 / dst_rate as f64;
    let pi = std::f64::consts::PI;

    let g = gcd_u32(src_rate, dst_rate);
    let up = (dst_rate / g) as usize;
    let down = (src_rate / g) as u64;
    let up_u64 = up as u64;
    let num_phases = if up <= 256 { up } else { 256 };
    let exact_polyphase = up <= 256;

    // Precompute normalized FIR tap table per fractional phase
    let mut phase_table = vec![0.0_f32; num_phases * taps];
    for p in 0..num_phases {
        let frac = if exact_polyphase {
            ((p as u64 * down) % up_u64) as f64 / up_u64 as f64
        } else {
            p as f64 / num_phases as f64
        };
        let row = &mut phase_table[p * taps..(p + 1) * taps];
        let mut wsum = 0.0_f64;
        for (ti, k) in (-half_support..=half_support).enumerate() {
            let x = k as f64 - frac;
            let u = x * cutoff;
            if u.abs() >= lobes {
                row[ti] = 0.0;
                continue;
            }
            let sinc = if u.abs() < 1e-9 {
                1.0
            } else {
                let pu = pi * u;
                pu.sin() / pu
            };
            let t = (u + lobes) / (2.0 * lobes);
            let win = 0.42 - 0.5 * (2.0 * pi * t).cos() + 0.08 * (4.0 * pi * t).cos();
            let w = sinc * win;
            row[ti] = w as f32;
            wsum += w;
        }
        if wsum.abs() > 1e-12 {
            let inv = (1.0 / wsum) as f32;
            for w in row.iter_mut() {
                *w *= inv;
            }
        }
    }

    let n_src = samples.len() as isize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let (base, phase) = if exact_polyphase {
            // Exact integer division eliminates floating-point floor() off-by-1 phase jumps
            let base = ((i as u64 * down) / up_u64) as isize;
            (base, i % num_phases)
        } else {
            let center = i as f64 * inv_ratio;
            let base = center.floor() as isize;
            let p = (((center - base as f64) * num_phases as f64).round() as usize).min(num_phases - 1);
            (base, p)
        };
        let kernel = &phase_table[phase * taps..(phase + 1) * taps];
        let start = base - half_support;
        let end = base + half_support;

        let val = if start >= 0 && end < n_src {
            // Fast interior path: zero bounds checks, auto-vectorizable dot product
            let slice = &samples[start as usize..=(end as usize)];
            let mut acc = 0.0_f32;
            for (&s, &w) in slice.iter().zip(kernel.iter()) {
                acc += s * w;
            }
            acc
        } else {
            let mut acc = 0.0_f32;
            let mut wsum = 0.0_f32;
            for (ti, &w) in kernel.iter().enumerate() {
                let idx = start + ti as isize;
                if idx >= 0 && idx < n_src {
                    acc += samples[idx as usize] * w;
                    wsum += w;
                }
            }
            if wsum.abs() > 1e-6 { acc / wsum } else { 0.0 }
        };
        out.push(val.clamp(-1.0, 1.0));
    }
    out
}

fn compress_wav_16k_mono(input_path: &Path, output_path: &Path) -> EngineResult<u64> {
    let mut reader = WavReader::open(input_path)
        .map_err(|e| EngineError::Other(format!("WAV inválido: {e}")))?;
    let spec = reader.spec();
    if spec.sample_rate == 0 || spec.sample_rate > 768_000 {
        return Err(EngineError::InvalidInput(format!(
            "WAV sample_rate fora do limite: {}",
            spec.sample_rate
        )));
    }
    let channels = (spec.channels as usize).max(1);

    let interleaved: Vec<f32> = match (spec.sample_format, spec.bits_per_sample) {
        (SampleFormat::Float, _) => reader
            .samples::<f32>()
            .map(|r| {
                r.map(|s| s.clamp(-1.0, 1.0))
                    .map_err(|e| EngineError::Other(format!("WAV corrompido: {e}")))
            })
            .collect::<EngineResult<Vec<f32>>>()?,
        (SampleFormat::Int, bits) => {
            let max_val = ((1i64 << (bits.saturating_sub(1).min(31))) as f32).max(1.0);
            reader
                .samples::<i32>()
                .map(|r| {
                    r.map(|s| (s as f32 / max_val).clamp(-1.0, 1.0))
                        .map_err(|e| EngineError::Other(format!("WAV corrompido: {e}")))
                })
                .collect::<EngineResult<Vec<f32>>>()?
        }
    };

    let frames = interleaved.len() / channels;
    if frames == 0 {
        return Err(EngineError::InvalidInput("WAV sem amostras válidas.".into()));
    }
    let mut mono = Vec::with_capacity(frames);
    for f in 0..frames {
        let mut sum = 0.0_f32;
        let base = f * channels;
        for c in 0..channels {
            sum += interleaved[base + c];
        }
        mono.push((sum / channels as f32).clamp(-1.0, 1.0));
    }

    let resampled = resample_mono_sinc(&mono, spec.sample_rate, 16_000);
    if let Some(parent) = output_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }

    let out_spec = WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 16,
        sample_format: SampleFormat::Int,
    };
    let mut writer = WavWriter::create(output_path, out_spec)
        .map_err(|e| EngineError::Other(format!("Falha ao gravar WAV: {e}")))?;
    for sample in resampled {
        let pcm = (sample * 32767.0).round().clamp(-32768.0, 32767.0) as i16;
        writer
            .write_sample(pcm)
            .map_err(|e| EngineError::Other(format!("Falha ao escrever amostra WAV: {e}")))?;
    }
    writer
        .finalize()
        .map_err(|e| EngineError::Other(format!("Falha ao finalizar WAV: {e}")))?;
    Ok(fs::metadata(output_path)?.len())
}

pub fn run_media_compress(params: Value) -> EngineResult<Value> {
    let req: MediaCompressParams = serde_json::from_value(params)?;
    let in_path = Path::new(&req.input_path);
    let out_path = Path::new(&req.output_path);
    let out_ext = req.out_ext.to_ascii_lowercase();

    if req.kind == "image" {
        let max_edge = req.max_edge.unwrap_or(1280).max(16);
        let im = open_image(in_path)?;
        let (w, h) = im.dimensions();
        let longest = w.max(h);
        let processed = if longest > max_edge {
            let scale = max_edge as f64 / longest as f64;
            let nw = ((w as f64 * scale).round() as u32).max(1);
            let nh = ((h as f64 * scale).round() as u32).max(1);
            im.resize_exact(nw, nh, FilterType::Lanczos3)
        } else {
            im
        };
        // Quality 80 matches ffmpeg -q:v 4; use Default+Adaptive PNG compression so downscaled PNGs never bloat past input size
        save_dynamic_image_with_png_mode(&processed, out_path, 80, false)?;
        let size = fs::metadata(out_path)?.len();
        if size == 0 {
            let _ = fs::remove_file(out_path);
            return Err(EngineError::Other("empty_output".into()));
        }
        return Ok(serde_json::json!({ "ok": true, "size": size }));
    }

    if req.kind == "audio" && out_ext == ".wav" {
        let size = compress_wav_16k_mono(in_path, out_path)?;
        if size == 0 {
            let _ = fs::remove_file(out_path);
            return Err(EngineError::Other("empty_output".into()));
        }
        return Ok(serde_json::json!({ "ok": true, "size": size }));
    }

    Err(EngineError::InvalidInput(format!(
        "unsupported_media_kind:{}:{}",
        req.kind, out_ext
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};
    use tempfile::tempdir;

    #[test]
    fn img_inspect_alpha_bbox_compare_region_ppm_and_contact_sheet() {
        let dir = tempdir().unwrap();
        let p1 = dir.path().join("a.png");
        let p2 = dir.path().join("b.png");
        let diff_out = dir.path().join("diff.png");
        let crop_ppm = dir.path().join("recorte ação.ppm");
        let sheet_out = dir.path().join("sheet.png");

        let mut im1 = RgbaImage::from_pixel(64, 64, Rgba([0, 0, 0, 0]));
        for y in 16..48 {
            for x in 16..48 {
                im1.put_pixel(x, y, Rgba([255, 0, 0, 255]));
            }
        }
        im1.save(&p1).unwrap();

        let mut im2 = im1.clone();
        for y in 20..40 {
            for x in 20..40 {
                im2.put_pixel(x, y, Rgba([0, 255, 0, 255]));
            }
        }
        im2.save(&p2).unwrap();

        let insp = run_img_inspect(serde_json::json!({
            "paths": [p1.to_string_lossy(), p2.to_string_lossy()],
            "compareTo": p2.to_string_lossy(),
            "tol": 10,
            "diffOut": diff_out.to_string_lossy(),
        }))
        .unwrap();
        assert_eq!(insp["count"], 2);
        assert_eq!(insp["images"][0]["hasAlpha"], true);
        assert_eq!(insp["images"][0]["transparentPct"], 75.0);
        assert_eq!(insp["images"][0]["nonTransparentBbox"], serde_json::json!([16, 16, 48, 48]));
        assert_eq!(insp["images"][0]["compare"]["mode"], "RGBA");
        assert!(diff_out.exists());

        // Region + colors + PPM save with Unicode path
        let reg = run_img_inspect(serde_json::json!({
            "paths": [p1.to_string_lossy()],
            "compareTo": p2.to_string_lossy(),
            "region": [16, 16, 32, 32],
            "colors": 2,
            "saveTo": crop_ppm.to_string_lossy(),
            "maxEdge": 16
        }))
        .unwrap();
        let img0 = &reg["images"][0];
        assert_eq!(img0["width"], 32);
        assert_eq!(img0["fullSize"], serde_json::json!([64, 64]));
        assert_eq!(img0["colors"]["top"][0]["rgba"], "#ff0000ff");
        assert_eq!(img0["compare"]["diffPixels"], 400);
        assert_eq!(img0["saved"]["width"], 16);
        let ppm_bytes = fs::read(&crop_ppm).unwrap();
        assert_eq!(&ppm_bytes[..2], b"P6");

        // Error checks
        let bad_reg = run_img_inspect(serde_json::json!({
            "paths": [p1.to_string_lossy()],
            "region": [60, 60, 10, 10]
        }));
        assert!(bad_reg.unwrap_err().to_string().contains("fora da imagem"));

        let same_save = run_img_inspect(serde_json::json!({
            "paths": [p1.to_string_lossy()],
            "saveTo": p1.to_string_lossy()
        }));
        assert!(same_save.unwrap_err().to_string().contains("própria imagem"));

        // Contact sheet
        let sheet = run_img_contact_sheet(serde_json::json!({
            "paths": [p1.to_string_lossy(), p2.to_string_lossy(), dir.path().join("missing.png").to_string_lossy()],
            "outputPath": sheet_out.to_string_lossy(),
            "cols": 2,
            "tileMax": 128
        }))
        .unwrap();
        assert_eq!(sheet["count"], 2);
        assert_eq!(sheet["grid"], "2x1");
        assert_eq!(sheet["missing"].as_array().unwrap().len(), 1);
        assert!(sheet_out.exists());
    }

    #[test]
    fn media_compress_shrinks_wav_48k_stereo_to_16k_mono() {
        let dir = tempdir().unwrap();
        let wav_in = dir.path().join("in.wav");
        let wav_out = dir.path().join("out.wav");

        let spec = WavSpec {
            channels: 2,
            sample_rate: 48_000,
            bits_per_sample: 16,
            sample_format: SampleFormat::Int,
        };
        let mut w = WavWriter::create(&wav_in, spec).unwrap();
        for i in 0..(48_000 * 2) {
            let t = i as f32 / 48_000.0;
            let s = ((2.0 * std::f32::consts::PI * 440.0 * t).sin() * 16000.0) as i16;
            w.write_sample(s).unwrap();
            w.write_sample(s).unwrap();
        }
        w.finalize().unwrap();

        let before = fs::metadata(&wav_in).unwrap().len();
        let res = run_media_compress(serde_json::json!({
            "inputPath": wav_in.to_string_lossy(),
            "outputPath": wav_out.to_string_lossy(),
            "kind": "audio",
            "outExt": ".wav"
        }))
        .unwrap();
        let after = res["size"].as_u64().unwrap();
        assert!(after < before / 5, "expected >= 5x shrink: {before} -> {after}");

        let reader = WavReader::open(&wav_out).unwrap();
        assert_eq!(reader.spec().channels, 1);
        assert_eq!(reader.spec().sample_rate, 16_000);
        assert_eq!(reader.spec().bits_per_sample, 16);
    }
}
