use aho_corasick::{AhoCorasick, AhoCorasickBuilder};
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use ignore::WalkBuilder;
use rayon::prelude::*;
use regex::{Regex, RegexBuilder, RegexSet, RegexSetBuilder};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use crate::protocol::{EngineError, EngineResult};

const MAX_FILE_SIZE: u64 = 4 * 1024 * 1024;
const MAX_CACHED_ROOTS: usize = 16;
const SMALL_TREE_DIR_LIMIT: usize = 256;
const SMALL_TREE_TTL: Duration = Duration::from_secs(30);
const LARGE_TREE_TTL: Duration = Duration::from_secs(5);
const MAX_RAW_LINES_SPILL: usize = 5000;
const INLINE_BUDGET_DEFAULT: usize = 7800;

#[derive(Debug, Clone)]
pub struct CachedEntry {
    pub abs_path: PathBuf,
    pub rel_native: String,
    pub rel_slash: String,
    pub file_name: String,
    pub ext_lower: String,
    pub is_dir: bool,
    pub depth: usize,
}

#[derive(Debug)]
pub(crate) struct CachedTree {
    pub(crate) entries: Vec<CachedEntry>,
    dir_mtimes: Vec<(PathBuf, Option<SystemTime>)>,
    walked_at: Instant,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct CacheStats {
    pub hits: u64,
    pub misses: u64,
    pub indexed_roots: usize,
}

struct DirCacheInner {
    roots: HashMap<String, (Arc<CachedTree>, Instant)>,
    hits: u64,
    misses: u64,
}

pub struct DirIndexCache {
    inner: Mutex<DirCacheInner>,
}

impl DirIndexCache {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(DirCacheInner {
                roots: HashMap::new(),
                hits: 0,
                misses: 0,
            }),
        }
    }

    pub fn stats(&self) -> CacheStats {
        self.inner
            .lock()
            .map(|g| CacheStats {
                hits: g.hits,
                misses: g.misses,
                indexed_roots: g.roots.len(),
            })
            .unwrap_or_default()
    }

    pub(crate) fn get_or_walk(&self, root: &Path) -> EngineResult<Arc<CachedTree>> {
        let key = canonical_key(root);

        let maybe_cached = {
            let guard = self.inner.lock().map_err(|_| EngineError::Other("cache lock poisoned".into()))?;
            guard.roots.get(&key).map(|(t, _)| Arc::clone(t))
        };

        if let Some(tree) = maybe_cached {
            if is_tree_fresh(&tree) {
                if let Ok(mut guard) = self.inner.lock() {
                    guard.hits += 1;
                    if let Some(slot) = guard.roots.get_mut(&key) {
                        slot.1 = Instant::now();
                    }
                }
                return Ok(tree);
            }
        }

        let built = Arc::new(walk_directory(root)?);
        let now = Instant::now();
        if let Ok(mut guard) = self.inner.lock() {
            guard.misses += 1;
            if guard.roots.len() >= MAX_CACHED_ROOTS && !guard.roots.contains_key(&key) {
                if let Some(oldest_key) = guard
                    .roots
                    .iter()
                    .min_by_key(|(_, (_, last_used))| *last_used)
                    .map(|(k, _)| k.clone())
                {
                    guard.roots.remove(&oldest_key);
                }
            }
            guard.roots.insert(key, (Arc::clone(&built), now));
        }
        Ok(built)
    }
}

fn canonical_key(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = resolved.to_string_lossy().to_string();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

fn dir_mtime(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).ok().and_then(|m| m.modified().ok())
}

fn is_tree_fresh(tree: &CachedTree) -> bool {
    let ttl = if tree.dir_mtimes.len() <= SMALL_TREE_DIR_LIMIT {
        SMALL_TREE_TTL
    } else {
        LARGE_TREE_TTL
    };
    if tree.walked_at.elapsed() > ttl {
        return false;
    }
    let check_count = if tree.dir_mtimes.len() <= SMALL_TREE_DIR_LIMIT {
        tree.dir_mtimes.len()
    } else {
        64.min(tree.dir_mtimes.len())
    };
    for (dir_path, expected_mtime) in &tree.dir_mtimes[..check_count] {
        if dir_mtime(dir_path) != *expected_mtime {
            return false;
        }
    }
    true
}

fn is_excluded_dir_name(name: &str) -> bool {
    matches!(
        name,
        ".git" | "node_modules" | "target" | ".venv" | "__pycache__"
    )
}

fn walk_directory(root: &Path) -> EngineResult<CachedTree> {
    let mut entries = Vec::new();
    let mut dir_mtimes = Vec::new();
    dir_mtimes.push((root.to_path_buf(), dir_mtime(root)));

    let walker = WalkBuilder::new(root)
        .hidden(true)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .follow_links(false)
        .filter_entry(|ent| {
            if ent.depth() == 0 {
                return true;
            }
            if let Some(name) = ent.file_name().to_str() {
                if is_excluded_dir_name(name) {
                    return false;
                }
            }
            true
        })
        .build();

    for res in walker {
        let dent = match res {
            Ok(d) => d,
            Err(_) => continue,
        };
        if dent.depth() == 0 {
            continue;
        }
        let abs_path = dent.path().to_path_buf();
        let rel_path = match abs_path.strip_prefix(root) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let rel_native = rel_path.to_string_lossy().to_string();
        let rel_slash = if cfg!(windows) {
            rel_native.replace('\\', "/")
        } else {
            rel_native.clone()
        };
        let file_name = dent.file_name().to_string_lossy().to_string();
        let is_dir = dent.file_type().map(|ft| ft.is_dir()).unwrap_or(false);
        if is_dir {
            dir_mtimes.push((abs_path.clone(), dir_mtime(&abs_path)));
        }
        let ext_lower = if is_dir {
            String::new()
        } else {
            abs_path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
                .unwrap_or_default()
        };
        entries.push(CachedEntry {
            abs_path,
            rel_native,
            rel_slash,
            file_name,
            ext_lower,
            is_dir,
            depth: dent.depth(),
        });
    }

    entries.sort_by(|a, b| {
        a.rel_slash
            .to_ascii_lowercase()
            .cmp(&b.rel_slash.to_ascii_lowercase())
            .then_with(|| a.rel_slash.cmp(&b.rel_slash))
    });

    let now = Instant::now();
    Ok(CachedTree {
        entries,
        dir_mtimes,
        walked_at: now,
    })
}

