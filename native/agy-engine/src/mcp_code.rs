use rayon::prelude::*;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{self, BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use crate::code_intel::{
    FfiKind, HazardCounts, IndexedFile, Lang, RefKind, RepoCodeIndex, SymKind, SymbolDef,
    is_test_path, mask_comments_and_strings, parse_source_file,
};
use crate::protocol::{ENGINE_VERSION, EngineError, EngineResult, EngineState};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const DEFAULT_INLINE_BUDGET: usize = 12_000;
const MAX_MCP_FRAME_BYTES: usize = 16 * 1024 * 1024;

pub const ALL_CODE_TOOLS: &[&str] = &[
    "for",
    "find_symbol",
    "find_referencing_symbols",
    "fetch_body",
    "impact",
    "affected",
    "slice",
    "edit_check",
    "quality_delta",
    "doc_drift",
    "batch",
    "ffi_bridge",
    "recomp_symbol_map",
    "diff_callers",
    "context_pack",
];

pub fn mcp_version_banner() -> String {
    format!("agy-code {ENGINE_VERSION} (agy-engine native ripwire-compatible MCP)")
}

// ---------- Common Parameter & Git Helpers ----------

fn str_param<'a>(args: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for &k in keys {
        if let Some(s) = args.get(k).and_then(Value::as_str) {
            let t = s.trim();
            if !t.is_empty() {
                return Some(t);
            }
        }
    }
    None
}

fn usize_param(args: &Value, keys: &[&str], default: usize, max: usize) -> usize {
    for &k in keys {
        if let Some(v) = args.get(k).and_then(Value::as_u64) {
            return (v as usize).min(max);
        }
    }
    default
}

fn bool_param(args: &Value, keys: &[&str], default: bool) -> bool {
    for &k in keys {
        if let Some(v) = args.get(k).and_then(Value::as_bool) {
            return v;
        }
    }
    default
}

fn resolve_roots(args: &Value) -> EngineResult<Vec<PathBuf>> {
    if let Some(arr) = args.get("paths").and_then(Value::as_array) {
        let mut out = Vec::new();
        for v in arr {
            if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                out.push(PathBuf::from(s));
            }
        }
        if !out.is_empty() {
            return Ok(out);
        }
    }
    if let Some(p) = str_param(args, &["path", "cwd", "repo", "root"]) {
        return Ok(vec![PathBuf::from(p)]);
    }
    Ok(vec![std::env::current_dir()?])
}

fn resolve_primary_root(args: &Value) -> EngineResult<PathBuf> {
    Ok(resolve_roots(args)?.into_iter().next().unwrap())
}

fn validate_git_ref(raw: &str) -> EngineResult<&str> {
    let t = raw.trim();
    if t.is_empty()
        || t.starts_with('-')
        || t.contains("..")
        || t.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(EngineError::InvalidInput(format!("Invalid git ref: {raw}")));
    }
    Ok(t)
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
        .map_err(|e| EngineError::Other(format!("Failed to execute git: {e}")))?;
    Ok((
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
    ))
}

fn dirty_git_files(root: &Path) -> Vec<String> {
    let mut files = Vec::new();
    let mut seen = HashSet::new();
    if let Ok((0, out)) = run_git(root, &["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall", "-z"]) {
        let mut entries = out.split('\0').peekable();
        while let Some(entry) = entries.next() {
            if entry.len() < 4 {
                continue;
            }
            let code_pair = &entry[..2];
            let norm = entry[3..].replace('\\', "/");
            // Renames/copies emit an extra NUL-terminated source path; consume it.
            if code_pair.starts_with('R') || code_pair.starts_with('C') {
                let _ = entries.next();
            }
            if !norm.is_empty() && seen.insert(norm.clone()) {
                files.push(norm);
            }
        }
    }
    files
}

fn read_file_lines(root: &Path, rel_slash: &str) -> Option<Vec<String>> {
    if rel_slash.is_empty() || rel_slash.contains('\0') {
        return None;
    }
    let canon_root = fs::canonicalize(root).ok()?;
    let canon_target = fs::canonicalize(root.join(rel_slash)).ok()?;
    if !canon_target.starts_with(&canon_root) {
        return None;
    }
    let text = fs::read_to_string(canon_target).ok()?;
    Some(text.lines().map(String::from).collect())
}

fn floor_char_boundary(s: &str, max_bytes: usize) -> usize {
    let mut end = max_bytes.min(s.len());
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    end
}

fn write_spill_json(tool: &str, value: &Value) -> Option<String> {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()?;
    let dir = PathBuf::from(home)
        .join(".gemini")
        .join("cache")
        .join("agy-toolkit")
        .join("spills");
    fs::create_dir_all(&dir).ok()?;
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let pid = std::process::id();
    let path = dir.join(format!("agy-code-{tool}-{ts}-{pid}.json"));
    let text = serde_json::to_string_pretty(value).ok()?;
    fs::write(&path, text).ok()?;
    Some(path.to_string_lossy().into_owned())
}

fn apply_budget_spill(tool: &str, value: Value, budget_bytes: usize) -> Value {
    let Ok(serialized) = serde_json::to_string(&value) else {
        return value;
    };
    if serialized.len() <= budget_bytes {
        return value;
    }
    let spill = write_spill_json(tool, &value);
    if let Value::Object(mut map) = value {
        let array_keys = [
            "symbols",
            "references",
            "files",
            "directCallers",
            "transitiveCallers",
            "ffiCallers",
            "impactedCallers",
            "impactedFiles",
            "modifiedSymbols",
            "recommendedTests",
            "affectedTests",
            "referencedSignatures",
            "varDefUse",
            "issues",
            "complexityDeltas",
            "publicSymbolsAdded",
            "publicSymbolsRemoved",
            "staleRefs",
            "undocumented",
            "entries",
            "mismatches",
            "verified",
            "results",
            "changedSymbols",
        ];
        if let Some(Value::String(body)) = map.get_mut("body") {
            let max_body = budget_bytes.saturating_sub(1024).max(256);
            if body.len() > max_body {
                let cut = floor_char_boundary(body, max_body);
                body.truncate(cut);
                body.push_str("\n... [truncated; full output in spillPath]");
            }
        }
        for key in array_keys {
            if let Some(Value::Array(arr)) = map.get_mut(key) {
                if arr.len() > 25 {
                    arr.truncate(25);
                }
            }
        }
        map.insert("truncated".into(), json!(true));
        if let Some(sp) = spill {
            map.insert("spillPath".into(), json!(sp));
        }

        // Iteratively shrink arrays & body until serialized size fits inside `budget_bytes`
        let mut arr_cap = 25usize;
        for _ in 0..5 {
            let cur_len = serde_json::to_string(&map).map(|s| s.len()).unwrap_or(0);
            if cur_len <= budget_bytes {
                break;
            }
            arr_cap = (arr_cap / 2).max(1);
            for key in array_keys {
                if let Some(Value::Array(arr)) = map.get_mut(key) {
                    if arr.len() > arr_cap {
                        arr.truncate(arr_cap);
                    }
                }
            }
            if let Some(Value::String(body)) = map.get_mut("body") {
                if body.len() > 512 {
                    let next_len = (body.len() / 2).max(256);
                    let cut = floor_char_boundary(body, next_len);
                    body.truncate(cut);
                    body.push_str("\n... [truncated]");
                }
            }
        }
        Value::Object(map)
    } else {
        let cut = floor_char_boundary(&serialized, budget_bytes.saturating_sub(256));
        json!({
            "truncated": true,
            "spillPath": spill,
            "preview": &serialized[..cut]
        })
    }
}

/// Resolves `@FILE:LINE` line-seed or `file:name` or plain `symbol` to matching `(file_idx, sym_idx)`.
fn resolve_symbol_matches(
    idx: &RepoCodeIndex,
    raw_sym: &str,
    file_filter: Option<&str>,
    exact: bool,
) -> Vec<(usize, usize)> {
    let sym = raw_sym.trim();
    if sym.is_empty() {
        return Vec::new();
    }

    // Handle `@FILE:LINE` (ripwire line-seed)
    if let Some(seed) = sym.strip_prefix('@') {
        if let Some((fpart, lpart)) = seed.rsplit_once(':') {
            if let Ok(line_no) = lpart.parse::<u32>() {
                let norm = fpart.replace('\\', "/");
                for (fi, f) in idx.files.iter().enumerate() {
                    if f.rel_slash == norm || f.rel_slash.ends_with(&format!("/{norm}")) {
                        if let Some(si) = f.find_enclosing_sym_idx(line_no) {
                            return vec![(fi, si)];
                        }
                    }
                }
            }
        }
        return Vec::new();
    }

    // Handle `file:line:name` handle format
    let parts: Vec<&str> = sym.split(':').collect();
    if parts.len() == 3 {
        if let Ok(line_no) = parts[1].parse::<u32>() {
            if let Some(fi) = idx.lookup_file_idx(parts[0]) {
                let f = &idx.files[fi];
                for (si, s) in f.symbols.iter().enumerate() {
                    if s.start_line == line_no && s.name == parts[2] {
                        return vec![(fi, si)];
                    }
                }
                if let Some(si) = f.find_enclosing_sym_idx(line_no) {
                    return vec![(fi, si)];
                }
            }
        }
    }

    let filter_norm = file_filter.map(|f| f.replace('\\', "/").to_ascii_lowercase());
    let matches_file = |fi: usize| -> bool {
        if let Some(ref ff) = filter_norm {
            idx.files[fi].rel_slash.to_ascii_lowercase().contains(ff)
        } else {
            true
        }
    };

    let mut out = Vec::new();
    let mut seen = HashSet::new();

    if let Some(exact_list) = idx.sym_by_name.get(sym) {
        for &(fi, si) in exact_list {
            if matches_file(fi) && seen.insert((fi, si)) {
                out.push((fi, si));
            }
        }
    }
    if exact {
        return out;
    }

    let low = sym.to_ascii_lowercase();
    if let Some(ci_list) = idx.sym_by_lower.get(&low) {
        for &(fi, si) in ci_list {
            if matches_file(fi) && seen.insert((fi, si)) {
                out.push((fi, si));
            }
        }
    }
    if out.is_empty() {
        // Substring fallback on symbol names
        for (fi, f) in idx.files.iter().enumerate() {
            if !matches_file(fi) {
                continue;
            }
            for (si, s) in f.symbols.iter().enumerate() {
                if s.name.to_ascii_lowercase().contains(&low)
                    || s.qualified.to_ascii_lowercase().contains(&low)
                {
                    if seen.insert((fi, si)) {
                        out.push((fi, si));
                    }
                }
            }
        }
    }
    out
}

fn direct_callees_of(idx: &RepoCodeIndex, fi: usize, si: usize) -> Vec<String> {
    let file = &idx.files[fi];
    let sym = &file.symbols[si];
    let mut callees = Vec::new();
    let mut seen = HashSet::new();
    for (ident, sites) in &file.refs {
        if ident == &sym.name {
            continue;
        }
        if sites
            .iter()
            .any(|st| st.enclosing_sym == si as u32 && st.kind == RefKind::Call)
        {
            if idx.sym_by_name.contains_key(ident) && seen.insert(ident.clone()) {
                callees.push(ident.clone());
            }
        }
    }
    callees.sort();
    callees.truncate(20);
    callees
}

fn direct_callers_of(
    idx: &RepoCodeIndex,
    sym_name: &str,
    def_file_idx: Option<usize>,
    def_line: Option<u32>,
) -> Vec<(usize, Option<usize>, u32, RefKind)> {
    let mut out = Vec::new();
    let Some(hits) = idx.ident_to_files.get(sym_name) else {
        return out;
    };
    for &(fi, ri) in hits {
        let f = &idx.files[fi];
        let (_, ref sites) = f.refs[ri];
        for st in sites {
            // Skip the definition line itself
            if def_file_idx == Some(fi) && def_line == Some(st.line) {
                continue;
            }
            let enc = if st.enclosing_sym == u32::MAX {
                None
            } else {
                Some(st.enclosing_sym as usize)
            };
            // Skip self-recursive declaration header line
            if let Some(esi) = enc {
                if f.symbols[esi].name == sym_name && f.symbols[esi].start_line == st.line {
                    continue;
                }
            }
            out.push((fi, enc, st.line, st.kind));
        }
    }
    out
}

fn sym_summary_json(idx: &RepoCodeIndex, fi: usize, si: usize) -> Value {
    let f = &idx.files[fi];
    let s = &f.symbols[si];
    json!({
        "name": s.name,
        "qualified": s.qualified,
        "kind": s.kind.as_str(),
        "lang": f.lang.as_str(),
        "file": f.rel_slash,
        "startLine": s.start_line,
        "endLine": s.end_line,
        "lines": s.line_count(),
        "exported": s.exported,
        "isTest": s.is_test,
        "branches": s.branch_count,
        "handle": s.handle(&f.rel_slash),
        "signature": s.signature,
        "doc": s.doc,
    })
}

// ---------- Tool 1: `for` ----------

fn tool_for(idx: &RepoCodeIndex, args: &Value) -> EngineResult<Value> {
    let task = str_param(args, &["task", "query", "symbol"]).ok_or_else(|| {
        EngineError::InvalidInput("`for` requires `task` (or `query`)".into())
    })?;
    let limit = usize_param(args, &["limit", "maxResults"], 12, 50);
    let offset = usize_param(args, &["offset"], 0, 500);
    let budget = args
        .get("budget_tokens")
        .and_then(Value::as_u64)
        .map(|t| (t as usize * 4).clamp(2000, 48_000))
        .unwrap_or(DEFAULT_INLINE_BUDGET);

    let tokens: Vec<String> = task
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
        .map(|t| t.to_ascii_lowercase())
        .filter(|t| t.len() >= 2 && !matches!(t.as_str(), "the" | "and" | "for" | "with" | "from" | "into" | "that" | "this"))
        .collect();

    let mut file_scores: Vec<(usize, u32)> = Vec::new();
    let mut sym_scores: Vec<(usize, usize, u32)> = Vec::new();
    let mut test_files: Vec<(String, u32)> = Vec::new();

    for (fi, f) in idx.files.iter().enumerate() {
        let rel_low = f.rel_slash.to_ascii_lowercase();
        let mut fscore = 0u32;
        for tok in &tokens {
            if rel_low.contains(tok.as_str()) {
                fscore += 12;
            }
        }
        for (si, s) in f.symbols.iter().enumerate() {
            let name_low = s.name.to_ascii_lowercase();
            let qual_low = s.qualified.to_ascii_lowercase();
            let doc_low = s.doc.to_ascii_lowercase();
            let mut sscore = 0u32;
            for tok in &tokens {
                if name_low == *tok {
                    sscore += 30;
                } else if name_low.contains(tok.as_str()) || qual_low.contains(tok.as_str()) {
                    sscore += 14;
                } else if doc_low.contains(tok.as_str()) {
                    sscore += 5;
                }
            }
            if sscore > 0 {
                if s.exported {
                    sscore += 3;
                }
                fscore += sscore / 2;
                sym_scores.push((fi, si, sscore));
            }
        }
        // Also boost files referencing task tokens
        for (ident, sites) in &f.refs {
            let id_low = ident.to_ascii_lowercase();
            for tok in &tokens {
                if id_low == *tok {
                    fscore += (sites.len() as u32).min(6) * 2;
                }
            }
        }
        if fscore > 0 {
            if is_test_path(&f.rel_slash) {
                test_files.push((f.rel_slash.clone(), fscore));
            } else {
                file_scores.push((fi, fscore));
            }
        }
    }

    file_scores.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| idx.files[a.0].rel_slash.cmp(&idx.files[b.0].rel_slash)));
    sym_scores.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| idx.files[a.0].rel_slash.cmp(&idx.files[b.0].rel_slash)));
    test_files.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let top_files: Vec<Value> = file_scores
        .iter()
        .skip(offset)
        .take(limit)
        .map(|&(fi, score)| {
            let f = &idx.files[fi];
            json!({
                "file": f.rel_slash,
                "lang": f.lang.as_str(),
                "score": score,
                "symbols": f.symbols.len(),
                "lines": f.line_count,
            })
        })
        .collect();

    let mut neighbors = Vec::new();
    let mut seen_nb = HashSet::new();
    let top_syms: Vec<Value> = sym_scores
        .iter()
        .skip(offset)
        .take(limit)
        .map(|&(fi, si, score)| {
            let f = &idx.files[fi];
            let s = &f.symbols[si];
            let callers = direct_callers_of(idx, &s.name, Some(fi), Some(s.start_line));
            for (cfi, enc, _, _) in callers.iter().take(4) {
                if let Some(esi) = enc {
                    let nb = format!("{}::{}", idx.files[*cfi].rel_slash, idx.files[*cfi].symbols[*esi].name);
                    if seen_nb.insert(nb.clone()) {
                        neighbors.push(nb);
                    }
                }
            }
            json!({
                "name": s.name,
                "qualified": s.qualified,
                "kind": s.kind.as_str(),
                "file": f.rel_slash,
                "line": s.start_line,
                "score": score,
                "handle": s.handle(&f.rel_slash),
                "signature": s.signature,
                "callerCount": callers.len(),
            })
        })
        .collect();

    let matching_tests: Vec<String> = test_files.into_iter().take(10).map(|(p, _)| p).collect();

    Ok(apply_budget_spill(
        "for",
        json!({
            "task": task,
            "indexedFiles": idx.files.len(),
            "indexedSymbols": idx.total_symbols(),
            "indexCache": {
                "diskLoaded": idx.disk_cache_loaded,
                "reparsed": idx.last_reparse_count,
                "reused": idx.last_reuse_count,
            },
            "files": top_files,
            "symbols": top_syms,
            "callNeighbors": neighbors.into_iter().take(16).collect::<Vec<_>>(),
            "testFiles": matching_tests,
        }),
        budget,
    ))
}

