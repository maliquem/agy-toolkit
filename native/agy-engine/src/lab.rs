//! Native `agy-lab` module replacing Python `medir.py`, `imagem.py`, and `jogo.py`
//! with exact statistical upgrades (exact Mann-Whitney U DP, paired ABAB Wilcoxon
//! signed-rank, and Hodges-Lehmann shift), native image diff/resize, and PS1/PS2
//! hidden-window smoke orchestration with guaranteed process-tree cleanup.

use aho_corasick::AhoCorasick;
use clap::{Args, Subcommand};
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::f64::consts::SQRT_2;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::media::{
    borrow_or_convert_rgba, color_type_has_alpha, compute_rgba_diff, is_same_file_path, open_image,
    round_decimals, save_dynamic_image,
};
use crate::protocol::{EngineError, EngineResult};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const PORTA_DELA: u16 = 4370;

const PS1_BUTTONS: [&str; 16] = [
    "select", "l3", "r3", "start", "up", "right", "down", "left", "l2", "r2", "l1", "r1",
    "triangle", "circle", "cross", "square",
];

const PS2_PAD_MAP: [&str; 16] = [
    "back",
    "leftstick",
    "rightstick",
    "start",
    "dpup",
    "dpright",
    "dpdown",
    "dpleft",
    "lefttrigger",
    "righttrigger",
    "leftshoulder",
    "rightshoulder",
    "y",
    "b",
    "a",
    "x",
];

// ============================================================================
// CLI Argument Definitions
// ============================================================================

#[derive(Args, Debug, Clone)]
pub struct LabMeasureArgs {
    #[arg(short = 'n', default_value_t = 10)]
    pub n: usize,
    #[arg(long = "aquecer", default_value_t = 1)]
    pub aquecer: usize,
    #[arg(long = "json")]
    pub json: Option<PathBuf>,
    #[arg(long = "regex")]
    pub regex: Option<String>,
    #[arg(long = "pegar", default_value = "ultimo")]
    pub pegar: String,
    #[arg(long = "maior-melhor", default_value_t = false)]
    pub maior_melhor: bool,
    #[arg(long = "cwd")]
    pub cwd: Option<PathBuf>,
    #[arg(long = "a")]
    pub a: Option<String>,
    #[arg(long = "b")]
    pub b: Option<String>,
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    pub comando: Vec<String>,
}

#[derive(Args, Debug, Clone)]
pub struct LabImageArgs {
    #[command(subcommand)]
    pub action: LabImageAction,
}

#[derive(Subcommand, Debug, Clone)]
pub enum LabImageAction {
    Reduzir {
        entrada: PathBuf,
        saida: PathBuf,
        #[arg(long = "max", default_value_t = 1000)]
        max: u32,
    },
    Comparar {
        atual: PathBuf,
        referencia: PathBuf,
        #[arg(long = "tol", default_value_t = 16)]
        tol: u8,
        #[arg(long = "limiar", default_value_t = 0.1)]
        limiar: f64,
        #[arg(long = "dif")]
        dif: Option<PathBuf>,
    },
}

#[derive(Args, Debug, Clone)]
pub struct LabSmokeArgs {
    #[arg(long = "porta", default_value_t = 4377, global = true)]
    pub porta: u16,
    #[command(subcommand)]
    pub action: LabSmokeAction,
}

#[derive(Subcommand, Debug, Clone)]
pub enum LabSmokeAction {
    Fechar,
    Roteiro {
        exe: PathBuf,
        #[arg(required = true)]
        passos: Vec<String>,
        #[arg(long = "som", default_value_t = false)]
        som: bool,
        #[arg(long = "renderer")]
        renderer: Option<String>,
        #[arg(long = "saves")]
        saves: Option<PathBuf>,
    },
}

// ============================================================================
// Shared Helpers (UTF-8 tail, Python-compatible floats, Windows command utils)
// ============================================================================

fn tail_chars(s: &str, max_chars: usize) -> &str {
    let total = s.chars().count();
    if total <= max_chars {
        return s;
    }
    let skip = total - max_chars;
    let byte_idx = s
        .char_indices()
        .nth(skip)
        .map(|(idx, _)| idx)
        .unwrap_or(0);
    &s[byte_idx..]
}

fn fmt_py_float(v: f64) -> String {
    if !v.is_finite() {
        return format!("{v}");
    }
    let v = if v == 0.0 { 0.0 } else { v };
    if v.fract() == 0.0 && v.abs() < 1e16 {
        format!("{v:.1}")
    } else {
        format!("{v}")
    }
}

fn fmt_g6(v: f64) -> String {
    if !v.is_finite() {
        return format!("{v}");
    }
    if v == 0.0 {
        return "0".to_string();
    }
    let abs = v.abs();
    if !(1e-4..1e6).contains(&abs) {
        let s = format!("{v:.5e}");
        if let Some((mant, exp)) = s.split_once('e') {
            let trimmed = mant.trim_end_matches('0').trim_end_matches('.');
            return format!("{trimmed}e{exp}");
        }
        return s;
    }
    let digits_before = abs.log10().floor() as i32 + 1;
    let dec = (6 - digits_before).max(0) as usize;
    let s = format!("{v:.dec$}");
    if s.contains('.') {
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    } else {
        s
    }
}

fn fmt_opt_f64(v: Option<f64>) -> String {
    match v {
        Some(n) => fmt_py_float(n),
        None => "None".to_string(),
    }
}

