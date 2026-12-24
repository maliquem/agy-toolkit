use aho_corasick::AhoCorasickBuilder;
use rayon::prelude::*;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::Instant;

use crate::protocol::{EngineError, EngineResult};
use crate::search::DirIndexCache;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const MAX_CALLER_FILE_BYTES: u64 = 512 * 1024;
const MAX_JSON_BUDGET_BYTES: usize = 5_800;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDiffParams {
    pub cwd: String,
    pub base_ref: Option<String>,
    pub max_findings: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffHazard {
    pub rule: String,
    pub severity: String,
    pub file: String,
    pub line: usize,
    pub message: String,
    pub snippet: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedSymbol {
    pub name: String,
    pub kind: String,
    pub file: String,
    pub change: String, // "added" | "removed" | "modified"
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AffectedCaller {
    pub symbol: String,
    pub total_callers: usize,
    pub callers: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDiffOutput {
    pub mode: String,
    pub files_changed: Vec<String>,
    pub lines_added: usize,
    pub lines_removed: usize,
    pub hazards: Vec<DiffHazard>,
    pub changed_symbols: Vec<ChangedSymbol>,
    pub affected_callers: Vec<AffectedCaller>,
    pub untested_files: Vec<String>,
    pub elapsed_ms: f64,
}

struct GateRegexes {
    hunk_hdr: Regex,
    rust_unwrap: Regex,
    rust_unsafe: Regex,
    rust_cmd_new: Regex,
    js_child_proc: Regex,
    js_exec_interp: Regex,
    js_empty_catch: Regex,
    js_catch_open: Regex,
    js_file_write: Regex,
    cpp_unsafe_cstr: Regex,
    cpp_create_proc: Regex,
    cpp_heap_wchar: Regex,
    py_shell_true: Regex,
    py_bare_except: Regex,
    ps_iex: Regex,
    ps_start_proc: Regex,
    sym_rust: Regex,
    sym_js: Regex,
    sym_py: Regex,
    sym_ps: Regex,
    sym_cpp: Regex,
}

fn gate_re() -> &'static GateRegexes {
    static RE: OnceLock<GateRegexes> = OnceLock::new();
    RE.get_or_init(|| {
        let mk = |p: &str| match Regex::new(p) {
            Ok(r) => r,
            Err(e) => panic!("invalid review_gate regex `{p}`: {e}"),
        };
        GateRegexes {
            hunk_hdr: mk(r"^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@"),
            rust_unwrap: mk(r"\.(?:unwrap|expect)\s*\("),
            rust_unsafe: mk(r"\bunsafe\s*(?:\{|fn\b)"),
            rust_cmd_new: mk(r"\bCommand::new\s*\("),
            js_child_proc: mk(r"\b(?:spawn|spawnSync|execFile|execFileSync)\s*\("),
            js_exec_interp: mk(r"\b(?:exec|execSync)\s*\(\s*`"),
            js_empty_catch: mk(r"\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}"),
            js_catch_open: mk(r"\bcatch\s*(?:\([^)]*\))?\s*\{\s*(?://.*)?$"),
            js_file_write: mk(r"\b(?:writeFileSync|writeFile|renameSync|rmSync|unlinkSync|appendFileSync)\s*\("),
            cpp_unsafe_cstr: mk(r"\b(?:strcpy|strcat|sprintf|vsprintf|gets)\s*\("),
            cpp_create_proc: mk(r"\bCreateProcess[AW]?\s*\("),
            cpp_heap_wchar: mk(r"\bHeapAlloc\s*\([^;]*\b(?:wcslen|lstrlenW)\b"),
            py_shell_true: mk(r"\bsubprocess\.(?:run|Popen|call|check_output|check_call)\s*\([^)]*shell\s*=\s*True"),
            py_bare_except: mk(r"^\s*except\s*:\s*$"),
            ps_iex: mk(r"(?i)\b(?:Invoke-Expression|iex)\b"),
            ps_start_proc: mk(r"(?i)\bStart-Process\b"),
            sym_rust: mk(r"^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(fn|struct|enum|trait|type|const)\s+([A-Za-z_][A-Za-z0-9_]*)"),
            sym_js: mk(r"^\s*export\s+(?:default\s+)?(?:async\s+)?(function|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)"),
            sym_py: mk(r"^(?:async\s+)?(def|class)\s+([A-Za-z][A-Za-z0-9_]*)"),
            sym_ps: mk(r"(?i)^\s*function\s+([A-Za-z][A-Za-z0-9_-]*)"),
            sym_cpp: mk(r"^(?:static\s+|inline\s+|extern\s+|virtual\s+|constexpr\s+)*(?:struct|class|void|bool|int|size_t|uint\d+_t|int\d+_t|auto|std::[A-Za-z0-9_:<>]+)\s+[\*&]*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(|\{)"),
        }
    })
}

fn run_git(cwd: &Path, args: &[&str]) -> EngineResult<(i32, String)> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(cwd);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd
        .output()
        .map_err(|e| EngineError::Other(format!("Falha ao executar git: {e}")))?;
    let code = out.status.code().unwrap_or(-1);
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    Ok((code, stdout))
}

fn validate_base_ref(raw: &str) -> EngineResult<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(EngineError::InvalidInput("baseRef vazio".into()));
    }
    if trimmed.starts_with('-')
        || trimmed.contains("..")
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(EngineError::InvalidInput(format!(
            "baseRef inválido (não pode começar com '-', conter '..' ou espaços): {trimmed}"
        )));
    }
    Ok(trimmed)
}