// ---------- Tool 2: `find_symbol` ----------

fn tool_find_symbol(idx: &RepoCodeIndex, args: &Value) -> EngineResult<Value> {
    let symbol = str_param(args, &["symbol", "name", "query"]).ok_or_else(|| {
        EngineError::InvalidInput("`find_symbol` requires `symbol` (or `name`/`query`)".into())
    })?;
    let kind_filter = str_param(args, &["kind"]).map(|s| s.to_ascii_lowercase());
    let lang_filter = str_param(args, &["lang"]).and_then(Lang::from_filter);
    let file_filter = str_param(args, &["file"]);
    let exact = bool_param(args, &["exact"], false);
    let limit = usize_param(args, &["limit", "maxResults"], 20, 100);
    let offset = usize_param(args, &["offset"], 0, 1000);

    let mut matches = resolve_symbol_matches(idx, symbol, file_filter, exact);
    matches.retain(|&(fi, si)| {
        let f = &idx.files[fi];
        let s = &f.symbols[si];
        if let Some(lf) = lang_filter {
            if f.lang != lf {
                return false;
            }
        }
        if let Some(ref kf) = kind_filter {
            if s.kind.as_str() != kf {
                return false;
            }
        }
        true
    });

    let total = matches.len();
    let rows: Vec<Value> = matches
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|(fi, si)| {
            let f = &idx.files[fi];
            let s = &f.symbols[si];
            let calls = direct_callees_of(idx, fi, si);
            let callers_raw = direct_callers_of(idx, &s.name, Some(fi), Some(s.start_line));
            let called_by: Vec<Value> = callers_raw
                .iter()
                .take(12)
                .map(|&(cfi, enc, line, rk)| {
                    let cf = &idx.files[cfi];
                    let enc_name = enc.map(|e| cf.symbols[e].qualified.as_str()).unwrap_or("<file>");
                    json!({
                        "file": cf.rel_slash,
                        "line": line,
                        "enclosing": enc_name,
                        "kind": rk.as_str(),
                    })
                })
                .collect();
            let mut obj = sym_summary_json(idx, fi, si);
            if let Some(m) = obj.as_object_mut() {
                m.insert("calls".into(), json!(calls));
                m.insert("calledBy".into(), json!(called_by));
                m.insert("callerTotal".into(), json!(callers_raw.len()));
            }
            obj
        })
        .collect();

    Ok(apply_budget_spill(
        "find_symbol",
        json!({
            "symbol": symbol,
            "total": total,
            "returned": rows.len(),
            "symbols": rows,
        }),
        DEFAULT_INLINE_BUDGET,
    ))
}

// ---------- Tool 3: `find_referencing_symbols` ----------

fn tool_find_referencing_symbols(idx: &RepoCodeIndex, args: &Value) -> EngineResult<Value> {
    let raw_sym = str_param(args, &["symbol", "name", "query"]).ok_or_else(|| {
        EngineError::InvalidInput("`find_referencing_symbols` requires `symbol`".into())
    })?;
    let limit = usize_param(args, &["limit", "maxResults"], 40, 200);
    let offset = usize_param(args, &["offset"], 0, 2000);
    let kind_filter = str_param(args, &["kind"]).map(|s| s.to_ascii_lowercase());

    // Resolve `@FILE:LINE` if provided
    let (target_name, def_loc): (String, Option<(usize, u32)>) = if raw_sym.starts_with('@') {
        let resolved = resolve_symbol_matches(idx, raw_sym, None, true);
        if let Some(&(fi, si)) = resolved.first() {
            (
                idx.files[fi].symbols[si].name.clone(),
                Some((fi, idx.files[fi].symbols[si].start_line)),
            )
        } else {
            return Err(EngineError::InvalidInput(format!(
                "Could not resolve line-seed: {raw_sym}"
            )));
        }
    } else {
        let short = raw_sym
            .rsplit("::")
            .next()
            .unwrap_or(raw_sym)
            .rsplit('.')
            .next()
            .unwrap_or(raw_sym);
        let defs = resolve_symbol_matches(idx, short, None, true);
        let loc = if defs.len() == 1 {
            let (fi, si) = defs[0];
            Some((fi, idx.files[fi].symbols[si].start_line))
        } else {
            None
        };
        (short.to_string(), loc)
    };

    let mut sites = direct_callers_of(
        idx,
        &target_name,
        def_loc.map(|x| x.0),
        def_loc.map(|x| x.1),
    );
    if let Some(ref kf) = kind_filter {
        sites.retain(|(_, _, _, rk)| rk.as_str() == kf);
    }

    let mut by_kind: BTreeMap<&str, usize> = BTreeMap::new();
    for (_, _, _, rk) in &sites {
        *by_kind.entry(rk.as_str()).or_insert(0) += 1;
    }

    let total = sites.len();
    let rows: Vec<Value> = sites
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|(fi, enc, line, rk)| {
            let f = &idx.files[fi];
            if let Some(esi) = enc {
                let s = &f.symbols[esi];
                json!({
                    "file": f.rel_slash,
                    "lang": f.lang.as_str(),
                    "line": line,
                    "refKind": rk.as_str(),
                    "enclosing": s.qualified,
                    "enclosingKind": s.kind.as_str(),
                    "handle": s.handle(&f.rel_slash),
                })
            } else {
                json!({
                    "file": f.rel_slash,
                    "lang": f.lang.as_str(),
                    "line": line,
                    "refKind": rk.as_str(),
                    "enclosing": "<file>",
                    "enclosingKind": "file",
                })
            }
        })
        .collect();

    Ok(apply_budget_spill(
        "find_referencing_symbols",
        json!({
            "symbol": target_name,
            "total": total,
            "returned": rows.len(),
            "byKind": by_kind,
            "references": rows,
        }),
        DEFAULT_INLINE_BUDGET,
    ))
}

// ---------- Tool 4: `fetch_body` ----------

fn tool_fetch_body(idx: &RepoCodeIndex, args: &Value) -> EngineResult<Value> {
    let handle = str_param(args, &["handle", "symbol", "name"]);
    let file_arg = str_param(args, &["file"]);
    let start_arg = args
        .get("start_line")
        .or_else(|| args.get("startLine"))
        .or_else(|| args.get("line"))
        .and_then(Value::as_u64)
        .map(|n| n as u32);
    let end_arg = args
        .get("end_line")
        .or_else(|| args.get("endLine"))
        .and_then(Value::as_u64)
        .map(|n| n as u32);

    let (rel_slash, start_line, end_line, sym_meta): (String, u32, u32, Option<(usize, usize)>) =
        if let Some(h) = handle {
            let matches = resolve_symbol_matches(idx, h, file_arg, false);
            if let Some(&(fi, si)) = matches.first() {
                let f = &idx.files[fi];
                let s = &f.symbols[si];
                (
                    f.rel_slash.clone(),
                    start_arg.unwrap_or(s.start_line),
                    end_arg.unwrap_or(s.end_line),
                    Some((fi, si)),
                )
            } else if let Some(fa) = file_arg {
                let norm = idx
                    .lookup_file_idx(fa)
                    .map(|fi| idx.files[fi].rel_slash.clone())
                    .unwrap_or_else(|| fa.replace('\\', "/"));
                let sl = start_arg.unwrap_or(1);
                let el = end_arg.unwrap_or(sl + 40);
                (norm, sl, el, None)
            } else {
                return Err(EngineError::InvalidInput(format!(
                    "Symbol/handle not found: {h}"
                )));
            }
        } else if let Some(fa) = file_arg {
            let fi_opt = idx.lookup_file_idx(fa);
            let norm = fi_opt
                .map(|fi| idx.files[fi].rel_slash.clone())
                .unwrap_or_else(|| fa.replace('\\', "/"));
            if let Some(sl) = start_arg {
                // If line points inside a symbol and no end_line specified, return that symbol
                if end_arg.is_none() {
                    if let Some(fi) = fi_opt {
                        if let Some(si) = idx.files[fi].find_enclosing_sym_idx(sl) {
                            let s = &idx.files[fi].symbols[si];
                            return build_fetch_body_response(
                                idx,
                                &norm,
                                s.start_line,
                                s.end_line,
                                Some((fi, si)),
                            );
                        }
                    }
                }
                (norm, sl, end_arg.unwrap_or(sl + 40), None)
            } else {
                (norm, 1, end_arg.unwrap_or(80), None)
            }
        } else {
            return Err(EngineError::InvalidInput(
                "`fetch_body` requires `handle`, `symbol`, or `file`".into(),
            ));
        };

    build_fetch_body_response(idx, &rel_slash, start_line, end_line, sym_meta)
}

fn build_fetch_body_response(
    idx: &RepoCodeIndex,
    rel_slash: &str,
    start_line: u32,
    end_line: u32,
    sym_meta: Option<(usize, usize)>,
) -> EngineResult<Value> {
    let lines = read_file_lines(&idx.root, rel_slash).ok_or_else(|| {
        EngineError::InvalidInput(format!("Cannot read file: {rel_slash}"))
    })?;
    let total_lines = lines.len() as u32;
    let s1 = start_line.max(1).min(total_lines.max(1));
    let e1 = end_line.max(s1).min(total_lines.max(1));

    // Include up to 5 leading doc/attribute lines immediately above the symbol
    let mut doc_start = s1;
    if sym_meta.is_some() {
        let mut cursor = s1.saturating_sub(1);
        let mut pulled = 0;
        while cursor >= 1 && pulled < 5 {
            let t = lines[(cursor - 1) as usize].trim();
            if t.starts_with("///")
                || t.starts_with("/**")
                || t.starts_with('*')
                || t.starts_with("#[")
                || t.starts_with('@')
            {
                doc_start = cursor;
                cursor -= 1;
                pulled += 1;
            } else {
                break;
            }
        }
    }

    let body = if lines.is_empty() {
        String::new()
    } else {
        lines[(doc_start - 1) as usize..e1 as usize]
            .iter()
            .enumerate()
            .map(|(i, l)| format!("{:>4}| {}", doc_start as usize + i, l))
            .collect::<Vec<_>>()
            .join("\n")
    };

    let (sym_name, handle, signature, doc) = if let Some((fi, si)) = sym_meta {
        let s = &idx.files[fi].symbols[si];
        (
            Some(s.qualified.clone()),
            Some(s.handle(rel_slash)),
            Some(s.signature.clone()),
            Some(s.doc.clone()),
        )
    } else {
        (None, None, None, None)
    };

    Ok(apply_budget_spill(
        "fetch_body",
        json!({
            "file": rel_slash,
            "symbol": sym_name,
            "handle": handle,
            "signature": signature,
            "doc": doc,
            "startLine": doc_start,
            "endLine": e1,
            "body": body,
        }),
        DEFAULT_INLINE_BUDGET,
    ))
}

// ---------- Tool 5: `impact` ----------

fn tool_impact(idx: &RepoCodeIndex, args: &Value) -> EngineResult<Value> {
    let max_depth = usize_param(args, &["depth"], 2, 5).max(1);
    let limit = usize_param(args, &["limit", "maxResults"], 50, 200);

    let mut seed_names: Vec<(String, Option<(usize, u32)>)> = Vec::new();
    let label: String;

    if let Some(sym) = str_param(args, &["symbol", "name", "query"]) {
        label = sym.to_string();
        let resolved = resolve_symbol_matches(idx, sym, str_param(args, &["file"]), false);
        if resolved.is_empty() {
            seed_names.push((sym.to_string(), None));
        } else {
            for (fi, si) in resolved.into_iter().take(4) {
                let s = &idx.files[fi].symbols[si];
                seed_names.push((s.name.clone(), Some((fi, s.start_line))));
            }
        }
    } else if let Some(file_arg) = str_param(args, &["file"]) {
        if let Some(fi) = idx.lookup_file_idx(file_arg) {
            label = idx.files[fi].rel_slash.clone();
            for s in &idx.files[fi].symbols {
                if s.exported {
                    seed_names.push((s.name.clone(), Some((fi, s.start_line))));
                }
            }
        } else {
            label = file_arg.replace('\\', "/");
        }
    } else {
        return Err(EngineError::InvalidInput(
            "`impact` requires `symbol` or `file`".into(),
        ));
    }

    let mut visited_syms: HashSet<String> = HashSet::new();
    let mut queue: VecDeque<(String, Option<(usize, u32)>, usize)> = VecDeque::new();
    for (name, loc) in seed_names {
        if visited_syms.insert(name.clone()) {
            queue.push_back((name, loc, 0));
        }
    }

    let mut direct_callers = Vec::new();
    let mut transitive_callers = Vec::new();
    let mut ffi_callers = Vec::new();
    let mut direct_total = 0usize;
    let mut transitive_total = 0usize;
    let mut ffi_total = 0usize;
    let mut affected_tests: HashSet<String> = HashSet::new();
    let mut seen_nodes: HashSet<(String, String, u32)> = HashSet::new();
    let mut seen_ffi: HashSet<(String, u32, String)> = HashSet::new();

    while let Some((cur_sym, cur_loc, depth)) = queue.pop_front() {
        if depth >= max_depth {
            continue;
        }
        let next_depth = depth + 1;
        let callers = direct_callers_of(
            idx,
            &cur_sym,
            cur_loc.map(|x| x.0),
            cur_loc.map(|x| x.1),
        );
        for (cfi, enc, line, rk) in callers {
            let cf = &idx.files[cfi];
            if is_test_path(&cf.rel_slash) || rk == RefKind::Test {
                affected_tests.insert(cf.rel_slash.clone());
            }
            let enc_name = enc
                .map(|e| cf.symbols[e].name.clone())
                .unwrap_or_else(|| "<file>".into());
            let enc_qual = enc
                .map(|e| cf.symbols[e].qualified.clone())
                .unwrap_or_else(|| "<file>".into());

            if !seen_nodes.insert((cf.rel_slash.clone(), enc_qual.clone(), line)) {
                continue;
            }
            let entry = json!({
                "depth": next_depth,
                "via": cur_sym,
                "file": cf.rel_slash,
                "lang": cf.lang.as_str(),
                "line": line,
                "enclosing": enc_qual,
                "refKind": rk.as_str(),
            });
            if next_depth == 1 {
                direct_total += 1;
                if direct_callers.len() < limit {
                    direct_callers.push(entry);
                }
            } else {
                transitive_total += 1;
                if transitive_callers.len() < limit {
                    transitive_callers.push(entry);
                }
            }

            if let Some(esi) = enc {
                if next_depth < max_depth && visited_syms.insert(enc_name.clone()) {
                    let s = &cf.symbols[esi];
                    queue.push_back((enc_name, Some((cfi, s.start_line)), next_depth));
                }
            }
        }

        // Cross-language FFI/IPC callers via O(1) `idx.ffi_by_name` lookup
        if let Some(ffi_locs) = idx.ffi_by_name.get(&cur_sym) {
            for &(ffi_fi, ffi_idx) in ffi_locs {
                let f = &idx.files[ffi_fi];
                let fi_item = &f.ffi_items[ffi_idx];
                if matches!(
                    fi_item.kind,
                    FfiKind::JsEngineCall
                        | FfiKind::CppExternDecl
                        | FfiKind::RustExternImport
                        | FfiKind::PyCtypesRef
                ) && seen_ffi.insert((
                    f.rel_slash.clone(),
                    fi_item.line,
                    fi_item.kind.as_str().to_string(),
                )) {
                    ffi_total += 1;
                    if ffi_callers.len() < limit {
                        ffi_callers.push(json!({
                            "file": f.rel_slash,
                            "lang": f.lang.as_str(),
                            "line": fi_item.line,
                            "bridgeKind": fi_item.kind.as_str(),
                            "target": fi_item.name,
                        }));
                    }
                }
            }
        }
    }

    let mut tests_sorted: Vec<String> = affected_tests.into_iter().collect();
    tests_sorted.sort();

    Ok(apply_budget_spill(
        "impact",
        json!({
            "target": label,
            "depth": max_depth,
            "directCount": direct_total,
            "transitiveCount": transitive_total,
            "ffiCount": ffi_total,
            "directCallers": direct_callers,
            "transitiveCallers": transitive_callers,
            "ffiCallers": ffi_callers,
            "affectedTests": tests_sorted,
        }),
        DEFAULT_INLINE_BUDGET,
    ))
}

