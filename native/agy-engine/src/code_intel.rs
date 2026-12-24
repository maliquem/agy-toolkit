use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, UNIX_EPOCH};

use crate::protocol::{EngineError, EngineResult};
use crate::search::{CachedEntry, DirIndexCache};

const MAX_SOURCE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_RECOMP_TABLE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_CACHED_REPOS: usize = 8;
const SNAPSHOT_MAGIC: &[u8; 8] = b"AGYCIDX1";
const SNAPSHOT_VERSION: u32 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Lang {
    Rust,
    Cpp,
    JsTs,
    Python,
    PowerShell,
    Shader,
    GdScript,
    Recomp,
}

impl Lang {
    pub fn as_str(self) -> &'static str {
        match self {
            Lang::Rust => "rust",
            Lang::Cpp => "cpp",
            Lang::JsTs => "js_ts",
            Lang::Python => "python",
            Lang::PowerShell => "powershell",
            Lang::Shader => "shader",
            Lang::GdScript => "gdscript",
            Lang::Recomp => "recomp",
        }
    }

    pub fn from_tag(tag: u8) -> Option<Self> {
        match tag {
            1 => Some(Lang::Rust),
            2 => Some(Lang::Cpp),
            3 => Some(Lang::JsTs),
            4 => Some(Lang::Python),
            5 => Some(Lang::PowerShell),
            6 => Some(Lang::Shader),
            7 => Some(Lang::GdScript),
            8 => Some(Lang::Recomp),
            _ => None,
        }
    }

    pub fn to_tag(self) -> u8 {
        match self {
            Lang::Rust => 1,
            Lang::Cpp => 2,
            Lang::JsTs => 3,
            Lang::Python => 4,
            Lang::PowerShell => 5,
            Lang::Shader => 6,
            Lang::GdScript => 7,
            Lang::Recomp => 8,
        }
    }

    pub fn from_filter(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "rs" | "rust" => Some(Lang::Rust),
            "c" | "cc" | "cpp" | "cxx" | "h" | "hpp" | "c++" => Some(Lang::Cpp),
            "js" | "mjs" | "cjs" | "ts" | "tsx" | "jsx" | "js_ts" | "javascript" | "typescript" => {
                Some(Lang::JsTs)
            }
            "py" | "python" => Some(Lang::Python),
            "ps1" | "psm1" | "ps" | "powershell" => Some(Lang::PowerShell),
            "wgsl" | "hlsl" | "glsl" | "shader" | "vert" | "frag" | "comp" => Some(Lang::Shader),
            "gd" | "gdscript" => Some(Lang::GdScript),
            "recomp" | "sym" | "map" | "toml" => Some(Lang::Recomp),
            _ => None,
        }
    }

    pub fn detect(ext_lower: &str, rel_slash: &str) -> Option<Self> {
        match ext_lower {
            "rs" => Some(Lang::Rust),
            "c" | "cc" | "cpp" | "cxx" | "h" | "hh" | "hpp" | "inl" => Some(Lang::Cpp),
            "js" | "mjs" | "cjs" | "ts" | "tsx" | "jsx" => Some(Lang::JsTs),
            "py" => Some(Lang::Python),
            "ps1" | "psm1" => Some(Lang::PowerShell),
            "wgsl" | "hlsl" | "hlsli" | "glsl" | "vert" | "frag" | "comp" => Some(Lang::Shader),
            "gd" => Some(Lang::GdScript),
            "sym" | "map" => Some(Lang::Recomp),
            "toml" => {
                let lower = rel_slash.to_ascii_lowercase();
                let fname = lower.rsplit('/').next().unwrap_or(&lower);
                if matches!(
                    fname,
                    "cargo.toml" | "rustfmt.toml" | "clippy.toml" | "pyproject.toml"
                ) {
                    return None;
                }
                if lower.contains("recomp")
                    || lower.contains("sym")
                    || lower.contains("ovl")
                    || lower.contains("overlay")
                    || lower.contains("patch")
                    || lower.contains("func")
                    || lower.contains("ps1")
                    || lower.contains("ps2")
                    || lower.contains("elf")
                    || lower.contains("slus")
                    || lower.contains("slps")
                    || lower.contains("scus")
                    || lower.contains("sles")
                {
                    Some(Lang::Recomp)
                } else {
                    None
                }
            }
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SymKind {
    Function,
    Method,
    Struct,
    Class,
    Enum,
    Trait,
    Interface,
    TypeAlias,
    Const,
    Static,
    Module,
    Macro,
    Namespace,
    Signal,
    ShaderEntry,
    ShaderBuffer,
    RecompFunc,
    RecompAddr,
    McpTool,
}

impl SymKind {
    pub fn as_str(self) -> &'static str {
        match self {
            SymKind::Function => "function",
            SymKind::Method => "method",
            SymKind::Struct => "struct",
            SymKind::Class => "class",
            SymKind::Enum => "enum",
            SymKind::Trait => "trait",
            SymKind::Interface => "interface",
            SymKind::TypeAlias => "type",
            SymKind::Const => "const",
            SymKind::Static => "static",
            SymKind::Module => "mod",
            SymKind::Macro => "macro",
            SymKind::Namespace => "namespace",
            SymKind::Signal => "signal",
            SymKind::ShaderEntry => "shader_entry",
            SymKind::ShaderBuffer => "shader_buffer",
            SymKind::RecompFunc => "recomp_func",
            SymKind::RecompAddr => "recomp_addr",
            SymKind::McpTool => "mcp_tool",
        }
    }

    fn to_tag(self) -> u8 {
        match self {
            SymKind::Function => 1,
            SymKind::Method => 2,
            SymKind::Struct => 3,
            SymKind::Class => 4,
            SymKind::Enum => 5,
            SymKind::Trait => 6,
            SymKind::Interface => 7,
            SymKind::TypeAlias => 8,
            SymKind::Const => 9,
            SymKind::Static => 10,
            SymKind::Module => 11,
            SymKind::Macro => 12,
            SymKind::Namespace => 13,
            SymKind::Signal => 14,
            SymKind::ShaderEntry => 15,
            SymKind::ShaderBuffer => 16,
            SymKind::RecompFunc => 17,
            SymKind::RecompAddr => 18,
            SymKind::McpTool => 19,
        }
    }

    fn from_tag(tag: u8) -> Option<Self> {
        match tag {
            1 => Some(SymKind::Function),
            2 => Some(SymKind::Method),
            3 => Some(SymKind::Struct),
            4 => Some(SymKind::Class),
            5 => Some(SymKind::Enum),
            6 => Some(SymKind::Trait),
            7 => Some(SymKind::Interface),
            8 => Some(SymKind::TypeAlias),
            9 => Some(SymKind::Const),
            10 => Some(SymKind::Static),
            11 => Some(SymKind::Module),
            12 => Some(SymKind::Macro),
            13 => Some(SymKind::Namespace),
            14 => Some(SymKind::Signal),
            15 => Some(SymKind::ShaderEntry),
            16 => Some(SymKind::ShaderBuffer),
            17 => Some(SymKind::RecompFunc),
            18 => Some(SymKind::RecompAddr),
            19 => Some(SymKind::McpTool),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RefKind {
    Call,
    Import,
    TypeOrRef,
    Test,
}

impl RefKind {
    pub fn as_str(self) -> &'static str {
        match self {
            RefKind::Call => "call",
            RefKind::Import => "import",
            RefKind::TypeOrRef => "type_or_ref",
            RefKind::Test => "test",
        }
    }

    fn to_tag(self) -> u8 {
        match self {
            RefKind::Call => 1,
            RefKind::Import => 2,
            RefKind::TypeOrRef => 3,
            RefKind::Test => 4,
        }
    }

    fn from_tag(tag: u8) -> Option<Self> {
        match tag {
            1 => Some(RefKind::Call),
            2 => Some(RefKind::Import),
            3 => Some(RefKind::TypeOrRef),
            4 => Some(RefKind::Test),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FfiKind {
    RustExternExport,
    RustExternImport,
    CppExternExport,
    CppExternDecl,
    RustDispatchOp,
    JsEngineCall,
    McpToolDecl,
    McpToolHandler,
    PyCtypesRef,
}

impl FfiKind {
    pub fn as_str(self) -> &'static str {
        match self {
            FfiKind::RustExternExport => "rust_extern_export",
            FfiKind::RustExternImport => "rust_extern_import",
            FfiKind::CppExternExport => "cpp_extern_export",
            FfiKind::CppExternDecl => "cpp_extern_decl",
            FfiKind::RustDispatchOp => "rust_dispatch_op",
            FfiKind::JsEngineCall => "js_engine_call",
            FfiKind::McpToolDecl => "mcp_tool_decl",
            FfiKind::McpToolHandler => "mcp_tool_handler",
            FfiKind::PyCtypesRef => "py_ctypes_ref",
        }
    }

    fn to_tag(self) -> u8 {
        match self {
            FfiKind::RustExternExport => 1,
            FfiKind::RustExternImport => 2,
            FfiKind::CppExternExport => 3,
            FfiKind::CppExternDecl => 4,
            FfiKind::RustDispatchOp => 5,
            FfiKind::JsEngineCall => 6,
            FfiKind::McpToolDecl => 7,
            FfiKind::McpToolHandler => 8,
            FfiKind::PyCtypesRef => 9,
        }
    }

    fn from_tag(tag: u8) -> Option<Self> {
        match tag {
            1 => Some(FfiKind::RustExternExport),
            2 => Some(FfiKind::RustExternImport),
            3 => Some(FfiKind::CppExternExport),
            4 => Some(FfiKind::CppExternDecl),
            5 => Some(FfiKind::RustDispatchOp),
            6 => Some(FfiKind::JsEngineCall),
            7 => Some(FfiKind::McpToolDecl),
            8 => Some(FfiKind::McpToolHandler),
            9 => Some(FfiKind::PyCtypesRef),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HazardCounts {
    pub unsafe_cnt: u16,
    pub unwrap_cnt: u16,
    pub panic_cnt: u16,
    pub console_cnt: u16,
}

impl HazardCounts {
    pub fn add_assign(&mut self, other: HazardCounts) {
        self.unsafe_cnt = self.unsafe_cnt.saturating_add(other.unsafe_cnt);
        self.unwrap_cnt = self.unwrap_cnt.saturating_add(other.unwrap_cnt);
        self.panic_cnt = self.panic_cnt.saturating_add(other.panic_cnt);
        self.console_cnt = self.console_cnt.saturating_add(other.console_cnt);
    }

    pub fn total(&self) -> u32 {
        self.unsafe_cnt as u32
            + self.unwrap_cnt as u32
            + self.panic_cnt as u32
            + self.console_cnt as u32
    }
}

#[derive(Debug, Clone)]
pub struct SymbolDef {
    pub name: String,
    pub qualified: String,
    pub kind: SymKind,
    pub start_line: u32,
    pub end_line: u32,
    pub exported: bool,
    pub is_test: bool,
    pub branch_count: u16,
    pub hazards: HazardCounts,
    pub signature: String,
    pub doc: String,
}

impl SymbolDef {
    pub fn line_count(&self) -> u32 {
        self.end_line.saturating_sub(self.start_line) + 1
    }

    pub fn handle(&self, rel_slash: &str) -> String {
        format!("{}:{}:{}", rel_slash, self.start_line, self.name)
    }
}

#[derive(Debug, Clone, Copy)]
pub struct RefSite {
    pub line: u32,
    pub kind: RefKind,
    pub enclosing_sym: u32,
}

#[derive(Debug, Clone)]
pub struct ImportRef {
    pub line: u32,
    pub target: String,
    pub raw: String,
}

#[derive(Debug, Clone)]
pub struct FfiItem {
    pub kind: FfiKind,
    pub name: String,
    pub line: u32,
    pub detail: String,
}

#[derive(Debug, Clone)]
pub struct RecompSym {
    pub addr: u64,
    pub name: String,
    pub kind: String,
    pub line: u32,
    pub is_stub: bool,
}

#[derive(Debug, Clone)]
pub struct IndexedFile {
    pub rel_slash: String,
    pub lang: Lang,
    pub mtime_ns: u64,
    pub size: u64,
    pub line_count: u32,
    pub symbols: Vec<SymbolDef>,
    pub imports: Vec<ImportRef>,
    pub refs: Vec<(String, Vec<RefSite>)>,
    pub ffi_items: Vec<FfiItem>,
    pub recomp_syms: Vec<RecompSym>,
    pub file_hazards: HazardCounts,
}

impl IndexedFile {
    pub fn find_enclosing_sym_idx(&self, line_1based: u32) -> Option<usize> {
        // Choose the innermost symbol spanning line_1based
        let mut best: Option<(usize, u32)> = None;
        for (i, s) in self.symbols.iter().enumerate() {
            if s.start_line > line_1based {
                break;
            }
            if line_1based <= s.end_line {
                let span = s.end_line.saturating_sub(s.start_line);
                if best.map_or(true, |(_, best_span)| span <= best_span) {
                    best = Some((i, span));
                }
            }
        }
        best.map(|(i, _)| i)
    }
}

#[derive(Debug)]
pub struct RepoCodeIndex {
    pub root: PathBuf,
    pub files: Vec<IndexedFile>,
    pub file_by_rel: HashMap<String, usize>,
    pub file_by_rel_lower: HashMap<String, usize>,
    pub sym_by_name: HashMap<String, Vec<(usize, usize)>>,
    pub sym_by_lower: HashMap<String, Vec<(usize, usize)>>,
    pub ident_to_files: HashMap<String, Vec<(usize, usize)>>,
    pub ffi_by_name: HashMap<String, Vec<(usize, usize)>>,
    pub recomp_by_addr: HashMap<u64, Vec<(usize, usize)>>,
    pub skipped: HashMap<String, (u64, u64)>,
    pub disk_cache_loaded: bool,
    pub last_reparse_count: usize,
    pub last_reuse_count: usize,
}

impl RepoCodeIndex {
    fn from_files(
        root: PathBuf,
        files: Vec<IndexedFile>,
        skipped: HashMap<String, (u64, u64)>,
        disk_cache_loaded: bool,
        last_reparse_count: usize,
        last_reuse_count: usize,
    ) -> Self {
        let mut file_by_rel = HashMap::with_capacity(files.len());
        let mut file_by_rel_lower = HashMap::with_capacity(files.len());
        let mut sym_by_name: HashMap<String, Vec<(usize, usize)>> = HashMap::new();
        let mut sym_by_lower: HashMap<String, Vec<(usize, usize)>> = HashMap::new();
        let mut ident_to_files: HashMap<String, Vec<(usize, usize)>> = HashMap::new();
        let mut ffi_by_name: HashMap<String, Vec<(usize, usize)>> = HashMap::new();
        let mut recomp_by_addr: HashMap<u64, Vec<(usize, usize)>> = HashMap::new();

        for (fi, f) in files.iter().enumerate() {
            file_by_rel.insert(f.rel_slash.clone(), fi);
            file_by_rel_lower.insert(f.rel_slash.to_ascii_lowercase(), fi);
            for (si, s) in f.symbols.iter().enumerate() {
                sym_by_name.entry(s.name.clone()).or_default().push((fi, si));
                let low = s.name.to_ascii_lowercase();
                sym_by_lower.entry(low).or_default().push((fi, si));
                if s.qualified != s.name {
                    sym_by_name
                        .entry(s.qualified.clone())
                        .or_default()
                        .push((fi, si));
                    sym_by_lower
                        .entry(s.qualified.to_ascii_lowercase())
                        .or_default()
                        .push((fi, si));
                }
            }
            for (ri, (ident, _)) in f.refs.iter().enumerate() {
                ident_to_files
                    .entry(ident.clone())
                    .or_default()
                    .push((fi, ri));
            }
            for (ffi_i, item) in f.ffi_items.iter().enumerate() {
                ffi_by_name
                    .entry(item.name.clone())
                    .or_default()
                    .push((fi, ffi_i));
            }
            for (rci, rs) in f.recomp_syms.iter().enumerate() {
                recomp_by_addr
                    .entry(rs.addr)
                    .or_default()
                    .push((fi, rci));
            }
        }

        Self {
            root,
            files,
            file_by_rel,
            file_by_rel_lower,
            sym_by_name,
            sym_by_lower,
            ident_to_files,
            ffi_by_name,
            recomp_by_addr,
            skipped,
            disk_cache_loaded,
            last_reparse_count,
            last_reuse_count,
        }
    }

    pub fn total_symbols(&self) -> usize {
        self.files.iter().map(|f| f.symbols.len()).sum()
    }

    /// Resolves relative paths, `./`-prefixed paths, repo-prefixed absolute paths,
    /// and Windows case/backslash variants to an indexed file index.
    pub fn lookup_file_idx(&self, raw: &str) -> Option<usize> {
        let mut s = raw.trim().replace('\\', "/");
        if s.is_empty() {
            return None;
        }
        // Strip canonical root prefix if caller supplied an absolute path inside the repo
        let root_slash = self.root.to_string_lossy().replace('\\', "/");
        let root_clean = root_slash
            .strip_prefix("//?/")
            .unwrap_or(&root_slash)
            .trim_end_matches('/');
        let s_clean = s.strip_prefix("//?/").unwrap_or(&s).to_string();
        if cfg!(windows) {
            let s_low = s_clean.to_ascii_lowercase();
            let r_low = root_clean.to_ascii_lowercase();
            if s_low.starts_with(&r_low) && s_clean.as_bytes().get(r_low.len()) == Some(&b'/') {
                s = s_clean[r_low.len() + 1..].to_string();
            } else {
                s = s_clean;
            }
        } else if let Some(rest) = s_clean.strip_prefix(root_clean) {
            if let Some(rel) = rest.strip_prefix('/') {
                s = rel.to_string();
            }
        }
        while let Some(rest) = s.strip_prefix("./") {
            s = rest.to_string();
        }
        if let Some(&fi) = self.file_by_rel.get(&s) {
            return Some(fi);
        }
        if cfg!(windows) {
            if let Some(&fi) = self.file_by_rel_lower.get(&s.to_ascii_lowercase()) {
                return Some(fi);
            }
        }
        None
    }
}

struct CodeCacheInner {
    repos: HashMap<String, (Arc<RepoCodeIndex>, Instant)>,
    hits: u64,
    misses: u64,
}

pub struct CodeIndexCache {
    inner: Mutex<CodeCacheInner>,
    cache_dir_override: Option<PathBuf>,
}

impl CodeIndexCache {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(CodeCacheInner {
                repos: HashMap::new(),
                hits: 0,
                misses: 0,
            }),
            cache_dir_override: None,
        }
    }

    #[cfg(test)]
    pub fn with_cache_dir(dir: PathBuf) -> Self {
        Self {
            inner: Mutex::new(CodeCacheInner {
                repos: HashMap::new(),
                hits: 0,
                misses: 0,
            }),
            cache_dir_override: Some(dir),
        }
    }

    fn snapshot_path(&self, key: &str) -> PathBuf {
        let h = fnv1a_64(key.as_bytes());
        let base = self
            .cache_dir_override
            .clone()
            .unwrap_or_else(code_cache_dir);
        base.join(format!("{h:016x}.idx"))
    }

    pub fn stats(&self) -> (u64, u64, usize) {
        self.inner
            .lock()
            .map(|g| (g.hits, g.misses, g.repos.len()))
            .unwrap_or_default()
    }

    pub fn get_or_update(
        &self,
        dir_cache: &DirIndexCache,
        root: &Path,
    ) -> EngineResult<Arc<RepoCodeIndex>> {
        if !root.exists() {
            return Err(EngineError::InvalidInput(format!(
                "Caminho não encontrado: {}",
                root.display()
            )));
        }
        let canon = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let key = canonical_root_key(&canon);
        let tree = dir_cache.get_or_walk(&canon)?;

        // Gather candidate entries supported by our 8 language families
        let candidates: Vec<(&CachedEntry, Lang)> = tree
            .entries
            .iter()
            .filter_map(|e| {
                if e.is_dir {
                    return None;
                }
                if is_excluded_code_path(&e.rel_slash) {
                    return None;
                }
                let lang = Lang::detect(&e.ext_lower, &e.rel_slash)?;
                Some((e, lang))
            })
            .collect();

        // Pull existing in-memory index if present; otherwise try disk snapshot
        let existing_mem = {
            let guard = self
                .inner
                .lock()
                .map_err(|_| EngineError::Other("code cache lock poisoned".into()))?;
            guard.repos.get(&key).map(|(idx, _)| Arc::clone(idx))
        };

        let mut disk_loaded = false;
        let prev_skipped: HashMap<String, (u64, u64)>;
        let base_map: HashMap<String, IndexedFile> = if let Some(ref mem) = existing_mem {
            // Fast path: check both indexed files and previously skipped (oversized/binary) files
            if mem.files.len() + mem.skipped.len() == candidates.len() {
                let all_match = candidates.par_iter().all(|(entry, lang)| {
                    let Some((mtime_ns, size)) = stat_mtime_size(&entry.abs_path) else {
                        return false;
                    };
                    if let Some(&fi) = mem.file_by_rel.get(&entry.rel_slash) {
                        let cached = &mem.files[fi];
                        return cached.lang == *lang
                            && cached.mtime_ns == mtime_ns
                            && cached.size == size;
                    }
                    if let Some(&(sm, ss)) = mem.skipped.get(&entry.rel_slash) {
                        return sm == mtime_ns && ss == size;
                    }
                    false
                });
                if all_match {
                    if let Ok(mut g) = self.inner.lock() {
                        g.hits += 1;
                        if let Some(slot) = g.repos.get_mut(&key) {
                            slot.1 = Instant::now();
                        }
                    }
                    return Ok(Arc::clone(mem));
                }
            }
            prev_skipped = mem.skipped.clone();
            mem.files
                .iter()
                .map(|f| (f.rel_slash.clone(), f.clone()))
                .collect()
        } else {
            prev_skipped = HashMap::new();
            let snap_path = self.snapshot_path(&key);
            if let Some(loaded) = load_snapshot(&snap_path) {
                disk_loaded = true;
                loaded
                    .into_iter()
                    .map(|f| (f.rel_slash.clone(), f))
                    .collect()
            } else {
                HashMap::new()
            }
        };

        // Incremental stat + parallel parse for changed/new files
        enum PlanItem<'a> {
            Reuse(IndexedFile),
            Parse(&'a CachedEntry, Lang, u64, u64),
        }

        let mut plan: Vec<PlanItem<'_>> = Vec::with_capacity(candidates.len());
        let mut skipped: HashMap<String, (u64, u64)> = HashMap::new();
        let mut reuse_count = 0usize;

        for (entry, lang) in &candidates {
            let Some((mtime_ns, size)) = stat_mtime_size(&entry.abs_path) else {
                continue;
            };
            let max_bytes = if *lang == Lang::Recomp {
                MAX_RECOMP_TABLE_BYTES
            } else {
                MAX_SOURCE_BYTES
            };
            if size > max_bytes {
                skipped.insert(entry.rel_slash.clone(), (mtime_ns, size));
                continue;
            }
            if let Some(&(sm, ss)) = prev_skipped.get(&entry.rel_slash) {
                if sm == mtime_ns && ss == size {
                    skipped.insert(entry.rel_slash.clone(), (mtime_ns, size));
                    continue;
                }
            }
            if let Some(prev) = base_map.get(&entry.rel_slash) {
                if prev.mtime_ns == mtime_ns && prev.size == size && prev.lang == *lang {
                    reuse_count += 1;
                    plan.push(PlanItem::Reuse(prev.clone()));
                    continue;
                }
            }
            plan.push(PlanItem::Parse(entry, *lang, mtime_ns, size));
        }

        enum ParseOutcome {
            Indexed(IndexedFile, bool), // (file, was_reparsed)
            Skipped(String, u64, u64),
        }

        let outcomes: Vec<ParseOutcome> = plan
            .into_par_iter()
            .filter_map(|item| match item {
                PlanItem::Reuse(f) => Some(ParseOutcome::Indexed(f, false)),
                PlanItem::Parse(entry, lang, mtime_ns, size) => {
                    let bytes = fs::read(&entry.abs_path).ok()?;
                    // Skip binary/UTF-16 files containing NUL bytes in first 4 KB
                    let probe = &bytes[..bytes.len().min(4096)];
                    if probe.contains(&0) {
                        return Some(ParseOutcome::Skipped(
                            entry.rel_slash.clone(),
                            mtime_ns,
                            size,
                        ));
                    }
                    let text = String::from_utf8_lossy(&bytes);
                    Some(ParseOutcome::Indexed(
                        parse_source_file(&entry.rel_slash, lang, &text, mtime_ns, size),
                        true,
                    ))
                }
            })
            .collect();

        let mut files = Vec::with_capacity(outcomes.len());
        let mut reparse_count = 0usize;
        for out in outcomes {
            match out {
                ParseOutcome::Indexed(f, reparsed) => {
                    if reparsed {
                        reparse_count += 1;
                    }
                    files.push(f);
                }
                ParseOutcome::Skipped(rel, m, s) => {
                    skipped.insert(rel, (m, s));
                }
            }
        }
        files.sort_by(|a, b| a.rel_slash.cmp(&b.rel_slash));

        let deleted_any = base_map.len() > reuse_count;
        let changed = reparse_count > 0 || deleted_any || (!disk_loaded && !files.is_empty());

        if changed {
            let snap_path = self.snapshot_path(&key);
            let _ = save_snapshot(&snap_path, &files);
        }

        let built = Arc::new(RepoCodeIndex::from_files(
            canon,
            files,
            skipped,
            disk_loaded,
            reparse_count,
            reuse_count,
        ));

        if let Ok(mut g) = self.inner.lock() {
            if existing_mem.is_none() && disk_loaded && reparse_count == 0 && !deleted_any {
                g.hits += 1;
            } else {
                g.misses += 1;
            }
            if g.repos.len() >= MAX_CACHED_REPOS && !g.repos.contains_key(&key) {
                if let Some(oldest) = g
                    .repos
                    .iter()
                    .min_by_key(|(_, (_, ts))| *ts)
                    .map(|(k, _)| k.clone())
                {
                    g.repos.remove(&oldest);
                }
            }
            g.repos.insert(key, (Arc::clone(&built), Instant::now()));
        }

        Ok(built)
    }
}

impl Default for CodeIndexCache {
    fn default() -> Self {
        Self::new()
    }
}

pub fn is_test_path(rel_slash: &str) -> bool {
    let lower = rel_slash.to_ascii_lowercase();
    lower.contains("/test/")
        || lower.contains("/tests/")
        || lower.contains("/__tests__/")
        || lower.starts_with("test/")
        || lower.starts_with("tests/")
        || lower.ends_with(".test.mjs")
        || lower.ends_with(".test.js")
        || lower.ends_with(".test.ts")
        || lower.ends_with(".spec.js")
        || lower.ends_with(".spec.ts")
        || lower.ends_with("_test.rs")
        || lower.ends_with("_test.cpp")
        || lower.ends_with("_test.py")
        || lower.rsplit('/').next().is_some_and(|f| f.starts_with("test_"))
}

fn is_excluded_code_path(rel_slash: &str) -> bool {
    let lower = rel_slash.to_ascii_lowercase();
    let parts: Vec<&str> = lower.split('/').collect();
    if parts.len() > 1 {
        for seg in &parts[..parts.len() - 1] {
            if matches!(
                *seg,
                ".git"
                    | "node_modules"
                    | "target"
                    | "dist"
                    | "build"
                    | "build-dev"
                    | "build-pgogen"
                    | "_deps"
                    | "vendor"
                    | "third_party"
                    | ".venv"
                    | "__pycache__"
                    | ".next"
            ) {
                return true;
            }
        }
    }
    lower.ends_with(".min.js") || lower.ends_with(".bundle.js")
}

fn canonical_root_key(path: &Path) -> String {
    let s = path.to_string_lossy().to_string();
    if cfg!(windows) {
        s.to_ascii_lowercase()
    } else {
        s
    }
}

fn stat_mtime_size(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::metadata(path).ok()?;
    let size = meta.len();
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    Some((mtime_ns, size))
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn crc32_table() -> &'static [u32; 256] {
    static TABLE: OnceLock<[u32; 256]> = OnceLock::new();
    TABLE.get_or_init(|| {
        let mut tbl = [0u32; 256];
        for (i, slot) in tbl.iter_mut().enumerate() {
            let mut c = i as u32;
            for _ in 0..8 {
                c = if (c & 1) != 0 {
                    (c >> 1) ^ 0xEDB8_8320
                } else {
                    c >> 1
                };
            }
            *slot = c;
        }
        tbl
    })
}

fn crc32_ieee(data: &[u8]) -> u32 {
    let tbl = crc32_table();
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in data {
        crc = tbl[((crc ^ b as u32) & 0xFF) as usize] ^ (crc >> 8);
    }
    !crc
}

fn code_cache_dir() -> PathBuf {
    if let Ok(override_dir) = std::env::var("AGY_CODE_CACHE_DIR") {
        if !override_dir.trim().is_empty() {
            return PathBuf::from(override_dir);
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return PathBuf::from(local).join("agy-toolkit").join("code-index");
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        return PathBuf::from(home)
            .join(".cache")
            .join("agy-toolkit")
            .join("code-index");
    }
    std::env::temp_dir().join("agy-toolkit-code-index")
}

// ---------- Compact Binary Snapshot Codec (zero-cc, CRC32 + atomic rename) ----------

fn put_u16(buf: &mut Vec<u8>, v: u16) {
    buf.extend_from_slice(&v.to_le_bytes());
}
fn put_u32(buf: &mut Vec<u8>, v: u32) {
    buf.extend_from_slice(&v.to_le_bytes());
}
fn put_u64(buf: &mut Vec<u8>, v: u64) {
    buf.extend_from_slice(&v.to_le_bytes());
}
fn put_str(buf: &mut Vec<u8>, s: &str) {
    let b = s.as_bytes();
    put_u32(buf, b.len() as u32);
    buf.extend_from_slice(b);
}

struct BinReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }
    fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }
    fn read_count(&mut self, min_elem_bytes: usize) -> Option<usize> {
        let n = self.read_u32()? as usize;
        if min_elem_bytes > 0 && n > self.remaining() / min_elem_bytes {
            return None;
        }
        Some(n)
    }
    fn read_u8(&mut self) -> Option<u8> {
        let b = *self.data.get(self.pos)?;
        self.pos += 1;
        Some(b)
    }
    fn read_u16(&mut self) -> Option<u16> {
        let s = self.data.get(self.pos..self.pos + 2)?;
        self.pos += 2;
        Some(u16::from_le_bytes([s[0], s[1]]))
    }
    fn read_u32(&mut self) -> Option<u32> {
        let s = self.data.get(self.pos..self.pos + 4)?;
        self.pos += 4;
        Some(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
    }
    fn read_u64(&mut self) -> Option<u64> {
        let s = self.data.get(self.pos..self.pos + 8)?;
        self.pos += 8;
        Some(u64::from_le_bytes([
            s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7],
        ]))
    }
    fn read_str(&mut self) -> Option<String> {
        let len = self.read_u32()? as usize;
        let s = self.data.get(self.pos..self.pos + len)?;
        self.pos += len;
        String::from_utf8(s.to_vec()).ok()
    }
}

fn encode_snapshot(files: &[IndexedFile]) -> Vec<u8> {
    let mut payload = Vec::with_capacity(files.len() * 512);
    put_u32(&mut payload, files.len() as u32);
    for f in files {
        put_str(&mut payload, &f.rel_slash);
        payload.push(f.lang.to_tag());
        put_u64(&mut payload, f.mtime_ns);
        put_u64(&mut payload, f.size);
        put_u32(&mut payload, f.line_count);
        put_u16(&mut payload, f.file_hazards.unsafe_cnt);
        put_u16(&mut payload, f.file_hazards.unwrap_cnt);
        put_u16(&mut payload, f.file_hazards.panic_cnt);
        put_u16(&mut payload, f.file_hazards.console_cnt);

        put_u32(&mut payload, f.symbols.len() as u32);
        for s in &f.symbols {
            put_str(&mut payload, &s.name);
            put_str(&mut payload, &s.qualified);
            payload.push(s.kind.to_tag());
            put_u32(&mut payload, s.start_line);
            put_u32(&mut payload, s.end_line);
            let flags = (s.exported as u8) | ((s.is_test as u8) << 1);
            payload.push(flags);
            put_u16(&mut payload, s.branch_count);
            put_u16(&mut payload, s.hazards.unsafe_cnt);
            put_u16(&mut payload, s.hazards.unwrap_cnt);
            put_u16(&mut payload, s.hazards.panic_cnt);
            put_u16(&mut payload, s.hazards.console_cnt);
            put_str(&mut payload, &s.signature);
            put_str(&mut payload, &s.doc);
        }

        put_u32(&mut payload, f.imports.len() as u32);
        for imp in &f.imports {
            put_u32(&mut payload, imp.line);
            put_str(&mut payload, &imp.target);
            put_str(&mut payload, &imp.raw);
        }

        put_u32(&mut payload, f.refs.len() as u32);
        for (ident, sites) in &f.refs {
            put_str(&mut payload, ident);
            put_u32(&mut payload, sites.len() as u32);
            for st in sites {
                put_u32(&mut payload, st.line);
                payload.push(st.kind.to_tag());
                put_u32(&mut payload, st.enclosing_sym);
            }
        }

        put_u32(&mut payload, f.ffi_items.len() as u32);
        for fi in &f.ffi_items {
            payload.push(fi.kind.to_tag());
            put_str(&mut payload, &fi.name);
            put_u32(&mut payload, fi.line);
            put_str(&mut payload, &fi.detail);
        }

        put_u32(&mut payload, f.recomp_syms.len() as u32);
        for rs in &f.recomp_syms {
            put_u64(&mut payload, rs.addr);
            put_str(&mut payload, &rs.name);
            put_str(&mut payload, &rs.kind);
            put_u32(&mut payload, rs.line);
            payload.push(rs.is_stub as u8);
        }
    }

    let crc = crc32_ieee(&payload);
    let mut out = Vec::with_capacity(16 + payload.len());
    out.extend_from_slice(SNAPSHOT_MAGIC);
    put_u32(&mut out, SNAPSHOT_VERSION);
    put_u32(&mut out, crc);
    out.extend_from_slice(&payload);
    out
}

fn decode_snapshot(raw: &[u8]) -> Option<Vec<IndexedFile>> {
    if raw.len() < 16 || &raw[0..8] != SNAPSHOT_MAGIC {
        return None;
    }
    let ver = u32::from_le_bytes([raw[8], raw[9], raw[10], raw[11]]);
    if ver != SNAPSHOT_VERSION {
        return None;
    }
    let expected_crc = u32::from_le_bytes([raw[12], raw[13], raw[14], raw[15]]);
    let payload = &raw[16..];
    if crc32_ieee(payload) != expected_crc {
        return None;
    }

    let mut r = BinReader::new(payload);
    let file_count = r.read_count(24)?;
    let mut files = Vec::with_capacity(file_count.min(4096));
    for _ in 0..file_count {
        let rel_slash = r.read_str()?;
        let lang = Lang::from_tag(r.read_u8()?)?;
        let mtime_ns = r.read_u64()?;
        let size = r.read_u64()?;
        let line_count = r.read_u32()?;
        let file_hazards = HazardCounts {
            unsafe_cnt: r.read_u16()?,
            unwrap_cnt: r.read_u16()?,
            panic_cnt: r.read_u16()?,
            console_cnt: r.read_u16()?,
        };

        let sym_count = r.read_count(16)?;
        let mut symbols = Vec::with_capacity(sym_count.min(1024));
        for _ in 0..sym_count {
            let name = r.read_str()?;
            let qualified = r.read_str()?;
            let kind = SymKind::from_tag(r.read_u8()?)?;
            let start_line = r.read_u32()?;
            let end_line = r.read_u32()?;
            let flags = r.read_u8()?;
            let branch_count = r.read_u16()?;
            let hazards = HazardCounts {
                unsafe_cnt: r.read_u16()?,
                unwrap_cnt: r.read_u16()?,
                panic_cnt: r.read_u16()?,
                console_cnt: r.read_u16()?,
            };
            let signature = r.read_str()?;
            let doc = r.read_str()?;
            symbols.push(SymbolDef {
                name,
                qualified,
                kind,
                start_line,
                end_line,
                exported: (flags & 1) != 0,
                is_test: (flags & 2) != 0,
                branch_count,
                hazards,
                signature,
                doc,
            });
        }

        let imp_count = r.read_count(8)?;
        let mut imports = Vec::with_capacity(imp_count.min(512));
        for _ in 0..imp_count {
            imports.push(ImportRef {
                line: r.read_u32()?,
                target: r.read_str()?,
                raw: r.read_str()?,
            });
        }

        let ref_count = r.read_count(8)?;
        let mut refs = Vec::with_capacity(ref_count.min(2048));
        for _ in 0..ref_count {
            let ident = r.read_str()?;
            let site_count = r.read_count(9)?;
            let mut sites = Vec::with_capacity(site_count.min(512));
            for _ in 0..site_count {
                sites.push(RefSite {
                    line: r.read_u32()?,
                    kind: RefKind::from_tag(r.read_u8()?)?,
                    enclosing_sym: r.read_u32()?,
                });
            }
            refs.push((ident, sites));
        }

        let ffi_count = r.read_count(9)?;
        let mut ffi_items = Vec::with_capacity(ffi_count.min(256));
        for _ in 0..ffi_count {
            ffi_items.push(FfiItem {
                kind: FfiKind::from_tag(r.read_u8()?)?,
                name: r.read_str()?,
                line: r.read_u32()?,
                detail: r.read_str()?,
            });
        }

        let rc_count = r.read_count(13)?;
        let mut recomp_syms = Vec::with_capacity(rc_count.min(2048));
        for _ in 0..rc_count {
            recomp_syms.push(RecompSym {
                addr: r.read_u64()?,
                name: r.read_str()?,
                kind: r.read_str()?,
                line: r.read_u32()?,
                is_stub: r.read_u8()? != 0,
            });
        }

        files.push(IndexedFile {
            rel_slash,
            lang,
            mtime_ns,
            size,
            line_count,
            symbols,
            imports,
            refs,
            ffi_items,
            recomp_syms,
            file_hazards,
        });
    }
    Some(files)
}

fn load_snapshot(path: &Path) -> Option<Vec<IndexedFile>> {
    let bytes = fs::read(path).ok()?;
    decode_snapshot(&bytes)
}

fn save_snapshot(path: &Path, files: &[IndexedFile]) -> EngineResult<()> {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let encoded = encode_snapshot(files);
    let pid = std::process::id();
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("idx.tmp.{pid}.{seq}"));
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(&encoded)?;
        let _ = f.sync_data();
    }
    let mut renamed = false;
    for attempt in 0..5u64 {
        if fs::rename(&tmp, path).is_ok() {
            renamed = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(5 * (attempt + 1)));
    }
    if !renamed {
        let _ = fs::remove_file(&tmp);
    }
    Ok(())
}

#[inline]
fn advance_escape(bytes: &[u8], out: &mut [u8], i: &mut usize) {
    if *i + 1 < bytes.len() && bytes[*i + 1] == b'\n' {
        out[*i + 1] = b'\n';
        *i += 2;
    } else if *i + 2 < bytes.len() && bytes[*i + 1] == b'\r' && bytes[*i + 2] == b'\n' {
        out[*i + 1] = b'\r';
        out[*i + 2] = b'\n';
        *i += 3;
    } else {
        *i += 2.min(bytes.len() - *i);
    }
}

// ---------- Comment- & String-Literal-Aware Single-Pass Masking Lexer ----------

/// Replaces comments and string literals with ASCII spaces while preserving exact newlines
/// so line numbers and structural braces/parens remain 1:1 with the original file.
pub fn mask_comments_and_strings(src: &str, lang: Lang) -> String {
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut out = vec![b' '; len];
    let mut i = 0usize;

    match lang {
        Lang::Python | Lang::GdScript => {
            while i < len {
                let b = bytes[i];
                if b == b'\n' || b == b'\r' {
                    out[i] = b;
                    i += 1;
                    continue;
                }
                if b == b'#' {
                    while i < len && bytes[i] != b'\n' {
                        i += 1;
                    }
                    continue;
                }
                if (b == b'"' || b == b'\'') && i + 2 < len && bytes[i + 1] == b && bytes[i + 2] == b
                {
                    let q = b;
                    i += 3;
                    while i < len {
                        if bytes[i] == b'\n' || bytes[i] == b'\r' {
                            out[i] = bytes[i];
                            i += 1;
                        } else if bytes[i] == b'\\' && i + 1 < len {
                            advance_escape(bytes, &mut out, &mut i);
                        } else if i + 2 < len
                            && bytes[i] == q
                            && bytes[i + 1] == q
                            && bytes[i + 2] == q
                        {
                            i += 3;
                            break;
                        } else {
                            i += 1;
                        }
                    }
                    continue;
                }
                if b == b'"' || b == b'\'' {
                    let q = b;
                    i += 1;
                    while i < len && bytes[i] != b'\n' {
                        if bytes[i] == b'\\' && i + 1 < len {
                            advance_escape(bytes, &mut out, &mut i);
                        } else if bytes[i] == q {
                            i += 1;
                            break;
                        } else {
                            i += 1;
                        }
                    }
                    continue;
                }
                out[i] = b;
                i += 1;
            }
        }
        Lang::PowerShell => {
            while i < len {
                let b = bytes[i];
                if b == b'\n' || b == b'\r' {
                    out[i] = b;
                    i += 1;
                    continue;
                }
                if b == b'<' && i + 1 < len && bytes[i + 1] == b'#' {
                    i += 2;
                    while i < len {
                        if bytes[i] == b'\n' || bytes[i] == b'\r' {
                            out[i] = bytes[i];
                            i += 1;
                        } else if bytes[i] == b'#' && i + 1 < len && bytes[i + 1] == b'>' {
                            i += 2;
                            break;
                        } else {
                            i += 1;
                        }
                    }
                    continue;
                }
                if b == b'#' {
                    while i < len && bytes[i] != b'\n' {
                        i += 1;
                    }
                    continue;
                }
                // PowerShell here-strings @"...\n"@ and @'...\n'@
                if b == b'@' && i + 1 < len && (bytes[i + 1] == b'"' || bytes[i + 1] == b'\'') {
                    let q = bytes[i + 1];
                    let mut j = i + 2;
                    while j < len && (bytes[j] == b' ' || bytes[j] == b'\t') {
                        j += 1;
                    }
                    if j < len && (bytes[j] == b'\r' || bytes[j] == b'\n') {
                        i = j;
                        while i < len {
                            if bytes[i] == b'\n' || bytes[i] == b'\r' {
                                out[i] = bytes[i];
                                let was_nl = bytes[i] == b'\n';
                                i += 1;
                                if was_nl && i + 1 < len && bytes[i] == q && bytes[i + 1] == b'@' {
                                    i += 2;
                                    break;
                                }
                            } else {
                                i += 1;
                            }
                        }
                        continue;
                    }
                }
                if b == b'"' || b == b'\'' {
                    let q = b;
                    i += 1;
                    while i < len {
                        if bytes[i] == b'\n' || bytes[i] == b'\r' {
                            out[i] = bytes[i];
                            i += 1;
                        } else if q == b'"' && bytes[i] == b'`' && i + 1 < len {
                            advance_escape(bytes, &mut out, &mut i);
                        } else if q == b'"'
                            && bytes[i] == b'$'
                            && i + 1 < len
                            && bytes[i + 1] == b'('
                        {
                            // Skip $(...) subexpression inside PowerShell double-quoted string
                            i += 2;
                            let mut sub_depth = 1usize;
                            while i < len && sub_depth > 0 {
                                let sb = bytes[i];
                                if sb == b'\n' || sb == b'\r' {
                                    out[i] = sb;
                                    i += 1;
                                } else if sb == b'"' || sb == b'\'' {
                                    let iq = sb;
                                    i += 1;
                                    while i < len && bytes[i] != b'\n' {
                                        if iq == b'"' && bytes[i] == b'`' && i + 1 < len {
                                            advance_escape(bytes, &mut out, &mut i);
                                        } else if iq == b'\''
                                            && bytes[i] == b'\''
                                            && i + 1 < len
                                            && bytes[i + 1] == b'\''
                                        {
                                            i += 2;
                                        } else if bytes[i] == iq {
                                            i += 1;
                                            break;
                                        } else {
                                            i += 1;
                                        }
                                    }
                                } else if sb == b'(' {
                                    sub_depth += 1;
                                    i += 1;
                                } else if sb == b')' {
                                    sub_depth -= 1;
                                    i += 1;
                                } else {
                                    i += 1;
                                }
                            }
                        } else if q == b'\'' && bytes[i] == b'\'' && i + 1 < len && bytes[i + 1] == b'\''
                        {
                            i += 2;
                        } else if bytes[i] == q {
                            i += 1;
                            break;
                        } else {
                            i += 1;
                        }
                    }
                    continue;
                }
                out[i] = b;
                i += 1;
            }
        }
        Lang::Recomp => {
            while i < len {
                let b = bytes[i];
                if b == b'\n' || b == b'\r' {
                    out[i] = b;
                    i += 1;
                    continue;
                }
                if b == b'#' || (b == b'/' && i + 1 < len && bytes[i + 1] == b'/') {
                    while i < len && bytes[i] != b'\n' {
                        i += 1;
                    }
                    continue;
                }
                out[i] = b;
                i += 1;
            }
        }
        Lang::Rust | Lang::Cpp | Lang::JsTs | Lang::Shader => {
            let is_rust = lang == Lang::Rust;
            let is_cpp = lang == Lang::Cpp;
            let is_js = lang == Lang::JsTs;
            // Stack of open `${` brace depths for nested JS template literals
            let mut tpl_stack: Vec<usize> = Vec::new();
            while i < len {
                let b = bytes[i];
                if b == b'\n' || b == b'\r' {
                    out[i] = b;
                    i += 1;
                    continue;
                }
                // Resume outer JS template literal when matching `}` closes `${...}`
                if is_js && b == b'}' {
                    if let Some(top) = tpl_stack.last_mut() {
                        if *top == 1 {
                            tpl_stack.pop();
                            i += 1;
                            // Continue consuming outer template body until next `${` or `` ` ``
                            while i < len {
                                if bytes[i] == b'\n' || bytes[i] == b'\r' {
                                    out[i] = bytes[i];
                                    i += 1;
                                } else if bytes[i] == b'\\' && i + 1 < len {
                                    advance_escape(bytes, &mut out, &mut i);
                                } else if bytes[i] == b'$' && i + 1 < len && bytes[i + 1] == b'{' {
                                    tpl_stack.push(1);
                                    i += 2;
                                    break;
                                } else if bytes[i] == b'`' {
                                    i += 1;
                                    break;
                                } else {
                                    i += 1;
                                }
                            }
                            continue;
                        } else {
                            *top -= 1;
                        }
                    }
                } else if is_js && b == b'{' {
                    if let Some(top) = tpl_stack.last_mut() {
                        *top += 1;
                    }
                }

                // Line comment //
                if b == b'/' && i + 1 < len && bytes[i + 1] == b'/' {
                    while i < len && bytes[i] != b'\n' {
                        i += 1;
                    }
                    continue;
                }
                // Block comment /* ... */ (nested in Rust)
                if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
                    let mut depth = 1usize;
                    i += 2;
                    while i < len && depth > 0 {
                        if bytes[i] == b'\n' || bytes[i] == b'\r' {
                            out[i] = bytes[i];
                            i += 1;
                        } else if is_rust && bytes[i] == b'/' && i + 1 < len && bytes[i + 1] == b'*'
                        {
                            depth += 1;
                            i += 2;
                        } else if bytes[i] == b'*' && i + 1 < len && bytes[i + 1] == b'/' {
                            depth -= 1;
                            i += 2;
                        } else {
                            i += 1;
                        }
                    }
                    continue;
                }
                // JS/TS regex literals `/pattern/flags` (distinguished from division)
                if is_js && b == b'/' && js_can_start_regex(&out[..i]) {
                    let mut j = i + 1;
                    let mut in_class = false;
                    let mut closed = false;
                    while j < len && bytes[j] != b'\n' && bytes[j] != b'\r' {
                        if bytes[j] == b'\\' && j + 1 < len && bytes[j + 1] != b'\n' {
                            j += 2;
                        } else if bytes[j] == b'[' {
                            in_class = true;
                            j += 1;
                        } else if bytes[j] == b']' && in_class {
                            in_class = false;
                            j += 1;
                        } else if bytes[j] == b'/' && !in_class {
                            j += 1;
                            while j < len && bytes[j].is_ascii_alphabetic() {
                                j += 1;
                            }
                            closed = true;
                            break;
                        } else {
                            j += 1;
                        }
                    }
                    if closed {
                        i = j;
                        continue;
                    }
                }
                // C++11 raw strings R"delim(...)delim"
                if is_cpp && b == b'R' && i + 1 < len && bytes[i + 1] == b'"' {
                    let prev_ident = i > 0 && is_ident_continue(bytes[i - 1]);
                    if !prev_ident {
                        let delim_start = i + 2;
                        let mut k = delim_start;
                        while k < len && k - delim_start <= 16 && bytes[k] != b'(' && !bytes[k].is_ascii_whitespace() && bytes[k] != b')' && bytes[k] != b'\\' {
                            k += 1;
                        }
                        if k < len && bytes[k] == b'(' {
                            let delim = &bytes[delim_start..k];
                            i = k + 1;
                            while i < len {
                                if bytes[i] == b'\n' || bytes[i] == b'\r' {
                                    out[i] = bytes[i];
                                    i += 1;
                                } else if bytes[i] == b')'
                                    && i + 1 + delim.len() < len
                                    && &bytes[i + 1..i + 1 + delim.len()] == delim
                                    && bytes[i + 1 + delim.len()] == b'"'
                                {
                                    i = i + 2 + delim.len();
                                    break;
                                } else {
                                    i += 1;
                                }
                            }
                            continue;
                        }
                    }
                }
                // Rust raw strings r#"..."# / br#"..."#
                if is_rust && (b == b'r' || (b == b'b' && i + 1 < len && bytes[i + 1] == b'r')) {
                    let prev_ident = i > 0 && is_ident_continue(bytes[i - 1]);
                    if !prev_ident {
                        let start_r = if b == b'b' { i + 1 } else { i };
                        let mut j = start_r + 1;
                        let mut hashes = 0usize;
                        while j < len && bytes[j] == b'#' {
                            hashes += 1;
                            j += 1;
                        }
                        if j < len && bytes[j] == b'"' {
                            i = j + 1;
                            while i < len {
                                if bytes[i] == b'\n' || bytes[i] == b'\r' {
                                    out[i] = bytes[i];
                                    i += 1;
                                } else if bytes[i] == b'"' {
                                    let mut k = i + 1;
                                    let mut matched = 0usize;
                                    while matched < hashes && k < len && bytes[k] == b'#' {
                                        matched += 1;
                                        k += 1;
                                    }
                                    if matched == hashes {
                                        i = k;
                                        break;
                                    }
                                    i += 1;
                                } else {
                                    i += 1;
                                }
                            }
                            continue;
                        }
                    }
                }
                // Double-quoted strings
                if b == b'"' {
                    i += 1;
                    while i < len {
                        if bytes[i] == b'\n' || bytes[i] == b'\r' {
                            out[i] = bytes[i];
                            i += 1;
                            if !is_rust {
                                break;
                            }
                        } else if bytes[i] == b'\\' && i + 1 < len {
                            advance_escape(bytes, &mut out, &mut i);
                        } else if bytes[i] == b'"' {
                            i += 1;
                            break;
                        } else {
                            i += 1;
                        }
                    }
                    continue;
                }
                // Single-quoted strings / char literals / C++14 digit separators / Rust lifetimes
                if b == b'\'' {
                    if is_rust {
                        if i + 2 < len && bytes[i + 1] == b'\\' {
                            // Escaped char literal: '\'', '\\', '\n', '\x7F', '\u{10FFFF}'
                            let mut j = i + 3; // skip `'`, `\`, and the escaped byte itself
                            let limit = (i + 14).min(len);
                            while j < limit && bytes[j] != b'\'' && bytes[j] != b'\n' {
                                j += 1;
                            }
                            if j < len && bytes[j] == b'\'' {
                                i = j + 1;
                                continue;
                            }
                        } else if let Some(ch) = src[i + 1..].chars().next() {
                            let ch_end = i + 1 + ch.len_utf8();
                            if ch != '\n' && ch != '\'' && ch_end < len && bytes[ch_end] == b'\'' {
                                i = ch_end + 1;
                                continue;
                            }
                        }
                        // Lifetime (`'a`, `'static`) — keep verbatim
                        out[i] = b;
                        i += 1;
                        continue;
                    } else if is_cpp
                        && i > 0
                        && bytes[i - 1].is_ascii_hexdigit()
                        && i + 1 < len
                        && bytes[i + 1].is_ascii_hexdigit()
                    {
                        // C++14 numeric digit separator (`1'000`, `0x8001'2340`)
                        out[i] = b;
                        i += 1;
                        continue;
                    } else {
                        i += 1;
                        while i < len && bytes[i] != b'\n' {
                            if bytes[i] == b'\\' && i + 1 < len {
                                advance_escape(bytes, &mut out, &mut i);
                            } else if bytes[i] == b'\'' {
                                i += 1;
                                break;
                            } else {
                                i += 1;
                            }
                        }
                        continue;
                    }
                }
                // JS template literals `...` (stack-based for nested `${...}` templates!)
                if is_js && b == b'`' {
                    i += 1;
                    while i < len {
                        if bytes[i] == b'\n' || bytes[i] == b'\r' {
                            out[i] = bytes[i];
                            i += 1;
                        } else if bytes[i] == b'\\' && i + 1 < len {
                            advance_escape(bytes, &mut out, &mut i);
                        } else if bytes[i] == b'$' && i + 1 < len && bytes[i + 1] == b'{' {
                            tpl_stack.push(1);
                            i += 2;
                            break;
                        } else if bytes[i] == b'`' {
                            i += 1;
                            break;
                        } else {
                            i += 1;
                        }
                    }
                    continue;
                }
                out[i] = b;
                i += 1;
            }
        }
    }

    // Safe because every non-ASCII byte from `src` is either copied verbatim (preserving valid UTF-8
    // sequences outside comments/strings) or replaced with ASCII space 0x20.
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

/// Heuristic matching `outline.mjs::canStartRegex`: `/` starts a JS regex literal when the
/// previous significant token is an operator, delimiter, or expression-introducing keyword.
fn js_can_start_regex(prefix: &[u8]) -> bool {
    let mut k = prefix.len();
    while k > 0 && prefix[k - 1].is_ascii_whitespace() {
        k -= 1;
    }
    if k == 0 {
        return true;
    }
    let last = prefix[k - 1];
    if matches!(
        last,
        b'(' | b'[' | b'{' | b',' | b';' | b':' | b'=' | b'!' | b'?' | b'&' | b'|' | b'^' | b'~'
            | b'+' | b'-' | b'*' | b'%' | b'<' | b'>'
    ) {
        return true;
    }
    if is_ident_continue(last) {
        let mut s = k;
        while s > 0 && is_ident_continue(prefix[s - 1]) {
            s -= 1;
        }
        if let Ok(tok) = std::str::from_utf8(&prefix[s..k]) {
            return matches!(
                tok,
                "return" | "case" | "throw" | "typeof" | "void" | "delete" | "in" | "of"
                    | "instanceof" | "new" | "await" | "yield" | "else" | "do"
            );
        }
    }
    false
}

#[inline]
fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

#[inline]
fn is_ident_continue(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn clip_sig(s: &str) -> String {
    let compact: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.len() <= 180 {
        compact
    } else {
        let mut end = 177;
        while end > 0 && !compact.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}...", &compact[..end])
    }
}

fn extract_doc_above(raw_lines: &[&str], idx_0based: usize, lang: Lang) -> String {
    let mut parts: Vec<&str> = Vec::new();
    let mut i = idx_0based;
    while i > 0 {
        i -= 1;
        let t = raw_lines[i].trim();
        if t.is_empty() {
            break;
        }
        // Skip attributes/decorators above Rust/Py/GD/PS/WGSL symbols
        if t.starts_with("#[") || t.starts_with('@') || t.starts_with("[CmdletBinding") {
            continue;
        }
        let doc_line = match lang {
            Lang::Rust => t.strip_prefix("///").map(str::trim),
            Lang::Cpp | Lang::JsTs | Lang::Shader => t
                .strip_prefix("///")
                .or_else(|| t.strip_prefix("//"))
                .or_else(|| t.strip_prefix("/**"))
                .or_else(|| t.strip_prefix('*'))
                .map(|x| x.trim_end_matches("*/").trim()),
            Lang::Python | Lang::GdScript | Lang::PowerShell | Lang::Recomp => {
                t.strip_prefix('#').map(str::trim)
            }
        };
        if let Some(d) = doc_line {
            if !d.is_empty() && d != "/" {
                parts.push(d);
                if parts.len() >= 2 {
                    break;
                }
            }
        } else {
            break;
        }
    }
    parts.reverse();
    clip_sig(&parts.join(" "))
}

fn find_brace_block_end(masked_lines: &[&str], start_idx: usize) -> usize {
    let mut depth = 0i32;
    let mut paren_depth = 0i32;
    let mut seen_open = false;
    let mut in_ctor_init = false;
    for (idx, line) in masked_lines.iter().enumerate().skip(start_idx) {
        let bytes = line.as_bytes();
        let mut bi = 0usize;
        let mut init_closed_early = false;
        while bi < bytes.len() {
            let b = bytes[bi];
            match b {
                b'(' if !seen_open => paren_depth += 1,
                b')' if !seen_open => paren_depth = (paren_depth - 1).max(0),
                b':' if !seen_open && paren_depth == 0 => {
                    if bi + 1 < bytes.len() && bytes[bi + 1] == b':' {
                        bi += 1;
                    } else {
                        in_ctor_init = true;
                    }
                }
                b'{' if seen_open || paren_depth == 0 => {
                    depth += 1;
                    seen_open = true;
                    init_closed_early = false;
                }
                b'}' if seen_open => {
                    depth -= 1;
                    if depth <= 0 {
                        if in_ctor_init {
                            init_closed_early = true;
                            seen_open = false;
                            depth = 0;
                        } else if idx > start_idx {
                            return idx;
                        }
                    }
                }
                _ => {}
            }
            bi += 1;
        }
        if seen_open && depth > 0 {
            in_ctor_init = false;
        }
        if seen_open && depth <= 0 {
            return idx;
        }
        if init_closed_early {
            let next_starts_body_or_comma = line.trim_end().ends_with(',')
                || masked_lines
                    .get(idx + 1..)
                    .and_then(|rest| rest.iter().find(|l| !l.trim().is_empty()))
                    .is_some_and(|l| {
                        let t = l.trim_start();
                        t.starts_with('{') || t.starts_with(',')
                    });
            if !next_starts_body_or_comma {
                return idx;
            }
        }
        // Prototype or single-line declaration ending with `;` outside parens before any `{`
        if !seen_open && paren_depth == 0 && line.trim_end().ends_with(';') {
            return idx;
        }
        // Allow up to 32 lines for multiline signatures / where clauses / C++ initializer lists
        if !seen_open && idx > start_idx + 32 {
            return start_idx;
        }
    }
    start_idx
}

fn indent_width(line: &str) -> usize {
    let mut w = 0usize;
    for b in line.bytes() {
        match b {
            b' ' => w += 1,
            b'\t' => w += 4,
            _ => break,
        }
    }
    w
}

fn find_indent_block_end(masked_lines: &[&str], start_idx: usize) -> usize {
    let base = indent_width(masked_lines[start_idx]);
    let mut last_non_empty = start_idx;
    for (idx, line) in masked_lines.iter().enumerate().skip(start_idx + 1) {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let w = indent_width(line);
        if w <= base {
            return last_non_empty;
        }
        last_non_empty = idx;
    }
    last_non_empty
}

fn count_branches_and_hazards(masked_lines: &[&str], start: usize, end: usize) -> (u16, HazardCounts) {
    let mut branches: u16 = 1;
    let mut hz = HazardCounts::default();
    let last = end.min(masked_lines.len().saturating_sub(1));
    for line in &masked_lines[start..=last] {
        let bytes = line.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            let b = bytes[i];
            if b == b'&' && i + 1 < bytes.len() && bytes[i + 1] == b'&' {
                branches = branches.saturating_add(1);
                i += 2;
                continue;
            }
            if b == b'|' && i + 1 < bytes.len() && bytes[i + 1] == b'|' {
                branches = branches.saturating_add(1);
                i += 2;
                continue;
            }
            if b == b'?' {
                // Count `?` operator/ternary as branch
                branches = branches.saturating_add(1);
                i += 1;
                continue;
            }
            if is_ident_start(b) {
                let s = i;
                i += 1;
                while i < bytes.len() && is_ident_continue(bytes[i]) {
                    i += 1;
                }
                let tok = &line[s..i];
                match tok {
                    "if" | "elif" | "for" | "while" | "match" | "switch" | "case" | "catch" => {
                        branches = branches.saturating_add(1);
                    }
                    "unsafe" => hz.unsafe_cnt = hz.unsafe_cnt.saturating_add(1),
                    "unwrap" => {
                        if s > 0 && bytes[s - 1] == b'.' {
                            hz.unwrap_cnt = hz.unwrap_cnt.saturating_add(1);
                        }
                    }
                    "panic" | "todo" | "unimplemented" => {
                        if i < bytes.len() && bytes[i] == b'!' {
                            hz.panic_cnt = hz.panic_cnt.saturating_add(1);
                        }
                    }
                    "console" => {
                        if line[i..].starts_with(".log") {
                            hz.console_cnt = hz.console_cnt.saturating_add(1);
                        }
                    }
                    _ => {}
                }
                continue;
            }
            i += 1;
        }
    }
    (branches, hz)
}

fn parse_ident_after(s: &str) -> Option<&str> {
    let t = s.trim_start();
    let bytes = t.as_bytes();
    if bytes.is_empty() || !is_ident_start(bytes[0]) {
        return None;
    }
    let mut i = 1;
    while i < bytes.len() && is_ident_continue(bytes[i]) {
        i += 1;
    }
    Some(&t[..i])
}

fn parse_ps_ident_after(s: &str) -> Option<&str> {
    let t = s.trim_start();
    let bytes = t.as_bytes();
    if bytes.is_empty() || !is_ident_start(bytes[0]) {
        return None;
    }
    let mut i = 1;
    while i < bytes.len() && (is_ident_continue(bytes[i]) || bytes[i] == b'-') {
        i += 1;
    }
    Some(&t[..i])
}

fn parse_hex_u64(s: &str) -> Option<u64> {
    let t = s
        .trim()
        .strip_prefix("0x")
        .or_else(|| s.trim().strip_prefix("0X"))
        .unwrap_or(s.trim());
    if t.is_empty() || t.len() > 16 || !t.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u64::from_str_radix(t, 16).ok()
}

fn is_recomp_ram_addr(addr: u64) -> bool {
    (0x8000_0000..=0x807F_FFFF).contains(&addr) || (0x0010_0000..=0x01FF_FFFF).contains(&addr)
}

fn extract_recomp_addr_from_name(name: &str) -> Option<u64> {
    if let Some(rest) = name
        .strip_prefix("FUNC_0x")
        .or_else(|| name.strip_prefix("FUNC_0X"))
        .or_else(|| name.strip_prefix("func_0x"))
        .or_else(|| name.strip_prefix("sub_"))
        .or_else(|| name.strip_prefix("SUB_"))
        .or_else(|| name.strip_prefix("ovl_"))
    {
        let hex: String = rest
            .chars()
            .take_while(|c| c.is_ascii_hexdigit())
            .collect();
        if hex.len() >= 6 {
            return u64::from_str_radix(&hex, 16).ok();
        }
    }
    None
}

fn skip_balanced_angles(s: &str) -> &str {
    let t = s.trim_start();
    if !t.starts_with('<') {
        return t;
    }
    let mut depth = 0i32;
    for (idx, ch) in t.char_indices() {
        if ch == '<' {
            depth += 1;
        } else if ch == '>' {
            depth -= 1;
            if depth == 0 {
                return t[idx + 1..].trim_start();
            }
        }
    }
    t
}

// ---------- Per-Language Structural Extractors ----------

fn parse_rust(
    raw_lines: &[&str],
    masked_lines: &[&str],
    file_is_test: bool,
    symbols: &mut Vec<SymbolDef>,
    imports: &mut Vec<ImportRef>,
    ffi_items: &mut Vec<FfiItem>,
) {
    let mut scope_stack: Vec<(String, i32)> = Vec::new();
    let mut pending_scope: Option<String> = None;
    let mut brace_depth = 0i32;
    let mut cfg_test_end: Option<usize> = None;
    let mut extern_block_end: Option<usize> = None;
    let mut pending_no_mangle = false;
    let mut pending_test = false;
    let mut dispatch_op_end: Option<usize> = None;

    for (idx, mline) in masked_lines.iter().enumerate() {
        let raw = raw_lines[idx];
        let trimmed = mline.trim();
        let line_no = (idx + 1) as u32;

        if let Some(end) = cfg_test_end {
            if idx > end {
                cfg_test_end = None;
            }
        }
        if let Some(end) = extern_block_end {
            if idx > end {
                extern_block_end = None;
            }
        }
        if let Some(end) = dispatch_op_end {
            if idx > end {
                dispatch_op_end = None;
            }
        }

        // Attributes
        if trimmed.starts_with("#[") {
            if trimmed.contains("no_mangle") || trimmed.contains("export_name") {
                pending_no_mangle = true;
            }
            if trimmed.contains("test") && !trimmed.contains("cfg(test)") {
                pending_test = true;
            }
            if trimmed.contains("cfg(test)") {
                cfg_test_end = Some(find_brace_block_end(masked_lines, idx));
            }
        }

        // Track `dispatch_op` arms: `"op_name" =>` on raw lines inside `dispatch_op`
        if dispatch_op_end.is_some() {
            let rt = raw.trim();
            if let Some(rest) = rt.strip_prefix('"') {
                if let Some(q_end) = rest.find('"') {
                    let op_name = &rest[..q_end];
                    let after_q = rest[q_end + 1..].trim_start();
                    if after_q.starts_with("=>") && !op_name.is_empty() {
                        ffi_items.push(FfiItem {
                            kind: FfiKind::RustDispatchOp,
                            name: op_name.to_string(),
                            line: line_no,
                            detail: clip_sig(rt),
                        });
                    }
                }
            }
        }

        // Imports (`use ...;`)
        if trimmed.starts_with("use ") || trimmed.starts_with("pub use ") {
            let target = trimmed
                .trim_start_matches("pub ")
                .trim_start_matches("use ")
                .trim_end_matches(';')
                .trim();
            imports.push(ImportRef {
                line: line_no,
                target: target.to_string(),
                raw: clip_sig(raw),
            });
        }

        // `extern "C" {` / `extern "system" {` blocks (check raw line for ABI string)
        let raw_t = raw.trim();
        if (raw_t.starts_with("extern \"C\"")
            || raw_t.starts_with("extern \"system\"")
            || raw_t.starts_with("unsafe extern \"C\"")
            || raw_t.starts_with("unsafe extern \"system\""))
            && raw_t.contains('{')
            && !raw_t.contains(" fn ")
        {
            extern_block_end = Some(find_brace_block_end(masked_lines, idx));
        }

        // Strip visibility & qualifiers
        let exported = trimmed.starts_with("pub ") || trimmed.starts_with("pub(");
        let mut s = trimmed;
        if let Some(rest) = s.strip_prefix("pub(") {
            if let Some(close) = rest.find(')') {
                s = rest[close + 1..].trim_start();
            }
        } else if let Some(rest) = s.strip_prefix("pub ") {
            s = rest.trim_start();
        }
        for kw in ["default ", "async ", "const ", "unsafe "] {
            if let Some(rest) = s.strip_prefix(kw) {
                if kw == "const " && !rest.starts_with("fn ") && !rest.starts_with("unsafe ") {
                    break;
                }
                s = rest.trim_start();
            }
        }
        let is_extern_fn = s.starts_with("extern ");
        if is_extern_fn {
            if let Some(fn_pos) = s.find("fn ") {
                s = &s[fn_pos..];
            }
        }

        let mut matched_item = false;
        let in_test = file_is_test || cfg_test_end.is_some() || pending_test;

        if let Some(rest) = s.strip_prefix("fn ") {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = find_brace_block_end(masked_lines, idx);
                let (branches, hz) = count_branches_and_hazards(masked_lines, idx, end_idx);
                let qualified = if let Some((scope, _)) = scope_stack.last() {
                    format!("{scope}::{name}")
                } else {
                    name.to_string()
                };
                let kind = if scope_stack.is_empty() {
                    SymKind::Function
                } else {
                    SymKind::Method
                };
                if name == "dispatch_op" {
                    dispatch_op_end = Some(end_idx);
                }
                if extern_block_end.is_some() {
                    ffi_items.push(FfiItem {
                        kind: FfiKind::RustExternImport,
                        name: name.to_string(),
                        line: line_no,
                        detail: clip_sig(raw),
                    });
                } else if pending_no_mangle || is_extern_fn {
                    ffi_items.push(FfiItem {
                        kind: FfiKind::RustExternExport,
                        name: name.to_string(),
                        line: line_no,
                        detail: clip_sig(raw),
                    });
                }
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified,
                    kind,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported,
                    is_test: in_test,
                    branch_count: branches,
                    hazards: hz,
                    signature: clip_sig(raw),
                    doc: extract_doc_above(raw_lines, idx, Lang::Rust),
                });
                matched_item = true;
            }
        } else if let Some(rest) = s.strip_prefix("struct ") {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = find_brace_block_end(masked_lines, idx);
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Struct,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported,
                    is_test: in_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw),
                    doc: extract_doc_above(raw_lines, idx, Lang::Rust),
                });
                matched_item = true;
            }
        } else if let Some(rest) = s.strip_prefix("enum ") {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = find_brace_block_end(masked_lines, idx);
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Enum,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported,
                    is_test: in_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw),
                    doc: extract_doc_above(raw_lines, idx, Lang::Rust),
                });
                matched_item = true;
            }
        } else if let Some(rest) = s.strip_prefix("trait ") {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = find_brace_block_end(masked_lines, idx);
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Trait,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported,
                    is_test: in_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw),
                    doc: extract_doc_above(raw_lines, idx, Lang::Rust),
                });
                if mline.contains('{') {
                    scope_stack.push((name.to_string(), brace_depth + 1));
                } else {
                    pending_scope = Some(name.to_string());
                }
                matched_item = true;
            }
        } else if let Some(rest) = s.strip_prefix("impl") {
            if rest.starts_with(' ') || rest.starts_with('<') {
                // Extract target type of `impl<T: Into<Vec<u8>>> [Trait for] Type<T>`
                let before_brace = rest.split('{').next().unwrap_or(rest).trim();
                let before_where = before_brace.split("where").next().unwrap_or(before_brace).trim();
                let after_gen = skip_balanced_angles(before_where);
                let target_part = after_gen
                    .rsplit(" for ")
                    .next()
                    .unwrap_or(after_gen)
                    .trim();
                let clean_target = target_part.trim_start_matches(['&', '*']).trim_start();
                if let Some(name) = parse_ident_after(clean_target) {
                    if mline.contains('{') {
                        scope_stack.push((name.to_string(), brace_depth + 1));
                    } else {
                        pending_scope = Some(name.to_string());
                    }
                    matched_item = true;
                }
            }
        } else if let Some(rest) = s.strip_prefix("type ") {
            if let Some(name) = parse_ident_after(rest) {
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::TypeAlias,
                    start_line: line_no,
                    end_line: line_no,
                    exported,
                    is_test: in_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw),
                    doc: extract_doc_above(raw_lines, idx, Lang::Rust),
                });
                matched_item = true;
            }
        } else if let Some(rest) = s.strip_prefix("const ") {
            if let Some(name) = parse_ident_after(rest) {
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Const,
                    start_line: line_no,
                    end_line: line_no,
                    exported,
                    is_test: in_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw),
                    doc: extract_doc_above(raw_lines, idx, Lang::Rust),
                });
                matched_item = true;
            }
        } else if let Some(rest) = s.strip_prefix("static ") {
            let rest2 = rest.strip_prefix("mut ").unwrap_or(rest);
            if let Some(name) = parse_ident_after(rest2) {
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Static,
                    start_line: line_no,
                    end_line: line_no,
                    exported,
                    is_test: in_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw),
                    doc: extract_doc_above(raw_lines, idx, Lang::Rust),
                });
                matched_item = true;
            }
        } else if let Some(rest) = s.strip_prefix("mod ") {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = find_brace_block_end(masked_lines, idx);
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Module,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported,
                    is_test: in_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw),
                    doc: extract_doc_above(raw_lines, idx, Lang::Rust),
                });
                matched_item = true;
            }
        } else if let Some(rest) = s.strip_prefix("macro_rules!") {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = find_brace_block_end(masked_lines, idx);
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Macro,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported,
                    is_test: in_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw),
                    doc: extract_doc_above(raw_lines, idx, Lang::Rust),
                });
                matched_item = true;
            }
        }

        if matched_item || (!trimmed.is_empty() && !trimmed.starts_with("#[")) {
            pending_no_mangle = false;
            pending_test = false;
        }

        for b in mline.bytes() {
            if b == b'{' {
                brace_depth += 1;
                if let Some(ps) = pending_scope.take() {
                    scope_stack.push((ps, brace_depth));
                }
            } else if b == b'}' {
                brace_depth -= 1;
                while let Some(&(_, target_d)) = scope_stack.last() {
                    if brace_depth < target_d {
                        scope_stack.pop();
                    } else {
                        break;
                    }
                }
            }
        }
    }
}