fn is_excluded_rel(rel: &str) -> bool {
    let norm = rel.replace('\\', "/");
    let lower = norm.to_ascii_lowercase();
    let parts: Vec<&str> = lower.split('/').collect();
    // Apply directory exclusions ONLY to parent directory segments, never the file basename
    // (so `build.rs`, `scripts/build-claude-skills.mjs`, `builder.rs` are NEVER skipped).
    if parts.len() > 1 {
        for seg in &parts[..parts.len() - 1] {
            if matches!(
                *seg,
                "target"
                    | "node_modules"
                    | "_deps"
                    | "vendor"
                    | "third_party"
                    | ".git"
                    | ".venv"
                    | "__pycache__"
            ) || seg.starts_with("build")
            {
                return true;
            }
        }
    }
    if lower.ends_with(".lock")
        || lower.ends_with("package-lock.json")
        || lower.ends_with("pnpm-lock.yaml")
        || lower.ends_with("yarn.lock")
    {
        return true;
    }
    let ext = Path::new(&lower)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");
    matches!(
        ext,
        "exe"
            | "dll"
            | "pdb"
            | "lib"
            | "obj"
            | "o"
            | "a"
            | "so"
            | "dylib"
            | "png"
            | "jpg"
            | "jpeg"
            | "webp"
            | "bmp"
            | "gif"
            | "ico"
            | "wav"
            | "mp3"
            | "ogg"
            | "zip"
            | "7z"
            | "tar"
            | "gz"
            | "wasm"
            | "bin"
            | "iso"
            | "pdf"
            | "ttf"
            | "otf"
            | "woff"
            | "woff2"
    )
}

fn file_ext_lower(rel: &str) -> String {
    Path::new(rel)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default()
}

fn is_source_ext(ext: &str) -> bool {
    matches!(
        ext,
        "rs" | "c"
            | "cc"
            | "cpp"
            | "cxx"
            | "h"
            | "hpp"
            | "hh"
            | "js"
            | "mjs"
            | "cjs"
            | "ts"
            | "tsx"
            | "jsx"
            | "py"
            | "ps1"
            | "psm1"
    )
}

fn is_test_path(rel: &str) -> bool {
    let lower = rel.replace('\\', "/").to_ascii_lowercase();
    let file_name = lower.rsplit('/').next().unwrap_or("");
    lower.contains("/test/")
        || lower.contains("/tests/")
        || lower.starts_with("test/")
        || lower.starts_with("tests/")
        || file_name.contains(".test.")
        || file_name.contains(".spec.")
        || file_name.ends_with("_test.rs")
        || file_name.ends_with("_tests.rs")
        || file_name.starts_with("test_")
}

fn clip_snippet(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let end = trimmed
        .char_indices()
        .nth(max_chars)
        .map(|(idx, _)| idx)
        .unwrap_or(trimmed.len());
    format!("{}...", &trimmed[..end])
}

/// Returns 1-based inclusive line ranges `(start, end)` covered by `#[cfg(test)]` items/modules.
/// Scopes `#[cfg(test)] mod ... { ... }` by brace balance and single-line `#[cfg(test)] use ...;`
/// so production code after a top-of-file `#[cfg(test)] use ...;` is still scanned.
fn find_rust_cfg_test_ranges(lines: &[String]) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut i = 0usize;
    while i < lines.len() {
        let t = lines[i].trim();
        if t.starts_with("#[cfg(test)]") || t.starts_with("#[cfg(all(test") {
            let start_line = i + 1;
            let mut j = i;
            let mut brace_depth: i32 = 0;
            let mut saw_brace = false;
            while j < lines.len() {
                let lt = lines[j].trim();
                // Skip comments when counting braces
                let code_part = lt.split("//").next().unwrap_or("");
                for ch in code_part.chars() {
                    if ch == '{' {
                        brace_depth += 1;
                        saw_brace = true;
                    } else if ch == '}' {
                        brace_depth -= 1;
                    }
                }
                if saw_brace && brace_depth <= 0 {
                    ranges.push((start_line, j + 1));
                    i = j + 1;
                    break;
                }
                if !saw_brace && j > i && code_part.ends_with(';') {
                    ranges.push((start_line, j + 1));
                    i = j + 1;
                    break;
                }
                j += 1;
            }
            if j >= lines.len() {
                ranges.push((start_line, lines.len()));
                break;
            }
            continue;
        }
        i += 1;
    }
    ranges
}

fn line_in_ranges(line_num: usize, ranges: &[(usize, usize)]) -> bool {
    ranges.iter().any(|&(s, e)| line_num >= s && line_num <= e)
}

fn is_multiline_empty_catch(file_lines: &[String], line_num: usize) -> bool {
    // Check if lines after `catch (...) {` contain only blank/comment lines before `}`
    let idx = line_num; // 0-based index of line AFTER `line_num`
    for l in file_lines.iter().skip(idx).take(5) {
        let t = l.trim();
        if t.is_empty() || t.starts_with("//") {
            continue;
        }
        return t == "}";
    }
    false
}

fn file_window_contains(lines: &[String], start_1: usize, end_1: usize, needle_fn: impl Fn(&str) -> bool) -> bool {
    if lines.is_empty() || start_1 == 0 {
        return false;
    }
    let s = start_1.saturating_sub(1).min(lines.len());
    let e = end_1.min(lines.len());
    for l in &lines[s..e] {
        if needle_fn(l) {
            return true;
        }
    }
    false
}

fn is_generic_symbol(name: &str) -> bool {
    name.len() < 3
        || matches!(
            name,
            "new"
                | "main"
                | "run"
                | "get"
                | "set"
                | "default"
                | "from"
                | "into"
                | "test"
                | "tests"
                | "init"
                | "open"
                | "close"
                | "if"
                | "for"
                | "while"
                | "switch"
                | "return"
                | "else"
                | "catch"
        )
}