// ---------- Tool 6: `affected` ----------

fn tool_affected(idx: &RepoCodeIndex, args: &Value) -> EngineResult<Value> {
    let mut files: Vec<String> = Vec::new();
    if let Some(arr) = args.get("files").and_then(Value::as_array) {
        for v in arr {
            if let Some(s) = v.as_str() {
                files.push(s.replace('\\', "/"));
            }
        }
    }
    if files.is_empty() {
        files = dirty_git_files(&idx.root);
    }

    let mut modified_syms = Vec::new();
    let mut impacted_callers = Vec::new();
    let mut impacted_files: HashSet<String> = HashSet::new();
    let mut rec_tests: HashSet<String> = HashSet::new();
    let input_set: HashSet<String> = files.iter().cloned().collect();

    for rel in &files {
        if is_test_path(rel) {
            rec_tests.insert(rel.clone());
        }
        let Some(fi) = idx.lookup_file_idx(rel) else {
            continue;
        };
        let f = &idx.files[fi];
        let canon_rel = &f.rel_slash;
        for s in &f.symbols {
            if s.is_test {
                continue;
            }
            modified_syms.push(json!({
                "file": canon_rel,
                "name": s.name,
                "qualified": s.qualified,
                "kind": s.kind.as_str(),
                "exported": s.exported,
                "handle": s.handle(canon_rel),
            }));
            if s.exported || f.symbols.len() <= 20 {
                let callers = direct_callers_of(idx, &s.name, Some(fi), Some(s.start_line));
                for (cfi, enc, line, rk) in callers {
                    let cf = &idx.files[cfi];
                    if is_test_path(&cf.rel_slash) || rk == RefKind::Test {
                        rec_tests.insert(cf.rel_slash.clone());
                    }
                    if !input_set.contains(&cf.rel_slash) {
                        impacted_files.insert(cf.rel_slash.clone());
                        if impacted_callers.len() < 80 {
                            impacted_callers.push(json!({
                                "symbol": s.name,
                                "callerFile": cf.rel_slash,
                                "line": line,
                                "enclosing": enc.map(|e| cf.symbols[e].qualified.as_str()).unwrap_or("<file>"),
                                "refKind": rk.as_str(),
                            }));
                        }
                    }
                }
            }
        }
    }

    let mut imp_files: Vec<String> = impacted_files.into_iter().collect();
    imp_files.sort();
    let mut tests: Vec<String> = rec_tests.into_iter().collect();
    tests.sort();

    Ok(apply_budget_spill(
        "affected",
        json!({
            "files": files,
            "modifiedSymbolsCount": modified_syms.len(),
            "modifiedSymbols": modified_syms,
            "impactedFiles": imp_files,
            "impactedCallers": impacted_callers,
            "recommendedTests": tests,
        }),
        DEFAULT_INLINE_BUDGET,
    ))
}

// ---------- Tool 7: `slice` ----------

fn tool_slice(idx: &RepoCodeIndex, args: &Value) -> EngineResult<Value> {
    let raw_sym = str_param(args, &["symbol", "name"]);
    let mut var_name = str_param(args, &["var"]).map(String::from);
    let file_arg = str_param(args, &["file"]);
    let line_arg = args
        .get("start_line")
        .or_else(|| args.get("line"))
        .and_then(Value::as_u64)
        .map(|v| v as u32);
    let end_arg = args
        .get("end_line")
        .or_else(|| args.get("endLine"))
        .and_then(Value::as_u64)
        .map(|v| v as u32);

    // Support `SYM:VAR` syntax
    let clean_sym = raw_sym.map(|s| {
        if !s.starts_with('@') && !s.contains("::") {
            if let Some((left, right)) = s.split_once(':') {
                if var_name.is_none() && right.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                    var_name = Some(right.to_string());
                    return left;
                }
            }
        }
        s
    });

    let (fi, si_opt, start_line, end_line): (usize, Option<usize>, u32, u32) =
        if let Some(sym) = clean_sym {
            let m = resolve_symbol_matches(idx, sym, file_arg, false);
            if let Some(&(fi, si)) = m.first() {
                let s = &idx.files[fi].symbols[si];
                (fi, Some(si), s.start_line, s.end_line)
            } else {
                return Err(EngineError::InvalidInput(format!("Symbol not found: {sym}")));
            }
        } else if let Some(fa) = file_arg {
            let fi = idx
                .lookup_file_idx(fa)
                .ok_or_else(|| EngineError::InvalidInput(format!("File not indexed: {fa}")))?;
            let sl = line_arg.unwrap_or(1);
            let si_opt = idx.files[fi].find_enclosing_sym_idx(sl);
            let el = end_arg.unwrap_or_else(|| {
                si_opt
                    .map(|si| idx.files[fi].symbols[si].end_line)
                    .unwrap_or(sl + 40)
            });
            (fi, si_opt, sl, el)
        } else {
            return Err(EngineError::InvalidInput(
                "`slice` requires `symbol` or `file`".into(),
            ));
        };

    let f = &idx.files[fi];
    let lines = read_file_lines(&idx.root, &f.rel_slash).ok_or_else(|| {
        EngineError::InvalidInput(format!("Cannot read file: {}", f.rel_slash))
    })?;
    let total_lines = lines.len() as u32;
    let (s1, e1, slice_lines): (u32, u32, &[String]) = if lines.is_empty() {
        (1, 0, &[])
    } else {
        let s1 = start_line.max(1).min(total_lines);
        let e1 = end_line.max(s1).min(total_lines);
        (s1, e1, &lines[(s1 - 1) as usize..e1 as usize])
    };

    let body = slice_lines
        .iter()
        .enumerate()
        .map(|(i, l)| format!("{:>4}| {}", s1 as usize + i, l))
        .collect::<Vec<_>>()
        .join("\n");

    // Collect 1-line signatures of local callees/types referenced inside the slice
    let mut callee_sigs = Vec::new();
    let mut seen_sigs = HashSet::new();
    let self_name = si_opt.map(|si| idx.files[fi].symbols[si].name.as_str()).unwrap_or("");
    for (ident, sites) in &f.refs {
        if ident == self_name {
            continue;
        }
        if sites.iter().any(|st| st.line >= s1 && st.line <= e1) {
            if let Some(defs) = idx.sym_by_name.get(ident) {
                for &(dfi, dsi) in defs.iter().take(2) {
                    let df = &idx.files[dfi];
                    let ds = &df.symbols[dsi];
                    let key = format!("{}:{}:{}", df.rel_slash, ds.start_line, ds.name);
                    if seen_sigs.insert(key) {
                        callee_sigs.push(json!({
                            "name": ds.qualified,
                            "kind": ds.kind.as_str(),
                            "file": df.rel_slash,
                            "line": ds.start_line,
                            "signature": ds.signature,
                        }));
                    }
                }
            }
        }
    }
    callee_sigs.truncate(30);

    // Optional intra-procedural variable def-use rows if `var` specified
    let mut var_rows = Vec::new();
    if let Some(ref v) = var_name {
        let masked_slice = mask_comments_and_strings(&slice_lines.join("\n"), f.lang);
        for (i, mline) in masked_slice.lines().enumerate() {
            if contains_ident(mline, v) {
                let role = if mline.contains(&format!("{v} ="))
                    || mline.contains(&format!("{v}="))
                    || mline.contains(&format!("let {v}"))
                    || mline.contains(&format!("let mut {v}"))
                    || mline.contains(&format!("const {v}"))
                {
                    "def"
                } else {
                    "use"
                };
                var_rows.push(json!({
                    "line": s1 as usize + i,
                    "role": role,
                    "text": slice_lines[i].trim(),
                }));
            }
        }
    }

    Ok(apply_budget_spill(
        "slice",
        json!({
            "file": f.rel_slash,
            "symbol": si_opt.map(|si| f.symbols[si].qualified.clone()),
            "startLine": s1,
            "endLine": e1,
            "var": var_name,
            "varDefUse": var_rows,
            "body": body,
            "referencedSignatures": callee_sigs,
        }),
        DEFAULT_INLINE_BUDGET,
    ))
}

fn contains_ident(line: &str, ident: &str) -> bool {
    let bytes = line.as_bytes();
    let ib = ident.as_bytes();
    if ib.is_empty() || ib.len() > bytes.len() {
        return false;
    }
    let mut i = 0usize;
    while i + ib.len() <= bytes.len() {
        if &bytes[i..i + ib.len()] == ib {
            let left_ok = i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
            let right_ok = i + ib.len() == bytes.len()
                || !(bytes[i + ib.len()].is_ascii_alphanumeric() || bytes[i + ib.len()] == b'_');
            if left_ok && right_ok {
                return true;
            }
        }
        i += 1;
    }
    false
}

// ---------- Tool 8: `edit_check` ----------

fn check_delimiters_balanced(masked: &str) -> Vec<String> {
    let mut stack: Vec<(u8, u32)> = Vec::new();
    let mut issues = Vec::new();
    for (idx, line) in masked.lines().enumerate() {
        let ln = (idx + 1) as u32;
        for b in line.bytes() {
            match b {
                b'{' | b'(' | b'[' => stack.push((b, ln)),
                b'}' | b')' | b']' => {
                    let expected = match b {
                        b'}' => b'{',
                        b')' => b'(',
                        _ => b'[',
                    };
                    if let Some(&(open, open_ln)) = stack.last() {
                        if open == expected {
                            stack.pop();
                        } else {
                            issues.push(format!(
                                "Mismatched '{}' at line {} (expected match for '{}' from line {})",
                                b as char, ln, open as char, open_ln
                            ));
                            if issues.len() >= 5 {
                                return issues;
                            }
                        }
                    } else {
                        issues.push(format!("Unmatched closing '{}' at line {}", b as char, ln));
                        if issues.len() >= 5 {
                            return issues;
                        }
                    }
                }
                _ => {}
            }
        }
    }
    for (open, ln) in stack.into_iter().take(3) {
        issues.push(format!("Unclosed '{}' opened at line {}", open as char, ln));
    }
    issues
}

fn tool_edit_check(idx: &RepoCodeIndex, args: &Value) -> EngineResult<Value> {
    let mut issues: Vec<Value> = Vec::new();

    // Support ripwire compatibility: proposed `symbol` + `new_body` pre-flight check
    if let (Some(sym), Some(new_body)) = (str_param(args, &["symbol"]), str_param(args, &["new_body"])) {
        let m = resolve_symbol_matches(idx, sym, str_param(args, &["file"]), false);
        let lang = m
            .first()
            .map(|&(fi, _)| idx.files[fi].lang)
            .unwrap_or(Lang::Rust);
        let masked = mask_comments_and_strings(new_body, lang);
        for msg in check_delimiters_balanced(&masked) {
            issues.push(json!({ "kind": "unbalanced_delimiter", "symbol": sym, "message": msg }));
        }
        return Ok(json!({
            "ok": issues.is_empty(),
            "checkedMode": "proposed_body",
            "symbol": sym,
            "issues": issues,
        }));
    }

    let mut files: Vec<String> = Vec::new();
    if let Some(arr) = args.get("files").and_then(Value::as_array) {
        for v in arr {
            if let Some(s) = v.as_str() {
                files.push(s.replace('\\', "/"));
            }
        }
    }
    if files.is_empty() {
        files = dirty_git_files(&idx.root);
    }
    if files.is_empty() {
        files = idx.files.iter().map(|f| f.rel_slash.clone()).collect();
    }

    let mut checked_files = 0usize;
    let mut checked_rel_set: HashSet<String> = HashSet::new();
    for rel in &files {
        let Some(fi) = idx.lookup_file_idx(rel) else {
            continue;
        };
        let f = &idx.files[fi];
        checked_rel_set.insert(f.rel_slash.clone());
        checked_files += 1;

        // 1. Delimiter balance check (comment/string-aware)
        let raw_opt = if f.lang != Lang::Recomp || f.lang == Lang::Rust {
            fs::read_to_string(idx.root.join(&f.rel_slash)).ok()
        } else {
            None
        };
        if f.lang != Lang::Recomp {
            if let Some(ref raw) = raw_opt {
                let masked = mask_comments_and_strings(raw, f.lang);
                for msg in check_delimiters_balanced(&masked) {
                    issues.push(json!({
                        "kind": "unbalanced_delimiter",
                        "file": f.rel_slash,
                        "message": msg,
                    }));
                }
            }
        }
        let raw_lines: Vec<&str> = raw_opt
            .as_deref()
            .map(|r| r.lines().collect())
            .unwrap_or_default();
        let line_has_cfg_attr = |ln1: u32| -> bool {
            let idx0 = (ln1 as usize).saturating_sub(1);
            let start = idx0.saturating_sub(4);
            raw_lines
                .get(start..=idx0.min(raw_lines.len().saturating_sub(1)))
                .is_some_and(|sl| {
                    sl.iter()
                        .any(|l| l.trim_start().starts_with("#[cfg(") || l.trim_start().starts_with("#[cfg_attr("))
                })
        };

        // 2. Duplicate conflicting definitions in same file
        let mut seen_defs: HashMap<(&str, SymKind), u32> = HashMap::new();
        for s in &f.symbols {
            if matches!(
                s.kind,
                SymKind::Function | SymKind::Class | SymKind::Struct | SymKind::Enum | SymKind::Trait
            ) && !s.is_test
            {
                let key = (s.qualified.as_str(), s.kind);
                if let Some(&prev_ln) = seen_defs.get(&key) {
                    // Allow C++ overloads/header-impl pairs and Rust #[cfg(...)] platform variants
                    let rust_cfg_pair = f.lang == Lang::Rust
                        && (line_has_cfg_attr(s.start_line) || line_has_cfg_attr(prev_ln));
                    if f.lang != Lang::Cpp && !rust_cfg_pair {
                        issues.push(json!({
                            "kind": "duplicate_definition",
                            "file": f.rel_slash,
                            "symbol": s.qualified,
                            "line": s.start_line,
                            "previousLine": prev_ln,
                        }));
                    }
                } else {
                    seen_defs.insert(key, s.start_line);
                }
            }
        }

        // 3. Broken local relative imports (`./...` or `../...`)
        if f.lang == Lang::JsTs {
            let parent = Path::new(&f.rel_slash).parent().unwrap_or(Path::new(""));
            let base_dir = idx.root.join(parent);
            for imp in &f.imports {
                if imp.target.starts_with("./") || imp.target.starts_with("../") {
                    let joined = base_dir.join(&imp.target);
                    let js = joined.to_string_lossy();
                    let exists = joined.exists()
                        || Path::new(&format!("{js}.mjs")).exists()
                        || Path::new(&format!("{js}.js")).exists()
                        || Path::new(&format!("{js}.cjs")).exists()
                        || Path::new(&format!("{js}.ts")).exists()
                        || Path::new(&format!("{js}.tsx")).exists()
                        || Path::new(&format!("{js}.mts")).exists()
                        || Path::new(&format!("{js}.jsx")).exists()
                        || joined.join("index.mjs").exists()
                        || joined.join("index.js").exists()
                        || joined.join("index.ts").exists()
                        || joined.join("index.tsx").exists();
                    if !exists {
                        issues.push(json!({
                            "kind": "broken_local_import",
                            "file": f.rel_slash,
                            "line": imp.line,
                            "target": imp.target,
                        }));
                    }
                }
            }
        }
    }

    // 4. FFI/IPC mismatch check on repo
    let bridge = compute_ffi_bridge(idx);
    if let Some(mismatches) = bridge.get("mismatches").and_then(Value::as_array) {
        for m in mismatches {
            if let Some(mf) = m.get("file").and_then(Value::as_str) {
                if checked_rel_set.contains(mf) {
                    issues.push(json!({
                        "kind": "ffi_ipc_mismatch",
                        "file": mf,
                        "detail": m,
                    }));
                }
            }
        }
    }

    Ok(apply_budget_spill(
        "edit_check",
        json!({
            "ok": issues.is_empty(),
            "checkedFiles": checked_files,
            "issueCount": issues.len(),
            "issues": issues,
        }),
        DEFAULT_INLINE_BUDGET,
    ))
}