fn parse_cpp(
    rel_slash: &str,
    raw_lines: &[&str],
    masked_lines: &[&str],
    file_is_test: bool,
    symbols: &mut Vec<SymbolDef>,
    imports: &mut Vec<ImportRef>,
    ffi_items: &mut Vec<FfiItem>,
    recomp_syms: &mut Vec<RecompSym>,
) {
    let is_header = rel_slash.ends_with(".h")
        || rel_slash.ends_with(".hh")
        || rel_slash.ends_with(".hpp")
        || rel_slash.ends_with(".inl");
    let mut brace_depth = 0i32;
    let mut scope_stack: Vec<(String, i32)> = Vec::new();
    let mut pending_scope: Option<String> = None;
    let mut extern_c_end: Option<usize> = None;

    for (idx, mline) in masked_lines.iter().enumerate() {
        let raw = raw_lines[idx];
        let trimmed = mline.trim();
        let raw_t = raw.trim();
        let line_no = (idx + 1) as u32;

        if let Some(end) = extern_c_end {
            if idx > end {
                extern_c_end = None;
            }
        }

        // `#include`
        if let Some(rest) = raw_t.strip_prefix("#include") {
            let target = rest
                .trim()
                .trim_matches(|c| c == '"' || c == '<' || c == '>');
            if !target.is_empty() {
                imports.push(ImportRef {
                    line: line_no,
                    target: target.to_string(),
                    raw: clip_sig(raw_t),
                });
            }
            continue;
        }

        // `#define`
        if let Some(rest) = raw_t.strip_prefix("#define ") {
            if let Some(name) = parse_ident_after(rest) {
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Macro,
                    start_line: line_no,
                    end_line: line_no,
                    exported: is_header,
                    is_test: file_is_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::Cpp),
                });
            }
            continue;
        }

        // `extern "C" {`
        if raw_t.starts_with("extern \"C\"") && raw_t.contains('{') && !raw_t.contains('(') {
            extern_c_end = Some(find_brace_block_end(masked_lines, idx));
        }

        // Recomp macros: REGISTER_FUNC / RECOMP_FUNC
        if trimmed.starts_with("REGISTER_FUNC(") || trimmed.starts_with("RECOMP_FUNC(") {
            if let Some(inner_start) = trimmed.find('(') {
                if let Some(inner_end) = trimmed[inner_start + 1..].find(')') {
                    let inner = &trimmed[inner_start + 1..inner_start + 1 + inner_end];
                    let parts: Vec<&str> = inner.split(',').map(str::trim).collect();
                    let mut addr: Option<u64> = None;
                    let mut name: Option<String> = None;
                    for p in &parts {
                        if addr.is_none() {
                            if let Some(a) = parse_hex_u64(p) {
                                addr = Some(a);
                                continue;
                            }
                        }
                        if name.is_none() {
                            if let Some(id) = parse_ident_after(p) {
                                name = Some(id.to_string());
                                if addr.is_none() {
                                    addr = extract_recomp_addr_from_name(id);
                                }
                            }
                        }
                    }
                    if let (Some(a), Some(n)) = (addr, name) {
                        recomp_syms.push(RecompSym {
                            addr: a,
                            name: n,
                            kind: "macro".into(),
                            line: line_no,
                            is_stub: false,
                        });
                    }
                }
            }
        }

        // namespace / class / struct / enum / using / typedef
        if let Some(rest) = trimmed.strip_prefix("namespace ") {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = find_brace_block_end(masked_lines, idx);
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Namespace,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported: is_header,
                    is_test: file_is_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::Cpp),
                });
                if mline.contains('{') {
                    scope_stack.push((name.to_string(), brace_depth + 1));
                } else if !trimmed.ends_with(';') {
                    pending_scope = Some(name.to_string());
                }
            }
        } else if trimmed.starts_with("class ")
            || trimmed.starts_with("struct ")
            || trimmed.starts_with("enum ")
        {
            let (kw, kind) = if trimmed.starts_with("class ") {
                ("class ", SymKind::Class)
            } else if trimmed.starts_with("struct ") {
                ("struct ", SymKind::Struct)
            } else {
                ("enum ", SymKind::Enum)
            };
            let rest = trimmed[kw.len()..].trim_start();
            let rest = rest.strip_prefix("class ").unwrap_or(rest);
            if !trimmed.ends_with(';') || trimmed.contains('{') {
                if let Some(name) = parse_ident_after(rest) {
                    let end_idx = find_brace_block_end(masked_lines, idx);
                    symbols.push(SymbolDef {
                        name: name.to_string(),
                        qualified: name.to_string(),
                        kind,
                        start_line: line_no,
                        end_line: (end_idx + 1) as u32,
                        exported: is_header,
                        is_test: file_is_test,
                        branch_count: 1,
                        hazards: HazardCounts::default(),
                        signature: clip_sig(raw_t),
                        doc: extract_doc_above(raw_lines, idx, Lang::Cpp),
                    });
                    if kind != SymKind::Enum {
                        if mline.contains('{') {
                            scope_stack.push((name.to_string(), brace_depth + 1));
                        } else if !trimmed.ends_with(';') {
                            pending_scope = Some(name.to_string());
                        }
                    }
                }
            }
        } else if let Some(rest) = trimmed.strip_prefix("using ") {
            if rest.contains('=') {
                if let Some(name) = parse_ident_after(rest) {
                    symbols.push(SymbolDef {
                        name: name.to_string(),
                        qualified: name.to_string(),
                        kind: SymKind::TypeAlias,
                        start_line: line_no,
                        end_line: line_no,
                        exported: is_header,
                        is_test: file_is_test,
                        branch_count: 1,
                        hazards: HazardCounts::default(),
                        signature: clip_sig(raw_t),
                        doc: extract_doc_above(raw_lines, idx, Lang::Cpp),
                    });
                }
            }
        } else if trimmed.starts_with("typedef ") && trimmed.ends_with(';') {
            let no_semi = trimmed.trim_end_matches(';').trim_end();
            if let Some(name) = no_semi.split_whitespace().last() {
                let clean = name.trim_start_matches('*');
                if parse_ident_after(clean).is_some_and(|id| id == clean) {
                    symbols.push(SymbolDef {
                        name: clean.to_string(),
                        qualified: clean.to_string(),
                        kind: SymKind::TypeAlias,
                        start_line: line_no,
                        end_line: line_no,
                        exported: is_header,
                        is_test: file_is_test,
                        branch_count: 1,
                        hazards: HazardCounts::default(),
                        signature: clip_sig(raw_t),
                        doc: extract_doc_above(raw_lines, idx, Lang::Cpp),
                    });
                }
            }
        } else if let Some((fn_name, qualified, is_def)) =
            try_parse_cpp_function(trimmed, masked_lines, idx, brace_depth, is_header)
        {
            let in_extern_c = extern_c_end.is_some() || raw_t.starts_with("extern \"C\"");
            let end_idx = if is_def {
                find_brace_block_end(masked_lines, idx)
            } else {
                idx
            };
            let (branches, hz) = if is_def {
                count_branches_and_hazards(masked_lines, idx, end_idx)
            } else {
                (1, HazardCounts::default())
            };
            let full_q = if qualified.contains("::") {
                qualified
            } else if let Some((sc, _)) = scope_stack.last() {
                format!("{sc}::{fn_name}")
            } else {
                fn_name.clone()
            };
            let is_recomp_fn = extract_recomp_addr_from_name(&fn_name);
            let kind = if is_recomp_fn.is_some() {
                SymKind::RecompFunc
            } else if full_q.contains("::") {
                SymKind::Method
            } else {
                SymKind::Function
            };

            if in_extern_c || is_header {
                if in_extern_c {
                    ffi_items.push(FfiItem {
                        kind: if is_def {
                            FfiKind::CppExternExport
                        } else {
                            FfiKind::CppExternDecl
                        },
                        name: fn_name.clone(),
                        line: line_no,
                        detail: clip_sig(raw_t),
                    });
                } else if is_header && !is_def {
                    ffi_items.push(FfiItem {
                        kind: FfiKind::CppExternDecl,
                        name: fn_name.clone(),
                        line: line_no,
                        detail: clip_sig(raw_t),
                    });
                }
            }

            if let Some(addr) = is_recomp_fn {
                let (rc_kind, is_stub) = if !is_def {
                    ("decl", true)
                } else {
                    let body_lines = end_idx.saturating_sub(idx);
                    let last_i = end_idx.min(masked_lines.len().saturating_sub(1));
                    let stub_body = if body_lines > 4 {
                        false
                    } else {
                        let raw_chunk = raw_lines[idx..=last_i].join("\n");
                        if raw_chunk.contains("UNIMPLEMENTED") || raw_chunk.contains("TODO") {
                            true
                        } else {
                            let mchunk = masked_lines[idx..=last_i].join("\n");
                            let inner = mchunk
                                .split_once('{')
                                .map(|(_, r)| r)
                                .and_then(|r| r.rsplit_once('}').map(|(b, _)| b))
                                .unwrap_or("");
                            let ti = inner.trim();
                            ti.is_empty()
                                || ti == ";"
                                || ti == "return;"
                                || ti == "return 0;"
                        }
                    };
                    (if stub_body { "stub" } else { "func" }, stub_body)
                };
                recomp_syms.push(RecompSym {
                    addr,
                    name: fn_name.clone(),
                    kind: rc_kind.into(),
                    line: line_no,
                    is_stub,
                });
            }

            symbols.push(SymbolDef {
                name: fn_name,
                qualified: full_q,
                kind,
                start_line: line_no,
                end_line: (end_idx + 1) as u32,
                exported: is_header || in_extern_c || !trimmed.starts_with("static "),
                is_test: file_is_test,
                branch_count: branches,
                hazards: hz,
                signature: clip_sig(raw_t),
                doc: extract_doc_above(raw_lines, idx, Lang::Cpp),
            });
        }

        for b in mline.bytes() {
            if b == b'{' {
                brace_depth += 1;
                if let Some(ps) = pending_scope.take() {
                    scope_stack.push((ps, brace_depth));
                }
            } else if b == b'}' {
                brace_depth -= 1;
                while let Some(&(_, target_d)) = scope_stack.last() {
                    if brace_depth < target_d {
                        scope_stack.pop();
                    } else {
                        break;
                    }
                }
            }
        }
    }
}