fn resolve_abs_no_unc(path: &Path) -> EngineResult<PathBuf> {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut normalized = PathBuf::new();
    for comp in joined.components() {
        match comp {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    let s = normalized.to_string_lossy();
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        Ok(PathBuf::from(stripped))
    } else {
        Ok(normalized)
    }
}

fn is_batch_script(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
}

#[cfg(windows)]
fn quote_win_batch_arg(arg: &str) -> EngineResult<String> {
    if arg.contains('\r') || arg.contains('\n') || arg.contains('"') || arg.contains('%') {
        return Err(EngineError::InvalidInput(
            "argumento inválido para script .cmd/.bat: caracteres `\"`, `%`, CR ou LF não são permitidos".into(),
        ));
    }
    if !arg.is_empty()
        && !arg.chars().any(|c| {
            c.is_whitespace()
                || matches!(
                    c,
                    '&' | '|' | '<' | '>' | '(' | ')' | '^' | ';' | ',' | '=' | '!'
                )
        })
    {
        return Ok(arg.to_string());
    }
    // Note: trailing backslash before closing quote is safe for cmd.exe; double it for CRT argv safety.
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    out.push_str(arg);
    let trailing_bs = arg.chars().rev().take_while(|&c| c == '\\').count();
    for _ in 0..trailing_bs {
        out.push('\\');
    }
    out.push('"');
    Ok(out)
}

#[cfg(windows)]
fn build_win_batch_cmdline(exe: &Path, args: &[String]) -> EngineResult<String> {
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push(quote_win_batch_arg(&exe.to_string_lossy())?);
    for a in args {
        parts.push(quote_win_batch_arg(a)?);
    }
    Ok(parts.join(" "))
}

#[cfg(windows)]
fn configure_no_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn configure_no_window(_cmd: &mut Command) {}

fn kill_process_tree(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill.exe");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_no_window(&mut cmd);
        let _ = cmd.status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill")
            .args(["-9", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

#[cfg(windows)]
fn image_of_pid(pid: u32) -> Option<String> {
    use std::ffi::c_void;
    type Handle = *mut c_void;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> Handle;
        fn QueryFullProcessImageNameW(
            h_process: Handle,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;
        fn CloseHandle(h_object: Handle) -> i32;
    }

    // SAFETY: `OpenProcess` with `PROCESS_QUERY_LIMITED_INFORMATION` takes plain integer arguments
    // and returns null on failure, which we check immediately below.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }
    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as u32;
    // SAFETY: `handle` is valid and non-null, `buf` has capacity `len` UTF-16 code units,
    // and `QueryFullProcessImageNameW` writes at most `len` units into `buf`.
    let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) };
    // SAFETY: `handle` was successfully returned by `OpenProcess` and is closed exactly once.
    unsafe {
        CloseHandle(handle);
    }
    if ok == 0 || len == 0 {
        return None;
    }
    Some(String::from_utf16_lossy(&buf[..len as usize]))
}

#[cfg(not(windows))]
fn image_of_pid(pid: u32) -> Option<String> {
    fs::read_link(format!("/proc/{pid}/exe"))
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
}

// ============================================================================
// High-Accuracy Complementary Error Function `erfc(x)` (< 1e-15 error)
// ============================================================================

/// Computes `erfc(x)` using Cody's Chebyshev rational approximation (IEEE 754 f64
/// accuracy across all finite `x`).
pub(crate) fn erfc(x: f64) -> f64 {
    if x.is_nan() {
        return f64::NAN;
    }
    if x == 0.0 {
        return 1.0;
    }
    if x < 0.0 {
        return 2.0 - erfc(-x);
    }
    if x > 27.3 {
        return 0.0;
    }

    // Region 1: 0 < x <= 0.46875 — evaluate erf(x) and return 1 - erf(x)
    if x <= 0.46875 {
        const A: [f64; 5] = [
            3.161_123_743_870_565_6e0,
            1.138_641_541_510_501_6e2,
            3.774_852_376_853_020_2e2,
            3.209_377_589_138_469_5e3,
            1.857_777_061_846_031_5e-1,
        ];
        const B: [f64; 4] = [
            2.360_129_095_234_412_1e1,
            2.440_246_379_344_441_7e2,
            1.282_616_526_077_372_3e3,
            2.844_236_833_439_170_6e3,
        ];
        let ysq = x * x;
        let mut xnum = A[4] * ysq;
        let mut xden = ysq;
        for i in 0..3 {
            xnum = (xnum + A[i]) * ysq;
            xden = (xden + B[i]) * ysq;
        }
        let erf_val = x * (xnum + A[3]) / (xden + B[3]);
        return 1.0 - erf_val;
    }

    // Region 2: 0.46875 < x <= 4.0
    if x <= 4.0 {
        const C: [f64; 9] = [
            5.641_884_969_886_700_9e-1,
            8.883_149_794_388_375_9e0,
            6.611_919_063_714_162_9e1,
            2.986_351_381_974_001_3e2,
            8.819_522_212_417_690_9e2,
            1.712_047_612_634_070_6e3,
            2.051_078_377_826_071_5e3,
            1.230_339_354_797_997_2e3,
            2.153_115_354_744_038_5e-8,
        ];
        const D: [f64; 8] = [
            1.574_492_611_070_983_5e1,
            1.176_939_508_913_125_0e2,
            5.371_811_018_620_098_6e2,
            1.621_389_574_566_690_2e3,
            3.290_799_235_733_459_6e3,
            4.362_619_090_143_247_2e3,
            3.439_367_674_143_721_6e3,
            1.230_339_354_803_749_4e3,
        ];
        let mut xnum = C[8] * x;
        let mut xden = x;
        for i in 0..7 {
            xnum = (xnum + C[i]) * x;
            xden = (xden + D[i]) * x;
        }
        let res = (xnum + C[7]) / (xden + D[7]);
        let ysq = (x * 16.0).trunc() / 16.0;
        let del = (x - ysq) * (x + ysq);
        return (-ysq * ysq).exp() * (-del).exp() * res;
    }

    // Region 3: x > 4.0
    const P: [f64; 6] = [
        3.053_266_349_612_323_4e-1,
        3.603_448_999_498_044_4e-1,
        1.257_817_261_112_292_5e-1,
        1.608_378_514_874_227_7e-2,
        6.587_491_615_298_378_0e-4,
        1.631_538_713_730_209_8e-2,
    ];
    const Q: [f64; 5] = [
        2.568_520_192_289_822_4e0,
        1.872_952_849_923_460_5e0,
        5.279_051_029_514_284_1e-1,
        6.051_834_131_244_131_9e-2,
        2.335_204_976_268_691_9e-3,
    ];
    const ONE_OVER_SQRT_PI: f64 = 0.564_189_583_547_756_3;
    let ysq = 1.0 / (x * x);
    let mut xnum = P[5] * ysq;
    let mut xden = ysq;
    for i in 0..4 {
        xnum = (xnum + P[i]) * ysq;
        xden = (xden + Q[i]) * ysq;
    }
    let res = ysq * (xnum + P[4]) / (xden + Q[4]);
    let res = (ONE_OVER_SQRT_PI - res) / x;
    let ysq = (x * 16.0).trunc() / 16.0;
    let del = (x - ysq) * (x + ysq);
    (-ysq * ysq).exp() * (-del).exp() * res
}

// ============================================================================
// Statistics Engine (Resumo, Exact Mann-Whitney U, Exact Wilcoxon, Hodges-Lehmann)
// ============================================================================

fn median_in_place(vals: &mut [f64]) -> f64 {
    debug_assert!(!vals.is_empty());
    let n = vals.len();
    let mid = n / 2;
    let (left, &mut hi, _) = vals.select_nth_unstable_by(mid, |a, b| a.total_cmp(b));
    if n % 2 == 1 {
        hi
    } else {
        let lo = left
            .iter()
            .copied()
            .max_by(|a, b| a.total_cmp(b))
            .unwrap_or(hi);
        0.5 * (lo + hi)
    }
}

fn median_slice(vals: &[f64]) -> f64 {
    let mut copy = vals.to_vec();
    median_in_place(&mut copy)
}

#[derive(Debug, Clone, Serialize)]
struct Resumo {
    n: usize,
    mediana: f64,
    media: f64,
    min: f64,
    max: f64,
    ruido_pct: Option<f64>,
    valores: Vec<f64>,
}

fn compute_resumo(vals: &[f64]) -> Resumo {
    let mediana = median_slice(vals);
    let media = vals.iter().sum::<f64>() / vals.len() as f64;
    let mut min_v = vals[0];
    let mut max_v = vals[0];
    for &x in vals.iter().skip(1) {
        if x < min_v {
            min_v = x;
        }
        if x > max_v {
            max_v = x;
        }
    }
    let abs_devs: Vec<f64> = vals.iter().map(|&x| (x - mediana).abs()).collect();
    let mad = median_slice(&abs_devs);
    let ruido_pct = if mediana != 0.0 {
        Some(round_decimals(100.0 * mad / mediana.abs(), 2))
    } else {
        None
    };
    Resumo {
        n: vals.len(),
        mediana,
        media,
        min: min_v,
        max: max_v,
        ruido_pct,
        valores: vals.to_vec(),
    }
}

/// Exact two-sided Mann-Whitney U p-value via dynamic programming (`dp[i][u]`)
/// when `n <= 20 && m <= 20` and there are no ties; otherwise tie-corrected,
/// continuity-corrected normal `erfc` approximation.
pub(crate) fn mann_whitney_p(a: &[f64], b: &[f64]) -> f64 {
    let n = a.len();
    let m = b.len();
    if n == 0 || m == 0 {
        return 1.0;
    }

    let mut combined: Vec<(f64, bool)> = Vec::with_capacity(n + m);
    for &x in a {
        combined.push((x, true));
    }
    for &y in b {
        combined.push((y, false));
    }
    combined.sort_by(|lhs, rhs| lhs.0.total_cmp(&rhs.0));

    let mut rank_sum_a = 0.0_f64;
    let mut tie_term = 0.0_f64;
    let mut has_ties = false;
    let mut idx = 0usize;
    while idx < combined.len() {
        let mut end = idx + 1;
        while end < combined.len() && combined[end].0.total_cmp(&combined[idx].0).is_eq() {
            end += 1;
        }
        let count = end - idx;
        if count > 1 {
            has_ties = true;
            let cf = count as f64;
            tie_term += cf * cf * cf - cf;
        }
        // 1-based average rank of indices [idx..end)
        let avg_rank = 0.5 * ((idx + 1) as f64 + end as f64);
        for item in &combined[idx..end] {
            if item.1 {
                rank_sum_a += avg_rank;
            }
        }
        idx = end;
    }

    let u_a = rank_sum_a - (n * (n + 1)) as f64 / 2.0;
    let nm = (n * m) as f64;
    let u_min = u_a.min(nm - u_a).max(0.0);

    if n <= 20 && m <= 20 && !has_ties {
        let max_u = n * m;
        let mut dp = vec![vec![0u64; max_u + 1]; n + 1];
        dp[0][0] = 1;
        for step in 0..(n + m) {
            let max_i = n.min(step + 1);
            for i in (1..=max_i).rev() {
                let j = step + 1 - i;
                if j > m {
                    continue;
                }
                let max_prev_u = (i - 1) * j;
                for u in 0..=max_prev_u {
                    let ways = dp[i - 1][u];
                    if ways != 0 {
                        dp[i][u + j] += ways;
                    }
                }
            }
        }
        let total: u64 = dp[n].iter().sum();
        if total == 0 {
            return 1.0;
        }
        let u_int = (u_min.round() as usize).min(max_u);
        let tail: u64 = dp[n][..=u_int].iter().sum();
        return ((2.0 * tail as f64) / total as f64).min(1.0);
    }

    let t = (n + m) as f64;
    let var = (nm / 12.0) * ((t + 1.0) - tie_term / (t * (t - 1.0)));
    if var <= 0.0 {
        return 1.0;
    }
    let z = ((u_a - nm / 2.0).abs() - 0.5).max(0.0) / var.sqrt();
    erfc(z / SQRT_2).clamp(0.0, 1.0)
}

/// Paired two-sided Wilcoxon signed-rank p-value across ABAB pairs `(a[k], b[k])`.
/// Uses exact subset-sum DP (equivalent to `2^k` sign enumeration) when `k <= 20`
/// and there are no tied non-zero `|diff|`, falling back to tie-corrected,
/// continuity-corrected normal approximation otherwise.
pub(crate) fn wilcoxon_signed_rank_p(a: &[f64], b: &[f64]) -> f64 {
    let pairs = a.len().min(b.len());
    let mut diffs: Vec<f64> = Vec::with_capacity(pairs);
    for k in 0..pairs {
        let d = b[k] - a[k];
        if d != 0.0 && d.is_finite() {
            diffs.push(d);
        }
    }
    let k = diffs.len();
    if k == 0 {
        return 1.0;
    }

    diffs.sort_by(|lhs, rhs| lhs.abs().total_cmp(&rhs.abs()));

    let mut w_plus = 0.0_f64;
    let mut w_minus = 0.0_f64;
    let mut tie_term = 0.0_f64;
    let mut has_ties = false;
    let mut idx = 0usize;
    while idx < k {
        let mut end = idx + 1;
        while end < k && diffs[end].abs().total_cmp(&diffs[idx].abs()).is_eq() {
            end += 1;
        }
        let count = end - idx;
        if count > 1 {
            has_ties = true;
            let cf = count as f64;
            tie_term += cf * cf * cf - cf;
        }
        let avg_rank = 0.5 * ((idx + 1) as f64 + end as f64);
        for &d in &diffs[idx..end] {
            if d > 0.0 {
                w_plus += avg_rank;
            } else {
                w_minus += avg_rank;
            }
        }
        idx = end;
    }

    let w_min = w_plus.min(w_minus).max(0.0);

    if k <= 20 && !has_ties {
        let max_w = k * (k + 1) / 2;
        let mut dp = vec![0u64; max_w + 1];
        dp[0] = 1;
        for r in 1..=k {
            for s in (r..=max_w).rev() {
                dp[s] += dp[s - r];
            }
        }
        let total = 1u64 << k;
        let w_int = (w_min.round() as usize).min(max_w);
        let tail: u64 = dp[..=w_int].iter().sum();
        return ((2.0 * tail as f64) / total as f64).min(1.0);
    }

    let kf = k as f64;
    let mean = kf * (kf + 1.0) / 4.0;
    let var = (kf * (kf + 1.0) * (2.0 * kf + 1.0) - 0.5 * tie_term) / 24.0;
    if var <= 0.0 {
        return 1.0;
    }
    let z = ((w_plus - mean).abs() - 0.5).max(0.0) / var.sqrt();
    erfc(z / SQRT_2).clamp(0.0, 1.0)
}

pub(crate) fn hodges_lehmann_shift(a: &[f64], b: &[f64]) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let mut diffs = Vec::with_capacity(a.len() * b.len());
    for &bj in b {
        for &ai in a {
            diffs.push(bj - ai);
        }
    }
    median_in_place(&mut diffs)
}

#[derive(Debug, Clone, Serialize)]
struct Comparacao {
    diferenca_pct: Option<f64>,
    p: f64,
    veredito: String,
    wilcoxon_p: f64,
    hodges_lehmann_shift: f64,
    hodges_lehmann_pct: Option<f64>,
    paired_median_shift: f64,
}

fn compute_comparacao(a: &[f64], b: &[f64], maior_melhor: bool) -> Comparacao {
    let ma = median_slice(a);
    let mb = median_slice(b);
    let p_raw = mann_whitney_p(a, b);
    let wp_raw = wilcoxon_signed_rank_p(a, b);
    let hl_raw = hodges_lehmann_shift(a, b);
    let paired_diffs: Vec<f64> = a.iter().zip(b.iter()).map(|(&x, &y)| y - x).collect();
    let paired_raw = if paired_diffs.is_empty() {
        0.0
    } else {
        median_slice(&paired_diffs)
    };

    let veredito = if p_raw >= 0.05 || ma == mb {
        "dentro do ruído"
    } else if (mb > ma) == maior_melhor {
        "B melhor"
    } else {
        "B pior"
    };

    let diferenca_pct = if ma != 0.0 {
        Some(round_decimals(100.0 * (mb - ma) / ma.abs(), 2))
    } else {
        None
    };
    let hodges_lehmann_pct = if ma != 0.0 {
        Some(round_decimals(100.0 * hl_raw / ma.abs(), 2))
    } else {
        None
    };

    Comparacao {
        diferenca_pct,
        p: round_decimals(p_raw, 4),
        veredito: veredito.to_string(),
        wilcoxon_p: round_decimals(wp_raw, 4),
        hodges_lehmann_shift: round_decimals(hl_raw, 6),
        hodges_lehmann_pct,
        paired_median_shift: round_decimals(paired_raw, 6),
    }
}

// ============================================================================
// lab-measure Execution (CLI + RPC)
// ============================================================================

#[derive(Debug, Clone)]
enum MeasureTarget {
    Shell(String),
    Argv(Vec<String>),
}

impl MeasureTarget {
    fn display_str(&self) -> String {
        match self {
            Self::Shell(s) => s.clone(),
            Self::Argv(v) => format!("{v:?}"),
        }
    }
}

fn run_measure_command(target: &MeasureTarget, cwd: Option<&Path>) -> EngineResult<(i32, f64, String)> {
    let mut cmd = match target {
        MeasureTarget::Shell(shell_cmd) => {
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                let mut c = Command::new("cmd.exe");
                c.raw_arg("/d /s /c ")
                    .raw_arg(format!("\"{shell_cmd}\""));
                configure_no_window(&mut c);
                c
            }
            #[cfg(not(windows))]
            {
                let mut c = Command::new("sh");
                c.args(["-c", shell_cmd]);
                c
            }
        }
        MeasureTarget::Argv(argv) => {
            let prog = &argv[0];
            let rest = &argv[1..];
            #[cfg(windows)]
            {
                let prog_path = Path::new(prog);
                if is_batch_script(prog_path) {
                    use std::os::windows::process::CommandExt;
                    let cmdline = build_win_batch_cmdline(prog_path, rest)?;
                    let mut c = Command::new("cmd.exe");
                    c.raw_arg("/d /v:off /s /c ")
                        .raw_arg(format!("\"{cmdline}\""));
                    configure_no_window(&mut c);
                    c
                } else {
                    let mut c = Command::new(prog);
                    c.args(rest);
                    configure_no_window(&mut c);
                    c
                }
            }
            #[cfg(not(windows))]
            {
                let mut c = Command::new(prog);
                c.args(rest);
                c
            }
        }
    };

    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }

    // Merge stdout+stderr at the OS pipe level (exact chronological order, zero extra thread per run)
    let (mut reader, writer) = std::io::pipe()?;
    let writer_err = writer.try_clone()?;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::from(writer))
        .stderr(Stdio::from(writer_err));

    let started = Instant::now();
    let mut child = cmd.spawn().map_err(|e| {
        EngineError::Other(format!(
            "erro: falha ao iniciar comando {}: {e}",
            target.display_str()
        ))
    })?;
    // Drop parent's write handles held by Command so reader hits EOF when child exits
    drop(cmd);

    let mut out_bytes = Vec::new();
    let _ = reader.read_to_end(&mut out_bytes);

    let status = child.wait()?;
    let elapsed_secs = started.elapsed().as_secs_f64();
    let code = status.code().unwrap_or(1);

    let combined = String::from_utf8_lossy(&out_bytes).into_owned();
    Ok((code, elapsed_secs, combined))
}