// ---------- Tool 9: `quality_delta` ----------

fn tool_quality_delta(idx: &RepoCodeIndex, args: &Value) -> EngineResult<Value> {
    let base = str_param(args, &["base", "baseRef"]).unwrap_or("HEAD");
    let base = validate_git_ref(base)?;

    let mut changed_files = dirty_git_files(&idx.root);
    let mut seen_changed: HashSet<String> = changed_files.iter().cloned().collect();
    if let Ok((0, diff_names)) = run_git(
        &idx.root,
        &["-c", "core.quotepath=false", "diff", "--name-only", base, "--"],
    ) {
        for line in diff_names.lines() {
            let norm = line.trim().replace('\\', "/");
            if !norm.is_empty() && seen_changed.insert(norm.clone()) {
                changed_files.push(norm);
            }
        }
    }
    let mut new_hotspots = Vec::new();
    let mut branch_deltas = Vec::new();
    let mut pub_added = Vec::new();
    let mut pub_removed = Vec::new();
    let mut hz_before = HazardCounts::default();
    let mut hz_after = HazardCounts::default();
    let mut analyzed_files = 0usize;

    for rel in &changed_files {
        let Some(fi) = idx.lookup_file_idx(rel) else {
            continue;
        };
        let after = &idx.files[fi];
        analyzed_files += 1;
        hz_after.add_assign(after.file_hazards);

        let before_opt: Option<IndexedFile> =
            run_git(&idx.root, &["show", &format!("{base}:{rel}")])
                .ok()
                .and_then(|(code, text)| {
                    if code == 0 {
                        Some(parse_source_file(rel, after.lang, &text, 0, text.len() as u64))
                    } else {
                        None
                    }
                });

        let mut before_syms: HashMap<&str, &SymbolDef> = HashMap::new();
        if let Some(ref b) = before_opt {
            hz_before.add_assign(b.file_hazards);
            for s in &b.symbols {
                before_syms.insert(s.qualified.as_str(), s);
            }
        }

        let mut after_seen = HashSet::new();
        for s in &after.symbols {
            after_seen.insert(s.qualified.as_str());
            let prev = before_syms.get(s.qualified.as_str()).copied();
            let prev_lines = prev.map(|p| p.line_count()).unwrap_or(0);
            let prev_branches = prev.map(|p| p.branch_count).unwrap_or(0);
            let cur_lines = s.line_count();
            let line_delta = cur_lines as i64 - prev_lines as i64;
            let br_delta = s.branch_count as i64 - prev_branches as i64;

            if cur_lines > 120 && prev_lines <= 120 {
                new_hotspots.push(json!({
                    "file": rel,
                    "symbol": s.qualified,
                    "lines": cur_lines,
                    "branches": s.branch_count,
                    "startLine": s.start_line,
                }));
            }
            if br_delta.abs() >= 3 || line_delta.abs() >= 25 {
                branch_deltas.push(json!({
                    "file": rel,
                    "symbol": s.qualified,
                    "lineDelta": line_delta,
                    "branchDelta": br_delta,
                    "lines": cur_lines,
                    "branches": s.branch_count,
                }));
            }
            if prev.is_none() && s.exported && !s.is_test {
                pub_added.push(format!("{rel}::{}", s.qualified));
            }
        }

        if let Some(ref b) = before_opt {
            for s in &b.symbols {
                if s.exported && !s.is_test && !after_seen.contains(s.qualified.as_str()) {
                    pub_removed.push(format!("{rel}::{}", s.qualified));
                }
            }
        }
    }

    Ok(apply_budget_spill(
        "quality_delta",
        json!({
            "base": base,
            "changedFiles": changed_files.len(),
            "analyzedFiles": analyzed_files,
            "newHotspotsOver120Lines": new_hotspots,
            "complexityDeltas": branch_deltas,
            "hazardDelta": {
                "unsafe": hz_after.unsafe_cnt as i64 - hz_before.unsafe_cnt as i64,
                "unwrap": hz_after.unwrap_cnt as i64 - hz_before.unwrap_cnt as i64,
                "panic": hz_after.panic_cnt as i64 - hz_before.panic_cnt as i64,
                "console": hz_after.console_cnt as i64 - hz_before.console_cnt as i64,
                "totalDelta": hz_after.total() as i64 - hz_before.total() as i64,
            },
            "publicSymbolsAdded": pub_added,
            "publicSymbolsRemoved": pub_removed,
        }),
        DEFAULT_INLINE_BUDGET,
    ))
}

// ---------- Tool 10: `doc_drift` ----------