fn try_parse_cpp_function(
    trimmed: &str,
    masked_lines: &[&str],
    idx: usize,
    brace_depth: i32,
    is_header: bool,
) -> Option<(String, String, bool)> {
    // Only consider top-level or depth 1 (inside namespace/class)
    if brace_depth > 2 {
        return None;
    }
    if trimmed.is_empty()
        || trimmed.starts_with('#')
        || trimmed.starts_with("return ")
        || trimmed.starts_with("if")
        || trimmed.starts_with("for")
        || trimmed.starts_with("while")
        || trimmed.starts_with("switch")
        || trimmed.starts_with("else")
        || trimmed.starts_with("case ")
        || trimmed.starts_with("delete ")
        || trimmed.starts_with("REGISTER_FUNC")
        || trimmed.starts_with("RECOMP_FUNC")
    {
        return None;
    }
    let paren = trimmed.find('(')?;
    let before = trimmed[..paren].trim_end();
    if before.is_empty() || before.contains('=') || before.contains('.') || before.contains("->") {
        return None;
    }

    // Must have return type (or Class::Method / constructor inside class) before function name
    let name_token = before.split_whitespace().last()?.trim_start_matches(['*', '&']);
    if name_token.is_empty() {
        return None;
    }
    let short_name = name_token.rsplit("::").next().unwrap_or(name_token);
    if matches!(
        short_name,
        "if" | "for" | "while" | "switch" | "catch" | "sizeof" | "alignof" | "decltype" | "return"
    ) {
        return None;
    }
    if parse_ident_after(short_name) != Some(short_name) {
        return None;
    }

    // Require either a return type token before name_token, or `Class::Method`
    let has_ret_type = before.len() > name_token.len();
    if !has_ret_type && !name_token.contains("::") {
        return None;
    }

    // Track balanced `(` / `)` across up to 24 lines to handle multiline C/C++ signatures & initializer lists
    let mut paren_depth = 0i32;
    let mut seen_close_paren = false;
    let mut is_def = false;
    let mut is_decl = false;
    let look_end = (idx + 24).min(masked_lines.len().saturating_sub(1));
    for look in idx..=look_end {
        let lt = masked_lines[look].trim();
        for b in lt.bytes() {
            match b {
                b'(' => paren_depth += 1,
                b')' => {
                    paren_depth -= 1;
                    if paren_depth <= 0 {
                        paren_depth = 0;
                        seen_close_paren = true;
                    }
                }
                b'{' if seen_close_paren && paren_depth == 0 => {
                    is_def = true;
                    break;
                }
                b';' if seen_close_paren && paren_depth == 0 => {
                    is_decl = true;
                    break;
                }
                _ => {}
            }
        }
        if is_def || is_decl {
            break;
        }
    }
    if !is_def && !(is_decl && is_header) {
        return None;
    }
    Some((short_name.to_string(), name_token.to_string(), is_def))
}

