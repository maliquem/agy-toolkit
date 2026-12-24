use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use crate::protocol::EngineResult;

const DEFAULT_MAX_CHARS: usize = 12_000;
const MIN_MAX_CHARS: usize = 500;
const MAX_MAX_CHARS: usize = 65_536;
const MAX_ERRORS_RETURNED: usize = 50;
const MAX_WARNINGS_RETURNED: usize = 25;
const TAIL_LIMIT: usize = 25;
const LINE_CLIP_CHARS: usize = 260;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlimParams {
    pub text: String,
    pub command: Option<String>,
    pub exit_code: Option<i32>,
    pub max_chars: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlimOutput {
    pub slim_text: String,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
    pub tail: Vec<String>,
    pub raw_lines: usize,
    pub slim_lines: usize,
    pub raw_bytes: usize,
    pub slim_bytes: usize,
    pub saved_bytes: usize,
    pub compression_ratio: f64,
}

#[derive(Debug, Clone)]
struct GroupedDiag {
    order: usize,
    level: DiagLevel,
    primary_line: String,
    location: Option<String>,
    detail: Option<String>,
    count: usize,
    distinct_tus: HashSet<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DiagLevel {
    Error,
    Warning,
}

#[derive(Debug)]
struct RegexBank {
    zero_error_summary: Regex,
    zero_warn_summary: Regex,
    rust_header: Regex,
    rust_loc: Regex,
    rust_noise: Regex,
    rust_test_ok: Regex,
    rust_test_fail: Regex,
    rust_test_result: Regex,
    msvc_diag: Regex,
    msvc_link_err: Regex,
    clang_diag: Regex,
    ld_undef: Regex,
    ninja_progress: Regex,
    cmake_noise: Regex,
    ctest_pass: Regex,
    ctest_start: Regex,
    ctest_fail: Regex,
    tap_ok: Regex,
    tap_not_ok: Regex,
    tap_subtest: Regex,
    tap_summary: Regex,
    spec_pass: Regex,
    spec_fail: Regex,
    spec_info: Regex,
    git_progress: Regex,
    git_hint: Regex,
    ps_noise: Regex,
    generic_error: Regex,
    generic_warn: Regex,
}

fn bank() -> &'static RegexBank {
    static BANK: OnceLock<RegexBank> = OnceLock::new();
    BANK.get_or_init(|| {
        let re = |p: &str| match Regex::new(p) {
            Ok(r) => r,
            Err(e) => panic!("invalid slim regex `{p}`: {e}"),
        };
        RegexBank {
            zero_error_summary: re(
                r"(?i)\b(?:0\s+(?:errors?|failed|failures?|tests?\s+failed)|(?:errors?|failed|failures?)\s*[:=]\s*0)\b|^\s*#\s*fail\s+0\b",
            ),
            zero_warn_summary: re(r"(?i)\b(?:0\s+warnings?|warnings?\s*[:=]\s*0)\b"),
            rust_header: re(r"^(error|warning)(?:\[([A-Za-z0-9_:-]+)\])?:\s*(.+)$"),
            rust_loc: re(r"^\s*-->\s+(.+):(\d+):(\d+)\s*$"),
            rust_noise: re(
                r"^\s*(?:Compiling|Downloading|Downloaded|Updating|Locking|Adding|Removing|Fresh|Checking|Documenting|Blocking waiting for file lock|For more information about this error|Some errors have detailed explanations:|For more information about an error)\b",
            ),
            rust_test_ok: re(r"^test\s+\S+\s+\.\.\.\s+ok\s*$"),
            rust_test_fail: re(r"^test\s+\S+\s+\.\.\.\s+FAILED\s*$"),
            rust_test_result: re(r"^test result:\s+(ok|FAILED)\.\s+(.+)$"),
            msvc_diag: re(
                r"^\s*(?:\d+>)?\s*([^\r\n(]+?)\((\d+)(?:,(\d+))?\)\s*:\s*(fatal error|error|warning)\s+([A-Za-z]+\d+)\s*:\s*(.+)$",
            ),
            msvc_link_err: re(
                r"^\s*(?:\d+>)?\s*([^\r\n:]+?)\s*:\s*(fatal error|error|warning)\s+(LNK\d+)\s*:\s*(.+)$",
            ),
            clang_diag: re(
                r"^\s*([^\r\n:]+?|[A-Za-z]:[^\r\n:]+?):(\d+)(?::(\d+))?:\s*(fatal error|error|warning):\s*(.+)$",
            ),
            ld_undef: re(
                r"(?i)(?:undefined reference to|ld(?:\.lld)?:\s*error:|unresolved external symbol|multiple definition of)",
            ),
            ninja_progress: re(r"^\[\d+/\d+\]\s+(?:Building|Linking|Compiling|Generating|Running|Copying|Creating|Automatic|Consolidate)\b"),
            cmake_noise: re(
                r"^(?:--\s+(?:Found|Looking for|Performing Test|Check for working|Detecting|Configuring done|Generating done|Build files have been written|The [A-Z]+ compiler identification)|MSBuild version|Copyright \(C\)|Microsoft \(R\)|   Creating library )",
            ),
            ctest_pass: re(r"^\s*\d+/\d+\s+Test\s+#\d+:.+\bPassed\b"),
            ctest_start: re(r"^\s*Start\s+\d+:"),
            ctest_fail: re(r"^\s*\d+/\d+\s+Test\s+#\d+:.+\*\*\*(?:Failed|Timeout|Exception|Not Run)"),
            tap_ok: re(r"^\s*ok\s+\d+\b"),
            tap_not_ok: re(r"^\s*not ok\s+\d+\b"),
            tap_subtest: re(r"^\s*#\s*Subtest:\s*(.+)$"),
            tap_summary: re(r"^\s*#\s*(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(.+)$"),
            spec_pass: re(r"^\s*✔\s+"),
            spec_fail: re(r"^\s*✖\s+"),
            spec_info: re(r"^\s*ℹ\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(.+)$"),
            git_progress: re(
                r"^(?:remote:\s*)?(?:Enumerating|Counting|Compressing|Writing|Receiving|Resolving|Unpacking|Updating files)\s+(?:objects|deltas|files)?[:\s]+\d+%",
            ),
            git_hint: re(r#"^\s*\(use "git [^"]+"[^)]*\)\s*$"#),
            ps_noise: re(r"^\s*(?:\+\s+(?:CategoryInfo|FullyQualifiedErrorId)\s*:|\+\s+~+\s*$)"),
            generic_error: re(
                r"(?i)\b(?:error|fatal|failed|exception|assertionerror|panic|panicked)\b|^\s*not ok\b",
            ),
            generic_warn: re(r"(?i)\bwarn(?:ing)?\b"),
        }
    })
}

/// Fast single-pass ANSI CSI/OSC escape stripper (no regex overhead).
pub fn strip_ansi(input: &str) -> String {
    if !input.as_bytes().contains(&0x1b) {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b {
            i += 1;
            if i >= bytes.len() {
                break;
            }
            match bytes[i] {
                b'[' => {
                    // CSI: ESC [ params intermediates final (0x40..=0x7E)
                    i += 1;
                    while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                        i += 1;
                    }
                    if i < bytes.len() {
                        i += 1;
                    }
                }
                b']' => {
                    // OSC: terminated by BEL (0x07) or ST (ESC \)
                    i += 1;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                _ => {
                    i += 1;
                }
            }
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

fn clip_str(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let mut end = 0;
    for (idx, (byte_idx, _)) in s.char_indices().enumerate() {
        if idx == max_chars {
            end = byte_idx;
            break;
        }
    }
    if end == 0 {
        s.to_string()
    } else {
        s[..end].to_string()
    }
}

fn normalize_path_key(raw: &str) -> String {
    let trimmed = raw.trim().trim_start_matches("./").trim_start_matches(".\\");
    let slash = trimmed.replace('\\', "/");
    if cfg!(windows) {
        slash.to_ascii_lowercase()
    } else {
        slash
    }
}

fn normalize_message(msg: &str) -> String {
    msg.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Collapses `\r` terminal progress overwrites per line, keeping only the final frame.
fn normalize_cr_lines(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for raw_line in text.split('\n') {
        let stripped = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let final_frame = if stripped.contains('\r') {
            stripped
                .rsplit('\r')
                .find(|seg| !seg.trim().is_empty())
                .unwrap_or("")
        } else {
            stripped
        };
        out.push(final_frame.trim_end().to_string());
    }
    out
}

fn extract_include_tu(rest: &str) -> String {
    // Strip trailing `:line(:col)?:` from the right so Windows drive letters (`C:\...`) stay intact.
    let mut s = rest.trim().trim_end_matches(':').trim_end_matches(',');
    // Strip up to two trailing numeric `:digits` segments (`:line` or `:line:col`)
    for _ in 0..2 {
        if let Some((prefix, suffix)) = s.rsplit_once(':') {
            if !suffix.is_empty() && suffix.chars().all(|c| c.is_ascii_digit()) {
                s = prefix;
                continue;
            }
        }
        break;
    }
    s.trim().to_string()
}

fn is_rust_diag_continuation(next: &str, b: &RegexBank) -> bool {
    if b.rust_loc.is_match(next) {
        return true;
    }
    if next.starts_with('|')
        || next == "..."
        || next.starts_with("= note:")
        || next.starts_with("= help:")
        || next.starts_with("note:")
        || next.starts_with("help:")
        || next.starts_with('^')
        || next.starts_with('-')
    {
        return true;
    }
    // Code gutter lines like `19 |     "abc"` or `142 |     compute_stride(width)`
    if let Some((left, _)) = next.split_once('|') {
        let lt = left.trim();
        if !lt.is_empty() && lt.chars().all(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    false
}

fn is_zero_error_line(line: &str) -> bool {
    bank().zero_error_summary.is_match(line)
}

fn is_zero_warn_line(line: &str) -> bool {
    bank().zero_warn_summary.is_match(line)
}

fn record_diag(
    map: &mut HashMap<String, GroupedDiag>,
    next_order: &mut usize,
    key: String,
    level: DiagLevel,
    primary_line: String,
    location: Option<String>,
    detail: Option<String>,
    tu_hint: Option<String>,
) {
    if let Some(existing) = map.get_mut(&key) {
        existing.count += 1;
        if let Some(tu) = tu_hint {
            existing.distinct_tus.insert(tu);
        }
    } else {
        let mut tus = HashSet::new();
        if let Some(tu) = tu_hint {
            tus.insert(tu);
        }
        let order = *next_order;
        *next_order += 1;
        map.insert(
            key,
            GroupedDiag {
                order,
                level,
                primary_line,
                location,
                detail,
                count: 1,
                distinct_tus: tus,
            },
        );
    }
}

fn format_grouped_diag(d: &GroupedDiag) -> String {
    let suffix = if d.count > 1 {
        if d.distinct_tus.len() > 1 {
            format!(" (x{} TUs)", d.count)
        } else {
            format!(" (x{} occurrences)", d.count)
        }
    } else {
        String::new()
    };
    match (&d.location, &d.detail) {
        (Some(loc), Some(det)) if !det.is_empty() => {
            format!("{loc}: {} | {det}{suffix}", d.primary_line)
        }
        (Some(loc), _) => format!("{loc}: {}{suffix}", d.primary_line),
        (None, Some(det)) if !det.is_empty() => format!("{} | {det}{suffix}", d.primary_line),
        (None, _) => format!("{}{suffix}", d.primary_line),
    }
}

pub fn distill_output(req: &SlimParams) -> SlimOutput {
    let b = bank();
    let max_chars = req
        .max_chars
        .unwrap_or(DEFAULT_MAX_CHARS)
        .clamp(MIN_MAX_CHARS, MAX_MAX_CHARS);
    let raw_bytes = req.text.len();
    let cleaned = strip_ansi(&req.text);
    let all_lines = normalize_cr_lines(&cleaned);
    let non_empty_raw: Vec<&str> = all_lines
        .iter()
        .map(|s| s.as_str())
        .filter(|s| !s.trim().is_empty())
        .collect();
    let raw_lines = non_empty_raw.len();

    let cmd_lower = req.command.as_deref().unwrap_or("").to_ascii_lowercase();
    let looks_tap = cmd_lower.contains("node --test")
        || cmd_lower.contains("run-tests")
        || non_empty_raw.iter().any(|l| {
            l.starts_with("TAP version")
                || b.tap_ok.is_match(l)
                || b.tap_not_ok.is_match(l)
                || b.spec_pass.is_match(l)
                || b.spec_fail.is_match(l)
        });

    let mut diag_map: HashMap<String, GroupedDiag> = HashMap::new();
    let mut next_diag_order: usize = 0;

    let mut kept_lines: Vec<String> = Vec::new();
    let mut seen_plain_errors: HashSet<String> = HashSet::new();
    let mut seen_plain_warnings: HashSet<String> = HashSet::new();
    let mut plain_errors: Vec<String> = Vec::new();
    let mut plain_warnings: Vec<String> = Vec::new();

    let mut rust_tests_passed: usize = 0;
    let mut rust_tests_failed: Vec<String> = Vec::new();
    let mut ctest_passed: usize = 0;
    let mut ctest_failed: Vec<String> = Vec::new();
    let mut ninja_collapsed: usize = 0;
    let mut cargo_collapsed: usize = 0;
    let mut tap_passed: usize = 0;
    let mut tap_failed: usize = 0;
    let mut tap_summaries: Vec<String> = Vec::new();

    let mut current_tu: Option<String> = None;
    let mut in_tap_yaml_skip = false;
    let mut in_tap_fail_block = false;
    let mut tap_fail_lines_left: usize = 0;
    let mut in_rust_failures_section = false;
    let mut skip_include_chain = false;

    let n = all_lines.len();
    let mut i = 0;
    while i < n {
        let line = &all_lines[i];
        let trimmed = line.trim();

        if trimmed.is_empty() {
            in_tap_yaml_skip = false;
            skip_include_chain = false;
            i += 1;
            continue;
        }

        // 1. Track active translation unit (Ninja / MSBuild / GCC "In file included from")
        if b.ninja_progress.is_match(trimmed) {
            ninja_collapsed += 1;
            if let Some(last_tok) = trimmed.split_whitespace().last() {
                current_tu = Some(last_tok.to_string());
            }
            i += 1;
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("In file included from ") {
            let tu = extract_include_tu(rest);
            if !tu.is_empty() {
                current_tu = Some(tu);
            }
            if skip_include_chain {
                i += 1;
                continue;
            }
            skip_include_chain = true;
            i += 1;
            continue;
        }
        if trimmed.starts_with("from ") && trimmed.ends_with(',') && skip_include_chain {
            i += 1;
            continue;
        }
        skip_include_chain = false;

        // Track MSBuild bare source filename lines like "  foo.cpp"
        if line.starts_with("  ")
            && !trimmed.contains(' ')
            && (trimmed.ends_with(".cpp")
                || trimmed.ends_with(".c")
                || trimmed.ends_with(".cc")
                || trimmed.ends_with(".cxx"))
        {
            current_tu = Some(trimmed.to_string());
            ninja_collapsed += 1;
            i += 1;
            continue;
        }

        // 2. Skip boilerplate noise
        if b.rust_noise.is_match(trimmed) {
            cargo_collapsed += 1;
            i += 1;
            continue;
        }
        if b.cmake_noise.is_match(trimmed) || b.git_progress.is_match(trimmed) || b.git_hint.is_match(trimmed) || b.ps_noise.is_match(trimmed) {
            i += 1;
            continue;
        }
        if trimmed.starts_with("note: run with `RUST_BACKTRACE") {
            i += 1;
            continue;
        }

        // 3. CTest lines
        if b.ctest_start.is_match(trimmed) {
            i += 1;
            continue;
        }
        if b.ctest_pass.is_match(trimmed) {
            ctest_passed += 1;
            i += 1;
            continue;
        }
        if b.ctest_fail.is_match(trimmed) {
            let clipped = clip_str(trimmed, LINE_CLIP_CHARS);
            ctest_failed.push(clipped.clone());
            if seen_plain_errors.insert(clipped.clone()) && plain_errors.len() < MAX_ERRORS_RETURNED {
                plain_errors.push(clipped.clone());
            }
            kept_lines.push(clipped);
            i += 1;
            continue;
        }

        // 4. Rust test lines
        if b.rust_test_ok.is_match(trimmed) {
            rust_tests_passed += 1;
            i += 1;
            continue;
        }
        if b.rust_test_fail.is_match(trimmed) {
            let clipped = clip_str(trimmed, LINE_CLIP_CHARS);
            rust_tests_failed.push(clipped.clone());
            if seen_plain_errors.insert(clipped.clone()) && plain_errors.len() < MAX_ERRORS_RETURNED {
                plain_errors.push(clipped.clone());
            }
            kept_lines.push(clipped);
            i += 1;
            continue;
        }
        if trimmed == "failures:" {
            in_rust_failures_section = true;
            kept_lines.push(trimmed.to_string());
            i += 1;
            continue;
        }
        if b.rust_test_result.is_match(trimmed) {
            in_rust_failures_section = false;
            kept_lines.push(clip_str(trimmed, LINE_CLIP_CHARS));
            if trimmed.starts_with("test result: FAILED") && !is_zero_error_line(trimmed) {
                let c = clip_str(trimmed, LINE_CLIP_CHARS);
                if seen_plain_errors.insert(c.clone()) && plain_errors.len() < MAX_ERRORS_RETURNED {
                    plain_errors.push(c);
                }
            }
            i += 1;
            continue;
        }

        // 5. TAP / node --test
        if looks_tap {
            if trimmed == "TAP version 13" || trimmed == "TAP version 14" {
                i += 1;
                continue;
            }
            if b.spec_pass.is_match(trimmed) {
                tap_passed += 1;
                in_tap_yaml_skip = false;
                in_tap_fail_block = false;
                i += 1;
                continue;
            }
            if b.spec_fail.is_match(trimmed) {
                tap_failed += 1;
                in_tap_yaml_skip = false;
                in_tap_fail_block = true;
                tap_fail_lines_left = 18;
                let clipped = clip_str(trimmed, LINE_CLIP_CHARS);
                if seen_plain_errors.insert(clipped.clone()) && plain_errors.len() < MAX_ERRORS_RETURNED {
                    plain_errors.push(clipped.clone());
                }
                kept_lines.push(clipped);
                i += 1;
                continue;
            }
            if b.spec_info.is_match(trimmed) {
                in_tap_yaml_skip = false;
                in_tap_fail_block = false;
                if trimmed.contains("fail ") || trimmed.contains("tests ") || trimmed.contains("pass ") {
                    tap_summaries.push(trimmed.to_string());
                }
                i += 1;
                continue;
            }
            if b.tap_not_ok.is_match(trimmed) {
                tap_failed += 1;
                in_tap_yaml_skip = false;
                in_tap_fail_block = true;
                tap_fail_lines_left = 18;
                let clipped = clip_str(trimmed, LINE_CLIP_CHARS);
                if seen_plain_errors.insert(clipped.clone()) && plain_errors.len() < MAX_ERRORS_RETURNED {
                    plain_errors.push(clipped.clone());
                }
                kept_lines.push(clipped);
                i += 1;
                continue;
            }
            if b.tap_ok.is_match(trimmed) {
                tap_passed += 1;
                in_tap_yaml_skip = true;
                in_tap_fail_block = false;
                i += 1;
                continue;
            }
            if b.tap_subtest.is_match(trimmed) {
                // Only keep subtest header if a failure follows; skip noise for passing subtests
                in_tap_yaml_skip = false;
                i += 1;
                continue;
            }
            if b.tap_summary.is_match(trimmed) {
                in_tap_yaml_skip = false;
                in_tap_fail_block = false;
                tap_summaries.push(trimmed.to_string());
                i += 1;
                continue;
            }
            if in_tap_yaml_skip {
                if trimmed == "..." {
                    in_tap_yaml_skip = false;
                }
                if trimmed == "---"
                    || trimmed == "..."
                    || trimmed.starts_with("duration_ms:")
                    || trimmed.starts_with("type:")
                    || trimmed.starts_with("location:")
                {
                    i += 1;
                    continue;
                }
            }
            if in_tap_fail_block {
                if trimmed == "..." {
                    in_tap_fail_block = false;
                    i += 1;
                    continue;
                }
                if trimmed == "---" || trimmed.starts_with("duration_ms:") {
                    i += 1;
                    continue;
                }
                if tap_fail_lines_left > 0 {
                    tap_fail_lines_left -= 1;
                    kept_lines.push(clip_str(line, LINE_CLIP_CHARS));
                }
                i += 1;
                continue;
            }
        }

        // 6. Rust compiler diagnostics (`error[E0308]: ...` + `--> file:line:col` + help/note)
        if let Some(caps) = b.rust_header.captures(trimmed) {
            let level_str = &caps[1];
            let code = caps.get(2).map(|m| m.as_str()).unwrap_or("");
            let msg = caps[3].trim();

            // Skip aggregate cargo warning summary lines like "warning: `foo` (bin) generated 3 warnings"
            if level_str == "warning" && msg.contains("generated ") && msg.contains("warning") {
                i += 1;
                continue;
            }

            let level = if level_str == "error" {
                DiagLevel::Error
            } else {
                DiagLevel::Warning
            };

            let mut loc_key = String::new();
            let mut loc_display: Option<String> = None;
            let mut hint: Option<String> = None;
            let mut j = i + 1;
            let mut scanned = 0usize;
            while j < n && scanned < 14 {
                let next = all_lines[j].trim();
                if next.is_empty() {
                    j += 1;
                    break;
                }
                if b.rust_header.is_match(next)
                    || b.rust_noise.is_match(next)
                    || b.msvc_diag.is_match(next)
                    || b.msvc_link_err.is_match(next)
                    || b.clang_diag.is_match(next)
                    || b.ld_undef.is_match(next)
                    || b.ctest_fail.is_match(next)
                    || b.tap_not_ok.is_match(next)
                    || !is_rust_diag_continuation(next, b)
                {
                    break;
                }
                if loc_display.is_none() {
                    if let Some(lcaps) = b.rust_loc.captures(next) {
                        let f = normalize_path_key(&lcaps[1]);
                        let ln = &lcaps[2];
                        let col = &lcaps[3];
                        loc_key = format!("{f}:{ln}");
                        loc_display = Some(format!("{}:{ln}:{col}", lcaps[1].trim()));
                    }
                } else if hint.is_none()
                    && (next.starts_with("= help:")
                        || next.starts_with("= note:")
                        || next.starts_with("help:")
                        || next.contains("expected ") && next.contains("found "))
                {
                    hint = Some(clip_str(next.trim_start_matches("= ").trim(), 140));
                }
                j += 1;
                scanned += 1;
            }

            let primary = if code.is_empty() {
                format!("{level_str}: {msg}")
            } else {
                format!("{level_str}[{code}]: {msg}")
            };
            let key = format!(
                "rs|{}|{}|{}|{}",
                level_str,
                code,
                normalize_message(msg),
                loc_key
            );
            record_diag(
                &mut diag_map,
                &mut next_diag_order,
                key,
                level,
                primary,
                loc_display,
                hint,
                None,
            );
            i = j;
            continue;
        }

        // 7. MSVC C/C++ diagnostics: `path(line,col): error CXXXX: msg`
        if let Some(caps) = b.msvc_diag.captures(trimmed) {
            let file_raw = caps[1].trim();
            let ln = &caps[2];
            let col = caps.get(3).map(|m| m.as_str());
            let sev = &caps[4];
            let code = &caps[5];
            let msg = caps[6].trim();
            let level = if sev.eq_ignore_ascii_case("warning") {
                DiagLevel::Warning
            } else {
                DiagLevel::Error
            };
            let loc_display = match col {
                Some(c) => format!("{file_raw}:{ln}:{c}"),
                None => format!("{file_raw}:{ln}"),
            };
            let key = format!(
                "msvc|{}|{}|{}|{}",
                normalize_path_key(file_raw),
                ln,
                code.to_ascii_uppercase(),
                normalize_message(msg)
            );
            let tu = current_tu.clone().or_else(|| Some(format!("tu#{i}")));
            record_diag(
                &mut diag_map,
                &mut next_diag_order,
                key,
                level,
                format!("{sev} {code}: {msg}"),
                Some(loc_display),
                None,
                tu,
            );
            // Skip immediate MSVC instantiation note spam
            let mut j = i + 1;
            while j < n {
                let nt = all_lines[j].trim();
                if nt.contains(": note: see reference to") || nt.contains(": note: while compiling") {
                    j += 1;
                } else {
                    break;
                }
            }
            i = j;
            continue;
        }

        // 8. MSVC Linker diagnostics: `foo.obj : error LNK2019: ...`
        if let Some(caps) = b.msvc_link_err.captures(trimmed) {
            let obj = caps[1].trim();
            let sev = &caps[2];
            let code = &caps[3];
            let msg = caps[4].trim();
            let level = if sev.eq_ignore_ascii_case("warning") {
                DiagLevel::Warning
            } else {
                DiagLevel::Error
            };
            let key = format!("lnk|{}|{}", code, normalize_message(msg));
            record_diag(
                &mut diag_map,
                &mut next_diag_order,
                key,
                level,
                format!("{sev} {code}: {msg}"),
                Some(obj.to_string()),
                None,
                Some(obj.to_string()),
            );
            i += 1;
            continue;
        }

        // 9. Clang / GCC diagnostics: `path:line:col: error: msg`
        if let Some(caps) = b.clang_diag.captures(trimmed) {
            let file_raw = caps[1].trim();
            let ln = &caps[2];
            let col = caps.get(3).map(|m| m.as_str());
            let sev = &caps[4];
            let msg = caps[5].trim();
            let level = if sev.eq_ignore_ascii_case("warning") {
                DiagLevel::Warning
            } else {
                DiagLevel::Error
            };
            let loc_display = match col {
                Some(c) => format!("{file_raw}:{ln}:{c}"),
                None => format!("{file_raw}:{ln}"),
            };
            let key = format!(
                "cc|{}|{}|{}|{}",
                normalize_path_key(file_raw),
                ln,
                sev.to_ascii_lowercase(),
                normalize_message(msg)
            );
            let tu = current_tu.clone().or_else(|| Some(format!("tu#{i}")));
            record_diag(
                &mut diag_map,
                &mut next_diag_order,
                key,
                level,
                format!("{sev}: {msg}"),
                Some(loc_display),
                None,
                tu,
            );
            // Skip immediate caret / code snippet / template note lines following Clang/GCC error
            let mut j = i + 1;
            let mut skipped = 0usize;
            while j < n && skipped < 4 {
                let nt = all_lines[j].trim();
                if nt.is_empty()
                    || nt.starts_with('^')
                    || nt.starts_with('~')
                    || (nt.contains('|') && (nt.starts_with(|c: char| c.is_ascii_digit()) || nt.starts_with('|')))
                    || nt.contains(": note: in instantiation of")
                {
                    j += 1;
                    skipped += 1;
                } else {
                    break;
                }
            }
            i = j;
            continue;
        }

        // 10. Linker undefined reference lines
        if b.ld_undef.is_match(trimmed) && !is_zero_error_line(trimmed) {
            let key = format!("ld|{}", normalize_message(trimmed));
            record_diag(
                &mut diag_map,
                &mut next_diag_order,
                key,
                DiagLevel::Error,
                clip_str(trimmed, LINE_CLIP_CHARS),
                None,
                None,
                current_tu.clone(),
            );
            i += 1;
            continue;
        }

        // 11. Generic error / warning detection (respecting zero-error / zero-warning summary guards)
        let clipped = clip_str(trimmed, LINE_CLIP_CHARS);
        if b.generic_error.is_match(trimmed) && !is_zero_error_line(trimmed) {
            if seen_plain_errors.insert(clipped.clone()) && plain_errors.len() < MAX_ERRORS_RETURNED {
                plain_errors.push(clipped.clone());
            }
            kept_lines.push(clipped);
        } else if b.generic_warn.is_match(trimmed) && !is_zero_warn_line(trimmed) {
            let wclip = clip_str(trimmed, 220);
            if seen_plain_warnings.insert(wclip.clone()) && plain_warnings.len() < MAX_WARNINGS_RETURNED {
                plain_warnings.push(wclip.clone());
            }
            kept_lines.push(wclip);
        } else if in_rust_failures_section
            || trimmed.starts_with("thread '")
            || trimmed.starts_with("left:")
            || trimmed.starts_with("right:")
            || trimmed.starts_with("The following tests FAILED:")
            || trimmed.contains("% tests passed")
            || trimmed.starts_with("Finished ")
            || trimmed.starts_with("Build ")
            || trimmed.starts_with("On branch ")
            || trimmed.starts_with("CONFLICT ")
            || !looks_tap
        {
            kept_lines.push(clipped);
        }

        i += 1;
    }

    // Collect grouped diagnostics in original order
    let mut grouped: Vec<GroupedDiag> = diag_map.into_values().collect();
    grouped.sort_by_key(|d| d.order);

    let mut errors: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut seen_err_final: HashSet<String> = HashSet::new();
    let mut seen_warn_final: HashSet<String> = HashSet::new();

    for d in &grouped {
        let formatted = clip_str(&format_grouped_diag(d), LINE_CLIP_CHARS);
        match d.level {
            DiagLevel::Error => {
                if seen_err_final.insert(formatted.clone()) && errors.len() < MAX_ERRORS_RETURNED {
                    errors.push(formatted);
                }
            }
            DiagLevel::Warning => {
                if seen_warn_final.insert(formatted.clone()) && warnings.len() < MAX_WARNINGS_RETURNED {
                    warnings.push(formatted);
                }
            }
        }
    }
    for e in plain_errors {
        if seen_err_final.insert(e.clone()) && errors.len() < MAX_ERRORS_RETURNED {
            errors.push(e);
        }
    }
    for w in plain_warnings {
        if seen_warn_final.insert(w.clone()) && warnings.len() < MAX_WARNINGS_RETURNED {
            warnings.push(w);
        }
    }

    // Assemble structured slim_text prioritizing high-signal sections
    let mut sections: Vec<String> = Vec::new();

    // Compact collapsed-noise header if significant boilerplate was stripped
    let mut meta_parts: Vec<String> = Vec::new();
    if cargo_collapsed > 0 {
        meta_parts.push(format!("cargo noise collapsed: {cargo_collapsed} lines"));
    }
    if ninja_collapsed > 0 {
        meta_parts.push(format!("build progress collapsed: {ninja_collapsed} lines"));
    }
    if rust_tests_passed > 0 || !rust_tests_failed.is_empty() {
        meta_parts.push(format!(
            "rust tests: {rust_tests_passed} passed, {} failed",
            rust_tests_failed.len()
        ));
    }
    if ctest_passed > 0 || !ctest_failed.is_empty() {
        meta_parts.push(format!(
            "ctest: {ctest_passed} passed, {} failed",
            ctest_failed.len()
        ));
    }
    if tap_passed > 0 || tap_failed > 0 {
        meta_parts.push(format!("TAP: {tap_passed} passed, {tap_failed} failed"));
    }
    if let Some(code) = req.exit_code {
        meta_parts.push(format!("exit={code}"));
    }
    if !meta_parts.is_empty() {
        sections.push(format!("[agy-slim] {}", meta_parts.join(" | ")));
    }

    if !errors.is_empty() {
        sections.push(format!(
            "=== Errors ({}) ===\n{}",
            errors.len(),
            errors.join("\n")
        ));
    }
    if !warnings.is_empty() {
        sections.push(format!(
            "=== Warnings ({}) ===\n{}",
            warnings.len(),
            warnings.join("\n")
        ));
    }
    if !tap_summaries.is_empty() {
        // Keep compact TAP suite summary lines (deduplicated)
        let mut dedup_tap = Vec::new();
        for s in tap_summaries {
            if !s.contains("duration_ms") || dedup_tap.len() < 8 {
                dedup_tap.push(s);
            }
        }
        sections.push(dedup_tap.join(" | "));
    }

    // Add remaining meaningful lines not already listed verbatim in errors/warnings
    let mut extra_lines: Vec<String> = Vec::new();
    for l in &kept_lines {
        if !seen_err_final.contains(l) && !seen_warn_final.contains(l) {
            extra_lines.push(l.clone());
        }
    }
    if !extra_lines.is_empty() {
        // Cap noisy passthrough lines if huge
        if extra_lines.len() > 80 {
            let omitted = extra_lines.len() - 60;
            let mut compact = Vec::with_capacity(61);
            compact.extend_from_slice(&extra_lines[..25]);
            compact.push(format!("... [{omitted} lines omitted by agy-slim] ..."));
            compact.extend_from_slice(&extra_lines[extra_lines.len() - 35..]);
            sections.push(compact.join("\n"));
        } else {
            sections.push(extra_lines.join("\n"));
        }
    }

    let mut slim_text = sections.join("\n");
    if slim_text.len() > max_chars {
        let notice = "\n... [slim_text capped at maxChars]";
        let budget = max_chars.saturating_sub(notice.len());
        let mut cut = budget.min(slim_text.len());
        while cut > 0 && !slim_text.is_char_boundary(cut) {
            cut -= 1;
        }
        slim_text.truncate(cut);
        slim_text.push_str(notice);
    }

    let slim_lines = slim_text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .count();
    let slim_bytes = slim_text.len();
    let saved_bytes = raw_bytes.saturating_sub(slim_bytes);
    let compression_ratio = if raw_bytes == 0 || slim_bytes == 0 {
        1.0
    } else {
        ((raw_bytes as f64 / slim_bytes as f64) * 100.0).round() / 100.0
    };

    // Build tail from non-empty raw lines if slim_text had errors stripped or from slim lines
    let tail: Vec<String> = if !non_empty_raw.is_empty() {
        let source_tail: Vec<String> = if slim_lines > 0 && slim_lines < raw_lines {
            slim_text
                .lines()
                .filter(|l| !l.trim().is_empty())
                .map(|l| clip_str(l, LINE_CLIP_CHARS))
                .collect()
        } else {
            non_empty_raw
                .iter()
                .map(|l| clip_str(l, LINE_CLIP_CHARS))
                .collect()
        };
        let start = source_tail.len().saturating_sub(TAIL_LIMIT);
        source_tail[start..].to_vec()
    } else {
        Vec::new()
    };

    SlimOutput {
        slim_text,
        errors,
        warnings,
        tail,
        raw_lines,
        slim_lines,
        raw_bytes,
        slim_bytes,
        saved_bytes,
        compression_ratio,
    }
}

pub fn run_slim_output(params: Value) -> EngineResult<Value> {
    let req: SlimParams = serde_json::from_value(params)?;
    let out = distill_output(&req);
    Ok(serde_json::to_value(out)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedupes_40_cpp_tu_header_errors_into_single_entry() {
        let mut raw = String::new();
        for i in 1..=40 {
            raw.push_str(&format!("[{i}/40] Building CXX object obj/unit_{i}.cpp.obj\n"));
            raw.push_str(&format!("In file included from src/unit_{i}.cpp:4:\n"));
            raw.push_str("include/vec.hpp(42,10): error C2065: 'missing_sym': undeclared identifier\n");
            raw.push_str("include/vec.hpp(42,10): note: see reference to function template instantiation 'foo<int>'\n");
        }
        raw.push_str("foo.obj : error LNK2019: unresolved external symbol \"void __cdecl bar(void)\"\n");

        let out = distill_output(&SlimParams {
            text: raw,
            command: Some("cmake --build build-dev".into()),
            exit_code: Some(1),
            max_chars: None,
        });

        assert_eq!(out.errors.len(), 2, "expected 1 grouped header error + 1 linker error, got {:?}", out.errors);
        assert!(out.errors[0].contains("(x40 TUs)"), "got: {}", out.errors[0]);
        assert!(out.errors[1].contains("LNK2019"));
        assert!(out.compression_ratio >= 8.0, "expected high compression, got {}x", out.compression_ratio);
    }

    #[test]
    fn distills_cargo_noise_and_rust_tests() {
        let mut raw = String::new();
        for i in 0..50 {
            raw.push_str(&format!("   Compiling crate_{i} v0.1.0\n"));
        }
        raw.push_str("    Blocking waiting for file lock on build directory\n");
        for _ in 0..5 {
            raw.push_str("\x1b[1;31merror[E0308]\x1b[0m: mismatched types\n");
            raw.push_str("  --> src/lib.rs:19:5\n");
            raw.push_str("   |\n19 |     \"abc\"\n   |     ^^^^^ expected `usize`, found `&str`\n");
            raw.push_str("For more information about this error, try `rustc --explain E0308`.\n\n");
        }
        for i in 0..60 {
            raw.push_str(&format!("test suite::case_{i} ... ok\n"));
        }
        raw.push_str("test suite::broken_case ... FAILED\n");
        raw.push_str("test result: FAILED. 60 passed; 1 failed; 0 ignored\n");

        let out = distill_output(&SlimParams {
            text: raw,
            command: Some("cargo test".into()),
            exit_code: Some(101),
            max_chars: None,
        });

        assert!(out.errors.iter().any(|e| e.contains("E0308") && e.contains("src/lib.rs:19:5") && e.contains("(x5 occurrences)")), "errors={:?}", out.errors);
        assert!(out.errors.iter().any(|e| e.contains("broken_case ... FAILED")));
        assert!(out.slim_text.contains("rust tests: 60 passed, 1 failed"));
        assert!(!out.slim_text.contains("Compiling crate_10"));
        assert!(out.compression_ratio >= 5.0);
    }

    #[test]
    fn distills_tap_100_tests_preserving_failures_and_zero_error_clean_summary() {
        let mut raw = String::from("TAP version 13\n");
        for i in 1..=100 {
            raw.push_str(&format!("# Subtest: case {i}\nok {i} - case {i}\n  ---\n  duration_ms: 1.23\n  type: 'test'\n  ...\n"));
        }
        raw.push_str("not ok 101 - failing edge case\n  ---\n  duration_ms: 2.0\n  error: 'expected 1 to equal 2'\n  operator: 'strictEqual'\n  ...\n");
        raw.push_str("# tests 101\n# pass 100\n# fail 1\n");

        let out = distill_output(&SlimParams {
            text: raw,
            command: Some("node --test".into()),
            exit_code: Some(1),
            max_chars: None,
        });
        assert_eq!(out.errors.len(), 1);
        assert!(out.errors[0].contains("not ok 101"));
        assert!(out.slim_text.contains("TAP: 100 passed, 1 failed"));
        assert!(out.slim_text.contains("expected 1 to equal 2"));
        assert!(out.compression_ratio >= 10.0, "got {}x", out.compression_ratio);

        let clean = "test result: ok. 42 passed; 0 failed; 0 ignored; 0 errors; 0 warnings\n100% tests passed, 0 tests failed out of 18\nBuild succeeded: errors: 0, failed: 0\n";
        let out_clean = distill_output(&SlimParams {
            text: clean.into(),
            command: None,
            exit_code: Some(0),
            max_chars: None,
        });
        assert!(out_clean.errors.is_empty(), "errors={:?}", out_clean.errors);
        assert!(out_clean.warnings.is_empty(), "warnings={:?}", out_clean.warnings);

        // Node spec reporter passing lines whose names contain "error"/"failed"/"warn" must NOT trigger false errors
        let spec_clean = "✔ 1. handles error and failed retries cleanly (5.1ms)\n✔ 2. emits warn notice on cap (2.3ms)\nℹ tests 2\nℹ pass 2\nℹ fail 0\n";
        let out_spec = distill_output(&SlimParams {
            text: spec_clean.into(),
            command: Some("node scripts/run-tests.mjs".into()),
            exit_code: Some(0),
            max_chars: None,
        });
        assert!(out_spec.errors.is_empty(), "spec errors={:?}", out_spec.errors);
        assert!(out_spec.warnings.is_empty(), "spec warnings={:?}", out_spec.warnings);
        assert!(out_spec.slim_text.contains("TAP: 2 passed, 0 failed"));

        // Non-zero spec failure summary must be preserved
        let spec_fail = "✖ 1. broken test (2.0ms)\nℹ tests 2\nℹ pass 1\nℹ fail 1\n";
        let out_spec_fail = distill_output(&SlimParams {
            text: spec_fail.into(),
            command: Some("node --test".into()),
            exit_code: Some(1),
            max_chars: None,
        });
        assert_eq!(out_spec_fail.errors.len(), 1);
        assert!(out_spec_fail.slim_text.contains("ℹ fail 1"));

        // Bare non-Rust `warning:` line must NOT swallow subsequent C++ / linker / TAP errors
        let mixed = "warning: deprecated flag\nsrc/foo.cpp:10:5: error: real cpp error\nfoo.obj : error LNK2019: unresolved external symbol bar\n";
        let out_mixed = distill_output(&SlimParams {
            text: mixed.into(),
            command: Some("cmake --build".into()),
            exit_code: Some(1),
            max_chars: None,
        });
        assert_eq!(out_mixed.warnings.len(), 1, "warnings={:?}", out_mixed.warnings);
        assert_eq!(out_mixed.errors.len(), 2, "errors={:?}", out_mixed.errors);
        assert!(out_mixed.errors[0].contains("src/foo.cpp:10:5"));
        assert!(out_mixed.errors[1].contains("LNK2019"));

        // Windows drive paths in `In file included from C:\...` keep distinct TU names
        let win_tus = "In file included from C:\\proj\\a.cpp:4:\ninclude/h.hpp(10,2): error C2065: missing\nIn file included from C:\\proj\\b.cpp:8:\ninclude/h.hpp(10,2): error C2065: missing\n";
        let out_win = distill_output(&SlimParams {
            text: win_tus.into(),
            command: Some("cmake --build".into()),
            exit_code: Some(1),
            max_chars: None,
        });
        assert_eq!(out_win.errors.len(), 1);
        assert!(out_win.errors[0].contains("(x2 TUs)"), "got: {}", out_win.errors[0]);
    }
}