fn collect_mcp_config_tools(root: &Path) -> BTreeMap<String, Vec<String>> {
    let mut out = BTreeMap::new();
    for rel in ["mcp_config.json", "claude/mcp.json"] {
        let p = root.join(rel);
        if let Ok(raw) = fs::read_to_string(&p) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if let Some(servers) = val.get("mcpServers").and_then(Value::as_object) {
                    for (srv, cfg) in servers {
                        if let Some(args) = cfg.get("args").and_then(Value::as_array) {
                            for a in args {
                                if let Some(s) = a.as_str() {
                                    if let Some(csv) = s.strip_prefix("--mcp-tools=") {
                                        let list: Vec<String> = csv
                                            .split(',')
                                            .map(|x| x.trim().to_string())
                                            .filter(|x| !x.is_empty())
                                            .collect();
                                        out.insert(format!("{rel}::{srv}"), list);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    out
}

fn collect_markdown_docs(root: &Path) -> Vec<String> {
    let mut docs = Vec::new();
    let mut seen = HashSet::new();
    let mut push_file = |p: &Path| {
        if p.is_file() {
            if let Ok(rel) = p.strip_prefix(root) {
                let s = rel.to_string_lossy().replace('\\', "/");
                if seen.insert(s.clone()) {
                    docs.push(s);
                }
            }
        }
    };

    // Top-level *.md (README.md, CLAUDE.md, AGENTS.md, etc.)
    if let Ok(rd) = fs::read_dir(root) {
        for ent in rd.flatten() {
            let p = ent.path();
            if p.is_file() && p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("md")) {
                push_file(&p);
            }
        }
    }
    for sub in ["rules", "docs"] {
        let dir = root.join(sub);
        if dir.is_dir() {
            let mut stack = vec![(dir, 0usize)];
            while let Some((cur, depth)) = stack.pop() {
                if depth > 4 {
                    continue;
                }
                if let Ok(rd) = fs::read_dir(&cur) {
                    for ent in rd.flatten() {
                        let p = ent.path();
                        if p.is_dir() {
                            stack.push((p, depth + 1));
                        } else if p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("md")) {
                            push_file(&p);
                        }
                    }
                }
            }
        }
    }
    let skills_dir = root.join("skills");
    if let Ok(rd) = fs::read_dir(&skills_dir) {
        for ent in rd.flatten() {
            push_file(&ent.path().join("SKILL.md"));
        }
    }
    docs.sort();
    docs
}

fn tool_doc_drift(idx: &RepoCodeIndex, args: &Value) -> EngineResult<Value> {
    let filter = str_param(args, &["kind"]).map(|s| s.to_ascii_lowercase());

    // Collect all live exported MCP tools (from server.mjs TOOLS + mcp_config.json --mcp-tools)
    let mut live_tools: HashSet<String> = HashSet::new();
    for f in &idx.files {
        for fi in &f.ffi_items {
            if fi.kind == FfiKind::McpToolDecl {
                live_tools.insert(fi.name.clone());
            }
        }
    }
    let cfg_tools = collect_mcp_config_tools(&idx.root);
    for list in cfg_tools.values() {
        for t in list {
            live_tools.insert(t.clone());
        }
    }

    let mut top_dirs: HashSet<String> = HashSet::new();
    if let Ok(rd) = fs::read_dir(&idx.root) {
        for ent in rd.flatten() {
            if ent.path().is_dir() {
                let name = ent.file_name().to_string_lossy().into_owned();
                if !matches!(name.as_str(), ".git" | "target" | "node_modules") {
                    top_dirs.insert(name);
                }
            }
        }
    }

    let mut doc_paths = collect_markdown_docs(&idx.root);
    if let Some(ref f) = filter {
        doc_paths.retain(|p| p.to_ascii_lowercase().contains(f));
    }

    let mut combined_docs = String::new();
    let mut stale_refs = Vec::new();

    for drel in &doc_paths {
        let Ok(text) = fs::read_to_string(idx.root.join(drel)) else {
            continue;
        };
        combined_docs.push_str(&text);
        combined_docs.push('\n');

        // Check backticked relative file paths anchored to existing top-level directories in repo
        for (lidx, line) in text.lines().enumerate() {
            let mut rest = line;
            while let Some(b1) = rest.find('`') {
                let after = &rest[b1 + 1..];
                let Some(b2) = after.find('`') else { break };
                let tok = after[..b2].trim();
                rest = &after[b2 + 1..];
                if tok.is_empty()
                    || tok.contains(' ')
                    || tok.contains('*')
                    || tok.contains('<')
                    || tok.contains('$')
                    || tok.starts_with("http")
                {
                    continue;
                }
                if !tok.ends_with('/') {
                    if let Some((first_seg, _)) = tok.split_once('/') {
                        if top_dirs.contains(first_seg) {
                            let clean_path = tok.split('#').next().unwrap_or(tok).split(':').next().unwrap_or(tok);
                            if !idx.root.join(clean_path).exists() {
                                stale_refs.push(json!({
                                    "doc": drel,
                                    "line": lidx + 1,
                                    "ref": tok,
                                    "reason": "missing_path",
                                }));
                            }
                        }
                    }
                }
            }
        }
    }

    let mut undocumented: Vec<String> = live_tools
        .iter()
        .filter(|t| !combined_docs.contains(t.as_str()))
        .cloned()
        .collect();
    undocumented.sort();

    // Check mcp_config.json vs claude/mcp.json code tool parity
    let mut config_drift = Vec::new();
    if let (Some(a), Some(b)) = (
        cfg_tools.get("mcp_config.json::code"),
        cfg_tools.get("claude/mcp.json::code"),
    ) {
        let sa: HashSet<&String> = a.iter().collect();
        let sb: HashSet<&String> = b.iter().collect();
        for t in sa.difference(&sb) {
            config_drift.push(format!("In mcp_config.json::code but missing in claude/mcp.json::code: {t}"));
        }
        for t in sb.difference(&sa) {
            config_drift.push(format!("In claude/mcp.json::code but missing in mcp_config.json::code: {t}"));
        }
    }

    Ok(apply_budget_spill(
        "doc_drift",
        json!({
            "docsChecked": doc_paths.len(),
            "liveToolsCount": live_tools.len(),
            "staleRefs": stale_refs,
            "undocumented": undocumented,
            "configDrift": config_drift,
        }),
        DEFAULT_INLINE_BUDGET,
    ))
}

// ---------- Tool 11: `batch` (Rayon parallel execution, exact index order preserved) ----------

fn tool_batch(state: &EngineState, args: &Value) -> EngineResult<Value> {
    let default_path = str_param(args, &["path", "cwd", "repo"]).map(String::from);
    let items = args
        .get("queries")
        .or_else(|| args.get("calls"))
        .and_then(Value::as_array)
        .ok_or_else(|| EngineError::InvalidInput("`batch` requires `queries` (or `calls`) array".into()))?;

    let cap = items.len().min(16);
    if cap == 0 {
        return Ok(json!({
            "count": 0,
            "truncatedInput": false,
            "results": [],
        }));
    }

    // Pre-warm default root index once so parallel sub-queries share the warm Arc<RepoCodeIndex>
    if let Some(ref dp) = default_path {
        let p = Path::new(dp);
        if p.exists() {
            let _ = state.code_cache.get_or_update(&state.dir_cache, p);
        }
    }

    // Indexed par_iter().enumerate().collect() preserves exact 0..cap input order deterministically.
    let results: Vec<Value> = items[..cap]
        .par_iter()
        .enumerate()
        .map(|(i, item)| {
            let (tool_name, mut sub_args) = if let Some(s) = item.as_str() {
                if let Some((v, arg)) = s.split_once(':') {
                    let mapped = match v.trim() {
                        "callers" => "find_referencing_symbols",
                        "callees" => "find_symbol",
                        other => other,
                    };
                    (mapped.to_string(), json!({ "symbol": arg.trim() }))
                } else {
                    return json!({ "index": i, "ok": false, "error": format!("Invalid shorthand query: {s}") });
                }
            } else if let Some(obj) = item.as_object() {
                let raw_tool = obj
                    .get("tool")
                    .or_else(|| obj.get("verb"))
                    .or_else(|| obj.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let mapped = match raw_tool {
                    "callers" => "find_referencing_symbols",
                    "callees" => "find_symbol",
                    other => other,
                };
                let used_name_selector =
                    obj.get("tool").is_none() && obj.get("verb").is_none() && obj.get("name").is_some();
                let sub = if let Some(a) = obj.get("arguments") {
                    a.clone()
                } else {
                    let mut m = obj.clone();
                    m.remove("tool");
                    m.remove("verb");
                    if used_name_selector {
                        m.remove("name");
                    }
                    Value::Object(m)
                };
                (mapped.to_string(), sub)
            } else {
                return json!({ "index": i, "ok": false, "error": "Invalid query item" });
            };

            if tool_name == "batch" {
                return json!({ "index": i, "tool": "batch", "ok": false, "error": "Nested batch is disallowed" });
            }
            if let (Some(dp), Some(m)) = (&default_path, sub_args.as_object_mut()) {
                if !m.contains_key("path") && !m.contains_key("paths") && !m.contains_key("cwd") {
                    m.insert("path".into(), json!(dp));
                }
            }

            match dispatch_code_tool(state, &tool_name, sub_args) {
                Ok(res) => json!({ "index": i, "tool": tool_name, "ok": true, "result": res }),
                Err(e) => json!({ "index": i, "tool": tool_name, "ok": false, "error": e.to_string() }),
            }
        })
        .collect();

    Ok(apply_budget_spill(
        "batch",
        json!({
            "count": results.len(),
            "truncatedInput": items.len() > cap,
            "results": results,
        }),
        DEFAULT_INLINE_BUDGET * 2,
    ))
}

// ---------- Tool 12 (10x): `ffi_bridge` ----------

fn compute_ffi_bridge(idx: &RepoCodeIndex) -> Value {
    let mut rust_exports: HashMap<String, Vec<(&str, u32)>> = HashMap::new();
    let mut rust_imports: HashMap<String, Vec<(&str, u32)>> = HashMap::new();
    let mut cpp_exports: HashMap<String, Vec<(&str, u32)>> = HashMap::new();
    let mut cpp_decls: HashMap<String, Vec<(&str, u32)>> = HashMap::new();
    let mut rust_ops: HashMap<String, Vec<(&str, u32)>> = HashMap::new();
    let mut js_ops: HashMap<String, Vec<(&str, u32)>> = HashMap::new();
    let mut mcp_decls: HashMap<String, Vec<(&str, u32)>> = HashMap::new();
    let mut mcp_handlers: HashMap<String, Vec<(&str, u32)>> = HashMap::new();
    let mut py_ffi: Vec<Value> = Vec::new();

    for f in &idx.files {
        for item in &f.ffi_items {
            match item.kind {
                FfiKind::RustExternExport => {
                    rust_exports.entry(item.name.clone()).or_default().push((&f.rel_slash, item.line));
                }
                FfiKind::RustExternImport => {
                    rust_imports.entry(item.name.clone()).or_default().push((&f.rel_slash, item.line));
                }
                FfiKind::CppExternExport => {
                    cpp_exports.entry(item.name.clone()).or_default().push((&f.rel_slash, item.line));
                }
                FfiKind::CppExternDecl => {
                    cpp_decls.entry(item.name.clone()).or_default().push((&f.rel_slash, item.line));
                }
                FfiKind::RustDispatchOp => {
                    rust_ops.entry(item.name.clone()).or_default().push((&f.rel_slash, item.line));
                }
                FfiKind::JsEngineCall => {
                    js_ops.entry(item.name.clone()).or_default().push((&f.rel_slash, item.line));
                }
                FfiKind::McpToolDecl => {
                    mcp_decls.entry(item.name.clone()).or_default().push((&f.rel_slash, item.line));
                }
                FfiKind::McpToolHandler => {
                    mcp_handlers.entry(item.name.clone()).or_default().push((&f.rel_slash, item.line));
                }
                FfiKind::PyCtypesRef => {
                    py_ffi.push(json!({
                        "file": f.rel_slash,
                        "line": item.line,
                        "name": item.name,
                        "detail": item.detail,
                    }));
                }
            }
        }
    }

    let mut verified = Vec::new();
    let mut mismatches = Vec::new();

    // 1. Node callEngineSync('op') <-> Rust dispatch_op arms
    let mut all_ops: Vec<String> = js_ops
        .keys()
        .chain(rust_ops.keys())
        .cloned()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    all_ops.sort();
    for op in all_ops {
        let j = js_ops.get(&op);
        let r = rust_ops.get(&op);
        match (j, r) {
            (Some(js_sites), Some(rs_sites)) => {
                verified.push(json!({
                    "bridge": "node_rust_ipc",
                    "name": op,
                    "callers": js_sites.iter().map(|(f, l)| format!("{f}:{l}")).collect::<Vec<_>>(),
                    "handler": format!("{}:{}", rs_sites[0].0, rs_sites[0].1),
                }));
            }
            (Some(js_sites), None) => {
                mismatches.push(json!({
                    "bridge": "node_rust_ipc",
                    "name": op,
                    "file": js_sites[0].0,
                    "line": js_sites[0].1,
                    "reason": "JS calls agy-engine op that has no Rust dispatch_op arm",
                }));
            }
            (None, Some(rs_sites)) => {
                verified.push(json!({
                    "bridge": "node_rust_ipc",
                    "name": op,
                    "handler": format!("{}:{}", rs_sites[0].0, rs_sites[0].1),
                    "note": "internal_or_cli_only",
                }));
            }
            (None, None) => {}
        }
    }

    // 2. Rust extern "C" exports <-> C/C++ declarations (and vice versa)
    let mut ffi_names: Vec<String> = rust_exports
        .keys()
        .chain(rust_imports.keys())
        .chain(cpp_exports.keys())
        .cloned()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    ffi_names.sort();
    for name in ffi_names {
        if let Some(re) = rust_exports.get(&name) {
            if let Some(cd) = cpp_decls.get(&name) {
                verified.push(json!({
                    "bridge": "rust_c_abi",
                    "name": name,
                    "rustExport": format!("{}:{}", re[0].0, re[0].1),
                    "cppDecl": format!("{}:{}", cd[0].0, cd[0].1),
                }));
            } else {
                verified.push(json!({
                    "bridge": "rust_c_abi",
                    "name": name,
                    "rustExport": format!("{}:{}", re[0].0, re[0].1),
                    "note": "no_local_cpp_header",
                }));
            }
        }
        if let Some(ri) = rust_imports.get(&name) {
            if let Some(ce) = cpp_exports.get(&name) {
                verified.push(json!({
                    "bridge": "c_to_rust_abi",
                    "name": name,
                    "rustImport": format!("{}:{}", ri[0].0, ri[0].1),
                    "cppExport": format!("{}:{}", ce[0].0, ce[0].1),
                }));
            }
        }
    }

    // 3. MCP tool declarations <-> handler switch arms (per server.mjs)
    for (tool, decl_sites) in &mcp_decls {
        for &(df, dl) in decl_sites {
            let has_handler = mcp_handlers
                .get(tool)
                .is_some_and(|hs| hs.iter().any(|&(hf, _)| hf == df));
            if has_handler {
                verified.push(json!({
                    "bridge": "mcp_tool_handler",
                    "name": tool,
                    "file": df,
                    "line": dl,
                }));
            } else {
                // Check if the server file references the tool name inside a dispatch table or handler
                let has_ref = idx.file_by_rel.get(df).is_some_and(|&fi| {
                    idx.files[fi]
                        .refs
                        .iter()
                        .any(|(id, sites)| id == tool && sites.len() > 1)
                });
                if has_ref {
                    verified.push(json!({
                        "bridge": "mcp_tool_handler",
                        "name": tool,
                        "file": df,
                        "line": dl,
                    }));
                } else {
                    mismatches.push(json!({
                        "bridge": "mcp_tool_handler",
                        "name": tool,
                        "file": df,
                        "line": dl,
                        "reason": "Declared in TOOLS without matching handler in same server file",
                    }));
                }
            }
        }
    }

    json!({
        "summary": {
            "verifiedBridges": verified.len(),
            "mismatches": mismatches.len(),
            "rustDispatchOps": rust_ops.len(),
            "jsEngineOps": js_ops.len(),
            "rustExternExports": rust_exports.len(),
            "rustExternImports": rust_imports.len(),
            "mcpToolsDeclared": mcp_decls.len(),
            "pythonCtypesBindings": py_ffi.len(),
        },
        "mismatches": mismatches,
        "verified": verified,
        "pythonBindings": py_ffi,
    })
}

fn tool_ffi_bridge(idx: &RepoCodeIndex) -> EngineResult<Value> {
    Ok(apply_budget_spill(
        "ffi_bridge",
        compute_ffi_bridge(idx),
        DEFAULT_INLINE_BUDGET,
    ))
}

// ---------- Tool 13 (10x): `recomp_symbol_map` ----------

fn parse_addr_param(args: &Value, keys: &[&str]) -> Option<u64> {
    for &k in keys {
        if let Some(v) = args.get(k) {
            if let Some(n) = v.as_u64() {
                return Some(n);
            }
            if let Some(s) = v.as_str() {
                let clean = s
                    .trim()
                    .strip_prefix("0x")
                    .or_else(|| s.trim().strip_prefix("0X"))
                    .unwrap_or(s.trim());
                if let Ok(n) = u64::from_str_radix(clean, 16) {
                    return Some(n);
                }
            }
        }
    }
    None
}

fn tool_recomp_symbol_map(idx: &RepoCodeIndex, args: &Value) -> EngineResult<Value> {
    let query = str_param(args, &["query", "symbol", "name"]).map(|s| s.to_ascii_lowercase());
    let exact_addr = parse_addr_param(args, &["addr", "address"]);
    let min_addr = parse_addr_param(args, &["min_addr", "minAddr", "start"]);
    let max_addr = parse_addr_param(args, &["max_addr", "maxAddr", "end"]);
    let unmapped_only = bool_param(args, &["unmapped_only", "unmappedOnly", "stubs"], false);
    let limit = usize_param(args, &["limit", "maxResults"], 50, 200);
    let offset = usize_param(args, &["offset"], 0, 5000);

    // Leverage pre-built O(1) `idx.recomp_by_addr` map instead of scanning every file
    let mut by_addr: BTreeMap<u64, Vec<(&IndexedFile, &crate::code_intel::RecompSym)>> =
        BTreeMap::new();
    if let Some(ea) = exact_addr {
        if let Some(locs) = idx.recomp_by_addr.get(&ea) {
            let entry = by_addr.entry(ea).or_default();
            for &(fi, rci) in locs {
                let f = &idx.files[fi];
                entry.push((f, &f.recomp_syms[rci]));
            }
        }
    } else {
        for (&addr, locs) in &idx.recomp_by_addr {
            if let Some(mn) = min_addr {
                if addr < mn {
                    continue;
                }
            }
            if let Some(mx) = max_addr {
                if addr > mx {
                    continue;
                }
            }
            let entry = by_addr.entry(addr).or_default();
            for &(fi, rci) in locs {
                let f = &idx.files[fi];
                entry.push((f, &f.recomp_syms[rci]));
            }
        }
    }

    struct RecompCand<'a> {
        addr: u64,
        names: BTreeSet<String>,
        has_impl: bool,
        has_stub: bool,
        items: Vec<(&'a IndexedFile, &'a crate::code_intel::RecompSym)>,
    }

    let mut filtered: Vec<RecompCand<'_>> = Vec::new();
    let mut total_addrs = 0usize;
    let mut stub_addrs = 0usize;

    for (addr, items) in by_addr {
        let has_impl = items
            .iter()
            .any(|(f, rs)| f.lang == Lang::Cpp && rs.kind == "func" && !rs.is_stub);
        let has_stub = !has_impl && items.iter().any(|(_, rs)| rs.is_stub);
        if unmapped_only && has_impl {
            continue;
        }

        let names: BTreeSet<String> = items.iter().map(|(_, rs)| rs.name.clone()).collect();
        if let Some(ref q) = query {
            let addr_hex = format!("{addr:08x}");
            let matched = addr_hex.contains(q.trim_start_matches("0x"))
                || names.iter().any(|n| n.to_ascii_lowercase().contains(q));
            if !matched {
                continue;
            }
        }

        total_addrs += 1;
        if has_stub || !has_impl {
            stub_addrs += 1;
        }
        filtered.push(RecompCand {
            addr,
            names,
            has_impl,
            has_stub,
            items,
        });
    }

    // Paginate BEFORE computing caller counts and building JSON objects
    let returned: Vec<Value> = filtered
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|cand| {
            let region = if (0x8000_0000..=0x807F_FFFF).contains(&cand.addr) {
                "PS1_RAM"
            } else if (0x0010_0000..=0x01FF_FFFF).contains(&cand.addr) {
                "PS2_EE_RAM"
            } else {
                "OVERLAY_OR_OTHER"
            };
            let mut caller_count = 0usize;
            for n in &cand.names {
                caller_count += direct_callers_of(idx, n, None, None).len();
            }
            let locs: Vec<Value> = cand
                .items
                .iter()
                .map(|(f, rs)| {
                    json!({
                        "file": f.rel_slash,
                        "line": rs.line,
                        "name": rs.name,
                        "kind": rs.kind,
                        "isStub": rs.is_stub,
                    })
                })
                .collect();
            json!({
                "address": format!("0x{:08X}", cand.addr),
                "region": region,
                "names": cand.names.into_iter().collect::<Vec<_>>(),
                "implemented": cand.has_impl,
                "isStub": cand.has_stub,
                "callerCount": caller_count,
                "locations": locs,
            })
        })
        .collect();

    Ok(apply_budget_spill(
        "recomp_symbol_map",
        json!({
            "totalAddresses": total_addrs,
            "unmappedOrStubCount": stub_addrs,
            "returned": returned.len(),
            "entries": returned,
        }),
        DEFAULT_INLINE_BUDGET,
    ))
}

// ---------- Tool 14 (10x): `diff_callers` ----------

fn parse_diff_hunks(diff_text: &str) -> HashMap<String, Vec<(u32, u32)>> {
    let mut map: HashMap<String, Vec<(u32, u32)>> = HashMap::new();
    let mut cur_file: Option<String> = None;

    for line in diff_text.lines() {
        if let Some(rest) = line.strip_prefix("+++ b/") {
            cur_file = Some(rest.trim().replace('\\', "/"));
        } else if line.starts_with("@@ ") {
            if let Some(ref cf) = cur_file {
                // `@@ -a,b +c,d @@`
                if let Some(plus_pos) = line.find('+') {
                    let after = &line[plus_pos + 1..];
                    let span_part = after.split_whitespace().next().unwrap_or("");
                    let (start, count) = if let Some((s, c)) = span_part.split_once(',') {
                        (
                            s.parse::<u32>().unwrap_or(1),
                            c.parse::<u32>().unwrap_or(1),
                        )
                    } else {
                        (span_part.parse::<u32>().unwrap_or(1), 1)
                    };
                    let end = if count == 0 { start } else { start + count - 1 };
                    map.entry(cf.clone()).or_default().push((start, end));
                }
            }
        }
    }
    map
}

fn tool_diff_callers(idx: &RepoCodeIndex, args: &Value) -> EngineResult<Value> {
    let base = str_param(args, &["base", "baseRef"]).unwrap_or("HEAD");
    let base = validate_git_ref(base)?;

    let mut git_args = vec!["-c", "core.quotepath=false", "diff", "-U0", base];
    let file_filter: Vec<String> = args
        .get("files")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.replace('\\', "/"))
                .collect()
        })
        .unwrap_or_default();
    if !file_filter.is_empty() {
        git_args.push("--");
        for f in &file_filter {
            git_args.push(f.as_str());
        }
    }

    let (code, diff_out) = run_git(&idx.root, &git_args)?;
    let hunks = if code == 0 {
        parse_diff_hunks(&diff_out)
    } else {
        HashMap::new()
    };

    let mut changed_symbols = Vec::new();
    let mut covering_tests: HashSet<String> = HashSet::new();

    for (rel, ranges) in &hunks {
        let Some(fi) = idx.lookup_file_idx(rel) else {
            continue;
        };
        let f = &idx.files[fi];
        let base_sigs: HashMap<String, String> =
            run_git(&idx.root, &["show", &format!("{base}:{rel}")])
                .ok()
                .and_then(|(c, txt)| {
                    if c == 0 {
                        let old = parse_source_file(rel, f.lang, &txt, 0, txt.len() as u64);
                        Some(
                            old.symbols
                                .into_iter()
                                .map(|s| (s.qualified, s.signature))
                                .collect(),
                        )
                    } else {
                        None
                    }
                })
                .unwrap_or_default();

        for (si, sym) in f.symbols.iter().enumerate() {
            let touched = ranges
                .iter()
                .any(|&(hs, he)| sym.start_line <= he && sym.end_line >= hs);
            if !touched {
                continue;
            }
            if sym.is_test || is_test_path(rel) {
                covering_tests.insert(rel.clone());
                continue;
            }

            let sig_changed = match base_sigs.get(&sym.qualified) {
                Some(old_sig) => old_sig != &sym.signature,
                None => true, // newly added symbol
            };

            let callers = direct_callers_of(idx, &sym.name, Some(fi), Some(sym.start_line));
            let mut ext_callers = Vec::new();
            for (cfi, enc, line, rk) in callers {
                let cf = &idx.files[cfi];
                if is_test_path(&cf.rel_slash) || rk == RefKind::Test {
                    covering_tests.insert(cf.rel_slash.clone());
                }
                if cfi != fi {
                    ext_callers.push(json!({
                        "file": cf.rel_slash,
                        "line": line,
                        "enclosing": enc.map(|e| cf.symbols[e].qualified.as_str()).unwrap_or("<file>"),
                        "refKind": rk.as_str(),
                    }));
                }
            }
            ext_callers.truncate(20);

            changed_symbols.push(json!({
                "file": rel,
                "name": sym.name,
                "qualified": sym.qualified,
                "kind": sym.kind.as_str(),
                "handle": sym.handle(rel),
                "signatureChanged": sig_changed,
                "signature": sym.signature,
                "externalCallerCount": ext_callers.len(),
                "externalCallers": ext_callers,
                "symIndex": si,
            }));
        }
    }

    let mut tests_sorted: Vec<String> = covering_tests.into_iter().collect();
    tests_sorted.sort();

    Ok(apply_budget_spill(
        "diff_callers",
        json!({
            "base": base,
            "touchedFiles": hunks.len(),
            "changedSymbolCount": changed_symbols.len(),
            "changedSymbols": changed_symbols,
            "coveringTests": tests_sorted,
        }),
        DEFAULT_INLINE_BUDGET,
    ))
}

// ---------- Tool 15 (10x): `context_pack` ----------

fn trim_context_pack_to_budget(mut pack: serde_json::Map<String, Value>, max_bytes: usize) -> Value {
    let fits = |m: &serde_json::Map<String, Value>| -> bool {
        serde_json::to_string(m).map(|s| s.len() <= max_bytes).unwrap_or(false)
    };
    if fits(&pack) {
        return Value::Object(pack);
    }

    pack.insert("truncated".into(), json!(true));

    // Step 1: shrink slice bodies progressively
    for body_cap in [1024usize, 512, 256, 128] {
        if fits(&pack) {
            return Value::Object(pack);
        }
        if let Some(Value::Array(slices)) = pack.get_mut("slices") {
            for sl in slices.iter_mut() {
                if let Some(Value::String(b)) = sl.get_mut("body") {
                    if b.len() > body_cap {
                        let cut = floor_char_boundary(b, body_cap);
                        b.truncate(cut);
                        b.push_str("\n…");
                    }
                }
            }
        }
    }

    // Step 2: drop trailing slices, memory hits, callers, outlines, vaccines progressively
    let array_order = ["slices", "memory", "callers", "outlines", "vaccines"];
    for _ in 0..24 {
        if fits(&pack) {
            return Value::Object(pack);
        }
        let mut shrank = false;
        for key in array_order {
            if fits(&pack) {
                return Value::Object(pack);
            }
            if let Some(Value::Array(arr)) = pack.get_mut(key) {
                if !arr.is_empty() {
                    let next_len = arr.len() / 2;
                    arr.truncate(next_len);
                    shrank = true;
                }
            }
        }
        if !shrank {
            break;
        }
    }

    // Final safety guarantee: trim query echo if budget is tiny
    if !fits(&pack) {
        if let Some(Value::String(q)) = pack.get_mut("query") {
            let cut = floor_char_boundary(q, 64);
            q.truncate(cut);
        }
    }

    Value::Object(pack)
}

/// Strips `repo_norm` prefix from `norm_path` safely (ASCII case-insensitive on Windows
/// so `c:/repo/src/a.rs` matches `C:/Repo`, without invalid UTF-8 byte slicing).
fn strip_repo_prefix<'a>(norm_path: &'a str, repo_norm: &str) -> &'a str {
    let root = repo_norm.trim_end_matches('/');
    if root.is_empty() {
        return norm_path;
    }
    if cfg!(windows) {
        let mut p_chars = norm_path.char_indices();
        let mut r_chars = root.chars();
        let mut end_idx = 0usize;
        loop {
            match (p_chars.next(), r_chars.next()) {
                (Some((idx, pc)), Some(rc)) if pc.eq_ignore_ascii_case(&rc) => {
                    end_idx = idx + pc.len_utf8();
                }
                (_, None) => {
                    let rest = &norm_path[end_idx..];
                    if rest.is_empty() || rest.starts_with('/') {
                        return rest.trim_start_matches('/');
                    }
                    return norm_path;
                }
                _ => return norm_path,
            }
        }
    } else {
        match norm_path.strip_prefix(root) {
            Some(rest) if rest.is_empty() || rest.starts_with('/') => rest.trim_start_matches('/'),
            _ => norm_path,
        }
    }
}