fn parse_js_ts(
    rel_slash: &str,
    raw_lines: &[&str],
    masked_lines: &[&str],
    file_is_test: bool,
    symbols: &mut Vec<SymbolDef>,
    imports: &mut Vec<ImportRef>,
    ffi_items: &mut Vec<FfiItem>,
) {
    let mut brace_depth = 0i32;
    let mut class_stack: Vec<(String, i32)> = Vec::new();
    let mut pending_class: Option<String> = None;
    let is_server_file = rel_slash.ends_with("/server.mjs")
        || rel_slash.ends_with("/server.js")
        || rel_slash.ends_with("server.mjs");
    let mut in_tools_array = false;
    let mut tools_bracket_depth = 0i32;

    for (idx, mline) in masked_lines.iter().enumerate() {
        let raw = raw_lines[idx];
        let trimmed = mline.trim();
        let raw_t = raw.trim();
        let line_no = (idx + 1) as u32;

        // Detect `callEngineSync('op')` / `tryCallEngineSync('op')` ONLY on active (non-comment) code
        for needle in ["callEngineSync(", "tryCallEngineSync("] {
            if !mline.contains(needle) {
                continue;
            }
            let mut search_from = 0usize;
            while let Some(pos) = raw[search_from..].find(needle) {
                let after = &raw[search_from + pos + needle.len()..].trim_start();
                if let Some(q) = after.bytes().next().filter(|&b| b == b'\'' || b == b'"') {
                    let rest = &after[1..];
                    if let Some(end_q) = rest.find(q as char) {
                        let op_name = &rest[..end_q];
                        if !op_name.is_empty() {
                            ffi_items.push(FfiItem {
                                kind: FfiKind::JsEngineCall,
                                name: op_name.to_string(),
                                line: line_no,
                                detail: clip_sig(raw_t),
                            });
                        }
                    }
                }
                search_from += pos + needle.len();
            }
        }

        // Detect MCP TOOLS array entries and handler dispatches in MCP server files
        if is_server_file {
            if raw_t.contains("const TOOLS") || raw_t.contains("TOOLS = [") {
                in_tools_array = true;
                tools_bracket_depth = 0;
            }
            if in_tools_array {
                if let Some(tool_name) = extract_js_prop_string(raw_t, "name:") {
                    ffi_items.push(FfiItem {
                        kind: FfiKind::McpToolDecl,
                        name: tool_name.clone(),
                        line: line_no,
                        detail: clip_sig(raw_t),
                    });
                    symbols.push(SymbolDef {
                        name: tool_name.clone(),
                        qualified: format!("MCP::{tool_name}"),
                        kind: SymKind::McpTool,
                        start_line: line_no,
                        end_line: line_no,
                        exported: true,
                        is_test: file_is_test,
                        branch_count: 1,
                        hazards: HazardCounts::default(),
                        signature: clip_sig(raw_t),
                        doc: String::new(),
                    });
                }
                for b in mline.bytes() {
                    if b == b'[' {
                        tools_bracket_depth += 1;
                    } else if b == b']' {
                        tools_bracket_depth -= 1;
                        if tools_bracket_depth <= 0 {
                            in_tools_array = false;
                        }
                    }
                }
            } else {
                // Capture `case 'tool':`, `name === 'tool'`, and dispatch table keys (`const RUNNERS = { ... }`)
                for handler_name in extract_js_mcp_handlers(raw_t, mline) {
                    ffi_items.push(FfiItem {
                        kind: FfiKind::McpToolHandler,
                        name: handler_name,
                        line: line_no,
                        detail: clip_sig(raw_t),
                    });
                }
            }
        }

        // Imports (`import ... from '...'` single/multiline, or `require('...')` on active code)
        if trimmed.starts_with("import ") && mline.contains(" from ") {
            if let Some(from_pos) = mline.rfind(" from ") {
                if let Some(after) = raw.get(from_pos + 6..) {
                    let t = after.trim_start();
                    if let Some(q) = t.bytes().next().filter(|&b| b == b'\'' || b == b'"') {
                        if let Some(end_q) = t[1..].find(q as char) {
                            let target = &t[1..1 + end_q];
                            if !target.is_empty() {
                                imports.push(ImportRef {
                                    line: line_no,
                                    target: target.to_string(),
                                    raw: clip_sig(raw_t),
                                });
                            }
                        }
                    }
                }
            }
        } else if trimmed.starts_with("import ") && !trimmed.ends_with(';') && !trimmed.contains('(') {
            let max_j = (idx + 25).min(masked_lines.len());
            for j in (idx + 1)..max_j {
                let mj = masked_lines[j];
                if let Some(from_pos) = mj.find(" from ").or_else(|| {
                    mj.trim_start().starts_with("from ").then(|| mj.find("from ").unwrap_or(0))
                }) {
                    let skip = if mj[from_pos..].starts_with(" from ") { 6 } else { 5 };
                    if let Some(after) = raw_lines[j].get(from_pos + skip..) {
                        let t = after.trim_start();
                        if let Some(q) = t.bytes().next().filter(|&b| b == b'\'' || b == b'"') {
                            if let Some(end_q) = t[1..].find(q as char) {
                                let target = &t[1..1 + end_q];
                                if !target.is_empty() {
                                    imports.push(ImportRef {
                                        line: (j + 1) as u32,
                                        target: target.to_string(),
                                        raw: clip_sig(raw_lines[j].trim()),
                                    });
                                }
                            }
                        }
                    }
                    break;
                }
                if mj.trim_end().ends_with(';') {
                    break;
                }
            }
        } else if mline.contains("require(") {
            if let Some(pos) = mline.find("require(") {
                if let Some(after) = raw.get(pos + 8..) {
                    let rest = after.trim_start();
                    if let Some(q) = rest.bytes().next().filter(|&b| b == b'\'' || b == b'"') {
                        if let Some(end_q) = rest[1..].find(q as char) {
                            imports.push(ImportRef {
                                line: line_no,
                                target: rest[1..1 + end_q].to_string(),
                                raw: clip_sig(raw_t),
                            });
                        }
                    }
                }
            }
        }

        // Exports & declarations
        let exported = trimmed.starts_with("export ");
        let mut s = trimmed
            .strip_prefix("export default ")
            .or_else(|| trimmed.strip_prefix("export "))
            .unwrap_or(trimmed);
        if let Some(rest) = s.strip_prefix("async ") {
            s = rest.trim_start();
        }
        if let Some(rest) = s.strip_prefix("declare ") {
            s = rest.trim_start();
        }

        if let Some(rest) = s.strip_prefix("function ") {
            let rest2 = rest.strip_prefix('*').map(str::trim_start).unwrap_or(rest);
            if let Some(name) = parse_ident_after(rest2) {
                let end_idx = find_brace_block_end(masked_lines, idx);
                let (branches, hz) = count_branches_and_hazards(masked_lines, idx, end_idx);
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Function,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported,
                    is_test: file_is_test,
                    branch_count: branches,
                    hazards: hz,
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::JsTs),
                });
            }
        } else if let Some(rest) = s.strip_prefix("class ") {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = find_brace_block_end(masked_lines, idx);
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Class,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported,
                    is_test: file_is_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::JsTs),
                });
                if mline.contains('{') {
                    class_stack.push((name.to_string(), brace_depth + 1));
                } else if !trimmed.ends_with(';') {
                    pending_class = Some(name.to_string());
                }
            }
        } else if let Some(rest) = s.strip_prefix("interface ") {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = find_brace_block_end(masked_lines, idx);
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Interface,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported,
                    is_test: file_is_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::JsTs),
                });
            }
        } else if let Some(rest) = s.strip_prefix("type ") {
            if let Some(name) = parse_ident_after(rest) {
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::TypeAlias,
                    start_line: line_no,
                    end_line: line_no,
                    exported,
                    is_test: file_is_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::JsTs),
                });
            }
        } else if let Some(rest) = s.strip_prefix("enum ") {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = find_brace_block_end(masked_lines, idx);
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Enum,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported,
                    is_test: file_is_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::JsTs),
                });
            }
        } else if brace_depth == 0
            && (s.starts_with("const ") || s.starts_with("let ") || s.starts_with("var "))
        {
            let rest = s
                .strip_prefix("const ")
                .or_else(|| s.strip_prefix("let "))
                .or_else(|| s.strip_prefix("var "))
                .unwrap_or("");
            if let Some(name) = parse_ident_after(rest) {
                let is_arrow = mline.contains("=>");
                if is_arrow || exported {
                    let end_idx = if mline.contains('{') {
                        find_brace_block_end(masked_lines, idx)
                    } else {
                        idx
                    };
                    let (branches, hz) = if is_arrow {
                        count_branches_and_hazards(masked_lines, idx, end_idx)
                    } else {
                        (1, HazardCounts::default())
                    };
                    symbols.push(SymbolDef {
                        name: name.to_string(),
                        qualified: name.to_string(),
                        kind: if is_arrow {
                            SymKind::Function
                        } else {
                            SymKind::Const
                        },
                        start_line: line_no,
                        end_line: (end_idx + 1) as u32,
                        exported,
                        is_test: file_is_test,
                        branch_count: branches,
                        hazards: hz,
                        signature: clip_sig(raw_t),
                        doc: extract_doc_above(raw_lines, idx, Lang::JsTs),
                    });
                }
            }
        } else if let Some(rest) = trimmed
            .strip_prefix("exports.")
            .or_else(|| trimmed.strip_prefix("module.exports."))
        {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = if mline.contains('{') {
                    find_brace_block_end(masked_lines, idx)
                } else {
                    idx
                };
                let (branches, hz) = count_branches_and_hazards(masked_lines, idx, end_idx);
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Function,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported: true,
                    is_test: file_is_test,
                    branch_count: branches,
                    hazards: hz,
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::JsTs),
                });
            }
        } else if let Some((cls_name, cls_depth)) = class_stack.last() {
            if brace_depth == *cls_depth && mline.contains('(') && mline.contains('{') {
                let m = trimmed
                    .strip_prefix("static ")
                    .unwrap_or(trimmed);
                let m = m.strip_prefix("async ").unwrap_or(m);
                let m = m.strip_prefix("get ").or_else(|| m.strip_prefix("set ")).unwrap_or(m);
                if let Some(mname) = parse_ident_after(m) {
                    if !matches!(
                        mname,
                        "if" | "for" | "while" | "switch" | "catch" | "return" | "function"
                    ) && m[mname.len()..].trim_start().starts_with('(')
                    {
                        let end_idx = find_brace_block_end(masked_lines, idx);
                        let (branches, hz) = count_branches_and_hazards(masked_lines, idx, end_idx);
                        symbols.push(SymbolDef {
                            name: mname.to_string(),
                            qualified: format!("{cls_name}.{mname}"),
                            kind: SymKind::Method,
                            start_line: line_no,
                            end_line: (end_idx + 1) as u32,
                            exported: true,
                            is_test: file_is_test,
                            branch_count: branches,
                            hazards: hz,
                            signature: clip_sig(raw_t),
                            doc: extract_doc_above(raw_lines, idx, Lang::JsTs),
                        });
                    }
                }
            }
        }

        for b in mline.bytes() {
            if b == b'{' {
                brace_depth += 1;
                if let Some(pc) = pending_class.take() {
                    class_stack.push((pc, brace_depth));
                }
            } else if b == b'}' {
                brace_depth -= 1;
                while let Some(&(_, d)) = class_stack.last() {
                    if brace_depth < d {
                        class_stack.pop();
                    } else {
                        break;
                    }
                }
            }
        }
    }
}