fn extract_symbol_from_line(ext: &str, line: &str) -> Option<(String, String)> {
    let re = gate_re();
    match ext {
        "rs" => {
            let caps = re.sym_rust.captures(line)?;
            let kind = caps[1].to_string();
            let name = caps[2].to_string();
            if is_generic_symbol(&name) {
                None
            } else {
                Some((kind, name))
            }
        }
        "js" | "mjs" | "cjs" | "ts" | "tsx" | "jsx" => {
            let caps = re.sym_js.captures(line)?;
            let kind = caps[1].to_string();
            let name = caps[2].to_string();
            if is_generic_symbol(&name) {
                None
            } else {
                Some((kind, name))
            }
        }
        "py" => {
            let caps = re.sym_py.captures(line)?;
            let kind = caps[1].to_string();
            let name = caps[2].to_string();
            if name.starts_with('_') || is_generic_symbol(&name) {
                None
            } else {
                Some((kind, name))
            }
        }
        "ps1" | "psm1" => {
            let caps = re.sym_ps.captures(line)?;
            let name = caps[1].to_string();
            if is_generic_symbol(&name) {
                None
            } else {
                Some(("function".into(), name))
            }
        }
        "c" | "cc" | "cpp" | "cxx" | "h" | "hpp" | "hh" => {
            let caps = re.sym_cpp.captures(line)?;
            let name = caps[1].to_string();
            if is_generic_symbol(&name) {
                None
            } else {
                Some(("fn".into(), name))
            }
        }
        _ => None,
    }
}

fn find_enclosing_symbol(ext: &str, file_lines: &[String], line_num: usize) -> Option<(String, String)> {
    if file_lines.is_empty() || line_num == 0 {
        return None;
    }
    let start_idx = line_num.saturating_sub(1).min(file_lines.len().saturating_sub(1));
    let min_idx = start_idx.saturating_sub(45);
    for idx in (min_idx..=start_idx).rev() {
        if let Some(sym) = extract_symbol_from_line(ext, &file_lines[idx]) {
            return Some(sym);
        }
    }
    None
}