pub fn run_context_pack_op(state: &EngineState, args: Value) -> EngineResult<Value> {
    let t0 = std::time::Instant::now();
    let root = resolve_primary_root(&args)?;
    let query = str_param(&args, &["query", "task"]).unwrap_or("").to_string();
    let max_bytes = usize_param(&args, &["maxBytes", "max_bytes"], 8192, 65_536).max(512);
    let mem_dir = str_param(&args, &["memoryDir", "memory_dir"]).map(String::from);
    let sync_memory = bool_param(&args, &["syncMemory", "sync_memory", "sync"], false);

    let targets: Vec<String> = args
        .get("targets")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .take(16)
                .collect()
        })
        .unwrap_or_default();

    let repo_name = root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();
    let repo_str = root.to_string_lossy().to_string();

    let fused_mem_query = {
        let mut parts = Vec::new();
        if !query.is_empty() {
            parts.push(query.clone());
        }
        for t in targets.iter().take(4) {
            parts.push(t.clone());
        }
        parts.join(" ")
    };

    // Execute Code Intelligence + Memory/Vaccine retrieval in parallel via rayon::join!
    let (code_res, mem_res) = rayon::join(
        || -> EngineResult<(Vec<Value>, Vec<Value>, Vec<Value>)> {
            let idx = state.code_cache.get_or_update(&state.dir_cache, &root)?;

            let mut target_file_idxs: Vec<usize> = Vec::new();
            let mut seen_files: HashSet<usize> = HashSet::new();
            let mut target_syms: Vec<(usize, usize)> = Vec::new();
            let mut seen_syms: HashSet<(usize, usize)> = HashSet::new();

            // 1. Resolve explicit file / symbol targets
            let repo_norm = repo_str.replace('\\', "/");
            for tgt in &targets {
                let norm = tgt.replace('\\', "/");
                let rel_candidate = strip_repo_prefix(&norm, &repo_norm);
                if let Some(fi) = idx.lookup_file_idx(rel_candidate).or_else(|| idx.lookup_file_idx(&norm)) {
                    if seen_files.insert(fi) {
                        target_file_idxs.push(fi);
                    }
                    // Also pick first exported symbol from targeted file for caller context
                    for (si, sym) in idx.files[fi].symbols.iter().enumerate() {
                        if sym.exported && !sym.is_test && seen_syms.insert((fi, si)) {
                            target_syms.push((fi, si));
                            if target_syms.len() >= 6 {
                                break;
                            }
                        }
                    }
                } else {
                    let syms = resolve_symbol_matches(&idx, tgt, None, false);
                    for (fi, si) in syms.into_iter().take(3) {
                        if seen_syms.insert((fi, si)) {
                            target_syms.push((fi, si));
                        }
                        if seen_files.insert(fi) {
                            target_file_idxs.push(fi);
                        }
                    }
                }
            }

            // 2. Rank additional relevant files/symbols by query tokens when provided
            if !query.is_empty() && (target_file_idxs.len() < 6 || target_syms.len() < 4) {
                if let Ok(for_val) = tool_for(&idx, &json!({ "task": query, "limit": 8 })) {
                    if let Some(arr) = for_val.get("files").and_then(Value::as_array) {
                        for fobj in arr {
                            if let Some(rel) = fobj.get("file").and_then(Value::as_str) {
                                if let Some(fi) = idx.lookup_file_idx(rel) {
                                    if seen_files.insert(fi) {
                                        target_file_idxs.push(fi);
                                    }
                                }
                            }
                            if target_file_idxs.len() >= 8 {
                                break;
                            }
                        }
                    }
                    if let Some(arr) = for_val.get("symbols").and_then(Value::as_array) {
                        for sobj in arr {
                            if let (Some(rel), Some(name)) = (
                                sobj.get("file").and_then(Value::as_str),
                                sobj.get("name").and_then(Value::as_str),
                            ) {
                                if let Some(fi) = idx.lookup_file_idx(rel) {
                                    if let Some(si) = idx.files[fi].symbols.iter().position(|s| s.name == name) {
                                        if seen_syms.insert((fi, si)) {
                                            target_syms.push((fi, si));
                                        }
                                    }
                                }
                            }
                            if target_syms.len() >= 6 {
                                break;
                            }
                        }
                    }
                }
            }

            // 3. Build compact outlines (up to 8 files, up to 16 symbols/file)
            let outlines: Vec<Value> = target_file_idxs
                .iter()
                .take(8)
                .map(|&fi| {
                    let f = &idx.files[fi];
                    let syms: Vec<Value> = f
                        .symbols
                        .iter()
                        .take(16)
                        .map(|s| {
                            json!({
                                "name": s.name,
                                "kind": s.kind.as_str(),
                                "startLine": s.start_line,
                                "endLine": s.end_line,
                                "exported": s.exported,
                                "signature": s.signature,
                            })
                        })
                        .collect();
                    json!({
                        "file": f.rel_slash,
                        "lang": f.lang.as_str(),
                        "lines": f.line_count,
                        "symbols": syms,
                    })
                })
                .collect();

            // 4. Build callers map (up to 6 symbols, up to 8 direct callers each)
            let callers: Vec<Value> = target_syms
                .iter()
                .take(6)
                .map(|&(fi, si)| {
                    let f = &idx.files[fi];
                    let s = &f.symbols[si];
                    let raw = direct_callers_of(&idx, &s.name, Some(fi), Some(s.start_line));
                    let rows: Vec<Value> = raw
                        .iter()
                        .take(8)
                        .map(|&(cfi, enc, line, rk)| {
                            let cf = &idx.files[cfi];
                            json!({
                                "file": cf.rel_slash,
                                "line": line,
                                "enclosing": enc.map(|e| cf.symbols[e].qualified.as_str()).unwrap_or("<file>"),
                                "refKind": rk.as_str(),
                            })
                        })
                        .collect();
                    json!({
                        "symbol": s.qualified,
                        "file": f.rel_slash,
                        "line": s.start_line,
                        "callerCount": raw.len(),
                        "directCallers": rows,
                    })
                })
                .collect();

            // 5. Build targeted slices (up to 4 compact body slices)
            let mut slices: Vec<Value> = Vec::new();
            let mut sliced_keys: HashSet<(String, u32)> = HashSet::new();
            for &(fi, si) in target_syms.iter().take(4) {
                let f = &idx.files[fi];
                let s = &f.symbols[si];
                if !sliced_keys.insert((f.rel_slash.clone(), s.start_line)) {
                    continue;
                }
                let end_clamped = s.end_line.min(s.start_line.saturating_add(45));
                if let Ok(fb) = build_fetch_body_response(&idx, &f.rel_slash, s.start_line, end_clamped, Some((fi, si))) {
                    slices.push(json!({
                        "file": f.rel_slash,
                        "symbol": s.qualified,
                        "startLine": fb["startLine"],
                        "endLine": fb["endLine"],
                        "body": fb["body"],
                    }));
                }
            }
            if slices.is_empty() {
                for &fi in target_file_idxs.iter().take(2) {
                    let f = &idx.files[fi];
                    if let Ok(fb) = build_fetch_body_response(&idx, &f.rel_slash, 1, 35, None) {
                        slices.push(json!({
                            "file": f.rel_slash,
                            "symbol": Value::Null,
                            "startLine": fb["startLine"],
                            "endLine": fb["endLine"],
                            "body": fb["body"],
                        }));
                    }
                }
            }

            Ok((outlines, callers, slices))
        },
        || -> (Vec<Value>, Vec<Value>) {
            let mut mem_hits: Vec<Value> = Vec::new();
            let mut vaccines: Vec<Value> = Vec::new();

            let _ = state.memory_cache.with_procedural_store(mem_dir.as_deref(), |store| {
                if !fused_mem_query.is_empty() {
                    vaccines = crate::memory::lookup_vaccines(
                        store,
                        &fused_mem_query,
                        if repo_name.is_empty() { None } else { Some(repo_name.as_str()) },
                        4,
                    );
                } else if !repo_name.is_empty() {
                    let repo_low = repo_name.to_ascii_lowercase();
                    vaccines = store
                        .procedural
                        .vaccines
                        .iter()
                        .filter(|v| v.repo.to_ascii_lowercase() == repo_low)
                        .take(4)
                        .map(|v| json!({
                            "id": v.id,
                            "signature": v.signature,
                            "cause": v.cause,
                            "fix": v.fix,
                            "repo": v.repo,
                        }))
                        .collect();
                }

                // Avoid blocking context_pack on a huge unmigrated legacy monolithic episodic.agymem (>48 MB)
                let hot_exists = store.dir.join("episodic-hot.agymem").exists();
                let legacy_small = fs::metadata(store.dir.join("episodic.agymem"))
                    .map(|m| m.len() <= 48 * 1024 * 1024)
                    .unwrap_or(false);
                let can_search_episodic =
                    store.episodic_loaded || hot_exists || legacy_small || sync_memory;

                if !fused_mem_query.is_empty() && can_search_episodic {
                    store.ensure_episodic_loaded();
                    store.refresh_if_externally_modified();
                    if let Ok(res) = crate::memory::search_memory(
                        store,
                        &crate::memory::SearchOptions {
                            query: fused_mem_query.clone(),
                            lane: "default".into(),
                            repo: if repo_name.is_empty() { None } else { Some(repo_name.clone()) },
                            limit: 4,
                            max_bytes: (max_bytes / 4).clamp(512, 2048),
                            since_top: false,
                            include_subagents: false,
                            sync: sync_memory,
                            sync_mode: Some(if sync_memory {
                                crate::memory::SyncMode::Force
                            } else {
                                crate::memory::SyncMode::Off
                            }),
                            include_cold: Some(false),
                            sources: None,
                        },
                    ) {
                        if let Some(arr) = res.get("hits").and_then(Value::as_array) {
                            mem_hits = arr.clone();
                        }
                    }
                } else {
                    let cp = crate::memory::checkpoint_facts(store, &repo_str, None, None);
                    if let Some(line) = cp.get("line").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        mem_hits.push(json!({ "kind": "checkpoint", "line": line }));
                    }
                }
                Ok(())
            });

            (mem_hits, vaccines)
        },
    );

    let (outlines, callers, slices) = code_res?;
    let (memory, vaccines) = mem_res;

    let mut pack = serde_json::Map::new();
    pack.insert("ok".into(), json!(true));
    pack.insert("repo".into(), json!(repo_str));
    pack.insert("query".into(), json!(query));
    pack.insert("elapsedMs".into(), json!(t0.elapsed().as_millis() as u64));
    pack.insert("outlines".into(), Value::Array(outlines));
    pack.insert("callers".into(), Value::Array(callers));
    pack.insert("slices".into(), Value::Array(slices));
    pack.insert("memory".into(), Value::Array(memory));
    pack.insert("vaccines".into(), Value::Array(vaccines));
    pack.insert("truncated".into(), json!(false));

    Ok(trim_context_pack_to_budget(pack, max_bytes))
}