fn execute_lab_measure(args: &LabMeasureArgs) -> Result<Value, (i32, String)> {
    let has_a = args.a.as_deref().is_some_and(|s| !s.is_empty());
    let has_b = args.b.as_deref().is_some_and(|s| !s.is_empty());
    let has_cmd = !args.comando.is_empty();

    if args.n < 1 || has_a != has_b || has_a == has_cmd {
        return Err((
            2,
            "erro: informe --a e --b, ou -- comando (e -n de 1 para cima)".to_string(),
        ));
    }
    if !matches!(args.pegar.as_str(), "ultimo" | "media" | "mediana") {
        return Err((
            2,
            format!(
                "erro: --pegar inválido '{}' (use ultimo, media ou mediana)",
                args.pegar
            ),
        ));
    }

    let compiled_regex = match args.regex.as_deref() {
        Some(pat) if !pat.is_empty() => match Regex::new(pat) {
            Ok(re) => Some((pat.to_string(), re)),
            Err(e) => return Err((2, format!("erro: regex inválido '{pat}': {e}"))),
        },
        _ => None,
    };

    let sides: Vec<(&'static str, MeasureTarget)> = if has_a {
        vec![
            ("A", MeasureTarget::Shell(args.a.clone().unwrap())),
            ("B", MeasureTarget::Shell(args.b.clone().unwrap())),
        ]
    } else {
        vec![("A", MeasureTarget::Argv(args.comando.clone()))]
    };

    let mut log_writer: Option<BufWriter<File>> = if let Some(ref json_path) = args.json {
        if let Some(parent) = json_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| (1, format!("erro: {e}")))?;
            }
        }
        let log_path = json_path.with_extension("log");
        let f = File::create(&log_path).map_err(|e| (1, format!("erro: {e}")))?;
        Some(BufWriter::new(f))
    } else {
        None
    };

    let mut valores: BTreeMap<&'static str, Vec<f64>> = BTreeMap::new();
    for (lado, _) in &sides {
        valores.insert(*lado, Vec::with_capacity(args.n));
    }

    let total_rounds = args.aquecer + args.n;
    for round in 0..total_rounds {
        for (lado, target) in &sides {
            let (code, secs, output) = run_measure_command(target, args.cwd.as_deref())
                .map_err(|e| (1, e.to_string()))?;

            if let Some(ref mut w) = log_writer {
                let _ = write!(
                    w,
                    "$ {}\n{}\n[codigo {}, {:.4} s]\n\n",
                    target.display_str(),
                    output,
                    code,
                    secs
                );
                if code != 0 {
                    let _ = w.flush();
                }
            }

            if code != 0 {
                return Err((
                    1,
                    format!(
                        "erro: o comando saiu com código {}: {}\n{}",
                        code,
                        target.display_str(),
                        tail_chars(&output, 800)
                    ),
                ));
            }

            let sample = if let Some((ref pat, ref re)) = compiled_regex {
                let use_group1 = re.captures_len() > 1;
                let mut extracted = Vec::new();
                for cap in re.captures_iter(&output) {
                    let matched = if use_group1 { cap.get(1) } else { cap.get(0) };
                    if let Some(m) = matched {
                        let txt = m.as_str();
                        if !txt.is_empty() {
                            let norm = txt.replace(',', ".");
                            match norm.parse::<f64>() {
                                Ok(v) if v.is_finite() => extracted.push(v),
                                Ok(_) => {
                                    return Err((
                                        1,
                                        format!(
                                            "erro: o regex '{pat}' pegou algo que não é número (valor não finito: {txt}) na saída de: {}",
                                            target.display_str()
                                        ),
                                    ));
                                }
                                Err(e) => {
                                    return Err((
                                        1,
                                        format!(
                                            "erro: o regex '{pat}' pegou algo que não é número ({e}) na saída de: {}",
                                            target.display_str()
                                        ),
                                    ));
                                }
                            }
                        }
                    }
                }
                if extracted.is_empty() {
                    return Err((
                        1,
                        format!(
                            "erro: o regex '{pat}' não achou número na saída de: {}\n{}",
                            target.display_str(),
                            tail_chars(&output, 800)
                        ),
                    ));
                }
                match args.pegar.as_str() {
                    "ultimo" => *extracted.last().unwrap(),
                    "media" => extracted.iter().sum::<f64>() / extracted.len() as f64,
                    "mediana" => median_slice(&extracted),
                    _ => unreachable!(),
                }
            } else {
                secs
            };

            if round >= args.aquecer {
                valores.get_mut(*lado).unwrap().push(sample);
            }
        }
    }

    if let Some(ref mut w) = log_writer {
        let _ = w.flush();
    }

    let mut out = Map::new();
    for (lado, _) in &sides {
        let r = compute_resumo(&valores[*lado]);
        out.insert((*lado).to_string(), serde_json::to_value(r).unwrap());
    }
    if let (Some(va), Some(vb)) = (valores.get("A"), valores.get("B")) {
        let cmp = compute_comparacao(va, vb, args.maior_melhor);
        out.insert("comparacao".to_string(), serde_json::to_value(cmp).unwrap());
    }

    let out_val = Value::Object(out);
    if let Some(ref json_path) = args.json {
        if let Some(parent) = json_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| (1, format!("erro: {e}")))?;
            }
        }
        let pretty = serde_json::to_string_pretty(&out_val)
            .map_err(|e| (1, format!("erro: {e}")))?;
        fs::write(json_path, pretty).map_err(|e| (1, format!("erro: {e}")))?;
    }
    Ok(out_val)
}