fn extract_js_prop_string(line: &str, key: &str) -> Option<String> {
    let pos = line.find(key)?;
    let rest = line[pos + key.len()..].trim_start();
    let q = rest.bytes().next().filter(|&b| b == b'\'' || b == b'"')?;
    let end = rest[1..].find(q as char)?;
    let val = &rest[1..1 + end];
    if !val.is_empty()
        && val
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        Some(val.to_string())
    } else {
        None
    }
}

fn extract_js_mcp_handlers(raw_line: &str, masked_line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let is_tool_tok = |val: &str| -> bool {
        !val.is_empty()
            && val.len() <= 64
            && val
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    };

    // 1. `case 'tool':`
    if let Some(rest) = raw_line.strip_prefix("case ") {
        let rest = rest.trim_start();
        if let Some(q) = rest.bytes().next().filter(|&b| b == b'\'' || b == b'"') {
            if let Some(end) = rest[1..].find(q as char) {
                let val = &rest[1..1 + end];
                if is_tool_tok(val) {
                    out.push(val.to_string());
                }
            }
        }
    }

    // 2. `=== 'tool'` / `!== 'tool'` comparisons (e.g. `if (name === 'fast_search')`)
    for op in ["=== ", "!== ", "==="] {
        let mut from = 0usize;
        while let Some(pos) = raw_line[from..].find(op) {
            let after = raw_line[from + pos + op.len()..].trim_start();
            if let Some(q) = after.bytes().next().filter(|&b| b == b'\'' || b == b'"') {
                if let Some(end) = after[1..].find(q as char) {
                    let val = &after[1..1 + end];
                    if is_tool_tok(val) && !out.iter().any(|x| x == val) {
                        out.push(val.to_string());
                    }
                }
            }
            from += pos + op.len();
        }
    }

    // 3. Dispatch table maps: `const RUNNERS = { build_and_test: ..., game_smoke: ... };`
    if (masked_line.contains("RUNNERS") || masked_line.contains("HANDLERS") || masked_line.contains("DISPATCH"))
        && masked_line.contains('{')
        && masked_line.contains('}')
    {
        if let (Some(l), Some(r)) = (masked_line.find('{'), masked_line.rfind('}')) {
            if r > l {
                for entry in masked_line[l + 1..r].split(',') {
                    if let Some((k, _)) = entry.split_once(':') {
                        let kt = k.trim();
                        if is_tool_tok(kt) && !out.iter().any(|x| x == kt) {
                            out.push(kt.to_string());
                        }
                    }
                }
            }
        }
    }

    out
}