// ---------- Unified Dispatcher (MCP + Internal IPC `dispatch_op("code_intel")`) ----------

pub fn dispatch_code_tool(state: &EngineState, tool: &str, args: Value) -> EngineResult<Value> {
    if tool == "batch" {
        return tool_batch(state, &args);
    }
    if tool == "context_pack" {
        return run_context_pack_op(state, args);
    }

    let root = resolve_primary_root(&args)?;
    let idx: Arc<RepoCodeIndex> = state.code_cache.get_or_update(&state.dir_cache, &root)?;

    match tool {
        "for" => tool_for(&idx, &args),
        "find_symbol" | "callees" => tool_find_symbol(&idx, &args),
        "find_referencing_symbols" | "callers" => tool_find_referencing_symbols(&idx, &args),
        "fetch_body" => tool_fetch_body(&idx, &args),
        "impact" => tool_impact(&idx, &args),
        "affected" => tool_affected(&idx, &args),
        "slice" => tool_slice(&idx, &args),
        "edit_check" => tool_edit_check(&idx, &args),
        "quality_delta" => tool_quality_delta(&idx, &args),
        "doc_drift" => tool_doc_drift(&idx, &args),
        "ffi_bridge" => tool_ffi_bridge(&idx),
        "recomp_symbol_map" => tool_recomp_symbol_map(&idx, &args),
        "diff_callers" => tool_diff_callers(&idx, &args),
        other => Err(EngineError::InvalidInput(format!(
            "Unknown agy-code tool: {other}"
        ))),
    }
}

pub fn run_code_intel_op(state: &EngineState, params: Value) -> EngineResult<Value> {
    let tool = params
        .get("tool")
        .or_else(|| params.get("verb"))
        .and_then(Value::as_str)
        .ok_or_else(|| EngineError::InvalidInput("`code_intel` requires `tool`".into()))?
        .to_string();
    let arguments = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| Value::Object(Default::default()));
    dispatch_code_tool(state, &tool, arguments)
}

// ---------- MCP Tool Schema Registry ----------

fn tool_schema_entry(name: &str) -> Option<Value> {
    let ro = json!({
        "readOnlyHint": true,
        "destructiveHint": false,
        "openWorldHint": false
    });
    let entry = match name {
        "for" => json!({
            "name": "for",
            "description": "Task-oriented codebase orientation pack: ranked relevant files, matching symbols with handles, call neighbors, and matching test files across 8 language families.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "task": { "type": "string" },
                    "query": { "type": "string" },
                    "budget_tokens": { "type": "integer" },
                    "limit": { "type": "integer" },
                    "offset": { "type": "integer" }
                }
            },
            "annotations": ro
        }),
        "find_symbol" => json!({
            "name": "find_symbol",
            "description": "Fast polyglot symbol lookup (supports @FILE:LINE seeds, kind/lang/file filters) returning handles, signatures, doc comments, direct callees, and direct callers.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "symbol": { "type": "string" },
                    "name": { "type": "string" },
                    "query": { "type": "string" },
                    "kind": { "type": "string" },
                    "lang": { "type": "string" },
                    "file": { "type": "string" },
                    "exact": { "type": "boolean" },
                    "limit": { "type": "integer" },
                    "maxResults": { "type": "integer" },
                    "offset": { "type": "integer" }
                }
            },
            "annotations": ro
        }),
        "find_referencing_symbols" => json!({
            "name": "find_referencing_symbols",
            "description": "Comment- and string-stripped reference search resolving exact enclosing function/class/test and classifying call vs import vs type_or_ref vs test.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "symbol": { "type": "string" },
                    "name": { "type": "string" },
                    "kind": { "type": "string" },
                    "limit": { "type": "integer" },
                    "offset": { "type": "integer" }
                }
            },
            "annotations": ro
        }),
        "fetch_body" => json!({
            "name": "fetch_body",
            "description": "Extracts exact [startLine..endLine] source body + doc header for a symbol handle, symbol name (+ optional file), or file + line range.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "handle": { "type": "string" },
                    "symbol": { "type": "string" },
                    "file": { "type": "string" },
                    "line": { "type": "integer" },
                    "start_line": { "type": "integer" },
                    "end_line": { "type": "integer" }
                }
            },
            "annotations": ro
        }),
        "impact" => json!({
            "name": "impact",
            "description": "Transitive caller blast-radius graph up to depth 5 for a symbol or file, separating direct callers, transitive callers, cross-language FFI/IPC callers, and affected tests.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "symbol": { "type": "string" },
                    "file": { "type": "string" },
                    "depth": { "type": "integer" },
                    "limit": { "type": "integer" }
                }
            },
            "annotations": ro
        }),
        "affected" => json!({
            "name": "affected",
            "description": "Maps changed files (explicit files[] or dirty git working tree) to modified symbols, downstream impacted callers/files, and recommended test files.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "files": { "type": "array", "items": { "type": "string" } }
                }
            },
            "annotations": ro
        }),
        "slice" => json!({
            "name": "slice",
            "description": "Compact context slice around a symbol or file line range plus 1-line signatures of referenced callees/types and optional intra-procedural variable def-use rows.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "symbol": { "type": "string" },
                    "file": { "type": "string" },
                    "line": { "type": "integer" },
                    "start_line": { "type": "integer" },
                    "end_line": { "type": "integer" },
                    "var": { "type": "string" }
                }
            },
            "annotations": ro
        }),
        "edit_check" => json!({
            "name": "edit_check",
            "description": "Structural integrity check: comment/string-aware delimiter balance, duplicate definitions, broken local relative imports, and FFI/IPC endpoint mismatches.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "files": { "type": "array", "items": { "type": "string" } },
                    "symbol": { "type": "string" },
                    "new_body": { "type": "string" }
                }
            },
            "annotations": ro
        }),
        "quality_delta" => json!({
            "name": "quality_delta",
            "description": "Compares HEAD (or base ref) vs working tree: line/branch complexity delta, new >120-line hotspots, hazard delta (unsafe/unwrap/panic/console), and public API delta.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "base": { "type": "string" }
                }
            },
            "annotations": ro
        }),
        "doc_drift" => json!({
            "name": "doc_drift",
            "description": "Cross-checks exported MCP tools, config parity, and repo paths against root markdown docs, rules/, docs/, and skills/*/SKILL.md.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "kind": { "type": "string" }
                }
            },
            "annotations": ro
        }),
        "batch" => json!({
            "name": "batch",
            "description": "Executes up to 16 agy-code sub-queries in one call against the warm CodeIndexCache.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "queries": { "type": "array", "items": { "type": "object" } },
                    "calls": { "type": "array", "items": { "type": "object" } }
                }
            },
            "annotations": ro
        }),
        "ffi_bridge" => json!({
            "name": "ffi_bridge",
            "description": "Maps cross-language contracts (Rust extern C <-> C++ headers, Node callEngineSync <-> Rust dispatch_op, MCP TOOLS <-> handlers, Python ctypes) and flags mismatches.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" }
                }
            },
            "annotations": ro
        }),
        "recomp_symbol_map" => json!({
            "name": "recomp_symbol_map",
            "description": "Indexes and cross-references PS1/PS2 MIPS/EE hex addresses, FUNC_0x/sub_/ovl_ implementations, REGISTER_FUNC macros, and .toml/.sym/.map symbol tables.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "query": { "type": "string" },
                    "symbol": { "type": "string" },
                    "addr": { "type": "string" },
                    "min_addr": { "type": "string" },
                    "max_addr": { "type": "string" },
                    "unmapped_only": { "type": "boolean" },
                    "limit": { "type": "integer" },
                    "offset": { "type": "integer" }
                }
            },
            "annotations": ro
        }),
        "diff_callers" => json!({
            "name": "diff_callers",
            "description": "Fast warm combination of git diff hunk line ranges + CodeIndexCache symbol spans + external caller & covering test lookup.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "base": { "type": "string" },
                    "files": { "type": "array", "items": { "type": "string" } }
                }
            },
            "annotations": ro
        }),
        "context_pack" => json!({
            "name": "context_pack",
            "description": "1-shot pre-flight context packer combining outlines, direct callers, targeted code slices, warm memory hits, and repo vaccines strictly bounded to `maxBytes` (default 8192).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "repo": { "type": "string" },
                    "path": { "type": "string" },
                    "query": { "type": "string" },
                    "targets": { "type": "array", "items": { "type": "string" } },
                    "maxBytes": { "type": "integer" },
                    "memoryDir": { "type": "string" },
                    "syncMemory": { "type": "boolean" }
                }
            },
            "annotations": ro
        }),
        _ => return None,
    };
    Some(entry)
}

// ---------- JSON-RPC 2.0 MCP Stdio Server ----------

pub fn handle_mcp_request(
    state: &EngineState,
    allowed_tools: &[String],
    req: &Value,
) -> Option<Value> {
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
    let id = req.get("id").cloned();

    // JSON-RPC notifications have no id -> no reply
    if id.is_none() || method.starts_with("notifications/") {
        return None;
    }
    let id_val = id.unwrap();

    match method {
        "initialize" => {
            let client_ver = req
                .get("params")
                .and_then(|p| p.get("protocolVersion"))
                .and_then(Value::as_str)
                .unwrap_or("2024-11-05");
            Some(json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "result": {
                    "protocolVersion": client_ver,
                    "serverInfo": {
                        "name": "agy-code",
                        "version": ENGINE_VERSION
                    },
                    "capabilities": {
                        "tools": {}
                    },
                    "instructions": "Native polyglot agy-code (8 language families + FFI/IPC bridge + PS1/PS2 recomp symbol map). Use `for` to orient, `find_symbol`/`find_referencing_symbols`/`impact`/`diff_callers` before edits, `fetch_body`/`slice` for exact code, `ffi_bridge` for cross-language contracts, and `batch` to combine queries."
                }
            }))
        }
        "ping" => Some(json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "result": {}
        })),
        "tools/list" => {
            let tools: Vec<Value> = allowed_tools
                .iter()
                .filter_map(|t| tool_schema_entry(t))
                .collect();
            Some(json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "result": { "tools": tools }
            }))
        }
        "tools/call" => {
            let params = req.get("params").cloned().unwrap_or(json!({}));
            let tool_name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("");
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));

            if !allowed_tools.iter().any(|t| t == tool_name) {
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "result": {
                        "isError": true,
                        "content": [{ "type": "text", "text": format!("Tool not enabled: {tool_name}") }]
                    }
                }));
            }

            state.record_op(&format!("code:{tool_name}"));
            match dispatch_code_tool(state, tool_name, arguments) {
                Ok(val) => {
                    let text = serde_json::to_string(&val).unwrap_or_else(|_| "{}".into());
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": id_val,
                        "result": {
                            "content": [{ "type": "text", "text": text }],
                            "structuredContent": val,
                            "isError": false
                        }
                    }))
                }
                Err(e) => Some(json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "result": {
                        "isError": true,
                        "content": [{ "type": "text", "text": e.to_string() }]
                    }
                })),
            }
        }
        other => Some(json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "error": {
                "code": -32601,
                "message": format!("Method not found: {other}")
            }
        })),
    }
}

pub fn parse_allowed_tools(csv: Option<&str>) -> Vec<String> {
    match csv {
        Some(s) if !s.trim().is_empty() => {
            let mut out = Vec::new();
            for part in s.split(',') {
                let t = part.trim();
                if ALL_CODE_TOOLS.contains(&t) && !out.iter().any(|x| x == t) {
                    out.push(t.to_string());
                }
            }
            if out.is_empty() {
                ALL_CODE_TOOLS.iter().map(|s| (*s).to_string()).collect()
            } else {
                out
            }
        }
        _ => ALL_CODE_TOOLS.iter().map(|s| (*s).to_string()).collect(),
    }
}

pub fn run_mcp_stdio(state: &EngineState, mcp_tools_csv: Option<&str>) -> io::Result<()> {
    let allowed = parse_allowed_tools(mcp_tools_csv);
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = io::BufReader::with_capacity(64 * 1024, stdin.lock());
    let mut writer = io::BufWriter::with_capacity(64 * 1024, stdout.lock());
    let mut line = String::new();

    loop {
        line.clear();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        // Support both Content-Length framed LSP/MCP and newline-delimited JSON-RPC
        let (payload, use_content_length) = if let Some(rest) = trimmed
            .strip_prefix("Content-Length:")
            .or_else(|| trimmed.strip_prefix("content-length:"))
        {
            let Ok(clen) = rest.trim().parse::<usize>() else {
                continue;
            };
            // Drain remaining header lines until blank line
            loop {
                line.clear();
                let hn = reader.read_line(&mut line)?;
                if hn == 0 || line.trim().is_empty() {
                    break;
                }
            }
            if clen == 0 || clen > MAX_MCP_FRAME_BYTES {
                let err_resp = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32600, "message": format!("Invalid Content-Length: {clen}") }
                });
                write_mcp_response(&mut writer, &err_resp, true)?;
                break;
            }
            let mut buf = vec![0u8; clen];
            reader.read_exact(&mut buf)?;
            (String::from_utf8_lossy(&buf).into_owned(), true)
        } else {
            (trimmed.to_string(), false)
        };

        let req: Value = match serde_json::from_str(&payload) {
            Ok(v) => v,
            Err(e) => {
                let err_resp = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("Parse error: {e}") }
                });
                write_mcp_response(&mut writer, &err_resp, use_content_length)?;
                continue;
            }
        };

        if let Some(resp) = handle_mcp_request(state, &allowed, &req) {
            write_mcp_response(&mut writer, &resp, use_content_length)?;
        }
    }
    Ok(())
}