pub fn run_lab_measure_cli(args: LabMeasureArgs) -> i32 {
    match execute_lab_measure(&args) {
        Ok(val) => {
            for lado in ["A", "B"] {
                if let Some(r) = val.get(lado) {
                    let med = r["mediana"].as_f64().unwrap_or(0.0);
                    let min_v = r["min"].as_f64().unwrap_or(0.0);
                    let max_v = r["max"].as_f64().unwrap_or(0.0);
                    let ruido = r["ruido_pct"].as_f64();
                    let n = r["n"].as_u64().unwrap_or(0);
                    println!(
                        "{lado}: mediana {} (min {}, max {}, ruído {}%, n {n})",
                        fmt_g6(med),
                        fmt_g6(min_v),
                        fmt_g6(max_v),
                        fmt_opt_f64(ruido),
                    );
                }
            }
            if let Some(c) = val.get("comparacao") {
                let dif = c["diferenca_pct"].as_f64();
                let p = c["p"].as_f64().unwrap_or(1.0);
                let ver = c["veredito"].as_str().unwrap_or("");
                println!("B contra A: {}% (p {}): {ver}", fmt_opt_f64(dif), fmt_py_float(p));
            }
            0
        }
        Err((code, msg)) => {
            eprintln!("{msg}");
            code
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LabMeasureRpcParams {
    #[serde(default = "default_n")]
    n: usize,
    #[serde(default = "default_aquecer")]
    aquecer: usize,
    #[serde(default)]
    json: Option<String>,
    #[serde(default)]
    regex: Option<String>,
    #[serde(default = "default_pegar")]
    pegar: String,
    #[serde(default, alias = "maior_melhor")]
    maior_melhor: bool,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default, alias = "cmdA")]
    a: Option<String>,
    #[serde(default, alias = "cmdB")]
    b: Option<String>,
    #[serde(default, alias = "command")]
    comando: Vec<String>,
}

fn default_n() -> usize {
    10
}
fn default_aquecer() -> usize {
    1
}
fn default_pegar() -> String {
    "ultimo".to_string()
}

pub fn run_lab_measure_rpc(params: Value) -> EngineResult<Value> {
    let req: LabMeasureRpcParams = serde_json::from_value(params)?;
    let args = LabMeasureArgs {
        n: req.n,
        aquecer: req.aquecer,
        json: req.json.map(PathBuf::from),
        regex: req.regex,
        pegar: req.pegar,
        maior_melhor: req.maior_melhor,
        cwd: req.cwd.map(PathBuf::from),
        a: req.a,
        b: req.b,
        comando: req.comando,
    };
    execute_lab_measure(&args).map_err(|(_, msg)| EngineError::Other(msg))
}

// ============================================================================
// lab-image Execution (CLI + RPC)
// ============================================================================

fn lab_image_reduzir(entrada: &Path, saida: &Path, max_edge: u32) -> EngineResult<(u32, u32, String)> {
    if is_same_file_path(entrada, saida) {
        return Err(EngineError::InvalidInput(
            "`saida` não pode ser a própria imagem de origem.".to_string(),
        ));
    }
    let mut im = open_image(entrada)?;
    let (w, h) = im.dimensions();
    if max_edge > 0 && w.max(h) > max_edge {
        let scale = max_edge as f64 / w.max(h) as f64;
        let nw = (w as f64 * scale).round().max(1.0) as u32;
        let nh = (h as f64 * scale).round().max(1.0) as u32;
        im = im.resize_exact(nw, nh, FilterType::Lanczos3);
    }
    save_dynamic_image(&im, saida, 85)?;
    let (ow, oh) = im.dimensions();
    let summary = format!("{} ({ow}x{oh})", saida.display());
    Ok((ow, oh, summary))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LabImageCompareResult {
    ok: bool,
    passed: bool,
    same_size: bool,
    width: u32,
    height: u32,
    ref_size: [u32; 2],
    diff_pixels: u64,
    diff_pct: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    diff_image: Option<String>,
    summary: String,
}

fn lab_image_comparar(
    atual: &Path,
    referencia: &Path,
    tol: u8,
    limiar: f64,
    dif: Option<&Path>,
) -> EngineResult<LabImageCompareResult> {
    if let Some(dout) = dif {
        if is_same_file_path(dout, atual) || is_same_file_path(dout, referencia) {
            return Err(EngineError::InvalidInput(
                "arquivo `--dif` não pode sobrescrever `atual` ou `referencia`".into(),
            ));
        }
    }
    let im_a = open_image(atual)?;
    let im_b = open_image(referencia)?;
    let (w, h) = im_a.dimensions();
    let (rw, rh) = im_b.dimensions();

    if w != rw || h != rh {
        let summary = format!("FALHOU: tamanho {w}x{h}, referência {rw}x{rh}");
        return Ok(LabImageCompareResult {
            ok: false,
            passed: false,
            same_size: false,
            width: w,
            height: h,
            ref_size: [rw, rh],
            diff_pixels: (w as u64) * (h as u64),
            diff_pct: 100.0,
            diff_image: None,
            summary,
        });
    }

    let cmp_rgba = color_type_has_alpha(im_a.color()) || color_type_has_alpha(im_b.color());
    let a_rgba = borrow_or_convert_rgba(&im_a);
    let b_rgba = borrow_or_convert_rgba(&im_b);
    let total = ((w as u64) * (h as u64)).max(1);

    let (bad, diff_img) = compute_rgba_diff(
        a_rgba.as_raw(),
        b_rgba.as_raw(),
        w,
        h,
        cmp_rgba,
        tol,
        dif.is_some(),
    );

    let diff_pct = round_decimals(100.0 * bad as f64 / total as f64, 4);
    let passed = diff_pct <= limiar;

    let mut diff_image_out = None;
    if let (Some(dout), Some(dimg)) = (dif, diff_img) {
        save_dynamic_image(&DynamicImage::ImageRgb8(dimg), dout, 85)?;
        diff_image_out = Some(dout.to_string_lossy().into_owned());
    }

    let summary = format!(
        "{}: {}% diferente (limiar {}%, tolerância {tol})",
        if passed { "ok" } else { "FALHOU" },
        fmt_py_float(diff_pct),
        fmt_py_float(limiar),
    );

    Ok(LabImageCompareResult {
        ok: passed,
        passed,
        same_size: true,
        width: w,
        height: h,
        ref_size: [rw, rh],
        diff_pixels: bad,
        diff_pct,
        diff_image: diff_image_out,
        summary,
    })
}

pub fn run_lab_image_cli(args: LabImageArgs) -> i32 {
    match args.action {
        LabImageAction::Reduzir {
            entrada,
            saida,
            max,
        } => match lab_image_reduzir(&entrada, &saida, max) {
            Ok((_, _, summary)) => {
                println!("{summary}");
                0
            }
            Err(e) => {
                eprintln!("erro: {e}");
                1
            }
        },
        LabImageAction::Comparar {
            atual,
            referencia,
            tol,
            limiar,
            dif,
        } => match lab_image_comparar(&atual, &referencia, tol, limiar, dif.as_deref()) {
            Ok(res) => {
                println!("{}", res.summary);
                if res.passed { 0 } else { 1 }
            }
            Err(e) => {
                eprintln!("erro: {e}");
                1
            }
        },
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LabImageRpcParams {
    action: String,
    #[serde(default)]
    entrada: Option<String>,
    #[serde(default)]
    saida: Option<String>,
    #[serde(default = "default_max_edge")]
    max: u32,
    #[serde(default)]
    atual: Option<String>,
    #[serde(default)]
    referencia: Option<String>,
    #[serde(default = "default_tol")]
    tol: u8,
    #[serde(default = "default_limiar")]
    limiar: f64,
    #[serde(default)]
    dif: Option<String>,
}

fn default_max_edge() -> u32 {
    1000
}
fn default_tol() -> u8 {
    16
}
fn default_limiar() -> f64 {
    0.1
}

pub fn run_lab_image_rpc(params: Value) -> EngineResult<Value> {
    let req: LabImageRpcParams = serde_json::from_value(params)?;
    match req.action.as_str() {
        "reduzir" => {
            let entrada = req
                .entrada
                .as_deref()
                .ok_or_else(|| EngineError::InvalidInput("campo `entrada` obrigatório".into()))?;
            let saida = req
                .saida
                .as_deref()
                .ok_or_else(|| EngineError::InvalidInput("campo `saida` obrigatório".into()))?;
            let (width, height, summary) =
                lab_image_reduzir(Path::new(entrada), Path::new(saida), req.max)?;
            Ok(serde_json::json!({
                "ok": true,
                "saida": saida,
                "width": width,
                "height": height,
                "summary": summary,
            }))
        }
        "comparar" => {
            let atual = req
                .atual
                .as_deref()
                .ok_or_else(|| EngineError::InvalidInput("campo `atual` obrigatório".into()))?;
            let referencia = req
                .referencia
                .as_deref()
                .ok_or_else(|| EngineError::InvalidInput("campo `referencia` obrigatório".into()))?;
            let res = lab_image_comparar(
                Path::new(atual),
                Path::new(referencia),
                req.tol,
                req.limiar,
                req.dif.as_deref().map(Path::new),
            )?;
            Ok(serde_json::to_value(res)?)
        }
        other => Err(EngineError::InvalidInput(format!(
            "ação `lab_image` inválida: {other} (use reduzir ou comparar)"
        ))),
    }
}

// ============================================================================
// lab-smoke Execution (PS1 TCP & PS2 PS2X_INPUT_SIM + Native PPM->PNG)
// ============================================================================

#[derive(Debug, Serialize, Deserialize)]
struct SmokeFicha {
    pid: u32,
    imagem: Option<String>,
    pasta: String,
}

fn ficha_path(porta: u16) -> PathBuf {
    std::env::temp_dir().join(format!("recomp-jogo-{porta}.json"))
}

fn same_image_path(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

fn is_safe_smoke_temp_dir(pasta: &Path) -> bool {
    let Ok(norm_pasta) = resolve_abs_no_unc(pasta) else {
        return false;
    };
    let Ok(norm_tmp) = resolve_abs_no_unc(&std::env::temp_dir()) else {
        return false;
    };
    let Some(parent) = norm_pasta.parent() else {
        return false;
    };
    if !same_image_path(&parent.to_string_lossy(), &norm_tmp.to_string_lossy()) {
        return false;
    }
    let Some(name) = norm_pasta.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    if !name.starts_with("recomp-jogo-") {
        return false;
    }
    match fs::symlink_metadata(&norm_pasta) {
        Ok(meta) => meta.is_dir() && !meta.file_type().is_symlink(),
        Err(_) => false,
    }
}

fn fechar_porta(porta: u16, matar_vivo: bool) -> bool {
    let fpath = ficha_path(porta);
    let raw = match fs::read_to_string(&fpath) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let ficha: SmokeFicha = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return false,
    };
    let alive = ficha
        .imagem
        .as_deref()
        .filter(|s| !s.is_empty())
        .and_then(|expected| {
            image_of_pid(ficha.pid).map(|actual| same_image_path(&actual, expected))
        })
        .unwrap_or(false);
    if alive {
        if !matar_vivo {
            return true;
        }
        kill_process_tree(ficha.pid);
    }
    let pasta_path = Path::new(&ficha.pasta);
    if is_safe_smoke_temp_dir(pasta_path) {
        let _ = fs::remove_dir_all(pasta_path);
    }
    let _ = fs::remove_file(&fpath);
    alive
}

#[derive(Debug, Clone)]
enum SmokeStep {
    Esperar(u64),
    Apertar(Vec<String>, u64),
    Foto { modo: String, destino: PathBuf },
}

fn parse_smoke_step(raw: &str, ps2: bool) -> Result<SmokeStep, String> {
    let trimmed = raw.trim();
    let (nome_raw, resto_raw) = match trimmed.split_once(char::is_whitespace) {
        Some((n, r)) => (n, r.trim()),
        None => (trimmed, ""),
    };
    let nome = nome_raw.to_ascii_lowercase();

    match nome.as_str() {
        "esperar" => {
            const MAX_ESPERAR_FRAMES: f64 = 216_000.0; // 1 hour @ 60 FPS
            let re = Regex::new(r"^(\d+(?:\.\d+)?)(s?)$").unwrap();
            if let Some(cap) = re.captures(resto_raw) {
                let num_str = &cap[1];
                let is_sec = &cap[2] == "s";
                if is_sec || !num_str.contains('.') {
                    if let Ok(val) = num_str.parse::<f64>() {
                        let raw_frames = val * if is_sec { 60.0 } else { 1.0 };
                        if !raw_frames.is_finite() || raw_frames > MAX_ESPERAR_FRAMES {
                            return Err(format!(
                                "tempo de esperar muito alto em \"{raw}\" (máximo 216000 quadros / 3600s)"
                            ));
                        }
                        let frames = raw_frames.round() as u64;
                        return Ok(SmokeStep::Esperar(frames));
                    }
                }
            }
        }
        "apertar" => {
            let re = Regex::new(r"^(\S+)(?:\s+(\d+))?$").unwrap();
            if let Some(cap) = re.captures(resto_raw) {
                let raw_btns: Vec<&str> = cap[1].split('+').collect();
                let mut bad = Vec::new();
                let mut parsed = Vec::with_capacity(raw_btns.len());
                for b in raw_btns {
                    let lower = b.to_ascii_lowercase();
                    if PS1_BUTTONS.contains(&lower.as_str()) {
                        parsed.push(lower);
                    } else if ps2 && b.contains(':') {
                        parsed.push(b.to_string());
                    } else {
                        bad.push(b);
                    }
                }
                if !bad.is_empty() {
                    let mut msg = format!(
                        "botão desconhecido em \"{raw}\": {}. Use: {}",
                        bad.join(", "),
                        PS1_BUTTONS.join(" ")
                    );
                    if ps2 {
                        msg.push_str(" ou um código do PS2X_INPUT_SIM (key:F, pad:a)");
                    }
                    return Err(msg);
                }
                const MAX_APERTAR_FRAMES: u64 = 216_000;
                let frames = match cap.get(2) {
                    Some(m) => {
                        let parsed_n = m.as_str().parse::<u64>().map_err(|_| {
                            format!(
                                "duração inválida em \"{raw}\" (máximo {MAX_APERTAR_FRAMES} quadros)"
                            )
                        })?;
                        if parsed_n > MAX_APERTAR_FRAMES {
                            return Err(format!(
                                "duração de apertar muito alta em \"{raw}\" (máximo {MAX_APERTAR_FRAMES} quadros)"
                            ));
                        }
                        parsed_n.max(1)
                    }
                    None => 6,
                };
                return Ok(SmokeStep::Apertar(parsed, frames));
            }
        }
        "foto" => {
            let re = Regex::new(r"--modo(?:=|\s+)(\S+)").unwrap();
            let modo = re
                .captures(resto_raw)
                .map(|c| c[1].to_string())
                .unwrap_or_else(|| "present".to_string());
            let dest_clean = re.replace_all(resto_raw, "");
            let dest_clean = dest_clean.trim().trim_matches(|c| c == '"' || c == '\'');
            if !matches!(modo.as_str(), "present" | "hires" | "vram")
                || (ps2 && modo == "vram")
            {
                return Err(format!("modo de foto inválido em \"{raw}\""));
            }
            if !dest_clean.is_empty() {
                let dest = resolve_abs_no_unc(Path::new(dest_clean))
                    .map_err(|e| e.to_string())?;
                return Ok(SmokeStep::Foto {
                    modo,
                    destino: dest,
                });
            }
        }
        _ => {}
    }

    Err(format!(
        "passo inválido: \"{raw}\" (use esperar N, apertar BOTÃO [N] ou foto [--modo M] arquivo.png)"
    ))
}

fn scan_exe_markers(exe: &Path) -> Result<(bool, bool), String> {
    let file = File::open(exe).map_err(|e| format!("falha ao abrir executável: {e}"))?;
    let ac = AhoCorasick::new([b"PS2X_INPUT_SIM".as_slice(), b"PS2X_MEMCARD_DIR".as_slice()])
        .map_err(|e| e.to_string())?;
    let mut has_input_sim = false;
    let mut has_memcard_dir = false;
    for m_res in ac.stream_find_iter(BufReader::with_capacity(64 * 1024, file)) {
        let m = m_res.map_err(|e| format!("falha ao ler executável: {e}"))?;
        match m.pattern().as_usize() {
            0 => has_input_sim = true,
            1 => has_memcard_dir = true,
            _ => {}
        }
        if has_input_sim && has_memcard_dir {
            break;
        }
    }
    Ok((has_input_sim, has_memcard_dir))
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let dst_path = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_recursive(&entry.path(), &dst_path)?;
        } else {
            fs::copy(entry.path(), dst_path)?;
        }
    }
    Ok(())
}

fn move_file_cross_device(src: &Path, dst: &Path) -> io::Result<()> {
    if let Some(parent) = dst.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    if fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    fs::copy(src, dst)?;
    let _ = fs::remove_file(src);
    Ok(())
}

enum Ps1TcpErr {
    Io(String),
    Refused(String),
}

impl From<Ps1TcpErr> for String {
    fn from(err: Ps1TcpErr) -> Self {
        match err {
            Ps1TcpErr::Io(m) | Ps1TcpErr::Refused(m) => m,
        }
    }
}

fn ps1_tcp_call(porta: u16, cmd: &str, extra: &[(String, Value)]) -> Result<Value, Ps1TcpErr> {
    let addr = SocketAddr::from(([127, 0, 0, 1], porta));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(30))
        .map_err(|e| Ps1TcpErr::Io(e.to_string()))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    let mut payload = Map::new();
    payload.insert("id".into(), Value::from(1));
    payload.insert("cmd".into(), Value::String(cmd.to_string()));
    for (k, v) in extra {
        payload.insert(k.clone(), v.clone());
    }
    let mut line =
        serde_json::to_string(&Value::Object(payload)).map_err(|e| Ps1TcpErr::Io(e.to_string()))?;
    line.push('\n');
    stream
        .write_all(line.as_bytes())
        .map_err(|e| Ps1TcpErr::Io(e.to_string()))?;

    const MAX_TCP_LINE_BYTES: u64 = 4 * 1024 * 1024;
    let mut reader = BufReader::new(stream);
    let mut resp_line = String::new();
    let n = reader
        .by_ref()
        .take(MAX_TCP_LINE_BYTES + 1)
        .read_line(&mut resp_line)
        .map_err(|e| Ps1TcpErr::Io(e.to_string()))?;
    if (n as u64) > MAX_TCP_LINE_BYTES {
        return Err(Ps1TcpErr::Io(format!("resposta TCP de {cmd} excedeu 4 MiB")));
    }

    let resp: Value = if resp_line.trim().is_empty() {
        Value::Object(Map::new())
    } else {
        serde_json::from_str(resp_line.trim()).map_err(|e| Ps1TcpErr::Io(e.to_string()))?
    };

    if resp.get("ok").and_then(Value::as_bool) != Some(true) {
        let err = resp
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("sem resposta");
        return Err(Ps1TcpErr::Refused(format!("o jogo recusou {cmd}: {err}")));
    }
    Ok(resp)
}

struct SmokeRunner {
    porta: u16,
    ps2: bool,
    pasta: PathBuf,
    log_path: PathBuf,
    botoes_path: Option<PathBuf>,
    pedido_path: Option<PathBuf>,
    child: Option<Child>,
    ficha_written: bool,
    foto_seq: u64,
}

impl SmokeRunner {
    fn ensure_alive(&mut self) -> Result<(), String> {
        if let Some(ref mut ch) = self.child {
            match ch.try_wait() {
                Ok(Some(status)) => {
                    let code = status.code().unwrap_or(1);
                    return Err(format!("o jogo fechou sozinho (código {code})"));
                }
                Ok(None) => Ok(()),
                Err(e) => Err(format!("falha ao checar processo do jogo: {e}")),
            }
        } else {
            Err("processo do jogo não iniciado".to_string())
        }
    }

    fn wait_until<F>(&mut self, mut cond: F, timeout_secs: u64, err_msg: &str) -> Result<(), String>
    where
        F: FnMut() -> bool,
    {
        let deadline = Instant::now() + Duration::from_secs(timeout_secs);
        while !cond() {
            self.ensure_alive()?;
            if Instant::now() > deadline {
                return Err(err_msg.to_string());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Ok(())
    }

    fn ps1_frame(&self) -> Result<i64, String> {
        let r = ps1_tcp_call(self.porta, "frame", &[])?;
        r.get("frame")
            .and_then(Value::as_i64)
            .ok_or_else(|| "resposta `frame` inválida".to_string())
    }

    fn wait_ready(&mut self) -> Result<(), String> {
        if self.ps2 {
            const NEEDLE: &[u8] = b"[input] simulation from";
            let log_path = self.log_path.clone();
            let mut offset: u64 = 0;
            let mut buf: Vec<u8> = Vec::new();
            self.wait_until(
                move || {
                    let Ok(mut f) = File::open(&log_path) else {
                        return false;
                    };
                    let Ok(len) = f.metadata().map(|m| m.len()) else {
                        return false;
                    };
                    if len <= offset {
                        return false;
                    }
                    let start = offset.saturating_sub((NEEDLE.len() - 1) as u64);
                    if f.seek(SeekFrom::Start(start)).is_err() {
                        return false;
                    }
                    buf.clear();
                    if f.read_to_end(&mut buf).is_err() {
                        return false;
                    }
                    offset = start + buf.len() as u64;
                    buf.windows(NEEDLE.len()).any(|w| w == NEEDLE)
                },
                60,
                "o jogo não iniciou em 60 s",
            )
        } else {
            let porta = self.porta;
            let err = format!(
                "o jogo não abriu a porta {porta} em 60 s (o exe precisa de PSX_DEBUG_TOOLS=ON)"
            );
            self.wait_until(
                move || ps1_tcp_call(porta, "frame", &[]).is_ok(),
                60,
                &err,
            )
        }
    }

    fn step_esperar(&mut self, frames: u64) -> Result<(), String> {
        if self.ps2 {
            let dur = Duration::from_secs_f64(frames as f64 / 60.0);
            let deadline = Instant::now() + dur;
            while Instant::now() < deadline {
                self.ensure_alive()?;
                let rem = deadline.saturating_duration_since(Instant::now());
                std::thread::sleep(rem.min(Duration::from_millis(50)));
            }
            Ok(())
        } else {
            let mut ultimo = self.ps1_frame()?;
            let alvo = ultimo.saturating_add(i64::try_from(frames).unwrap_or(i64::MAX));
            let mut mudou = Instant::now();
            while ultimo < alvo {
                self.ensure_alive()?;
                std::thread::sleep(Duration::from_millis(10));
                let q = self.ps1_frame()?;
                if q != ultimo {
                    ultimo = q;
                    mudou = Instant::now();
                } else if mudou.elapsed() > Duration::from_secs(30) {
                    return Err(format!("o jogo parou no quadro {q} (esperando o {alvo})"));
                }
            }
            Ok(())
        }
    }

    fn step_apertar(&mut self, botoes: &[String], frames: u64) -> Result<(), String> {
        if self.ps2 {
            let mapped: Vec<String> = botoes
                .iter()
                .map(|b| {
                    if b.contains(':') {
                        b.clone()
                    } else {
                        let idx = PS1_BUTTONS.iter().position(|&x| x == b).unwrap_or(0);
                        format!("pad:{}", PS2_PAD_MAP[idx])
                    }
                })
                .collect();
            let line = mapped.join(" ");
            let bpath = self.botoes_path.clone().unwrap();
            let hold = frames.max(6);
            fs::write(&bpath, line.as_bytes()).map_err(|e| e.to_string())?;
            self.step_esperar(hold)?;
            fs::write(&bpath, b"").map_err(|e| e.to_string())?;
            self.step_esperar(hold)?;
            Ok(())
        } else {
            let mut mascara: u16 = 0xFFFF;
            for b in botoes {
                if let Some(idx) = PS1_BUTTONS.iter().position(|&x| x == b) {
                    mascara &= !(1u16 << idx);
                }
            }
            ps1_tcp_call(
                self.porta,
                "press",
                &[
                    ("buttons".into(), Value::from(mascara)),
                    ("frames".into(), Value::from(frames)),
                ],
            )?;
            self.step_esperar(frames.saturating_add(4))
        }
    }

    fn step_foto(&mut self, modo: &str, temp_png: &Path) -> Result<(), String> {
        if self.ps2 {
            self.foto_seq = self.foto_seq.saturating_add(1);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let base = self.pasta.join(format!("foto-{}-{nanos}", self.foto_seq));
            let base_posix = base.to_string_lossy().replace('\\', "/");
            let novo = self.pasta.join("pedido.tmp");
            let pedido = self.pedido_path.clone().unwrap();
            fs::write(&novo, base_posix.as_bytes()).map_err(|e| e.to_string())?;
            if fs::rename(&novo, &pedido).is_err() {
                let _ = fs::remove_file(&pedido);
                fs::rename(&novo, &pedido).map_err(|e| e.to_string())?;
            }
            let pedido_check = pedido.clone();
            self.wait_until(
                move || !pedido_check.exists(),
                10,
                "a foto não saiu em 10 s",
            )?;

            let present_ppm = PathBuf::from(format!("{}.present.ppm", base.display()));
            let scene_ppm = PathBuf::from(format!("{}.scene.ppm", base.display()));
            let primary = if modo == "hires" { &scene_ppm } else { &present_ppm };
            let fallback = if modo == "hires" { &present_ppm } else { &scene_ppm };
            let fonte = if primary.exists() {
                primary
            } else if fallback.exists() {
                fallback
            } else {
                return Err("o jogo não gravou a foto".to_string());
            };
            let im = open_image(fonte).map_err(|e| e.to_string())?;
            save_dynamic_image(&im, temp_png, 90).map_err(|e| e.to_string())?;
            Ok(())
        } else {
            let caminho = temp_png.to_string_lossy().replace('\\', "/");
            if modo != "present" {
                let cmd = if modo == "vram" {
                    "screenshot_file"
                } else {
                    "screenshot_hires"
                };
                ps1_tcp_call(self.porta, cmd, &[("path".into(), Value::String(caminho))])?;
                return Ok(());
            }
            let antes = ps1_tcp_call(self.porta, "present_shot_seq", &[])?
                .get("seq")
                .cloned()
                .unwrap_or(Value::Null);
            match ps1_tcp_call(
                self.porta,
                "present_shot",
                &[("path".into(), Value::String(caminho.clone()))],
            ) {
                Ok(_) => {}
                Err(Ps1TcpErr::Refused(_)) => {
                    ps1_tcp_call(
                        self.porta,
                        "screenshot_hires",
                        &[("path".into(), Value::String(caminho))],
                    )?;
                    println!(
                        "aviso: este renderer não captura a tela final; foto tirada na resolução interna (hires)"
                    );
                    let _ = io::stdout().flush();
                    return Ok(());
                }
                Err(Ps1TcpErr::Io(e)) => return Err(e),
            }
            let porta = self.porta;
            self.wait_until(
                move || {
                    ps1_tcp_call(porta, "present_shot_seq", &[])
                        .ok()
                        .and_then(|v| v.get("seq").cloned())
                        .is_some_and(|s| s != antes)
                },
                10,
                "a foto não saiu em 10 s",
            )
        }
    }

    fn print_log_tail(&self) {
        if let Ok(bytes) = fs::read(&self.log_path) {
            let text = String::from_utf8_lossy(&bytes);
            let lines: Vec<&str> = text.lines().collect();
            let start = lines.len().saturating_sub(15);
            eprintln!("-- fim do log do jogo:");
            for l in &lines[start..] {
                eprintln!("{l}");
            }
        }
    }

    fn shutdown(&mut self) {
        if let Some(mut ch) = self.child.take() {
            let pid = ch.id();
            if !self.ps2 {
                let _ = ps1_tcp_call(self.porta, "quit", &[]);
                let deadline = Instant::now() + Duration::from_secs(5);
                while Instant::now() < deadline {
                    if let Ok(Some(_)) = ch.try_wait() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
            }
            if matches!(ch.try_wait(), Ok(None)) {
                kill_process_tree(pid);
                let _ = ch.wait();
            }
        }
        if self.ficha_written {
            let _ = fs::remove_file(ficha_path(self.porta));
            self.ficha_written = false;
        }
        let _ = fs::remove_dir_all(&self.pasta);
    }
}

impl Drop for SmokeRunner {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn execute_lab_smoke_roteiro(
    porta: u16,
    exe_raw: &Path,
    passos_raw: &[String],
    som: bool,
    renderer: Option<&str>,
    saves: Option<&Path>,
) -> i32 {
    let exe = match resolve_abs_no_unc(exe_raw) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("erro: {e}");
            return 1;
        }
    };
    if !exe.is_file() {
        eprintln!("erro: executável não encontrado: {}", exe.display());
        return 1;
    }

    let (ps2, has_ps2_memcard_dir) = match scan_exe_markers(&exe) {
        Ok(flags) => flags,
        Err(e) => {
            eprintln!("erro: {e}");
            return 1;
        }
    };

    // Parse and validate ALL steps BEFORE touching ports or spawning the game
    let mut passos = Vec::with_capacity(passos_raw.len());
    for raw in passos_raw {
        match parse_smoke_step(raw, ps2) {
            Ok(step) => passos.push((raw.as_str(), step)),
            Err(e) => {
                eprintln!("erro: {e}");
                return 1;
            }
        }
    }

    if fechar_porta(porta, false) {
        eprintln!(
            "erro: já há um roteiro com jogo aberto na porta {porta}; use outra porta ou `fechar`"
        );
        return 1;
    }

    if ps2 && (renderer.is_some() || (saves.is_some() && !has_ps2_memcard_dir)) {
        eprintln!(
            "erro: --saves e --renderer só valem para jogos de PS1 (o PS2Recomp não tem essas opções)"
        );
        return 1;
    }

    if !ps2 {
        let addr = SocketAddr::from(([127, 0, 0, 1], porta));
        if TcpStream::connect_timeout(&addr, Duration::from_secs(1)).is_ok() {
            eprintln!("erro: a porta {porta} já está em uso por outro programa; escolha outra");
            return 1;
        }
    }

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pasta = std::env::temp_dir().join(format!("recomp-jogo-{}-{nanos}", std::process::id()));
    if let Err(e) = fs::create_dir_all(&pasta) {
        eprintln!("erro: falha ao criar pasta temporária: {e}");
        return 1;
    }

    let log_path = pasta.join("jogo.log");
    let mut runner = SmokeRunner {
        porta,
        ps2,
        pasta: pasta.clone(),
        log_path: log_path.clone(),
        botoes_path: None,
        pedido_path: None,
        child: None,
        ficha_written: false,
        foto_seq: 0,
    };

    let mut spawn_args: Vec<String> = vec!["--hidden-window".to_string()];
    let mut extra_envs: Vec<(&'static str, String)> = Vec::new();
    let mut remove_envs: Vec<&'static str> = Vec::new();

    if !som {
        extra_envs.push(("SDL_AUDIODRIVER", "dummy".to_string()));
        extra_envs.push(("SDL_AUDIO_DRIVER", "dummy".to_string()));
    }

    if ps2 {
        let botoes = pasta.join("botoes.txt");
        let pedido = pasta.join("foto.txt");
        if let Err(e) = fs::write(&botoes, b"") {
            eprintln!("erro: {e}");
            return 1;
        }
        extra_envs.push(("PS2X_INPUT_SIM", botoes.to_string_lossy().into_owned()));
        extra_envs.push(("PS2X_PRESENT_DUMP_REQ", pedido.to_string_lossy().into_owned()));
        remove_envs.push("PS2X_CONFIG");
        if let Some(saves_src) = saves {
            let saves_dst = pasta.join("saves");
            if let Err(e) = copy_dir_recursive(saves_src, &saves_dst) {
                eprintln!("erro: falha ao copiar saves: {e}");
                return 1;
            }
            extra_envs.push(("PS2X_MEMCARD_DIR", saves_dst.to_string_lossy().into_owned()));
        }
        runner.botoes_path = Some(botoes);
        runner.pedido_path = Some(pedido);
    } else {
        let saves_dst = pasta.join("saves");
        if let Some(saves_src) = saves {
            if let Err(e) = copy_dir_recursive(saves_src, &saves_dst) {
                eprintln!("erro: falha ao copiar saves: {e}");
                return 1;
            }
        } else if let Err(e) = fs::create_dir_all(&saves_dst) {
            eprintln!("erro: {e}");
            return 1;
        }
        spawn_args.push("--no-launcher".to_string());
        spawn_args.push("--debug-port".to_string());
        spawn_args.push(porta.to_string());
        spawn_args.push("--memcard-dir".to_string());
        spawn_args.push(saves_dst.to_string_lossy().into_owned());
        if let Some(r) = renderer {
            spawn_args.push("--renderer".to_string());
            spawn_args.push(r.to_string());
        }
    }

    let log_file = match OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&log_path)
    {
        Ok(f) => f,
        Err(e) => {
            eprintln!("erro: falha ao abrir log: {e}");
            return 1;
        }
    };
    let log_err = match log_file.try_clone() {
        Ok(f) => f,
        Err(e) => {
            eprintln!("erro: falha ao duplicar log: {e}");
            return 1;
        }
    };

    let mut cmd = {
        #[cfg(windows)]
        {
            if is_batch_script(&exe) {
                use std::os::windows::process::CommandExt;
                let cmdline = match build_win_batch_cmdline(&exe, &spawn_args) {
                    Ok(c) => c,
                    Err(e) => {
                        eprintln!("erro: {e}");
                        return 1;
                    }
                };
                let mut c = Command::new("cmd.exe");
                c.raw_arg("/d /v:off /s /c ")
                    .raw_arg(format!("\"{cmdline}\""));
                configure_no_window(&mut c);
                c
            } else {
                let mut c = Command::new(&exe);
                c.args(&spawn_args);
                configure_no_window(&mut c);
                c
            }
        }
        #[cfg(not(windows))]
        {
            let mut c = Command::new(&exe);
            c.args(&spawn_args);
            c
        }
    };

    cmd.stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(log_err));
    for (k, v) in &extra_envs {
        cmd.env(k, v);
    }
    for k in &remove_envs {
        cmd.env_remove(k);
    }

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("erro: falha ao iniciar jogo: {e}");
            return 1;
        }
    };
    drop(cmd);
    let pid = child.id();
    runner.child = Some(child);

    let ficha = SmokeFicha {
        pid,
        imagem: image_of_pid(pid),
        pasta: pasta.to_string_lossy().into_owned(),
    };
    if let Ok(json_str) = serde_json::to_string(&ficha) {
        let _ = fs::write(ficha_path(porta), json_str);
        runner.ficha_written = true;
    }

    let run_res: Result<(), String> = (|| {
        runner.wait_ready()?;
        for (raw_step, step) in &passos {
            match step {
                SmokeStep::Esperar(frames) => runner.step_esperar(*frames)?,
                SmokeStep::Apertar(btns, frames) => runner.step_apertar(btns, *frames)?,
                SmokeStep::Foto { modo, destino } => {
                    let temp = pasta.join("foto.png");
                    let _ = fs::remove_file(&temp);
                    runner.step_foto(modo, &temp)?;
                    if !temp.is_file() {
                        return Err("o jogo não gravou a foto".to_string());
                    }
                    move_file_cross_device(&temp, destino).map_err(|e| e.to_string())?;
                }
            }
            println!("ok: {raw_step}");
            let _ = io::stdout().flush();
        }
        Ok(())
    })();

    if let Err(e) = run_res {
        eprintln!("erro: {e}");
        runner.print_log_tail();
        return 1;
    }
    0
}