fn parse_python(
    raw_lines: &[&str],
    masked_lines: &[&str],
    file_is_test: bool,
    symbols: &mut Vec<SymbolDef>,
    imports: &mut Vec<ImportRef>,
    ffi_items: &mut Vec<FfiItem>,
) {
    let mut class_stack: Vec<(String, usize)> = Vec::new();
    for (idx, mline) in masked_lines.iter().enumerate() {
        let raw = raw_lines[idx];
        let trimmed = mline.trim();
        let raw_t = raw.trim();
        let line_no = (idx + 1) as u32;
        if trimmed.is_empty() {
            continue;
        }
        let ind = indent_width(mline);
        while let Some(&(_, ci)) = class_stack.last() {
            if ind <= ci {
                class_stack.pop();
            } else {
                break;
            }
        }

        // Imports
        if let Some(rest) = trimmed.strip_prefix("import ") {
            imports.push(ImportRef {
                line: line_no,
                target: rest.split_whitespace().next().unwrap_or("").to_string(),
                raw: clip_sig(raw_t),
            });
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("from ") {
            if let Some(mod_name) = rest.split_whitespace().next() {
                imports.push(ImportRef {
                    line: line_no,
                    target: mod_name.to_string(),
                    raw: clip_sig(raw_t),
                });
            }
            continue;
        }

        // ctypes / cffi FFI bindings
        if raw_t.contains("CDLL(")
            || raw_t.contains("WinDLL(")
            || raw_t.contains("ffi.cdef")
            || raw_t.contains(".argtypes")
            || raw_t.contains(".restype")
        {
            let name = raw_t
                .split('.')
                .rev()
                .nth(1)
                .and_then(parse_ident_after)
                .unwrap_or("ctypes_ffi")
                .to_string();
            ffi_items.push(FfiItem {
                kind: FfiKind::PyCtypesRef,
                name,
                line: line_no,
                detail: clip_sig(raw_t),
            });
        }

        let s = trimmed.strip_prefix("async ").unwrap_or(trimmed);
        if let Some(rest) = s.strip_prefix("def ") {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = find_indent_block_end(masked_lines, idx);
                let (branches, hz) = count_branches_and_hazards(masked_lines, idx, end_idx);
                let (kind, qualified) = if let Some((cls, _)) = class_stack.last() {
                    (SymKind::Method, format!("{cls}.{name}"))
                } else {
                    (SymKind::Function, name.to_string())
                };
                let doc = extract_python_docstring(raw_lines, idx + 1)
                    .unwrap_or_else(|| extract_doc_above(raw_lines, idx, Lang::Python));
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified,
                    kind,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported: !name.starts_with('_'),
                    is_test: file_is_test || name.starts_with("test_"),
                    branch_count: branches,
                    hazards: hz,
                    signature: clip_sig(raw_t),
                    doc,
                });
            }
        } else if let Some(rest) = s.strip_prefix("class ") {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = find_indent_block_end(masked_lines, idx);
                let doc = extract_python_docstring(raw_lines, idx + 1)
                    .unwrap_or_else(|| extract_doc_above(raw_lines, idx, Lang::Python));
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Class,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported: !name.starts_with('_'),
                    is_test: file_is_test || name.starts_with("Test"),
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw_t),
                    doc,
                });
                class_stack.push((name.to_string(), ind));
            }
        } else if ind == 0 && trimmed.contains('=') && !trimmed.contains("==") {
            if let Some(name) = parse_ident_after(trimmed) {
                if name.len() >= 2 && name.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_') {
                    symbols.push(SymbolDef {
                        name: name.to_string(),
                        qualified: name.to_string(),
                        kind: SymKind::Const,
                        start_line: line_no,
                        end_line: line_no,
                        exported: !name.starts_with('_'),
                        is_test: file_is_test,
                        branch_count: 1,
                        hazards: HazardCounts::default(),
                        signature: clip_sig(raw_t),
                        doc: extract_doc_above(raw_lines, idx, Lang::Python),
                    });
                }
            }
        }
    }
}

fn extract_python_docstring(raw_lines: &[&str], next_idx: usize) -> Option<String> {
    let line = raw_lines.get(next_idx)?.trim();
    for q in ["\"\"\"", "'''"] {
        if let Some(rest) = line.strip_prefix(q) {
            let cleaned = rest.trim_end_matches(q).trim();
            if !cleaned.is_empty() {
                return Some(clip_sig(cleaned));
            }
        }
    }
    None
}

fn parse_powershell(
    raw_lines: &[&str],
    masked_lines: &[&str],
    file_is_test: bool,
    symbols: &mut Vec<SymbolDef>,
    imports: &mut Vec<ImportRef>,
) {
    let mut exported_members: HashSet<String> = HashSet::new();
    for (idx, mline) in masked_lines.iter().enumerate() {
        let raw_t = raw_lines[idx].trim();
        let trimmed = mline.trim();
        let lower = trimmed.to_ascii_lowercase();
        let line_no = (idx + 1) as u32;

        if lower.starts_with("import-module ") {
            let target = raw_t[14..].trim().trim_matches(|c| c == '\'' || c == '"');
            imports.push(ImportRef {
                line: line_no,
                target: target.to_string(),
                raw: clip_sig(raw_t),
            });
            continue;
        }
        if lower.starts_with("export-modulemember") {
            for tok in raw_t.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-') {
                if tok.contains('-') && !tok.eq_ignore_ascii_case("Export-ModuleMember") {
                    exported_members.insert(tok.to_ascii_lowercase());
                }
            }
            continue;
        }

        let kw_len = if lower.starts_with("function ") {
            9
        } else if lower.starts_with("filter ") {
            7
        } else {
            0
        };
        if kw_len > 0 {
            if let Some(name) = parse_ps_ident_after(&trimmed[kw_len..]) {
                let end_idx = find_brace_block_end(masked_lines, idx);
                let (branches, hz) = count_branches_and_hazards(masked_lines, idx, end_idx);
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Function,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported: true,
                    is_test: file_is_test,
                    branch_count: branches,
                    hazards: hz,
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::PowerShell),
                });
            }
        }
    }
    if !exported_members.is_empty() {
        for sym in symbols.iter_mut() {
            sym.exported = exported_members.contains(&sym.name.to_ascii_lowercase());
        }
    }
}