fn write_mcp_response<W: Write>(w: &mut W, resp: &Value, framed: bool) -> io::Result<()> {
    let body = serde_json::to_string(resp).unwrap_or_else(|_| "{}".into());
    if framed {
        write!(w, "Content-Length: {}\r\n\r\n{}", body.len(), body)?;
    } else {
        w.write_all(body.as_bytes())?;
        w.write_all(b"\n")?;
    }
    w.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::code_intel::CodeIndexCache;
    use crate::guard::GuardState;
    use crate::search::DirIndexCache;
    use std::sync::Mutex;
    use std::time::Instant;
    use tempfile::tempdir;

    fn test_state(cache_dir: PathBuf) -> EngineState {
        EngineState {
            started_at: Instant::now(),
            dir_cache: DirIndexCache::new(),
            code_cache: CodeIndexCache::with_cache_dir(cache_dir),
            memory_cache: crate::memory::MemoryStoreCache::new(),
            guard_state: GuardState::new(),
            metrics: Mutex::new(Default::default()),
            ..EngineState::new()
        }
    }

    #[test]
    fn mcp_handshake_batch_ffi_bridge_and_recomp_map_work() {
        let dir = tempdir().unwrap();
        let cdir = tempdir().unwrap();

        fs::create_dir_all(dir.path().join("src")).unwrap();
        fs::create_dir_all(dir.path().join("recomp")).unwrap();
        fs::create_dir_all(dir.path().join("tests")).unwrap();

        fs::write(
            dir.path().join("src/main.rs"),
            r#"/// Main dispatcher
pub fn dispatch_op(op: &str) -> i32 {
    match op {
        "fast_find" => run_find(),
        _ => 0,
    }
}
#[no_mangle]
pub extern "C" fn agy_c_entry(v: i32) -> i32 {
    // run_find() in comment must not count
    let _s = "run_find() in string";
    run_find() + v
}
fn run_find() -> i32 { 42 }
"#,
        )
        .unwrap();

        fs::write(
            dir.path().join("src/client.mjs"),
            r#"export function doFind() {
  return callEngineSync('fast_find', {});
}
export function badCall() {
  return callEngineSync('missing_op', {});
}
"#,
        )
        .unwrap();

        fs::write(
            dir.path().join("src/api.h"),
            "extern \"C\" int agy_c_entry(int v);\n",
        )
        .unwrap();

        fs::write(
            dir.path().join("recomp/funcs.cpp"),
            r#"void FUNC_0x80012340() {
    int a = 1;
    int b = a + 2;
    (void)b;
}
void sub_80012400() {
    return;
}
REGISTER_FUNC(0x80012340, FUNC_0x80012340);
"#,
        )
        .unwrap();

        fs::write(
            dir.path().join("recomp/symbols.toml"),
            r#"[[functions]]
name = "boot_main"
vram = 0x80012340

[[functions]]
name = "sub_80012400"
vram = 0x80012400
"#,
        )
        .unwrap();

        fs::write(
            dir.path().join("tests/test_find.rs"),
            "fn test_run_find() { assert_eq!(run_find(), 42); }\n",
        )
        .unwrap();

        let state = test_state(cdir.path().to_path_buf());
        let allowed = parse_allowed_tools(None);
        assert_eq!(allowed.len(), 15);

        // 1. JSON-RPC initialize + tools/list
        let init = handle_mcp_request(
            &state,
            &allowed,
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}),
        )
        .unwrap();
        assert_eq!(init["result"]["serverInfo"]["name"], "agy-code");

        let list = handle_mcp_request(
            &state,
            &allowed,
            &json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
        )
        .unwrap();
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 15);

        let root_str = dir.path().to_string_lossy().to_string();

        // 2. find_referencing_symbols excludes comments/strings
        let refs = dispatch_code_tool(
            &state,
            "find_referencing_symbols",
            json!({ "path": root_str, "symbol": "run_find" }),
        )
        .unwrap();
        let ref_rows = refs["references"].as_array().unwrap();
        assert_eq!(ref_rows.len(), 3); // dispatch_op + agy_c_entry + test_run_find
        assert!(ref_rows.iter().all(|r| r["line"].as_u64() != Some(10) && r["line"].as_u64() != Some(11)));

        // 3. ffi_bridge catches verified + missing_op mismatch
        let bridge = dispatch_code_tool(&state, "ffi_bridge", json!({ "path": root_str })).unwrap();
        assert!(bridge["summary"]["verifiedBridges"].as_u64().unwrap() >= 2);
        let mismatches = bridge["mismatches"].as_array().unwrap();
        assert!(mismatches.iter().any(|m| m["name"] == "missing_op"));

        // 4. recomp_symbol_map links 0x80012340 (implemented) & 0x80012400 (stub)
        let rmap = dispatch_code_tool(&state, "recomp_symbol_map", json!({ "path": root_str })).unwrap();
        assert_eq!(rmap["totalAddresses"], 2);
        let entries = rmap["entries"].as_array().unwrap();
        let boot = entries.iter().find(|e| e["address"] == "0x80012340").unwrap();
        assert_eq!(boot["implemented"], true);
        let stub = entries.iter().find(|e| e["address"] == "0x80012400").unwrap();
        assert_eq!(stub["implemented"], false);

        // 5. batch runs multiple tools in 1 call
        let batch = dispatch_code_tool(
            &state,
            "batch",
            json!({
                "path": root_str,
                "queries": [
                    { "tool": "find_symbol", "arguments": { "symbol": "agy_c_entry" } },
                    { "verb": "impact", "symbol": "run_find", "depth": 2 },
                    { "tool": "fetch_body", "arguments": { "symbol": "run_find" } },
                    { "tool": "slice", "arguments": { "symbol": "agy_c_entry", "var": "v" } }
                ]
            }),
        )
        .unwrap();
        let bres = batch["results"].as_array().unwrap();
        assert_eq!(bres.len(), 4);
        assert!(bres.iter().all(|r| r["ok"] == true));
        assert!(bres[2]["result"]["body"].as_str().unwrap().contains("42"));

        // 6. `for`, `affected`, `edit_check`, `doc_drift`, and `code_intel` IPC wrapper
        let orient = dispatch_code_tool(
            &state,
            "for",
            json!({ "path": root_str, "task": "run_find dispatch_op" }),
        )
        .unwrap();
        assert!(orient["symbols"].as_array().unwrap().iter().any(|s| s["name"] == "run_find"));

        let aff = dispatch_code_tool(
            &state,
            "affected",
            json!({ "path": root_str, "files": ["src/main.rs"] }),
        )
        .unwrap();
        assert!(aff["recommendedTests"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t == "tests/test_find.rs"));

        let ec_bad = dispatch_code_tool(
            &state,
            "edit_check",
            json!({ "path": root_str, "symbol": "run_find", "new_body": "fn run_find() { if true { 42 }" }),
        )
        .unwrap();
        assert_eq!(ec_bad["ok"], false);

        let ipc_res = run_code_intel_op(
            &state,
            json!({ "tool": "find_symbol", "arguments": { "path": root_str, "symbol": "FUNC_0x80012340" } }),
        )
        .unwrap();
        assert_eq!(ipc_res["total"], 1);
    }

    #[test]
    fn diff_callers_and_quality_delta_work_on_git_repo() {
        let dir = tempdir().unwrap();
        let cdir = tempdir().unwrap();
        let root = dir.path();

        let (c1, _) = run_git(root, &["init"]).unwrap();
        assert_eq!(c1, 0);
        let _ = run_git(root, &["config", "user.email", "test@example.com"]);
        let _ = run_git(root, &["config", "user.name", "Test"]);

        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("tests")).unwrap();
        fs::write(root.join("src/lib.rs"), "pub fn compute(x: i32) -> i32 { x + 1 }\n").unwrap();
        fs::write(root.join("src/caller.rs"), "pub fn run() -> i32 { compute(5) }\n").unwrap();
        fs::write(root.join("tests/compute_test.rs"), "fn test_c() { assert_eq!(compute(1), 2); }\n").unwrap();
        assert_eq!(run_git(root, &["add", "."]).unwrap().0, 0);
        assert_eq!(run_git(root, &["commit", "-m", "init"]).unwrap().0, 0);

        // Modify `compute` signature & add branch + unwrap hazard
        fs::write(
            root.join("src/lib.rs"),
            "pub fn compute(x: i32, y: i32) -> i32 {\n    if x > 0 { Some(x + y).unwrap() } else { 0 }\n}\n",
        )
        .unwrap();

        let state = test_state(cdir.path().to_path_buf());
        let root_str = root.to_string_lossy().to_string();

        let dc = dispatch_code_tool(&state, "diff_callers", json!({ "path": root_str })).unwrap();
        let syms = dc["changedSymbols"].as_array().unwrap();
        assert_eq!(syms.len(), 1);
        assert_eq!(syms[0]["name"], "compute");
        assert_eq!(syms[0]["signatureChanged"], true);
        assert!(syms[0]["externalCallerCount"].as_u64().unwrap() >= 1);
        assert!(dc["coveringTests"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t == "tests/compute_test.rs"));

        let qd = dispatch_code_tool(&state, "quality_delta", json!({ "path": root_str })).unwrap();
        assert_eq!(qd["hazardDelta"]["unwrap"], 1);
    }

    #[test]
    fn edge_cases_empty_slice_traversal_cfg_edit_check_and_budget_spill() {
        let dir = tempdir().unwrap();
        let cdir = tempdir().unwrap();
        let root = dir.path();

        assert_eq!(run_git(root, &["init"]).unwrap().0, 0);
        let _ = run_git(root, &["config", "user.email", "test@example.com"]);
        let _ = run_git(root, &["config", "user.name", "Test"]);

        fs::create_dir_all(root.join("src/sub")).unwrap();
        fs::write(root.join("src/empty.py"), "").unwrap();
        fs::write(
            root.join("src/platform.rs"),
            "#[cfg(windows)]\npub fn plat() -> i32 { 1 }\n#[cfg(not(windows))]\npub fn plat() -> i32 { 2 }\n",
        )
        .unwrap();
        fs::write(
            root.join("src/huge.rs"),
            (0..600)
                .map(|i| format!("pub fn fn_{i}() -> i32 {{ {i} }}\n"))
                .collect::<String>(),
        )
        .unwrap();
        assert_eq!(run_git(root, &["add", "."]).unwrap().0, 0);
        assert_eq!(run_git(root, &["commit", "-m", "base"]).unwrap().0, 0);

        // Untracked subdirectory file + committed base check
        fs::write(
            root.join("src/sub/new_mod.rs"),
            "pub fn danger() -> i32 { unsafe { 1 } }\n",
        )
        .unwrap();

        let state = test_state(cdir.path().to_path_buf());
        let root_str = root.to_string_lossy().to_string();

        // 1. Empty file slice must not panic
        let empty_sl = dispatch_code_tool(
            &state,
            "slice",
            json!({ "path": root_str, "file": "src/empty.py" }),
        )
        .unwrap();
        assert_eq!(empty_sl["body"], "");

        // 2. fetch_body path traversal / absolute outside path must be rejected
        let trav = dispatch_code_tool(
            &state,
            "fetch_body",
            json!({ "path": root_str, "file": "../../outside_secret.txt" }),
        );
        assert!(trav.is_err());

        // 3. edit_check allows #[cfg(...)] platform pairs in Rust
        let ec_cfg = dispatch_code_tool(
            &state,
            "edit_check",
            json!({ "path": root_str, "files": ["src/platform.rs"] }),
        )
        .unwrap();
        assert_eq!(ec_cfg["ok"], true);

        // 4. quality_delta discovers untracked subdirs via -uall
        let qd = dispatch_code_tool(&state, "quality_delta", json!({ "path": root_str })).unwrap();
        assert_eq!(qd["hazardDelta"]["unsafe"], 1);

        // 5. batch `name` + `query` shorthand strips `name` from sub_args
        let batch = dispatch_code_tool(
            &state,
            "batch",
            json!({
                "path": root_str,
                "queries": [{ "name": "find_symbol", "query": "plat" }]
            }),
        )
        .unwrap();
        assert_eq!(batch["results"][0]["ok"], true);
        assert!(batch["results"][0]["result"]["total"].as_u64().unwrap() >= 1);

        // 6. apply_budget_spill trims large `body` strictly within inline budget
        let big_body = dispatch_code_tool(
            &state,
            "fetch_body",
            json!({ "path": root_str, "file": "src/huge.rs", "start_line": 1, "end_line": 600 }),
        )
        .unwrap();
        assert_eq!(big_body["truncated"], true);
        let ser_len = serde_json::to_string(&big_body).unwrap().len();
        assert!(ser_len <= DEFAULT_INLINE_BUDGET + 256, "spilled fetch_body too large: {ser_len}");
    }

    #[test]
    fn parallel_batch_preserves_order_and_context_pack_respects_budget() {
        let dir = tempdir().unwrap();
        let cdir = tempdir().unwrap();
        let mem_dir = tempdir().unwrap();
        let repo = dir.path().join("PackRepo");
        fs::create_dir_all(repo.join("src")).unwrap();

        fs::write(
            repo.join("src/engine.rs"),
            concat!(
                "pub fn compute_vram_stride(w: u32) -> u32 { (w + 15) & !15 }\n",
                "pub fn upload_texture(w: u32) -> u32 { compute_vram_stride(w) * 4 }\n",
                "pub fn render_frame() -> u32 { upload_texture(256) }\n",
            ),
        )
        .unwrap();
        fs::write(
            repo.join("src/caller.rs"),
            "pub fn run_scene() -> u32 { crate::engine::upload_texture(512) }\n",
        )
        .unwrap();

        let state = test_state(cdir.path().to_path_buf());
        // Seed isolated vaccine + memory entry inside temp mem_dir (never touches user LOCALAPPDATA)
        state
            .memory_cache
            .with_procedural_store(Some(&mem_dir.path().to_string_lossy()), |st| {
                crate::memory::record_vaccine(
                    st,
                    "VRAM stride unaligned in upload_texture",
                    "Missing 16-byte mask",
                    "Use compute_vram_stride before upload",
                    "PackRepo",
                    vec!["vram".into()],
                )?;
                Ok(())
            })
            .unwrap();

        let repo_str = repo.to_string_lossy().to_string();

        // 1. Parallel batch across 10 mixed queries preserves exact 0..10 index order
        let queries: Vec<Value> = vec![
            json!({ "tool": "find_symbol", "symbol": "compute_vram_stride" }),
            json!({ "tool": "find_symbol", "symbol": "upload_texture" }),
            json!({ "tool": "find_referencing_symbols", "symbol": "upload_texture" }),
            json!({ "tool": "fetch_body", "symbol": "render_frame" }),
            json!({ "tool": "batch", "queries": [] }), // disallowed nested batch -> index 4 ok=false
            json!("callers:compute_vram_stride"),
            json!({ "tool": "for", "task": "vram upload_texture" }),
            json!({ "tool": "impact", "symbol": "compute_vram_stride", "depth": 2 }),
            json!({ "tool": "slice", "symbol": "upload_texture" }),
            json!({ "tool": "find_symbol", "symbol": "run_scene" }),
        ];
        let batch = dispatch_code_tool(
            &state,
            "batch",
            json!({ "path": repo_str, "queries": queries }),
        )
        .unwrap();
        let results = batch["results"].as_array().unwrap();
        assert_eq!(results.len(), 10);
        for (expected_idx, row) in results.iter().enumerate() {
            assert_eq!(row["index"].as_u64(), Some(expected_idx as u64));
        }
        assert_eq!(results[0]["ok"], true);
        assert_eq!(results[4]["ok"], false);
        assert_eq!(results[5]["ok"], true);
        assert_eq!(results[9]["ok"], true);

        // 2. 1-shot context_pack returns outlines + callers + slices + vaccines bounded to maxBytes
        let pack = run_context_pack_op(
            &state,
            json!({
                "repo": repo_str,
                "query": "upload_texture VRAM stride",
                "targets": ["src/engine.rs", "upload_texture"],
                "maxBytes": 8192,
                "memoryDir": mem_dir.path().to_string_lossy(),
            }),
        )
        .unwrap();
        assert_eq!(pack["ok"], true);
        assert!(!pack["outlines"].as_array().unwrap().is_empty());
        assert!(!pack["callers"].as_array().unwrap().is_empty());
        assert!(!pack["slices"].as_array().unwrap().is_empty());
        assert!(!pack["vaccines"].as_array().unwrap().is_empty());
        assert!(serde_json::to_string(&pack).unwrap().len() <= 8192);

        // 3. Strict small maxBytes budget enforces truncation cleanly
        let tight = run_context_pack_op(
            &state,
            json!({
                "repo": repo_str,
                "query": "upload_texture VRAM stride",
                "targets": ["src/engine.rs", "upload_texture"],
                "maxBytes": 900,
                "memoryDir": mem_dir.path().to_string_lossy(),
            }),
        )
        .unwrap();
        assert_eq!(tight["ok"], true);
        assert_eq!(tight["truncated"], true);
        assert!(serde_json::to_string(&tight).unwrap().len() <= 900);

        // 4. Case-insensitive Windows absolute target path resolves cleanly
        let alt_case_target = if cfg!(windows) {
            let full = repo.join("src").join("engine.rs").to_string_lossy().to_string();
            let mut chars = full.chars();
            match chars.next() {
                Some(first) if first.is_ascii_lowercase() => {
                    format!("{}{}", first.to_ascii_uppercase(), chars.as_str())
                }
                Some(first) if first.is_ascii_uppercase() => {
                    format!("{}{}", first.to_ascii_lowercase(), chars.as_str())
                }
                _ => full,
            }
        } else {
            repo.join("src").join("engine.rs").to_string_lossy().to_string()
        };
        let pack_abs = run_context_pack_op(
            &state,
            json!({
                "repo": repo_str,
                "targets": [alt_case_target],
                "maxBytes": 8192,
                "memoryDir": mem_dir.path().to_string_lossy(),
            }),
        )
        .unwrap();
        assert_eq!(pack_abs["ok"], true);
        assert!(
            pack_abs["outlines"]
                .as_array()
                .unwrap()
                .iter()
                .any(|o| o["file"] == "src/engine.rs"),
            "case-variant absolute target path must resolve outline"
        );
    }
}