fn has_uppercase(s: &str) -> bool {
    s.chars().any(|c| c.is_uppercase())
}

fn clip_line_240(s: &str) -> String {
    let mut chars = s.chars();
    let mut out = String::new();
    let mut count = 0usize;
    for ch in chars.by_ref() {
        if count == 237 {
            if chars.clone().nth(2).is_some() {
                out.push_str("...");
                return out;
            }
            out.push(ch);
            for rest in chars {
                out.push(rest);
            }
            return out;
        }
        out.push(ch);
        count += 1;
    }
    out
}

fn json_string_byte_len(s: &str) -> usize {
    serde_json::to_string(s).map(|j| j.len()).unwrap_or(s.len() + 2)
}

#[derive(Debug, Default)]
struct GlobFilter {
    includes: Option<GlobSet>,
    excludes: Option<GlobSet>,
}

impl GlobFilter {
    fn from_value(raw: Option<&Value>) -> EngineResult<Self> {
        let mut raw_list = Vec::new();
        if let Some(v) = raw {
            match v {
                Value::String(s) if !s.trim().is_empty() => raw_list.push(s.trim().to_string()),
                Value::Array(arr) => {
                    for item in arr {
                        if let Some(s) = item.as_str() {
                            let t = s.trim();
                            if !t.is_empty() {
                                raw_list.push(t.to_string());
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        if raw_list.is_empty() {
            return Ok(Self::default());
        }

        let mut inc_builder = GlobSetBuilder::new();
        let mut exc_builder = GlobSetBuilder::new();
        let mut inc_count = 0usize;
        let mut exc_count = 0usize;

        for item in raw_list {
            let (is_exc, pat_raw) = if let Some(rest) = item.strip_prefix('!') {
                (true, rest.trim())
            } else {
                (false, item.as_str())
            };
            if pat_raw.is_empty() {
                continue;
            }
            let norm = pat_raw.replace('\\', "/");
            let trimmed = norm.trim_start_matches('/');
            let mut variants = vec![trimmed.to_string()];
            if !trimmed.starts_with("**/") {
                variants.push(format!("**/{trimmed}"));
            }
            for v in variants {
                let glob = GlobBuilder::new(&v)
                    .case_insensitive(cfg!(windows))
                    .build()
                    .map_err(|e| EngineError::InvalidInput(format!("Glob inválido \"{item}\": {e}")))?;
                if is_exc {
                    exc_builder.add(glob);
                    exc_count += 1;
                } else {
                    inc_builder.add(glob);
                    inc_count += 1;
                }
            }
        }

        Ok(Self {
            includes: if inc_count > 0 {
                Some(
                    inc_builder
                        .build()
                        .map_err(|e| EngineError::InvalidInput(format!("Erro em globset: {e}")))?,
                )
            } else {
                None
            },
            excludes: if exc_count > 0 {
                Some(
                    exc_builder
                        .build()
                        .map_err(|e| EngineError::InvalidInput(format!("Erro em globset: {e}")))?,
                )
            } else {
                None
            },
        })
    }

    fn matches(&self, rel_slash: &str, file_name: &str) -> bool {
        if let Some(ref exc) = self.excludes {
            if exc.is_match(rel_slash) || exc.is_match(file_name) {
                return false;
            }
        }
        if let Some(ref inc) = self.includes {
            return inc.is_match(rel_slash) || inc.is_match(file_name);
        }
        true
    }
}

fn parse_string_list(raw: Option<&Value>) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(v) = raw {
        match v {
            Value::String(s) => {
                let clean = s.trim().trim_start_matches('.').to_ascii_lowercase();
                if !clean.is_empty() {
                    out.push(clean);
                }
            }
            Value::Array(arr) => {
                for item in arr {
                    if let Some(s) = item.as_str() {
                        let clean = s.trim().trim_start_matches('.').to_ascii_lowercase();
                        if !clean.is_empty() {
                            out.push(clean);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    out
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FastFindParams {
    pub path: String,
    #[serde(default)]
    pub pattern: Option<String>,
    #[serde(default)]
    pub glob: Option<bool>,
    #[serde(default)]
    pub ext: Option<Value>,
    #[serde(default, rename = "type")]
    pub entry_type: Option<String>,
    #[serde(default)]
    pub max_depth: Option<usize>,
    #[serde(default)]
    pub max_results: Option<usize>,
    #[serde(default, rename = "_returnRaw")]
    pub return_raw: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FastFindOutput {
    pub root: String,
    pub total_returned: usize,
    pub truncated: bool,
    pub files: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_files: Option<Vec<String>>,
}

pub fn run_fast_find(cache: &DirIndexCache, params: Value) -> EngineResult<Value> {
    let req: FastFindParams = serde_json::from_value(params)?;
    let out = execute_fast_find(cache, req)?;
    Ok(serde_json::to_value(out)?)
}

fn execute_fast_find(cache: &DirIndexCache, req: FastFindParams) -> EngineResult<FastFindOutput> {
    let root_path = PathBuf::from(&req.path);
    if !root_path.exists() {
        return Err(EngineError::InvalidInput(format!(
            "Caminho não encontrado: {}",
            req.path
        )));
    }
    let max_results = req.max_results.unwrap_or(80).clamp(1, 200);
    let return_raw = req.return_raw.unwrap_or(false);
    let scan_cap = if return_raw {
        (max_results + 1).max(500)
    } else {
        max_results + 1
    };
    let exts = parse_string_list(req.ext.as_ref());
    let want_files_only = matches!(req.entry_type.as_deref(), Some("file") | Some("f"));
    let want_dirs_only = matches!(req.entry_type.as_deref(), Some("dir") | Some("d"));
    let max_depth = req.max_depth.filter(|&d| d > 0);
    let use_glob = req.glob.unwrap_or(false);
    let pat_str = req.pattern.as_deref().unwrap_or(".");
    let match_full_path = pat_str.contains('/') || pat_str.contains('\\');

    enum FindMatcher {
        All,
        Glob(globset::GlobMatcher),
        Regex(Regex),
    }

    let matcher = if !use_glob && (pat_str.is_empty() || pat_str == ".") {
        FindMatcher::All
    } else if use_glob {
        let norm = pat_str.replace('\\', "/");
        let g = GlobBuilder::new(&norm)
            .case_insensitive(!has_uppercase(&norm))
            .build()
            .map_err(|e| EngineError::InvalidInput(format!("Glob inválido: {e}")))?;
        FindMatcher::Glob(g.compile_matcher())
    } else {
        let re = RegexBuilder::new(pat_str)
            .case_insensitive(!has_uppercase(pat_str))
            .build()
            .map_err(|e| EngineError::InvalidInput(format!("Regex inválido: {e}")))?;
        FindMatcher::Regex(re)
    };

    if root_path.is_file() {
        let name = root_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();
        let ext = root_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        let mut matched = !want_dirs_only;
        if matched && !exts.is_empty() && !exts.iter().any(|e| e == &ext) {
            matched = false;
        }
        if matched {
            matched = match &matcher {
                FindMatcher::All => true,
                FindMatcher::Glob(g) => g.is_match(&name),
                FindMatcher::Regex(re) => re.is_match(&name),
            };
        }
        let files = if matched { vec![name] } else { Vec::new() };
        return Ok(FastFindOutput {
            root: req.path,
            total_returned: files.len(),
            truncated: false,
            raw_files: if return_raw { Some(files.clone()) } else { None },
            files,
        });
    }

    let tree = cache.get_or_walk(&root_path)?;
    let mut raw_files = Vec::new();

    for entry in &tree.entries {
        if let Some(md) = max_depth {
            if entry.depth > md {
                continue;
            }
        }
        if want_files_only && entry.is_dir {
            continue;
        }
        if want_dirs_only && !entry.is_dir {
            continue;
        }
        if !exts.is_empty() && (entry.is_dir || !exts.iter().any(|e| e == &entry.ext_lower)) {
            continue;
        }
        let subject = if match_full_path {
            entry.rel_slash.as_str()
        } else {
            entry.file_name.as_str()
        };
        let is_match = match &matcher {
            FindMatcher::All => true,
            FindMatcher::Glob(g) => g.is_match(subject),
            FindMatcher::Regex(re) => re.is_match(subject),
        };
        if is_match {
            raw_files.push(entry.rel_native.clone());
            if raw_files.len() >= scan_cap {
                break;
            }
        }
    }

    let truncated = raw_files.len() > max_results;
    let files: Vec<String> = raw_files.iter().take(max_results).cloned().collect();
    Ok(FastFindOutput {
        root: req.path,
        total_returned: files.len(),
        truncated,
        files,
        raw_files: if return_raw || truncated {
            Some(raw_files)
        } else {
            None
        },
    })
}

fn with_file_bytes<F, R>(path: &Path, f: F) -> Option<R>
where
    F: FnOnce(&[u8]) -> R,
{
    let file = File::open(path).ok()?;
    let live_size = file.metadata().ok()?.len();
    if live_size > MAX_FILE_SIZE {
        return None;
    }
    if live_size == 0 {
        return Some(f(&[]));
    }
    let mut buf = Vec::with_capacity((live_size as usize).min(MAX_FILE_SIZE as usize));
    let mut limited = file.take(MAX_FILE_SIZE + 1);
    limited.read_to_end(&mut buf).ok()?;
    if buf.len() as u64 > MAX_FILE_SIZE {
        return None;
    }
    let probe_len = buf.len().min(8192);
    if buf[..probe_len].contains(&0) {
        return None;
    }
    Some(f(&buf))
}

enum CompiledQueryMatcher {
    Literal {
        ac: AhoCorasick,
    },
    Regex {
        re: Regex,
    },
}

impl CompiledQueryMatcher {
    fn is_match_str(&self, haystack: &str) -> bool {
        match self {
            Self::Literal { ac } => ac.is_match(haystack),
            Self::Regex { re } => re.is_match(haystack),
        }
    }
}

fn compile_query_matcher(
    pattern: &str,
    fixed_strings: bool,
    case_sensitive: Option<bool>,
) -> EngineResult<(CompiledQueryMatcher, bool, String)> {
    let cs = match case_sensitive {
        Some(v) => v,
        None => has_uppercase(pattern),
    };
    if fixed_strings {
        let ascii_only = pattern.is_ascii();
        if cs || ascii_only {
            let ac = AhoCorasickBuilder::new()
                .ascii_case_insensitive(!cs)
                .build([pattern])
                .map_err(|e| EngineError::InvalidInput(format!("Erro no padrão literal: {e}")))?;
            let regex_str = if cs {
                regex::escape(pattern)
            } else {
                format!("(?i){}", regex::escape(pattern))
            };
            return Ok((CompiledQueryMatcher::Literal { ac }, cs, regex_str));
        }
        // Unicode case-insensitive literal -> regex engine handles full Unicode folding
        let escaped = regex::escape(pattern);
        let re = RegexBuilder::new(&escaped)
            .case_insensitive(true)
            .multi_line(true)
            .crlf(true)
            .build()
            .map_err(|e| EngineError::InvalidInput(format!("Erro no padrão literal: {e}")))?;
        return Ok((
            CompiledQueryMatcher::Regex { re },
            cs,
            format!("(?i){escaped}"),
        ));
    }

    let re = RegexBuilder::new(pattern)
        .case_insensitive(!cs)
        .multi_line(true)
        .crlf(true)
        .build()
        .map_err(|e| EngineError::InvalidInput(format!("Regex inválido: {e}")))?;
    let regex_str = if cs {
        pattern.to_string()
    } else {
        format!("(?i){pattern}")
    };
    Ok((CompiledQueryMatcher::Regex { re }, cs, regex_str))
}

fn collect_file_matches(
    text: &str,
    matcher: &CompiledQueryMatcher,
    prefix: Option<&str>,
    single_file_display: &str,
    files_only: bool,
    max_per_file: usize,
) -> Vec<String> {
    let mut hits = Vec::new();
    if files_only {
        if matcher.is_match_str(text) {
            if let Some(rel) = prefix {
                hits.push(rel.to_string());
            } else {
                hits.push(single_file_display.to_string());
            }
        }
        return hits;
    }

    for (idx, raw_line) in text.split('\n').enumerate() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if matcher.is_match_str(line) {
            let formatted = if let Some(rel) = prefix {
                format!("{}:{}:{}", rel, idx + 1, line)
            } else {
                format!("{}:{}", idx + 1, line)
            };
            hits.push(formatted);
            if hits.len() >= max_per_file {
                break;
            }
        }
    }
    hits
}

fn pack_search_matches(
    root: String,
    raw_lines: Vec<String>,
    max_matches: usize,
    byte_limit: usize,
    include_root_budget: bool,
    include_raw_lines: bool,
) -> SearchQueryOutput {
    let total_found = raw_lines.len();
    let mut out = Vec::new();
    let mut byte_budget = if include_root_budget {
        250 + json_string_byte_len(&root)
    } else {
        120
    };
    let mut truncated = false;

    for raw in &raw_lines {
        let clipped = clip_line_240(raw);
        let item_bytes = json_string_byte_len(&clipped) + 2;
        if out.len() >= max_matches || byte_budget + item_bytes > byte_limit {
            truncated = true;
            break;
        }
        out.push(clipped);
        byte_budget += item_bytes;
    }

    let is_trunc = truncated || total_found > out.len();
    let raw_out = if include_raw_lines || is_trunc {
        Some(raw_lines.into_iter().take(MAX_RAW_LINES_SPILL).collect())
    } else {
        None
    };

    SearchQueryOutput {
        root,
        total_found,
        total_returned: out.len(),
        truncated: is_trunc,
        matches: out,
        raw_lines: raw_out,
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FastSearchParams {
    pub path: String,
    pub pattern: String,
    #[serde(default)]
    pub max_matches: Option<usize>,
    #[serde(default)]
    pub max_per_file: Option<usize>,
    #[serde(default)]
    pub files_only: Option<bool>,
    #[serde(default)]
    pub fixed_strings: Option<bool>,
    #[serde(default)]
    pub case_sensitive: Option<bool>,
    #[serde(default)]
    pub glob: Option<Value>,
    #[serde(default)]
    pub byte_limit: Option<usize>,
    #[serde(default)]
    pub include_root_budget: Option<bool>,
    #[serde(default)]
    pub include_raw_lines: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchQueryOutput {
    pub root: String,
    pub total_found: usize,
    pub total_returned: usize,
    pub truncated: bool,
    pub matches: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_lines: Option<Vec<String>>,
}

pub fn run_fast_search(cache: &DirIndexCache, params: Value) -> EngineResult<Value> {
    let req: FastSearchParams = serde_json::from_value(params)?;
    if req.pattern.is_empty() {
        return Err(EngineError::InvalidInput(
            "O campo `pattern` é obrigatório.".into(),
        ));
    }
    let root_path = PathBuf::from(&req.path);
    if !root_path.exists() {
        return Err(EngineError::InvalidInput(format!(
            "Caminho não encontrado: {}",
            req.path
        )));
    }

    let max_matches = req.max_matches.unwrap_or(60).clamp(1, 150);
    let max_per_file = req.max_per_file.unwrap_or(15).clamp(1, 50);
    let files_only = req.files_only.unwrap_or(false);
    let fixed_strings = req.fixed_strings.unwrap_or(false);
    let byte_limit = req.byte_limit.unwrap_or(INLINE_BUDGET_DEFAULT);
    let include_root_budget = req.include_root_budget.unwrap_or(true);
    let include_raw_lines = req.include_raw_lines.unwrap_or(false);

    let (matcher, _, _) = compile_query_matcher(&req.pattern, fixed_strings, req.case_sensitive)?;
    let glob_filter = GlobFilter::from_value(req.glob.as_ref())?;

    let raw_lines = if root_path.is_file() {
        with_file_bytes(&root_path, |bytes| {
            let text = String::from_utf8_lossy(bytes);
            if !matcher.is_match_str(&text) {
                return Vec::new();
            }
            collect_file_matches(&text, &matcher, None, &req.path, files_only, max_per_file)
        })
        .unwrap_or_default()
    } else {
        let tree = cache.get_or_walk(&root_path)?;
        let candidates: Vec<&CachedEntry> = tree
            .entries
            .iter()
            .filter(|e| !e.is_dir && glob_filter.matches(&e.rel_slash, &e.file_name))
            .collect();

        let per_file_hits: Vec<Vec<String>> = candidates
            .par_iter()
            .map(|entry| {
                with_file_bytes(&entry.abs_path, |bytes| {
                    let text = String::from_utf8_lossy(bytes);
                    if !matcher.is_match_str(&text) {
                        return Vec::new();
                    }
                    collect_file_matches(
                        &text,
                        &matcher,
                        Some(&entry.rel_native),
                        &entry.rel_native,
                        files_only,
                        max_per_file,
                    )
                })
                .unwrap_or_default()
            })
            .collect();

        let mut all = Vec::new();
        for mut list in per_file_hits {
            all.append(&mut list);
        }
        all
    };

    let out = pack_search_matches(
        req.path,
        raw_lines,
        max_matches,
        byte_limit,
        include_root_budget,
        include_raw_lines,
    );
    Ok(serde_json::to_value(out)?)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchQuerySpec {
    pub index: usize,
    #[serde(rename = "type")]
    pub q_type: String,
    pub path: String,
    #[serde(default)]
    pub pattern: String,
    #[serde(default)]
    pub max_matches: Option<usize>,
    #[serde(default)]
    pub max_per_file: Option<usize>,
    #[serde(default)]
    pub files_only: Option<bool>,
    #[serde(default)]
    pub fixed_strings: Option<bool>,
    #[serde(default)]
    pub case_sensitive: Option<bool>,
    #[serde(default)]
    pub glob: Option<Value>,
    #[serde(default)]
    pub byte_limit: Option<usize>,
    // glob/find specific fields
    #[serde(default)]
    pub ext: Option<Value>,
    #[serde(default)]
    pub entry_type: Option<String>,
    #[serde(default)]
    pub max_depth: Option<usize>,
    #[serde(default)]
    pub use_glob: Option<bool>,
    #[serde(default)]
    pub max_results: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FastSearchBatchParams {
    pub queries: Vec<BatchQuerySpec>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchItemResult {
    pub index: usize,
    #[serde(rename = "type")]
    pub q_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_found: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_returned: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matches: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_lines: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct CompiledBatchTextQuery {
    orig_index: usize,
    q_type: String,
    root_display: String,
    matcher: CompiledQueryMatcher,
    regex_str: String,
    literal_pattern: Option<(String, bool)>,
    glob_filter: GlobFilter,
    max_matches: usize,
    max_per_file: usize,
    files_only: bool,
    byte_limit: usize,
}

pub fn run_fast_search_batch(cache: &DirIndexCache, params: Value) -> EngineResult<Value> {
    let req: FastSearchBatchParams = serde_json::from_value(params)?;
    let mut results_map: HashMap<usize, BatchItemResult> = HashMap::new();
    let mut grouped_text: HashMap<String, (PathBuf, Vec<CompiledBatchTextQuery>)> = HashMap::new();

    for q in req.queries {
        let q_type = q.q_type.to_ascii_lowercase();
        if q_type == "glob" || q_type == "find" {
            let pat = if q.pattern.is_empty() {
                ".".to_string()
            } else {
                q.pattern.clone()
            };
            let use_glob = q.use_glob.unwrap_or_else(|| {
                pat.contains('*')
                    || pat.contains('?')
                    || pat.contains('[')
                    || pat.contains(']')
                    || pat.contains('{')
                    || pat.contains('}')
            });
            let max_inline = q.max_matches.or(q.max_results).unwrap_or(30).min(80);
            let find_req = FastFindParams {
                path: q.path.clone(),
                pattern: Some(pat),
                glob: Some(use_glob),
                ext: q.ext,
                entry_type: q.entry_type,
                max_depth: q.max_depth,
                max_results: Some(max_inline),
                return_raw: Some(true),
            };
            match execute_fast_find(cache, find_req) {
                Ok(res) => {
                    let byte_limit = q.byte_limit.unwrap_or(600);
                    let mut items = Vec::new();
                    let mut used = 120usize;
                    let mut trunc = res.truncated;
                    for f in &res.files {
                        let cost = json_string_byte_len(f) + 2;
                        if used + cost > byte_limit {
                            trunc = true;
                            break;
                        }
                        items.push(f.clone());
                        used += cost;
                    }
                    let raw = res.raw_files.unwrap_or(res.files);
                    results_map.insert(
                        q.index,
                        BatchItemResult {
                            index: q.index,
                            q_type: "glob".into(),
                            total_found: None,
                            total_returned: Some(items.len()),
                            truncated: Some(trunc),
                            matches: None,
                            files: Some(items),
                            raw_lines: Some(raw.into_iter().take(MAX_RAW_LINES_SPILL).collect()),
                            error: None,
                        },
                    );
                }
                Err(e) => {
                    results_map.insert(
                        q.index,
                        BatchItemResult {
                            index: q.index,
                            q_type: "glob".into(),
                            total_found: None,
                            total_returned: None,
                            truncated: None,
                            matches: None,
                            files: None,
                            raw_lines: None,
                            error: Some(e.to_string()),
                        },
                    );
                }
            }
            continue;
        }

        // regex or text query
        let norm_type = if q_type == "text" { "text" } else { "regex" };
        if q.pattern.is_empty() {
            results_map.insert(
                q.index,
                BatchItemResult {
                    index: q.index,
                    q_type: norm_type.into(),
                    total_found: None,
                    total_returned: None,
                    truncated: None,
                    matches: None,
                    files: None,
                    raw_lines: None,
                    error: Some("O campo `pattern` é obrigatório.".into()),
                },
            );
            continue;
        }
        let target_path = PathBuf::from(&q.path);
        if !target_path.exists() {
            results_map.insert(
                q.index,
                BatchItemResult {
                    index: q.index,
                    q_type: norm_type.into(),
                    total_found: None,
                    total_returned: None,
                    truncated: None,
                    matches: None,
                    files: None,
                    raw_lines: None,
                    error: Some(format!("Caminho não encontrado: {}", q.path)),
                },
            );
            continue;
        }

        let fixed = q.fixed_strings.unwrap_or(false) || norm_type == "text";
        let compiled = match compile_query_matcher(&q.pattern, fixed, q.case_sensitive) {
            Ok(c) => c,
            Err(e) => {
                results_map.insert(
                    q.index,
                    BatchItemResult {
                        index: q.index,
                        q_type: norm_type.into(),
                        total_found: None,
                        total_returned: None,
                        truncated: None,
                        matches: None,
                        files: None,
                        raw_lines: None,
                        error: Some(e.to_string()),
                    },
                );
                continue;
            }
        };
        let glob_filter = match GlobFilter::from_value(q.glob.as_ref()) {
            Ok(g) => g,
            Err(e) => {
                results_map.insert(
                    q.index,
                    BatchItemResult {
                        index: q.index,
                        q_type: norm_type.into(),
                        total_found: None,
                        total_returned: None,
                        truncated: None,
                        matches: None,
                        files: None,
                        raw_lines: None,
                        error: Some(e.to_string()),
                    },
                );
                continue;
            }
        };

        let key = canonical_key(&target_path);
        let entry = grouped_text
            .entry(key)
            .or_insert_with(|| (target_path, Vec::new()));
        let literal_pattern = if fixed && (compiled.1 || q.pattern.is_ascii()) {
            Some((q.pattern.clone(), compiled.1))
        } else {
            None
        };
        entry.1.push(CompiledBatchTextQuery {
            orig_index: q.index,
            q_type: norm_type.into(),
            root_display: q.path,
            matcher: compiled.0,
            regex_str: compiled.2,
            literal_pattern,
            glob_filter,
            max_matches: q.max_matches.unwrap_or(60).clamp(1, 150),
            max_per_file: q.max_per_file.unwrap_or(15).clamp(1, 50),
            files_only: q.files_only.unwrap_or(false),
            byte_limit: q.byte_limit.unwrap_or(600),
        });
    }

    // Single-pass scan per canonical target root!
    for (_key, (root_path, queries)) in grouped_text {
        let q_count = queries.len();

        // Partition queries into fast SIMD AhoCorasick literal prefilters (CS & CI) and RegexSet
        let mut lit_cs_pats = Vec::new();
        let mut lit_cs_map = Vec::new();
        let mut lit_ci_pats = Vec::new();
        let mut lit_ci_map = Vec::new();
        let mut re_pats = Vec::new();
        let mut re_map = Vec::new();

        for (qi, q) in queries.iter().enumerate() {
            if let Some((ref pat, cs)) = q.literal_pattern {
                if cs {
                    lit_cs_pats.push(pat.as_str());
                    lit_cs_map.push(qi);
                } else {
                    lit_ci_pats.push(pat.as_str());
                    lit_ci_map.push(qi);
                }
            } else {
                re_pats.push(q.regex_str.as_str());
                re_map.push(qi);
            }
        }

        let ac_cs = if !lit_cs_pats.is_empty() {
            AhoCorasickBuilder::new().build(&lit_cs_pats).ok()
        } else {
            None
        };
        let ac_ci = if !lit_ci_pats.is_empty() {
            AhoCorasickBuilder::new()
                .ascii_case_insensitive(true)
                .build(&lit_ci_pats)
                .ok()
        } else {
            None
        };
        let re_set: Option<RegexSet> = if !re_pats.is_empty() {
            RegexSetBuilder::new(&re_pats)
                .multi_line(true)
                .crlf(true)
                .build()
                .ok()
        } else {
            None
        };

        let mut lit_cs_mask: u64 = 0;
        let mut lit_ci_mask: u64 = 0;
        let mut re_mask: u64 = 0;
        let use_bitmask = q_count <= 64;
        if use_bitmask {
            for &qi in &lit_cs_map {
                lit_cs_mask |= 1u64 << qi;
            }
            for &qi in &lit_ci_map {
                lit_ci_mask |= 1u64 << qi;
            }
            for &qi in &re_map {
                re_mask |= 1u64 << qi;
            }
        }

        let find_matching_queries = |text: &str, eligible: &[usize]| -> Vec<usize> {
            if use_bitmask {
                let mut elig_mask: u64 = 0;
                for &qi in eligible {
                    elig_mask |= 1u64 << qi;
                }
                let mut hit_mask: u64 = 0;

                let need_cs = elig_mask & lit_cs_mask;
                if need_cs != 0 {
                    if let Some(ref ac) = ac_cs {
                        for m in ac.find_overlapping_iter(text) {
                            let bit = 1u64 << lit_cs_map[m.pattern().as_usize()];
                            hit_mask |= bit;
                            if (hit_mask & need_cs) == need_cs {
                                break;
                            }
                        }
                    } else {
                        for &qi in &lit_cs_map {
                            if (need_cs & (1u64 << qi)) != 0 && queries[qi].matcher.is_match_str(text) {
                                hit_mask |= 1u64 << qi;
                            }
                        }
                    }
                }

                let need_ci = elig_mask & lit_ci_mask;
                if need_ci != 0 {
                    if let Some(ref ac) = ac_ci {
                        for m in ac.find_overlapping_iter(text) {
                            let bit = 1u64 << lit_ci_map[m.pattern().as_usize()];
                            hit_mask |= bit;
                            if (hit_mask & need_ci) == need_ci {
                                break;
                            }
                        }
                    } else {
                        for &qi in &lit_ci_map {
                            if (need_ci & (1u64 << qi)) != 0 && queries[qi].matcher.is_match_str(text) {
                                hit_mask |= 1u64 << qi;
                            }
                        }
                    }
                }

                let need_re = elig_mask & re_mask;
                if need_re != 0 {
                    if let Some(ref set) = re_set {
                        let hits = set.matches(text);
                        if hits.matched_any() {
                            for idx in hits.iter() {
                                hit_mask |= 1u64 << re_map[idx];
                            }
                        }
                    } else {
                        for &qi in &re_map {
                            if (need_re & (1u64 << qi)) != 0 && queries[qi].matcher.is_match_str(text) {
                                hit_mask |= 1u64 << qi;
                            }
                        }
                    }
                }

                let matched = hit_mask & elig_mask;
                if matched == 0 {
                    return Vec::new();
                }
                return eligible
                    .iter()
                    .copied()
                    .filter(|&qi| (matched & (1u64 << qi)) != 0)
                    .collect();
            }

            eligible
                .iter()
                .copied()
                .filter(|&qi| queries[qi].matcher.is_match_str(text))
                .collect()
        };

        let mut per_query_raw: Vec<Vec<String>> = vec![Vec::new(); q_count];

        if root_path.is_file() {
            let all_idx: Vec<usize> = (0..q_count).collect();
            if let Some(hits_vec) = with_file_bytes(&root_path, |bytes| {
                let text = String::from_utf8_lossy(bytes);
                let mut per_q = vec![Vec::new(); q_count];
                for qi in find_matching_queries(&text, &all_idx) {
                    let q = &queries[qi];
                    per_q[qi] = collect_file_matches(
                        &text,
                        &q.matcher,
                        None,
                        &q.root_display,
                        q.files_only,
                        q.max_per_file,
                    );
                }
                per_q
            }) {
                per_query_raw = hits_vec;
            }
        } else {
            let tree = match cache.get_or_walk(&root_path) {
                Ok(t) => t,
                Err(e) => {
                    for q in queries {
                        results_map.insert(
                            q.orig_index,
                            BatchItemResult {
                                index: q.orig_index,
                                q_type: q.q_type,
                                total_found: None,
                                total_returned: None,
                                truncated: None,
                                matches: None,
                                files: None,
                                raw_lines: None,
                                error: Some(e.to_string()),
                            },
                        );
                    }
                    continue;
                }
            };

            // Only scan files accepted by at least one query's glob filter
            let candidates: Vec<(&CachedEntry, Vec<usize>)> = tree
                .entries
                .iter()
                .filter_map(|e| {
                    if e.is_dir {
                        return None;
                    }
                    let eligible: Vec<usize> = queries
                        .iter()
                        .enumerate()
                        .filter(|(_, q)| q.glob_filter.matches(&e.rel_slash, &e.file_name))
                        .map(|(idx, _)| idx)
                        .collect();
                    if eligible.is_empty() {
                        None
                    } else {
                        Some((e, eligible))
                    }
                })
                .collect();

            // Parallel single-pass over candidate files; each file is read ONCE with live size validation
            let file_results: Vec<Vec<(usize, Vec<String>)>> = candidates
                .par_iter()
                .map(|(entry, eligible)| {
                    with_file_bytes(&entry.abs_path, |bytes| {
                        let text = String::from_utf8_lossy(bytes);
                        let matched_qs = find_matching_queries(&text, eligible);
                        if matched_qs.is_empty() {
                            return Vec::new();
                        }
                        let mut matched_pairs = Vec::with_capacity(matched_qs.len());
                        for qi in matched_qs {
                            let q = &queries[qi];
                            let hits = collect_file_matches(
                                &text,
                                &q.matcher,
                                Some(&entry.rel_native),
                                &entry.rel_native,
                                q.files_only,
                                q.max_per_file,
                            );
                            if !hits.is_empty() {
                                matched_pairs.push((qi, hits));
                            }
                        }
                        matched_pairs
                    })
                    .unwrap_or_default()
                })
                .collect();

            for pairs in file_results {
                for (qi, mut hits) in pairs {
                    per_query_raw[qi].append(&mut hits);
                }
            }
        }

        for (q, raw_lines) in queries.into_iter().zip(per_query_raw.into_iter()) {
            let packed = pack_search_matches(
                q.root_display,
                raw_lines,
                q.max_matches,
                q.byte_limit,
                false,
                true,
            );
            results_map.insert(
                q.orig_index,
                BatchItemResult {
                    index: q.orig_index,
                    q_type: q.q_type,
                    total_found: Some(packed.total_found),
                    total_returned: Some(packed.total_returned),
                    truncated: Some(packed.truncated),
                    matches: Some(packed.matches),
                    files: None,
                    raw_lines: packed.raw_lines,
                    error: None,
                },
            );
        }
    }

    let mut ordered: Vec<BatchItemResult> = results_map.into_values().collect();
    ordered.sort_by_key(|r| r.index);
    Ok(serde_json::json!({ "results": ordered }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn fast_find_and_single_pass_batch_search_work() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("alpha.mjs"), "export function unpackStruct() {}\nconst x = 1;\n").unwrap();
        fs::write(dir.path().join("beta.txt"), "hello world\nunpackStruct\n").unwrap();
        fs::write(dir.path().join("bin.dat"), b"unpackStruct\0binary\x01").unwrap();
        fs::create_dir_all(dir.path().join("node_modules")).unwrap();
        fs::write(dir.path().join("node_modules/ignored.mjs"), "unpackStruct").unwrap();

        let cache = DirIndexCache::new();
        let found = run_fast_find(
            &cache,
            serde_json::json!({
                "path": dir.path().to_string_lossy(),
                "ext": "mjs",
                "type": "file"
            }),
        )
        .unwrap();
        assert_eq!(found["totalReturned"], 1);
        assert_eq!(found["files"][0], "alpha.mjs");

        // Leading '-' pattern must never error
        let dash = run_fast_find(
            &cache,
            serde_json::json!({
                "path": dir.path().to_string_lossy(),
                "pattern": "--exec=calc"
            }),
        )
        .unwrap();
        assert_eq!(dash["totalReturned"], 0);

        // Second call hits warm cache
        assert!(cache.stats().hits >= 1);

        // Single-pass batch with glob filter and text + regex + find
        let batch = run_fast_search_batch(
            &cache,
            serde_json::json!({
                "queries": [
                    { "index": 0, "type": "text", "path": dir.path().to_string_lossy(), "pattern": "unpackStruct", "glob": "*.mjs" },
                    { "index": 1, "type": "regex", "path": dir.path().to_string_lossy(), "pattern": "hello\\s+world" },
                    { "index": 2, "type": "glob", "path": dir.path().to_string_lossy(), "pattern": "*.txt" }
                ]
            }),
        )
        .unwrap();
        let results = batch["results"].as_array().unwrap();
        assert_eq!(results.len(), 3);
        assert_eq!(results[0]["totalFound"], 1);
        assert!(results[0]["matches"][0].as_str().unwrap().contains("alpha.mjs:1:"));
        assert_eq!(results[1]["totalFound"], 1);
        assert!(results[1]["matches"][0].as_str().unwrap().contains("beta.txt:1:"));
        assert_eq!(results[2]["files"][0], "beta.txt");
    }

    #[test]
    fn dir_cache_invalidates_immediately_on_new_file() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("one.txt"), "TOKEN_A").unwrap();
        let cache = DirIndexCache::new();
        let r1 = run_fast_find(&cache, serde_json::json!({ "path": dir.path().to_string_lossy() })).unwrap();
        assert_eq!(r1["totalReturned"], 1);

        // Adding a file updates directory mtime; wait slightly on coarse filesystems only if needed
        std::thread::sleep(Duration::from_millis(20));
        fs::write(dir.path().join("two.txt"), "TOKEN_B").unwrap();
        let r2 = run_fast_find(&cache, serde_json::json!({ "path": dir.path().to_string_lossy() })).unwrap();
        assert_eq!(r2["totalReturned"], 2);
    }

    #[test]
    fn multiline_crlf_anchors_and_empty_file_inplace_edit_work() {
        let dir = tempdir().unwrap();
        let crlf_file = dir.path().join("win.txt");
        let empty_file = dir.path().join("editable.txt");
        fs::write(&crlf_file, "first line\r\nTARGET_LINE\r\nlast line\r\n").unwrap();
        fs::write(&empty_file, "").unwrap();

        let cache = DirIndexCache::new();
        // Warm cache while editable.txt is 0 bytes
        let s0 = run_fast_search(
            &cache,
            serde_json::json!({
                "path": dir.path().to_string_lossy(),
                "pattern": "^TARGET_LINE$",
                "filesOnly": true
            }),
        )
        .unwrap();
        assert_eq!(s0["totalFound"], 1);
        assert_eq!(s0["matches"][0], "win.txt");

        // Batch regex prefilter must also match ^TARGET_LINE$ on CRLF past line 1
        let b = run_fast_search_batch(
            &cache,
            serde_json::json!({
                "queries": [
                    { "index": 0, "type": "regex", "path": dir.path().to_string_lossy(), "pattern": "^TARGET_LINE$" }
                ]
            }),
        )
        .unwrap();
        assert_eq!(b["results"][0]["totalFound"], 1);

        // Edit 0-byte file in-place (without touching dir mtime): live size check must find new text
        fs::write(&empty_file, "NEW_INPLACE_TOKEN\r\n").unwrap();
        let s1 = run_fast_search(
            &cache,
            serde_json::json!({
                "path": dir.path().to_string_lossy(),
                "pattern": "^NEW_INPLACE_TOKEN$"
            }),
        )
        .unwrap();
        assert_eq!(s1["totalFound"], 1);
        assert!(s1["matches"][0].as_str().unwrap().contains("editable.txt:1:"));
    }
}