fn scan_added_line(
    file_rel: &str,
    ext: &str,
    line_num: usize,
    line_text: &str,
    file_lines: &[String],
    rust_cfg_test_ranges: &[(usize, usize)],
    hazards: &mut Vec<DiffHazard>,
    max_findings: usize,
) {
    if hazards.len() >= max_findings {
        return;
    }
    let re = gate_re();
    let trimmed = line_text.trim();
    if trimmed.is_empty() {
        return;
    }
    let is_test = is_test_path(file_rel);

    match ext {
        "rs" => {
            if trimmed.starts_with("//") {
                return;
            }
            if is_test || line_in_ranges(line_num, rust_cfg_test_ranges) {
                return;
            }
            if re.rust_unwrap.is_match(line_text) && !line_text.contains("SAFETY:") {
                hazards.push(DiffHazard {
                    rule: "rust_unwrap_expect".into(),
                    severity: "Should".into(),
                    file: file_rel.into(),
                    line: line_num,
                    message: "`.unwrap()`/`.expect()` in non-test Rust code can panic on bad input".into(),
                    snippet: clip_snippet(line_text, 100),
                });
            }
            if hazards.len() < max_findings && re.rust_unsafe.is_match(line_text) {
                let has_safety = file_window_contains(
                    file_lines,
                    line_num.saturating_sub(3).max(1),
                    line_num,
                    |l| l.contains("SAFETY:"),
                );
                if !has_safety {
                    hazards.push(DiffHazard {
                        rule: "rust_unsafe_no_safety".into(),
                        severity: "Must".into(),
                        file: file_rel.into(),
                        line: line_num,
                        message: "`unsafe` block/fn missing adjacent `// SAFETY:` justification".into(),
                        snippet: clip_snippet(line_text, 100),
                    });
                }
            }
            if hazards.len() < max_findings && re.rust_cmd_new.is_match(line_text) {
                let has_hide = file_window_contains(file_lines, line_num, line_num + 9, |l| {
                    l.contains("creation_flags")
                        || l.contains("CREATE_NO_WINDOW")
                        || l.contains("0x08000000")
                        || l.contains("0x0800_0000")
                });
                if !has_hide {
                    hazards.push(DiffHazard {
                        rule: "rust_command_no_window".into(),
                        severity: "Should".into(),
                        file: file_rel.into(),
                        line: line_num,
                        message: "`Command::new` without `creation_flags(CREATE_NO_WINDOW)` flashes console on Windows".into(),
                        snippet: clip_snippet(line_text, 100),
                    });
                }
            }
        }
        "js" | "mjs" | "cjs" | "ts" | "tsx" | "jsx" => {
            if trimmed.starts_with("//") || trimmed.starts_with('*') {
                return;
            }
            if !is_test && re.js_child_proc.is_match(line_text) {
                let has_hide = file_window_contains(file_lines, line_num, line_num + 9, |l| {
                    l.contains("windowsHide")
                });
                if !has_hide {
                    hazards.push(DiffHazard {
                        rule: "js_child_process_no_hide".into(),
                        severity: "Should".into(),
                        file: file_rel.into(),
                        line: line_num,
                        message: "`child_process` call missing `windowsHide: true`".into(),
                        snippet: clip_snippet(line_text, 100),
                    });
                }
            }
            if hazards.len() < max_findings && !is_test && re.js_exec_interp.is_match(line_text) {
                hazards.push(DiffHazard {
                    rule: "js_exec_shell_interp".into(),
                    severity: "Must".into(),
                    file: file_rel.into(),
                    line: line_num,
                    message: "`exec`/`execSync` with template literal risks shell injection; use `execFileSync` + args array".into(),
                    snippet: clip_snippet(line_text, 100),
                });
            }
            if hazards.len() < max_findings
                && !is_test
                && (re.js_empty_catch.is_match(line_text)
                    || (re.js_catch_open.is_match(line_text)
                        && is_multiline_empty_catch(file_lines, line_num)))
            {
                let after_write = file_window_contains(
                    file_lines,
                    line_num.saturating_sub(6).max(1),
                    line_num,
                    |l| re.js_file_write.is_match(l),
                );
                if after_write {
                    hazards.push(DiffHazard {
                        rule: "js_empty_catch_write".into(),
                        severity: "Should".into(),
                        file: file_rel.into(),
                        line: line_num,
                        message: "Empty `catch` silently swallows file write/delete failure".into(),
                        snippet: clip_snippet(line_text, 100),
                    });
                }
            }
        }
        "c" | "cc" | "cpp" | "cxx" | "h" | "hpp" | "hh" => {
            if trimmed.starts_with("//") || trimmed.starts_with('*') {
                return;
            }
            if re.cpp_unsafe_cstr.is_match(line_text) {
                hazards.push(DiffHazard {
                    rule: "cpp_unsafe_cstr".into(),
                    severity: "Must".into(),
                    file: file_rel.into(),
                    line: line_num,
                    message: "Unbounded C string function (`strcpy`/`sprintf`/`gets`); use bounded alternative".into(),
                    snippet: clip_snippet(line_text, 100),
                });
            }
            if hazards.len() < max_findings && re.cpp_create_proc.is_match(line_text) {
                let has_hide = file_window_contains(file_lines, line_num, line_num + 11, |l| {
                    l.contains("CREATE_NO_WINDOW")
                        || l.contains("DETACHED_PROCESS")
                        || l.contains("0x08000000")
                });
                if !has_hide {
                    hazards.push(DiffHazard {
                        rule: "cpp_create_process_no_window".into(),
                        severity: "Should".into(),
                        file: file_rel.into(),
                        line: line_num,
                        message: "`CreateProcess` without `CREATE_NO_WINDOW` can flash console window".into(),
                        snippet: clip_snippet(line_text, 100),
                    });
                }
            }
            if hazards.len() < max_findings
                && re.cpp_heap_wchar.is_match(line_text)
                && !line_text.contains("sizeof(WCHAR)")
                && !line_text.contains("sizeof(wchar_t)")
                && !line_text.contains("* 2")
                && !line_text.contains("*2")
            {
                hazards.push(DiffHazard {
                    rule: "cpp_heap_alloc_wchar_pitfall".into(),
                    severity: "Must".into(),
                    file: file_rel.into(),
                    line: line_num,
                    message: "`HeapAlloc` with `wcslen` missing `* sizeof(WCHAR)` UTF-16 byte multiplier".into(),
                    snippet: clip_snippet(line_text, 100),
                });
            }
        }
        "py" => {
            if trimmed.starts_with('#') {
                return;
            }
            if !is_test && re.py_shell_true.is_match(line_text) {
                hazards.push(DiffHazard {
                    rule: "py_shell_true".into(),
                    severity: "Must".into(),
                    file: file_rel.into(),
                    line: line_num,
                    message: "`subprocess` with `shell=True` risks shell injection".into(),
                    snippet: clip_snippet(line_text, 100),
                });
            }
            if hazards.len() < max_findings && !is_test && re.py_bare_except.is_match(line_text) {
                hazards.push(DiffHazard {
                    rule: "py_bare_except".into(),
                    severity: "Should".into(),
                    file: file_rel.into(),
                    line: line_num,
                    message: "Bare `except:` catches SystemExit/KeyboardInterrupt; catch `Exception`".into(),
                    snippet: clip_snippet(line_text, 100),
                });
            }
        }
        "ps1" | "psm1" => {
            if trimmed.starts_with('#') {
                return;
            }
            if re.ps_iex.is_match(line_text) {
                hazards.push(DiffHazard {
                    rule: "ps_invoke_expression".into(),
                    severity: "Must".into(),
                    file: file_rel.into(),
                    line: line_num,
                    message: "`Invoke-Expression`/`iex` executes arbitrary string code".into(),
                    snippet: clip_snippet(line_text, 100),
                });
            }
            if hazards.len() < max_findings
                && re.ps_start_proc.is_match(line_text)
                && !line_text.to_ascii_lowercase().contains("-windowstyle")
                && !line_text.to_ascii_lowercase().contains("-nonewwindow")
            {
                hazards.push(DiffHazard {
                    rule: "ps_start_process_no_window".into(),
                    severity: "Should".into(),
                    file: file_rel.into(),
                    line: line_num,
                    message: "`Start-Process` without `-WindowStyle Hidden` / `-NoNewWindow`".into(),
                    snippet: clip_snippet(line_text, 100),
                });
            }
        }
        _ => {}
    }
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn find_affected_callers(
    cache: &DirIndexCache,
    cwd: &Path,
    symbols: &[ChangedSymbol],
) -> Vec<AffectedCaller> {
    if symbols.is_empty() {
        return Vec::new();
    }

    // Deduplicate symbol names while remembering defining files to exclude self-references
    let mut sym_names: Vec<String> = Vec::new();
    let mut sym_defs: HashMap<String, HashSet<String>> = HashMap::new();
    for s in symbols {
        if sym_names.len() >= 32 && !sym_defs.contains_key(&s.name) {
            continue;
        }
        let defs = sym_defs.entry(s.name.clone()).or_default();
        if defs.is_empty() {
            sym_names.push(s.name.clone());
        }
        defs.insert(s.file.clone());
    }
    if sym_names.is_empty() {
        return Vec::new();
    }

    let ac = match AhoCorasickBuilder::new().build(&sym_names) {
        Ok(a) => a,
        Err(_) => return Vec::new(),
    };

    let tree = match cache.get_or_walk(cwd) {
        Ok(t) => t,
        Err(_) => return Vec::new(),
    };

    let source_files: Vec<(&PathBuf, &String)> = tree
        .entries
        .iter()
        .filter(|e| !e.is_dir && is_source_ext(&e.ext_lower) && !is_excluded_rel(&e.rel_slash))
        .map(|e| (&e.abs_path, &e.rel_slash))
        .collect();

    // Parallel Aho-Corasick single-pass scan across all repository source files
    let per_file_hits: Vec<(String, Vec<usize>)> = source_files
        .par_iter()
        .filter_map(|(abs_path, rel_slash)| {
            let meta = fs::metadata(abs_path).ok()?;
            if meta.len() == 0 || meta.len() > MAX_CALLER_FILE_BYTES {
                return None;
            }
            let bytes = fs::read(abs_path).ok()?;
            if bytes.iter().take(512).any(|&b| b == 0) {
                return None;
            }
            let mut matched_ids: Vec<usize> = Vec::new();
            let mut seen_mask = vec![false; sym_names.len()];
            for m in ac.find_overlapping_iter(&bytes) {
                let pat_id = m.pattern().as_usize();
                if seen_mask[pat_id] {
                    continue;
                }
                let start = m.start();
                let end = m.end();
                let left_ok = start == 0 || !is_ident_byte(bytes[start - 1]);
                let right_ok = end == bytes.len() || !is_ident_byte(bytes[end]);
                if left_ok && right_ok {
                    seen_mask[pat_id] = true;
                    matched_ids.push(pat_id);
                }
            }
            if matched_ids.is_empty() {
                None
            } else {
                Some(((*rel_slash).clone(), matched_ids))
            }
        })
        .collect();

    let mut callers_by_sym: Vec<Vec<String>> = vec![Vec::new(); sym_names.len()];
    for (rel_slash, pat_ids) in per_file_hits {
        for pid in pat_ids {
            let sym = &sym_names[pid];
            if sym_defs
                .get(sym)
                .map(|defs| defs.contains(&rel_slash))
                .unwrap_or(false)
            {
                continue;
            }
            callers_by_sym[pid].push(rel_slash.clone());
        }
    }

    let mut out = Vec::new();
    for (idx, mut callers) in callers_by_sym.into_iter().enumerate() {
        if callers.is_empty() {
            continue;
        }
        callers.sort();
        callers.dedup();
        let total = callers.len();
        callers.truncate(8);
        out.push(AffectedCaller {
            symbol: sym_names[idx].clone(),
            total_callers: total,
            callers,
        });
    }
    out.sort_by(|a, b| b.total_callers.cmp(&a.total_callers).then_with(|| a.symbol.cmp(&b.symbol)));
    out.truncate(15);
    out
}

fn compute_untested_files(
    files_changed: &[String],
    rust_files_with_inline_test_edits: &HashSet<String>,
) -> Vec<String> {
    let touched_tests: Vec<String> = files_changed
        .iter()
        .filter(|f| is_test_path(f))
        .map(|f| f.replace('\\', "/").to_ascii_lowercase())
        .collect();

    let mut untested = Vec::new();
    for rel in files_changed {
        let ext = file_ext_lower(rel);
        if !is_source_ext(&ext) || is_test_path(rel) {
            continue;
        }
        if ext == "rs" && rust_files_with_inline_test_edits.contains(rel) {
            continue;
        }
        let norm = rel.replace('\\', "/").to_ascii_lowercase();
        let stem = Path::new(&norm)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let top_mod = {
            let parts: Vec<&str> = norm.split('/').collect();
            if parts.len() >= 2 && parts[0] == "modules" {
                Some(format!("modules/{}/", parts[1]))
            } else if parts.len() >= 2 && parts[0] == "native" {
                Some(format!("native/{}/", parts[1]))
            } else {
                None
            }
        };

        let has_matching_test = touched_tests.iter().any(|t| {
            (!stem.is_empty() && t.contains(stem))
                || top_mod.as_deref().map(|m| t.starts_with(m)).unwrap_or(false)
        });
        if !has_matching_test {
            untested.push(rel.clone());
        }
    }
    untested.truncate(25);
    untested
}

pub fn execute_review_diff(cache: &DirIndexCache, req: &ReviewDiffParams) -> EngineResult<ReviewDiffOutput> {
    let started = Instant::now();
    let cwd = PathBuf::from(&req.cwd);
    if !cwd.is_dir() {
        return Err(EngineError::InvalidInput(format!(
            "Diretório não encontrado: {}",
            req.cwd
        )));
    }
    let max_findings = req.max_findings.unwrap_or(30).clamp(1, 60);

    let mut mode = String::from("clean");
    let mut diff_text = String::new();
    let mut untracked_files: Vec<String> = Vec::new();

    if let Some(raw_base) = req.base_ref.as_deref().filter(|s| !s.trim().is_empty()) {
        let base = validate_base_ref(raw_base)?;
        mode = "range".into();
        let range = format!("{base}..HEAD");
        let (code, out) = run_git(&cwd, &["-c", "core.quotepath=false", "diff", "--unified=2", &range, "--"])?;
        if code != 0 {
            return Err(EngineError::Other(format!("git diff {range} falhou (exit {code})")));
        }
        diff_text = out;
    } else {
        // Run `git status --porcelain=v1 -uall -z` and `git diff --unified=2 HEAD` in parallel
        // (cuts Windows git.exe spawn latency from 3 serial spawns to 1 parallel roundtrip).
        let (st_res, diff_res) = std::thread::scope(|s| {
            let h_status = s.spawn(|| run_git(&cwd, &["status", "--porcelain=v1", "-uall", "-z"]));
            let h_diff = s.spawn(|| run_git(&cwd, &["-c", "core.quotepath=false", "diff", "--unified=2", "HEAD", "--"]));
            let st = h_status.join().unwrap_or_else(|_| Err(EngineError::Other("git status thread panicked".into())));
            let df = h_diff.join().unwrap_or_else(|_| Err(EngineError::Other("git diff thread panicked".into())));
            (st, df)
        });
        let (st_code, status_out) = st_res?;
        if st_code != 0 {
            return Err(EngineError::Other(format!("git status falhou em {}", req.cwd)));
        }
        let mut dirty_tracked = false;
        let mut entries = status_out.split('\0').peekable();
        while let Some(entry) = entries.next() {
            if entry.len() < 4 {
                continue;
            }
            let code_pair = &entry[..2];
            let rel = entry[3..].replace('\\', "/");
            // Renames/copies emit an extra NUL-terminated source path entry; consume it.
            if code_pair.starts_with('R') || code_pair.starts_with('C') {
                let _ = entries.next();
            }
            if code_pair == "??" {
                if !is_excluded_rel(&rel) && is_source_ext(&file_ext_lower(&rel)) {
                    untracked_files.push(rel);
                }
            } else if !is_excluded_rel(&rel) {
                dirty_tracked = true;
            }
        }

        if dirty_tracked || !untracked_files.is_empty() {
            mode = "worktree".into();
            let (d_code, d_out) = diff_res?;
            if d_code == 0 {
                diff_text = d_out;
            } else {
                // Repo without HEAD commit yet -> diff staged + unstaged
                let (_, cached_out) = run_git(&cwd, &["-c", "core.quotepath=false", "diff", "--unified=2", "--cached", "--"])?;
                diff_text = cached_out;
            }
        } else {
            let (c_code, c_out) = run_git(&cwd, &["-c", "core.quotepath=false", "diff", "--unified=2", "HEAD~1..HEAD", "--"])?;
            if c_code == 0 {
                mode = "commit".into();
                diff_text = c_out;
            } else {
                let (s_code, s_out) = run_git(&cwd, &["-c", "core.quotepath=false", "show", "--format=", "--unified=2", "HEAD", "--"])?;
                if s_code == 0 && !s_out.trim().is_empty() {
                    mode = "commit".into();
                    diff_text = s_out;
                }
            }
        }
    }

    let re = gate_re();
    let mut files_changed_set: HashSet<String> = HashSet::new();
    let mut files_changed: Vec<String> = Vec::new();
    let mut lines_added: usize = 0;
    let mut lines_removed: usize = 0;
    let mut hazards: Vec<DiffHazard> = Vec::new();
    let mut sym_map: HashMap<(String, String), ChangedSymbol> = HashMap::new();
    let mut rust_inline_test_edits: HashSet<String> = HashSet::new();

    // Cache loaded disk lines per file for multi-line window checks (SAFETY / windowsHide / #[cfg(test)])
    let mut disk_cache: HashMap<String, (Vec<String>, Vec<(usize, usize)>)> = HashMap::new();
    let load_disk = |cache_map: &mut HashMap<String, (Vec<String>, Vec<(usize, usize)>)>, rel: &str, ext: &str| {
        if !cache_map.contains_key(rel) {
            let full = cwd.join(rel);
            let lines: Vec<String> = fs::read_to_string(&full)
                .map(|s| s.lines().map(|l| l.to_string()).collect())
                .unwrap_or_default();
            let cfg_test_ranges = if ext == "rs" {
                find_rust_cfg_test_ranges(&lines)
            } else {
                Vec::new()
            };
            cache_map.insert(rel.to_string(), (lines, cfg_test_ranges));
        }
    };

    let mut cur_file = String::new();
    let mut cur_ext = String::new();
    let mut cur_excluded = true;
    let mut cur_deleted = false;
    let mut prev_minus_file = String::new();
    let mut cur_new_line: usize = 0;

    for raw_line in diff_text.lines() {
        if let Some(rest) = raw_line.strip_prefix("--- ") {
            let unquoted = rest.trim().trim_matches('"');
            let path_part = unquoted.strip_prefix("a/").unwrap_or(unquoted);
            prev_minus_file = if path_part == "/dev/null" {
                String::new()
            } else {
                path_part.replace('\\', "/")
            };
            continue;
        }
        if let Some(rest) = raw_line.strip_prefix("+++ ") {
            let unquoted = rest.trim().trim_matches('"');
            let path_part = unquoted.strip_prefix("b/").unwrap_or(unquoted);
            if path_part == "/dev/null" {
                // Deleted file: keep tracking `prev_minus_file` so removed exported symbols still surface callers!
                cur_deleted = true;
                cur_file = prev_minus_file.clone();
                cur_ext = file_ext_lower(&cur_file);
                cur_excluded = cur_file.is_empty() || is_excluded_rel(&cur_file);
                cur_new_line = 0;
                if !cur_excluded && files_changed_set.insert(cur_file.clone()) {
                    files_changed.push(cur_file.clone());
                }
                continue;
            }
            cur_deleted = false;
            let norm = path_part.replace('\\', "/");
            cur_excluded = is_excluded_rel(&norm);
            cur_file = norm.clone();
            cur_ext = file_ext_lower(&norm);
            cur_new_line = 0;
            if !cur_excluded {
                if files_changed_set.insert(norm.clone()) {
                    files_changed.push(norm.clone());
                }
                if is_source_ext(&cur_ext) {
                    load_disk(&mut disk_cache, &cur_file, &cur_ext);
                }
            }
            continue;
        }
        if raw_line.starts_with("diff --git ") {
            prev_minus_file.clear();
            continue;
        }
        if cur_excluded || cur_file.is_empty() {
            continue;
        }

        if let Some(caps) = re.hunk_hdr.captures(raw_line) {
            cur_new_line = caps[2].parse::<usize>().unwrap_or(1);
            if is_source_ext(&cur_ext) {
                // Capture enclosing exported symbol from git hunk header or preceding lines on disk
                if let Some(hdr_rest) = raw_line.split("@@").nth(2) {
                    if let Some((kind, name)) = extract_symbol_from_line(&cur_ext, hdr_rest.trim()) {
                        sym_map
                            .entry((cur_file.clone(), name.clone()))
                            .or_insert(ChangedSymbol {
                                name,
                                kind,
                                file: cur_file.clone(),
                                change: "modified".into(),
                            });
                    }
                }
                if let Some((file_lines, _)) = disk_cache.get(&cur_file) {
                    if let Some((kind, name)) = find_enclosing_symbol(&cur_ext, file_lines, cur_new_line) {
                        sym_map
                            .entry((cur_file.clone(), name.clone()))
                            .or_insert(ChangedSymbol {
                                name,
                                kind,
                                file: cur_file.clone(),
                                change: "modified".into(),
                            });
                    }
                }
            }
            continue;
        }

        if let Some(added) = raw_line.strip_prefix('+') {
            lines_added += 1;
            let line_num = cur_new_line.max(1);
            cur_new_line = line_num + 1;

            if !cur_deleted && is_source_ext(&cur_ext) {
                let (file_lines, cfg_test_ranges) = disk_cache
                    .get(&cur_file)
                    .map(|(l, r)| (l.as_slice(), r.as_slice()))
                    .unwrap_or((&[], &[]));
                if cur_ext == "rs" && line_in_ranges(line_num, cfg_test_ranges) {
                    rust_inline_test_edits.insert(cur_file.clone());
                }
                scan_added_line(
                    &cur_file,
                    &cur_ext,
                    line_num,
                    added,
                    file_lines,
                    cfg_test_ranges,
                    &mut hazards,
                    max_findings,
                );
                if let Some((kind, name)) = extract_symbol_from_line(&cur_ext, added) {
                    let key = (cur_file.clone(), name.clone());
                    sym_map
                        .entry(key)
                        .and_modify(|s| {
                            if s.change == "removed" {
                                s.change = "modified".into();
                            }
                        })
                        .or_insert(ChangedSymbol {
                            name,
                            kind,
                            file: cur_file.clone(),
                            change: "added".into(),
                        });
                } else if let Some((kind, name)) = find_enclosing_symbol(&cur_ext, file_lines, line_num) {
                    sym_map
                        .entry((cur_file.clone(), name.clone()))
                        .or_insert(ChangedSymbol {
                            name,
                            kind,
                            file: cur_file.clone(),
                            change: "modified".into(),
                        });
                }
            }
        } else if let Some(removed) = raw_line.strip_prefix('-') {
            lines_removed += 1;
            if is_source_ext(&cur_ext) {
                if let Some((kind, name)) = extract_symbol_from_line(&cur_ext, removed) {
                    let key = (cur_file.clone(), name.clone());
                    sym_map
                        .entry(key)
                        .and_modify(|s| {
                            if s.change == "added" {
                                s.change = "modified".into();
                            }
                        })
                        .or_insert(ChangedSymbol {
                            name,
                            kind,
                            file: cur_file.clone(),
                            change: "removed".into(),
                        });
                }
            }
        } else if raw_line.starts_with(' ') {
            cur_new_line = cur_new_line.saturating_add(1);
        }
    }

    // Scan untracked new source files in worktree mode
    for rel in untracked_files {
        let ext = file_ext_lower(&rel);
        if files_changed_set.insert(rel.clone()) {
            files_changed.push(rel.clone());
        }
        load_disk(&mut disk_cache, &rel, &ext);
        let (file_lines, cfg_test_ranges) = disk_cache
            .get(&rel)
            .map(|(l, r)| (l.as_slice(), r.as_slice()))
            .unwrap_or((&[], &[]));
        if ext == "rs" && !cfg_test_ranges.is_empty() {
            rust_inline_test_edits.insert(rel.clone());
        }
        lines_added += file_lines.len();
        for (idx, line_text) in file_lines.iter().enumerate() {
            let ln = idx + 1;
            scan_added_line(
                &rel,
                &ext,
                ln,
                line_text,
                file_lines,
                cfg_test_ranges,
                &mut hazards,
                max_findings,
            );
            if let Some((kind, name)) = extract_symbol_from_line(&ext, line_text) {
                let key = (rel.clone(), name.clone());
                sym_map.entry(key).or_insert(ChangedSymbol {
                    name,
                    kind,
                    file: rel.clone(),
                    change: "added".into(),
                });
            }
        }
    }

    let mut changed_symbols: Vec<ChangedSymbol> = sym_map.into_values().collect();
    changed_symbols.sort_by(|a, b| a.file.cmp(&b.file).then_with(|| a.name.cmp(&b.name)));

    // Prioritize Must > Should > Nice hazards before trimming to payload budget
    let sev_rank = |s: &str| match s {
        "Must" => 0u8,
        "Should" => 1u8,
        _ => 2u8,
    };
    hazards.sort_by(|a, b| {
        sev_rank(&a.severity)
            .cmp(&sev_rank(&b.severity))
            .then_with(|| a.file.cmp(&b.file))
            .then_with(|| a.line.cmp(&b.line))
    });

    let affected_callers = find_affected_callers(cache, &cwd, &changed_symbols);
    let untested_files = compute_untested_files(&files_changed, &rust_inline_test_edits);

    changed_symbols.truncate(24);
    files_changed.truncate(40);

    let mut out = ReviewDiffOutput {
        mode,
        files_changed,
        lines_added,
        lines_removed,
        hazards,
        changed_symbols,
        affected_callers,
        untested_files,
        elapsed_ms: ((started.elapsed().as_secs_f64() * 1000.0) * 100.0).round() / 100.0,
    };

    // Enforce strict <6KB JSON payload budget, prioritizing Must hazards & callers first
    while serde_json::to_string(&out).map(|s| s.len()).unwrap_or(0) > MAX_JSON_BUDGET_BYTES {
        if out.changed_symbols.len() > 8 {
            out.changed_symbols.pop();
        } else if out.untested_files.len() > 8 {
            out.untested_files.pop();
        } else if out.files_changed.len() > 12 {
            out.files_changed.pop();
        } else if out.affected_callers.len() > 6 {
            out.affected_callers.pop();
        } else if out.hazards.len() > 10 {
            out.hazards.pop();
        } else if !out.changed_symbols.is_empty() {
            out.changed_symbols.pop();
        } else if !out.untested_files.is_empty() {
            out.untested_files.pop();
        } else if !out.files_changed.is_empty() {
            out.files_changed.pop();
        } else if !out.affected_callers.is_empty() {
            out.affected_callers.pop();
        } else if !out.hazards.is_empty() {
            out.hazards.pop();
        } else {
            break;
        }
    }

    Ok(out)
}

pub fn run_review_diff(cache: &DirIndexCache, params: Value) -> EngineResult<Value> {
    let req: ReviewDiffParams = serde_json::from_value(params)?;
    let out = execute_review_diff(cache, &req)?;
    Ok(serde_json::to_value(out)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn git_ok(dir: &Path, args: &[&str]) {
        let mut cmd = Command::new("git");
        cmd.args(args).current_dir(dir);
        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let st = cmd.status().unwrap();
        assert!(st.success(), "git {:?} failed", args);
    }

    #[test]
    fn review_diff_detects_hazards_callers_and_untested_files() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        git_ok(root, &["init"]);
        git_ok(root, &["config", "user.email", "test@example.com"]);
        git_ok(root, &["config", "user.name", "Test"]);

        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(
            root.join("src/helper.mjs"),
            "export function computeScore(x) {\n  return x + 1;\n}\n",
        )
        .unwrap();
        fs::write(
            root.join("src/caller.mjs"),
            "import { computeScore } from './helper.mjs';\nconsole.log(computeScore(5));\n",
        )
        .unwrap();
        git_ok(root, &["add", "."]);
        git_ok(root, &["commit", "-m", "init"]);

        // Modify helper.mjs introducing hazards + changing exported symbol
        fs::write(
            root.join("src/helper.mjs"),
            "import { spawnSync, execSync } from 'node:child_process';\nexport function computeScore(x) {\n  execSync(`echo ${x}`);\n  spawnSync('node', ['-v']);\n  return x + 2;\n}\n",
        )
        .unwrap();

        // Add untracked Rust file with top-of-file #[cfg(test)] use, production unwrap, AND #[cfg(test)] mod unwrap
        fs::write(
            root.join("src/engine.rs"),
            "#[cfg(test)]\nuse std::path::Path;\n\npub fn parse_it(s: &str) -> usize {\n    s.parse().unwrap()\n}\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn ok() {\n        assert_eq!(\"1\".parse::<usize>().unwrap(), 1);\n    }\n}\n",
        )
        .unwrap();

        // Add untracked build.rs (must NOT be excluded by `build*` dir filter!)
        fs::write(
            root.join("build.rs"),
            "fn main() {\n    let _ = std::env::var(\"OUT_DIR\").unwrap();\n}\n",
        )
        .unwrap();

        // Add a tracked file to delete and check deleted-symbol caller tracking
        fs::write(root.join("src/obsolete.mjs"), "export function legacyHelper() { return 1; }\n").unwrap();
        fs::write(root.join("src/uses_obsolete.mjs"), "import { legacyHelper } from './obsolete.mjs';\nlegacyHelper();\n").unwrap();
        git_ok(root, &["add", "src/obsolete.mjs", "src/uses_obsolete.mjs"]);
        git_ok(root, &["commit", "-m", "add obsolete"]);
        fs::remove_file(root.join("src/obsolete.mjs")).unwrap();

        let cache = DirIndexCache::new();
        let out = execute_review_diff(
            &cache,
            &ReviewDiffParams {
                cwd: root.to_string_lossy().into(),
                base_ref: None,
                max_findings: Some(30),
            },
        )
        .unwrap();

        assert_eq!(out.mode, "worktree");
        assert!(out.hazards.iter().any(|h| h.rule == "js_exec_shell_interp" && h.file == "src/helper.mjs"));
        assert!(out.hazards.iter().any(|h| h.rule == "js_child_process_no_hide" && h.file == "src/helper.mjs"));
        // Production unwrap on line 5 of engine.rs + line 2 of build.rs must be flagged; #[cfg(test)] mod unwrap ignored
        let rs_unwraps: Vec<_> = out.hazards.iter().filter(|h| h.rule == "rust_unwrap_expect").collect();
        assert_eq!(rs_unwraps.len(), 2, "rs_unwraps={:?}", rs_unwraps);
        assert!(rs_unwraps.iter().any(|h| h.file == "src/engine.rs" && h.line == 5));
        assert!(rs_unwraps.iter().any(|h| h.file == "build.rs" && h.line == 2));

        // Affected callers should find src/caller.mjs (modified) AND src/uses_obsolete.mjs (deleted file)
        assert!(out
            .affected_callers
            .iter()
            .any(|c| c.symbol == "computeScore" && c.callers.contains(&"src/caller.mjs".to_string())));
        assert!(out
            .affected_callers
            .iter()
            .any(|c| c.symbol == "legacyHelper" && c.callers.contains(&"src/uses_obsolete.mjs".to_string())));

        // Reject git flag injection via baseRef
        let inj = execute_review_diff(
            &cache,
            &ReviewDiffParams {
                cwd: root.to_string_lossy().into(),
                base_ref: Some("--output=evil.txt".into()),
                max_findings: Some(10),
            },
        );
        assert!(inj.is_err(), "baseRef starting with '-' must be rejected");

        // src/helper.mjs has no test touched -> untested; src/engine.rs has inline #[cfg(test)] -> tested
        assert!(out.untested_files.contains(&"src/helper.mjs".to_string()));
        assert!(!out.untested_files.contains(&"src/engine.rs".to_string()));
        assert!(serde_json::to_string(&out).unwrap().len() < 6000);
    }
}