fn parse_shader(
    raw_lines: &[&str],
    masked_lines: &[&str],
    symbols: &mut Vec<SymbolDef>,
    imports: &mut Vec<ImportRef>,
) {
    let mut pending_entry = false;
    for (idx, mline) in masked_lines.iter().enumerate() {
        let raw_t = raw_lines[idx].trim();
        let trimmed = mline.trim();
        let line_no = (idx + 1) as u32;

        if let Some(rest) = raw_t.strip_prefix("#include") {
            let target = rest.trim().trim_matches(|c| c == '"' || c == '<' || c == '>');
            if !target.is_empty() {
                imports.push(ImportRef {
                    line: line_no,
                    target: target.to_string(),
                    raw: clip_sig(raw_t),
                });
            }
            continue;
        }

        if trimmed.contains("@vertex")
            || trimmed.contains("@fragment")
            || trimmed.contains("@compute")
        {
            pending_entry = true;
        }

        if let Some(rest) = trimmed.strip_prefix("struct ") {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = find_brace_block_end(masked_lines, idx);
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Struct,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported: true,
                    is_test: false,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::Shader),
                });
                pending_entry = false;
            }
        } else if let Some(rest) = trimmed.strip_prefix("cbuffer ") {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = find_brace_block_end(masked_lines, idx);
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::ShaderBuffer,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported: true,
                    is_test: false,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::Shader),
                });
                pending_entry = false;
            }
        } else if trimmed.contains("@group(") && trimmed.contains("var") {
            if let Some(var_pos) = trimmed.find("var") {
                let after = &trimmed[var_pos + 3..];
                let after_angle = if let Some(gt) = after.find('>') {
                    &after[gt + 1..]
                } else {
                    after
                };
                if let Some(name) = parse_ident_after(after_angle) {
                    symbols.push(SymbolDef {
                        name: name.to_string(),
                        qualified: name.to_string(),
                        kind: SymKind::ShaderBuffer,
                        start_line: line_no,
                        end_line: line_no,
                        exported: true,
                        is_test: false,
                        branch_count: 1,
                        hazards: HazardCounts::default(),
                        signature: clip_sig(raw_t),
                        doc: extract_doc_above(raw_lines, idx, Lang::Shader),
                    });
                }
            }
        } else if let Some(fn_pos) = trimmed.find("fn ") {
            let prefix = trimmed[..fn_pos].trim();
            if prefix.is_empty() || prefix.starts_with('@') {
                if let Some(name) = parse_ident_after(&trimmed[fn_pos + 3..]) {
                    let end_idx = find_brace_block_end(masked_lines, idx);
                    let (branches, hz) = count_branches_and_hazards(masked_lines, idx, end_idx);
                    symbols.push(SymbolDef {
                        name: name.to_string(),
                        qualified: name.to_string(),
                        kind: if pending_entry {
                            SymKind::ShaderEntry
                        } else {
                            SymKind::Function
                        },
                        start_line: line_no,
                        end_line: (end_idx + 1) as u32,
                        exported: pending_entry,
                        is_test: false,
                        branch_count: branches,
                        hazards: hz,
                        signature: clip_sig(raw_t),
                        doc: extract_doc_above(raw_lines, idx, Lang::Shader),
                    });
                    pending_entry = false;
                }
            }
        } else if let Some((fn_name, _, true)) =
            try_parse_cpp_function(trimmed, masked_lines, idx, 0, false)
        {
            let end_idx = find_brace_block_end(masked_lines, idx);
            let (branches, hz) = count_branches_and_hazards(masked_lines, idx, end_idx);
            let is_entry = pending_entry || fn_name == "main" || fn_name.ends_with("Main");
            symbols.push(SymbolDef {
                name: fn_name.clone(),
                qualified: fn_name,
                kind: if is_entry {
                    SymKind::ShaderEntry
                } else {
                    SymKind::Function
                },
                start_line: line_no,
                end_line: (end_idx + 1) as u32,
                exported: is_entry,
                is_test: false,
                branch_count: branches,
                hazards: hz,
                signature: clip_sig(raw_t),
                doc: extract_doc_above(raw_lines, idx, Lang::Shader),
            });
            pending_entry = false;
        } else if !trimmed.is_empty() && !trimmed.starts_with('@') {
            pending_entry = false;
        }
    }
}

fn parse_gdscript(
    raw_lines: &[&str],
    masked_lines: &[&str],
    file_is_test: bool,
    symbols: &mut Vec<SymbolDef>,
) {
    let mut class_name: Option<String> = None;
    for (idx, mline) in masked_lines.iter().enumerate() {
        let raw_t = raw_lines[idx].trim();
        let trimmed = mline.trim();
        let line_no = (idx + 1) as u32;

        if let Some(rest) = trimmed.strip_prefix("class_name ") {
            if let Some(name) = parse_ident_after(rest) {
                class_name = Some(name.to_string());
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Class,
                    start_line: line_no,
                    end_line: masked_lines.len() as u32,
                    exported: true,
                    is_test: file_is_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::GdScript),
                });
            }
        } else if let Some(rest) = trimmed
            .strip_prefix("func ")
            .or_else(|| trimmed.strip_prefix("static func "))
        {
            if let Some(name) = parse_ident_after(rest) {
                let end_idx = find_indent_block_end(masked_lines, idx);
                let (branches, hz) = count_branches_and_hazards(masked_lines, idx, end_idx);
                let qualified = if let Some(ref cls) = class_name {
                    format!("{cls}.{name}")
                } else {
                    name.to_string()
                };
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified,
                    kind: SymKind::Function,
                    start_line: line_no,
                    end_line: (end_idx + 1) as u32,
                    exported: !name.starts_with('_'),
                    is_test: file_is_test,
                    branch_count: branches,
                    hazards: hz,
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::GdScript),
                });
            }
        } else if let Some(rest) = trimmed.strip_prefix("signal ") {
            if let Some(name) = parse_ident_after(rest) {
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Signal,
                    start_line: line_no,
                    end_line: line_no,
                    exported: true,
                    is_test: file_is_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::GdScript),
                });
            }
        } else if let Some(rest) = trimmed.strip_prefix("enum ") {
            if let Some(name) = parse_ident_after(rest) {
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Enum,
                    start_line: line_no,
                    end_line: line_no,
                    exported: true,
                    is_test: file_is_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::GdScript),
                });
            }
        } else if let Some(rest) = trimmed.strip_prefix("const ") {
            if let Some(name) = parse_ident_after(rest) {
                symbols.push(SymbolDef {
                    name: name.to_string(),
                    qualified: name.to_string(),
                    kind: SymKind::Const,
                    start_line: line_no,
                    end_line: line_no,
                    exported: true,
                    is_test: file_is_test,
                    branch_count: 1,
                    hazards: HazardCounts::default(),
                    signature: clip_sig(raw_t),
                    doc: extract_doc_above(raw_lines, idx, Lang::GdScript),
                });
            }
        } else if trimmed.starts_with("@export") && trimmed.contains("var ") {
            if let Some(vp) = trimmed.find("var ") {
                if let Some(name) = parse_ident_after(&trimmed[vp + 4..]) {
                    symbols.push(SymbolDef {
                        name: name.to_string(),
                        qualified: name.to_string(),
                        kind: SymKind::Static,
                        start_line: line_no,
                        end_line: line_no,
                        exported: true,
                        is_test: file_is_test,
                        branch_count: 1,
                        hazards: HazardCounts::default(),
                        signature: clip_sig(raw_t),
                        doc: extract_doc_above(raw_lines, idx, Lang::GdScript),
                    });
                }
            }
        }
    }
}

fn parse_recomp_table(
    raw_lines: &[&str],
    symbols: &mut Vec<SymbolDef>,
    recomp_syms: &mut Vec<RecompSym>,
) {
    // Supports:
    // 1. `.sym` / `.map`: `80012340 func_name` or `0x80012340 = func_name` or `func_name = 0x80012340`
    // 2. TOML blocks: `[[functions]]` / `[[overlays]]` with `name = "..."`, `vram = 0x...` / `address = 0x...`
    // 3. Inline TOML tables: `{ name = "FUNC_0x80012340", vram = 0x80012340 }`
    let mut pending_name: Option<(String, u32)> = None;
    let mut pending_addr: Option<(u64, u32)> = None;
    let mut section_kind = "table";

    let flush = |p_name: &mut Option<(String, u32)>,
                 p_addr: &mut Option<(u64, u32)>,
                 sk: &str,
                 symbols: &mut Vec<SymbolDef>,
                 recomp_syms: &mut Vec<RecompSym>| {
        if let (Some((name, nl)), Some((addr, al))) = (p_name.take(), p_addr.take()) {
            let line = nl.min(al);
            let is_stub = name.starts_with("sub_") || name.starts_with("FUNC_0x");
            recomp_syms.push(RecompSym {
                addr,
                name: name.clone(),
                kind: sk.to_string(),
                line,
                is_stub,
            });
            symbols.push(SymbolDef {
                name: name.clone(),
                qualified: format!("0x{addr:08X}::{name}"),
                kind: SymKind::RecompAddr,
                start_line: line,
                end_line: line,
                exported: true,
                is_test: false,
                branch_count: 1,
                hazards: HazardCounts::default(),
                signature: format!("0x{addr:08X} {name}"),
                doc: String::new(),
            });
        }
    };

    for (idx, raw) in raw_lines.iter().enumerate() {
        let t = raw.split('#').next().unwrap_or(raw).trim();
        let line_no = (idx + 1) as u32;
        if t.is_empty() {
            continue;
        }
        if t.starts_with('[') {
            flush(
                &mut pending_name,
                &mut pending_addr,
                section_kind,
                symbols,
                recomp_syms,
            );
            let low = t.to_ascii_lowercase();
            section_kind = if low.contains("ovl") || low.contains("overlay") {
                "overlay"
            } else {
                "table"
            };
            continue;
        }

        // Inline `{ name = "...", vram = 0x... }` (also handles TOML arrays `stubs = [ { ... } ]`)
        if let (Some(lb), Some(rb)) = (t.find('{'), t.rfind('}')) {
            if rb > lb {
                let inner = &t[lb + 1..rb];
                let mut in_name = None;
                let mut in_addr = None;
                for part in inner.split(',') {
                    if let Some((k, v)) = part.split_once('=') {
                        let kt = k.trim();
                        let vt = v.trim().trim_matches(|c| c == '"' || c == '\'');
                        if kt == "name" || kt == "symbol" {
                            in_name = Some(vt.to_string());
                        } else if matches!(kt, "vram" | "addr" | "address" | "start" | "offset") {
                            in_addr = parse_hex_u64(vt);
                        }
                    }
                }
                if let (Some(name), Some(addr)) = (in_name, in_addr) {
                    let is_stub = name.starts_with("sub_") || name.starts_with("FUNC_0x");
                    recomp_syms.push(RecompSym {
                        addr,
                        name: name.clone(),
                        kind: section_kind.to_string(),
                        line: line_no,
                        is_stub,
                    });
                    symbols.push(SymbolDef {
                        name: name.clone(),
                        qualified: format!("0x{addr:08X}::{name}"),
                        kind: SymKind::RecompAddr,
                        start_line: line_no,
                        end_line: line_no,
                        exported: true,
                        is_test: false,
                        branch_count: 1,
                        hazards: HazardCounts::default(),
                        signature: clip_sig(t),
                        doc: String::new(),
                    });
                    continue;
                }
            }
        }

        if let Some((k, v)) = t.split_once('=') {
            let kt = k.trim();
            let vt = v.trim().trim_matches(|c| c == '"' || c == '\'');
            if matches!(kt, "name" | "symbol" | "func") {
                pending_name = Some((vt.to_string(), line_no));
            } else if matches!(kt, "vram" | "addr" | "address" | "start" | "entry") {
                if let Some(addr) = parse_hex_u64(vt) {
                    pending_addr = Some((addr, line_no));
                }
            } else if let Some(addr) = parse_hex_u64(kt) {
                // `0x80012340 = my_func`
                if let Some(name) = parse_ident_after(vt) {
                    let mut pn = Some((name.to_string(), line_no));
                    let mut pa = Some((addr, line_no));
                    flush(&mut pn, &mut pa, section_kind, symbols, recomp_syms);
                }
            } else if let Some(addr) = parse_hex_u64(vt) {
                // `my_func = 0x80012340` — exclude known TOML range/section metadata keys
                let kt_low = kt.to_ascii_lowercase();
                let is_meta_key = matches!(
                    kt_low.as_str(),
                    "end"
                        | "size"
                        | "gp"
                        | "sp"
                        | "stack"
                        | "base"
                        | "text_start"
                        | "text_end"
                        | "bss_start"
                        | "bss_end"
                        | "ram_base"
                        | "ram_end"
                        | "vram_start"
                        | "vram_end"
                        | "load_addr"
                        | "rom_offset"
                        | "entry_point"
                );
                if !is_meta_key {
                    if let Some(name) = parse_ident_after(kt) {
                        if is_recomp_ram_addr(addr)
                            || name.starts_with("FUNC_")
                            || name.starts_with("sub_")
                            || name.starts_with("ovl_")
                        {
                            let mut pn = Some((name.to_string(), line_no));
                            let mut pa = Some((addr, line_no));
                            flush(&mut pn, &mut pa, section_kind, symbols, recomp_syms);
                        }
                    }
                }
            }
            if pending_name.is_some() && pending_addr.is_some() {
                flush(
                    &mut pending_name,
                    &mut pending_addr,
                    section_kind,
                    symbols,
                    recomp_syms,
                );
            }
            continue;
        }

        // Whitespace-separated `.sym`/`.map`: `80012340 func_name`
        let mut parts = t.split_whitespace();
        if let (Some(p1), Some(p2)) = (parts.next(), parts.next()) {
            if let Some(addr) = parse_hex_u64(p1) {
                if let Some(name) = parse_ident_after(p2) {
                    if is_recomp_ram_addr(addr) || p1.starts_with("0x") || p1.len() == 8 {
                        let mut pn = Some((name.to_string(), line_no));
                        let mut pa = Some((addr, line_no));
                        flush(&mut pn, &mut pa, section_kind, symbols, recomp_syms);
                    }
                }
            }
        }
    }
    flush(
        &mut pending_name,
        &mut pending_addr,
        section_kind,
        symbols,
        recomp_syms,
    );
}

fn is_noise_keyword(tok: &str) -> bool {
    matches!(
        tok,
        "if" | "else"
            | "for"
            | "while"
            | "loop"
            | "return"
            | "break"
            | "continue"
            | "match"
            | "switch"
            | "case"
            | "default"
            | "let"
            | "const"
            | "var"
            | "mut"
            | "fn"
            | "pub"
            | "use"
            | "mod"
            | "struct"
            | "enum"
            | "trait"
            | "impl"
            | "type"
            | "where"
            | "as"
            | "in"
            | "of"
            | "from"
            | "import"
            | "export"
            | "function"
            | "async"
            | "await"
            | "class"
            | "extends"
            | "new"
            | "try"
            | "catch"
            | "finally"
            | "throw"
            | "def"
            | "pass"
            | "and"
            | "or"
            | "not"
            | "is"
            | "elif"
            | "lambda"
            | "with"
            | "yield"
            | "true"
            | "false"
            | "True"
            | "False"
            | "None"
            | "null"
            | "undefined"
            | "self"
            | "Self"
            | "this"
            | "super"
            | "void"
            | "int"
            | "bool"
            | "char"
            | "float"
            | "double"
            | "auto"
            | "static"
            | "inline"
            | "extern"
            | "virtual"
            | "override"
            | "constexpr"
            | "typename"
            | "template"
            | "namespace"
            | "public"
            | "private"
            | "protected"
            | "u8"
            | "u16"
            | "u32"
            | "u64"
            | "usize"
            | "i8"
            | "i16"
            | "i32"
            | "i64"
            | "isize"
            | "f32"
            | "f64"
            | "str"
            | "String"
            | "Vec"
            | "Option"
            | "Result"
            | "Some"
            | "Ok"
            | "Err"
            | "func"
            | "signal"
            | "param"
            | "foreach"
    )
}

fn collect_identifier_refs(
    masked_lines: &[&str],
    symbols: &[SymbolDef],
    file_is_test: bool,
    lang: Lang,
) -> Vec<(String, Vec<RefSite>)> {
    let mut map: HashMap<String, Vec<RefSite>> = HashMap::new();
    let allow_dash = lang == Lang::PowerShell;

    for (idx, line) in masked_lines.iter().enumerate() {
        let line_no = (idx + 1) as u32;
        let trimmed = line.trim_start();
        let is_import_line = trimmed.starts_with("use ")
            || trimmed.starts_with("pub use ")
            || trimmed.starts_with("import ")
            || trimmed.starts_with("from ")
            || trimmed.starts_with("#include");

        // Resolve innermost enclosing symbol once per line
        let mut enclosing_idx: u32 = u32::MAX;
        let mut enclosing_is_test = file_is_test;
        let mut best_span = u32::MAX;
        for (si, sym) in symbols.iter().enumerate() {
            if sym.start_line > line_no {
                break;
            }
            if line_no <= sym.end_line {
                let sp = sym.end_line.saturating_sub(sym.start_line);
                if sp <= best_span {
                    best_span = sp;
                    enclosing_idx = si as u32;
                    enclosing_is_test = file_is_test || sym.is_test;
                }
            }
        }

        let bytes = line.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            if is_ident_start(bytes[i]) {
                let s = i;
                i += 1;
                while i < bytes.len()
                    && (is_ident_continue(bytes[i]) || (allow_dash && bytes[i] == b'-'))
                {
                    i += 1;
                }
                let tok = &line[s..i];
                if tok.len() >= 2 && !is_noise_keyword(tok) {
                    // Check if next non-space token indicates a call: `(`, `!(`, `::<`
                    let mut j = i;
                    while j < bytes.len() && bytes[j] == b' ' {
                        j += 1;
                    }
                    let is_call = (j < bytes.len() && bytes[j] == b'(')
                        || (j + 1 < bytes.len() && bytes[j] == b'!' && bytes[j + 1] == b'(')
                        || (j + 2 < bytes.len()
                            && bytes[j] == b':'
                            && bytes[j + 1] == b':'
                            && bytes[j + 2] == b'<');

                    let kind = if is_import_line {
                        RefKind::Import
                    } else if enclosing_is_test {
                        RefKind::Test
                    } else if is_call {
                        RefKind::Call
                    } else {
                        RefKind::TypeOrRef
                    };

                    let sites = map.entry(tok.to_string()).or_default();
                    // Deduplicate identical (line, kind) per identifier to keep index compact
                    if sites
                        .last()
                        .map_or(true, |prev| prev.line != line_no || prev.kind != kind)
                    {
                        sites.push(RefSite {
                            line: line_no,
                            kind,
                            enclosing_sym: enclosing_idx,
                        });
                    }
                }
            } else {
                i += 1;
            }
        }
    }

    let mut out: Vec<(String, Vec<RefSite>)> = map.into_iter().collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