pub fn run_lab_smoke_cli(args: LabSmokeArgs) -> i32 {
    if args.porta == PORTA_DELA {
        eprintln!("erro: a porta {PORTA_DELA} é reservada ao jogo da usuária");
        return 2;
    }
    match args.action {
        LabSmokeAction::Fechar => {
            if fechar_porta(args.porta, true) {
                println!("jogo fechado");
            } else {
                println!("nenhum jogo deste script nesta porta");
            }
            0
        }
        LabSmokeAction::Roteiro {
            exe,
            passos,
            som,
            renderer,
            saves,
        } => execute_lab_smoke_roteiro(
            args.porta,
            &exe,
            &passos,
            som,
            renderer.as_deref(),
            saves.as_deref(),
        ),
    }
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgba};
    use tempfile::tempdir;

    #[test]
    fn erfc_accuracy_reference_points() {
        assert!((erfc(0.0) - 1.0).abs() < 1e-15);
        assert!((erfc(0.3) - 0.671_373_240_540_872_6).abs() < 1e-13);
        assert!((erfc(1.0) - 0.157_299_207_050_285_13).abs() < 1e-13);
        assert!((erfc(1.959_963_984_540_054 / SQRT_2) - 0.05).abs() < 1e-12);
        assert!((erfc(3.0) - 2.209_049_699_858_544e-5).abs() < 1e-14);
        assert!((erfc(5.0) - 1.537_459_794_428_034_8e-12).abs() < 1e-20);
        assert!((erfc(-1.0) - (2.0 - erfc(1.0))).abs() < 1e-14);
    }

    #[test]
    fn mann_whitney_exact_dp_and_wilcoxon_and_hl() {
        // Exact Mann-Whitney for completely separated n=4, m=4: C(8,4)=70, 2/70 = 0.0285714...
        let a = [1.0, 2.0, 3.0, 4.0];
        let b = [10.0, 11.0, 12.0, 13.0];
        let p = mann_whitney_p(&a, &b);
        assert!((p - (2.0 / 70.0)).abs() < 1e-12, "got p={p}");

        // Exact Wilcoxon for 6 strictly positive distinct diffs: 2 / 2^6 = 0.03125
        let a6 = [10.0, 10.0, 10.0, 10.0, 10.0, 10.0];
        let b6 = [11.0, 12.0, 13.0, 14.0, 15.0, 16.0];
        let wp = wilcoxon_signed_rank_p(&a6, &b6);
        assert!((wp - 0.03125).abs() < 1e-12, "got wp={wp}");

        // Hodges-Lehmann shift on constant shift +9.0
        assert!((hodges_lehmann_shift(&a, &b) - 9.0).abs() < 1e-12);

        // Comparacao ties fallback (identical sides -> dentro do ruído)
        let same = [60.0; 8];
        let cmp = compute_comparacao(&same, &same, true);
        assert_eq!(cmp.veredito, "dentro do ruído");
        assert_eq!(cmp.p, 1.0);
        assert_eq!(cmp.wilcoxon_p, 1.0);
        assert_eq!(cmp.hodges_lehmann_shift, 0.0);
    }

    #[test]
    fn lab_image_reduzir_and_comparar_exact_formatting() {
        let dir = tempdir().unwrap();
        let p1 = dir.path().join("a.png");
        let p2 = dir.path().join("b.png");
        let red = dir.path().join("red.png");
        let dif = dir.path().join("dif.png");

        let img1 = ImageBuffer::from_pixel(40, 20, Rgba([9u8, 9, 9, 255]));
        let img2 = ImageBuffer::from_pixel(40, 20, Rgba([90u8, 9, 9, 255]));
        img1.save(&p1).unwrap();
        img2.save(&p2).unwrap();

        let (rw, rh, sum) = lab_image_reduzir(&p1, &red, 20).unwrap();
        assert_eq!((rw, rh), (20, 10));
        assert!(sum.contains("(20x10)"));

        let same_cmp = lab_image_comparar(&p1, &p1, 16, 0.1, None).unwrap();
        assert!(same_cmp.passed);
        assert_eq!(same_cmp.summary, "ok: 0.0% diferente (limiar 0.1%, tolerância 16)");

        let diff_cmp = lab_image_comparar(&p1, &p2, 16, 0.1, Some(&dif)).unwrap();
        assert!(!diff_cmp.passed);
        assert_eq!(
            diff_cmp.summary,
            "FALHOU: 100.0% diferente (limiar 0.1%, tolerância 16)"
        );
        assert!(dif.is_file());
    }

    #[test]
    fn smoke_step_parser_validates_ps1_and_ps2_tokens() {
        assert!(matches!(parse_smoke_step("esperar 120", false), Ok(SmokeStep::Esperar(120))));
        assert!(matches!(parse_smoke_step("esperar 1.5s", false), Ok(SmokeStep::Esperar(90))));
        assert!(parse_smoke_step("esperar 1.5", false).is_err());
        assert!(parse_smoke_step("apertar stat", false).is_err());
        assert!(parse_smoke_step("apertar cross+key:F", false).is_err());
        assert!(parse_smoke_step("apertar cross+key:F", true).is_ok());
        assert!(parse_smoke_step("foto --modo vram x.png", true).is_err());
        assert!(parse_smoke_step("foto --modo hires \"fotos ação/a 1.png\"", false).is_ok());
        assert!(parse_smoke_step("esperar 10000000s", false).is_err());
        assert!(parse_smoke_step("apertar start 999999999999999999999", false).is_err());
        assert!(parse_smoke_step("apertar start 216001", false).is_err());
        assert!(matches!(parse_smoke_step("apertar start 12", false), Ok(SmokeStep::Apertar(_, 12))));
        assert_eq!(fmt_g6(0.00123456), "0.00123456");
        let safe_dir = std::env::temp_dir().join(format!("recomp-jogo-test-{}", std::process::id()));
        fs::create_dir_all(&safe_dir).unwrap();
        assert!(is_safe_smoke_temp_dir(&safe_dir));
        let _ = fs::remove_dir_all(&safe_dir);
        assert!(!is_safe_smoke_temp_dir(&std::env::temp_dir().join("not-recomp-dir")));
        assert!(!is_safe_smoke_temp_dir(Path::new("C:\\Windows")));
        #[cfg(windows)]
        {
            assert!(quote_win_batch_arg("safe_arg").is_ok());
            assert!(quote_win_batch_arg("a\"&calc").is_err());
            assert!(quote_win_batch_arg("line1\nline2").is_err());
            assert!(quote_win_batch_arg("a%PATH%=1").is_err());
            assert_eq!(quote_win_batch_arg("a!PATH!=1").unwrap(), "\"a!PATH!=1\"");
        }
    }
}