pub fn parse_source_file(
    rel_slash: &str,
    lang: Lang,
    text: &str,
    mtime_ns: u64,
    size: u64,
) -> IndexedFile {
    let text = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    let masked = mask_comments_and_strings(text, lang);
    let raw_lines: Vec<&str> = text.lines().collect();
    let masked_lines: Vec<&str> = masked.lines().collect();
    let line_count = raw_lines.len() as u32;
    let file_is_test = is_test_path(rel_slash);

    let mut symbols = Vec::new();
    let mut imports = Vec::new();
    let mut ffi_items = Vec::new();
    let mut recomp_syms = Vec::new();

    match lang {
        Lang::Rust => parse_rust(
            &raw_lines,
            &masked_lines,
            file_is_test,
            &mut symbols,
            &mut imports,
            &mut ffi_items,
        ),
        Lang::Cpp => parse_cpp(
            rel_slash,
            &raw_lines,
            &masked_lines,
            file_is_test,
            &mut symbols,
            &mut imports,
            &mut ffi_items,
            &mut recomp_syms,
        ),
        Lang::JsTs => parse_js_ts(
            rel_slash,
            &raw_lines,
            &masked_lines,
            file_is_test,
            &mut symbols,
            &mut imports,
            &mut ffi_items,
        ),
        Lang::Python => parse_python(
            &raw_lines,
            &masked_lines,
            file_is_test,
            &mut symbols,
            &mut imports,
            &mut ffi_items,
        ),
        Lang::PowerShell => parse_powershell(
            &raw_lines,
            &masked_lines,
            file_is_test,
            &mut symbols,
            &mut imports,
        ),
        Lang::Shader => parse_shader(&raw_lines, &masked_lines, &mut symbols, &mut imports),
        Lang::GdScript => parse_gdscript(&raw_lines, &masked_lines, file_is_test, &mut symbols),
        Lang::Recomp => parse_recomp_table(&raw_lines, &mut symbols, &mut recomp_syms),
    }

    symbols.sort_by_key(|s| (s.start_line, s.end_line));
    let (_, file_hazards) = if masked_lines.is_empty() {
        (1, HazardCounts::default())
    } else {
        count_branches_and_hazards(&masked_lines, 0, masked_lines.len() - 1)
    };
    let refs = collect_identifier_refs(&masked_lines, &symbols, file_is_test, lang);

    IndexedFile {
        rel_slash: rel_slash.to_string(),
        lang,
        mtime_ns,
        size,
        line_count,
        symbols,
        imports,
        refs,
        ffi_items,
        recomp_syms,
        file_hazards,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn parses_all_8_language_families_and_strips_comments_strings() {
        // 1. Rust
        let rs = parse_source_file(
            "src/lib.rs",
            Lang::Rust,
            r#"/// Exported C API
#[no_mangle]
pub extern "C" fn agy_init(x: i32) -> i32 {
    // helper_fake_call() inside comment must NOT be a ref
    let _s = "helper_fake_call() inside string";
    if x > 0 { helper_real(x) } else { 0 }
}
fn helper_real(v: i32) -> i32 { v + 1 }
#[test]
fn test_init() { assert_eq!(agy_init(1), 2); }
"#,
            1,
            100,
        );
        assert!(rs.symbols.iter().any(|s| s.name == "agy_init" && s.exported));
        assert!(rs.symbols.iter().any(|s| s.name == "test_init" && s.is_test));
        assert!(rs.ffi_items.iter().any(|f| f.kind == FfiKind::RustExternExport && f.name == "agy_init"));
        assert!(!rs.refs.iter().any(|(id, _)| id == "helper_fake_call"));
        assert!(rs.refs.iter().any(|(id, sites)| id == "helper_real" && sites.iter().any(|s| s.kind == RefKind::Call)));

        // 2. C++ + Recomp
        let cpp = parse_source_file(
            "src/recomp_funcs.cpp",
            Lang::Cpp,
            r#"#include "recomp.h"
extern "C" int agy_init(int x);
class Cpu {
public:
    void step(int cycles) {
        if (cycles > 0) FUNC_0x80012340();
    }
};
void FUNC_0x80012340() {
    // real body
    int a = 1;
    int b = a + 2;
    (void)b;
}
REGISTER_FUNC(0x80012340, FUNC_0x80012340);
"#,
            1,
            100,
        );
        assert!(cpp.symbols.iter().any(|s| s.name == "Cpu" && s.kind == SymKind::Class));
        assert!(cpp.symbols.iter().any(|s| s.name == "step" && s.qualified == "Cpu::step"));
        assert!(cpp.recomp_syms.iter().any(|r| r.addr == 0x8001_2340 && r.name == "FUNC_0x80012340"));

        // 3. JS/TS
        let js = parse_source_file(
            "modules/dev-toolbox/bin/server.mjs",
            Lang::JsTs,
            r#"import { callEngineSync } from '../../shared/agy-engine-client.mjs';
const TOOLS = [
  { name: 'fast_find', description: 'find' },
];
export const runQuery = (p) => callEngineSync('fast_find', p);
export function dispatch(name) {
  switch (name) {
    case 'fast_find': return runQuery({});
  }
}
"#,
            1,
            100,
        );
        assert!(js.symbols.iter().any(|s| s.name == "runQuery" && s.kind == SymKind::Function));
        assert!(js.ffi_items.iter().any(|f| f.kind == FfiKind::JsEngineCall && f.name == "fast_find"));
        assert!(js.ffi_items.iter().any(|f| f.kind == FfiKind::McpToolDecl && f.name == "fast_find"));
        assert!(js.ffi_items.iter().any(|f| f.kind == FfiKind::McpToolHandler && f.name == "fast_find"));

        // 4. Python
        let py = parse_source_file(
            "scripts/tool.py",
            Lang::Python,
            r#"import ctypes
MAX_ITEMS = 64
class Runner:
    def execute(self, n):
        """Runs n steps"""
        if n > 0:
            return n
        return 0
lib = ctypes.CDLL("agy.dll")
"#,
            1,
            100,
        );
        assert!(py.symbols.iter().any(|s| s.name == "Runner" && s.kind == SymKind::Class));
        assert!(py.symbols.iter().any(|s| s.qualified == "Runner.execute" && s.doc.contains("Runs n steps")));
        assert!(py.symbols.iter().any(|s| s.name == "MAX_ITEMS" && s.kind == SymKind::Const));
        assert!(!py.ffi_items.is_empty());

        // 5. PowerShell
        let ps = parse_source_file(
            "scripts/install.ps1",
            Lang::PowerShell,
            r#"<# Commented-out function Fake-Func { } #>
function Install-AgyEngine {
    [CmdletBinding()]
    param([string]$Root)
    if ($Root) { Write-Host $Root }
}
"#,
            1,
            100,
        );
        assert!(ps.symbols.iter().any(|s| s.name == "Install-AgyEngine"));
        assert!(!ps.symbols.iter().any(|s| s.name == "Fake-Func"));

        // 6. WGSL Shader
        let wgsl = parse_source_file(
            "shaders/blit.wgsl",
            Lang::Shader,
            r#"struct Uniforms { scale: f32 };
@group(0) @binding(0) var<uniform> u: Uniforms;
@fragment
fn fs_main(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
    return vec4<f32>(uv, u.scale, 1.0);
}
"#,
            1,
            100,
        );
        assert!(wgsl.symbols.iter().any(|s| s.name == "Uniforms" && s.kind == SymKind::Struct));
        assert!(wgsl.symbols.iter().any(|s| s.name == "u" && s.kind == SymKind::ShaderBuffer));
        assert!(wgsl.symbols.iter().any(|s| s.name == "fs_main" && s.kind == SymKind::ShaderEntry));

        // 7. GDScript
        let gd = parse_source_file(
            "scripts/player.gd",
            Lang::GdScript,
            r#"class_name Player
signal damaged(amount)
@export var speed := 120.0
func _physics_process(delta):
    if delta > 0:
        pass
"#,
            1,
            100,
        );
        assert!(gd.symbols.iter().any(|s| s.name == "Player" && s.kind == SymKind::Class));
        assert!(gd.symbols.iter().any(|s| s.name == "damaged" && s.kind == SymKind::Signal));
        assert!(gd.symbols.iter().any(|s| s.qualified == "Player._physics_process"));

        // 8. Recomp TOML/SYM
        let rc = parse_source_file(
            "recomp/symbols.toml",
            Lang::Recomp,
            r#"[[functions]]
name = "boot_main"
vram = 0x80012340

[[overlays]]
name = "ovl_battle_init"
address = 0x00104000
"#,
            1,
            100,
        );
        assert!(rc.recomp_syms.iter().any(|r| r.addr == 0x8001_2340 && r.name == "boot_main"));
        assert!(rc.recomp_syms.iter().any(|r| r.addr == 0x0010_4000 && r.name == "ovl_battle_init"));
    }

    #[test]
    fn snapshot_codec_roundtrips_and_incremental_cache_invalidates_on_edit() {
        let dir = tempdir().unwrap();
        let cache_dir = tempdir().unwrap();

        let f1 = dir.path().join("alpha.rs");
        fs::write(&f1, "pub fn first_sym() -> i32 { 1 }\n").unwrap();

        let dir_cache = DirIndexCache::new();
        let code_cache = CodeIndexCache::with_cache_dir(cache_dir.path().to_path_buf());

        let idx1 = code_cache.get_or_update(&dir_cache, dir.path()).unwrap();
        assert!(idx1.sym_by_name.contains_key("first_sym"));
        assert_eq!(idx1.last_reparse_count, 1);

        // Second call hits warm in-memory cache
        let idx2 = code_cache.get_or_update(&dir_cache, dir.path()).unwrap();
        assert!(Arc::ptr_eq(&idx1, &idx2));

        // Fresh cold CodeIndexCache reloads from disk snapshot with 0 reparses
        let cold_cache = CodeIndexCache::with_cache_dir(cache_dir.path().to_path_buf());
        let idx_cold = cold_cache.get_or_update(&dir_cache, dir.path()).unwrap();
        assert!(idx_cold.disk_cache_loaded);
        assert_eq!(idx_cold.last_reparse_count, 0);
        assert_eq!(idx_cold.last_reuse_count, 1);
        assert!(idx_cold.sym_by_name.contains_key("first_sym"));

        // Edit file in-place -> incremental cache detects (mtime, size) delta immediately
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(
            &f1,
            "pub fn first_sym() -> i32 { 1 }\npub fn second_sym() -> i32 { first_sym() }\n",
        )
        .unwrap();
        let idx3 = code_cache.get_or_update(&dir_cache, dir.path()).unwrap();
        assert!(idx3.sym_by_name.contains_key("second_sym"));
        assert_eq!(idx3.last_reparse_count, 1);

        // Binary (NUL-byte) file in repo must NOT break warm cache fast path
        fs::write(dir.path().join("utf16_stub.h"), b"void\0foo\0();\0").unwrap();
        let idx4 = code_cache.get_or_update(&dir_cache, dir.path()).unwrap();
        assert_eq!(idx4.skipped.len(), 1);
        let idx5 = code_cache.get_or_update(&dir_cache, dir.path()).unwrap();
        assert!(Arc::ptr_eq(&idx4, &idx5), "warm cache must hit even when repo contains skipped NUL/oversized files");
    }

    #[test]
    fn lexer_and_multiline_signatures_handle_edge_cases() {
        // JS regex literal with `//` and quotes + nested template literal
        let js_src = "export function clean(u) {\n  const x = u.replace(/^file:\\/\\//i, '');\n  const y = `${x ? `ok_${x}` : `none`}`;\n  return y;\n}\n";
        let js_masked = mask_comments_and_strings(js_src, Lang::JsTs);
        assert_eq!(js_masked.matches('{').count(), js_masked.matches('}').count());
        assert_eq!(js_masked.matches('(').count(), js_masked.matches(')').count());
        let js_idx = parse_source_file("src/a.mjs", Lang::JsTs, js_src, 1, 100);
        assert_eq!(js_idx.symbols[0].end_line, 5);

        // JS function with destructured object parameter defaults `({ a = {} } = {}) {`
        let js_destr = "export function resolveIt({ bypass = false, nested: { x = 1 } = {} } = {}) {\n  return bypass ? x : 0;\n}\n";
        let js_destr_idx = parse_source_file("src/destr.mjs", Lang::JsTs, js_destr, 1, 100);
        assert_eq!(js_destr_idx.symbols[0].name, "resolveIt");
        assert_eq!(js_destr_idx.symbols[0].start_line, 1);
        assert_eq!(js_destr_idx.symbols[0].end_line, 3);

        // Rust `'\''` char literal + UTF-8 char literal + nested generics `impl<T: Into<Vec<u8>>> Foo<T>` + BOM
        let rs_src = "\u{FEFF}impl<T: Into<Vec<u8>>> Foo<T>\nwhere\n    T: Clone,\n{\n    pub fn parse_q(c: char) -> bool {\n        c == '\\'' || c == '—' || c == '{'\n    }\n}\n";
        let rs_masked = mask_comments_and_strings(rs_src.strip_prefix('\u{FEFF}').unwrap(), Lang::Rust);
        assert_eq!(rs_masked.matches('{').count(), rs_masked.matches('}').count());
        let rs_idx = parse_source_file("src/b.rs", Lang::Rust, rs_src, 1, 100);
        assert!(rs_idx.symbols.iter().any(|s| s.qualified == "Foo::parse_q"));

        // C++14 digit separator + raw string + 5-line multiline function signature
        let cpp_src = "void draw_frame(\n    int a,\n    int b,\n    int c,\n    int d)\n{\n    const char* s = R\"raw({not_a_brace)raw\";\n    if (a > 1'000) {\n        (void)s;\n    }\n}\n";
        let cpp_masked = mask_comments_and_strings(cpp_src, Lang::Cpp);
        assert_eq!(cpp_masked.matches('{').count(), cpp_masked.matches('}').count());
        let cpp_idx = parse_source_file("src/c.cpp", Lang::Cpp, cpp_src, 1, 100);
        assert!(cpp_idx.symbols.iter().any(|s| s.name == "draw_frame" && s.end_line == 11));

        // PowerShell here-string & subexpression inside double quotes
        let ps_src = "function Run-It {\n    $s = @\"\n    function Fake-Inside-Here { }\n\"@\n    Write-Host \"$(Get-Date \"yyyy\")\"\n}\n";
        let ps_idx = parse_source_file("scripts/t.ps1", Lang::PowerShell, ps_src, 1, 100);
        assert_eq!(ps_idx.symbols.len(), 1);
        assert_eq!(ps_idx.symbols[0].name, "Run-It");

        // Recomp TOML excludes `end`/`gp`/`text_end` metadata keys and parses inline array tables
        let rc_src = "text_end = 0x80090000\ngp = 0x80081234\nstubs = [ { name = \"ovl_init\", vram = 0x80012340 } ]\n";
        let rc_idx = parse_source_file("recomp/cfg.toml", Lang::Recomp, rc_src, 1, 100);
        assert_eq!(rc_idx.recomp_syms.len(), 1);
        assert_eq!(rc_idx.recomp_syms[0].name, "ovl_init");

        // Escaped newlines inside strings must keep line counts 1:1
        let py_esc = "def a():\n    s = \"line1 \\\nline2\"\n    return 1\n";
        let py_masked = mask_comments_and_strings(py_esc, Lang::Python);
        assert_eq!(py_masked.lines().count(), py_esc.lines().count());
        let py_idx = parse_source_file("src/a.py", Lang::Python, py_esc, 1, 100);
        assert_eq!(py_idx.symbols[0].end_line, 4);

        // C++ constructor multiline initializer list + header prototype vs 1-line leaf recomp func
        let cpp_ctor = "Foo::Foo(int x)\n    : m_x{x},\n      m_y{0}\n{\n    int z = 1;\n}\n";
        let ctor_idx = parse_source_file("src/foo.cpp", Lang::Cpp, cpp_ctor, 1, 100);
        assert_eq!(ctor_idx.symbols[0].end_line, 6);

        let recomp_hdr = parse_source_file("inc/funcs.h", Lang::Cpp, "void FUNC_0x80012340();\n", 1, 40);
        assert_eq!(recomp_hdr.recomp_syms[0].is_stub, true);
        assert_eq!(recomp_hdr.recomp_syms[0].kind, "decl");
        let recomp_leaf = parse_source_file("src/funcs.cpp", Lang::Cpp, "void sub_80012340(int& c) { c = 1; }\n", 1, 40);
        assert_eq!(recomp_leaf.recomp_syms[0].is_stub, false);
        assert_eq!(recomp_leaf.recomp_syms[0].kind, "func");

        // JS multiline import & commented require() ignore
        let js_imp = "import {\n  alpha,\n  beta\n} from './mod.mjs';\n// require('./ghost')\n";
        let js_imp_idx = parse_source_file("src/imp.mjs", Lang::JsTs, js_imp, 1, 100);
        assert_eq!(js_imp_idx.imports.len(), 1);
        assert_eq!(js_imp_idx.imports[0].target, "./mod.mjs");
    }
}
