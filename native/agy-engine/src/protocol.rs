use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;
use thiserror::Error;

use crate::code_intel::CodeIndexCache;
use crate::guard::GuardState;
use crate::memory::MemoryStoreCache;
use crate::search::DirIndexCache;

pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Fast deterministic 12-hex-char fingerprint of an `agy-engine` binary:
/// FNV-1a 64-bit over `file_len_le_u64` + head 64 KB + tail 64 KB.
/// Mirrors `computeBinaryShortHash()` in `modules/shared/agy-engine-client.mjs`
/// so Rust daemon and Node clients derive the exact same versioned pipe name in <0.2ms.
pub fn compute_binary_short_hash(path: &Path) -> String {
    const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const FNV_PRIME: u64 = 0x0100_0000_01b3;
    const SAMPLE: usize = 4096;

    let mut hash = FNV_OFFSET;
    let mut mix = |bytes: &[u8]| {
        for &b in bytes {
            hash ^= b as u64;
            hash = hash.wrapping_mul(FNV_PRIME);
        }
    };

    if let Ok(mut f) = File::open(path) {
        if let Ok(meta) = f.metadata() {
            let len = meta.len();
            mix(&len.to_le_bytes());

            let head_len = (len as usize).min(SAMPLE);
            let mut buf = vec![0u8; head_len];
            if f.read_exact(&mut buf).is_ok() {
                mix(&buf);
            }

            let tail_off = len.saturating_sub(SAMPLE as u64);
            let tail_len = (len - tail_off) as usize;
            if tail_len > 0 && f.seek(SeekFrom::Start(tail_off)).is_ok() {
                let mut tbuf = vec![0u8; tail_len];
                if f.read_exact(&mut tbuf).is_ok() {
                    mix(&tbuf);
                }
            }
            return format!("{hash:016x}")[..12].to_string();
        }
    }

    mix(ENGINE_VERSION.as_bytes());
    format!("{hash:016x}")[..12].to_string()
}

pub fn current_binary_short_hash() -> &'static str {
    static HASH: OnceLock<String> = OnceLock::new();
    HASH.get_or_init(|| {
        std::env::current_exe()
            .map(|p| compute_binary_short_hash(&p))
            .unwrap_or_else(|_| compute_binary_short_hash(Path::new("")))
    })
    .as_str()
}

#[derive(Debug, Error)]
pub enum EngineError {
    #[error("{0}")]
    InvalidInput(String),
    #[error("{0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Image(#[from] image::ImageError),
    #[error("{0}")]
    Json(#[from] serde_json::Error),
    #[error("{0}")]
    Other(String),
}

pub type EngineResult<T> = Result<T, EngineError>;

#[derive(Debug, Deserialize)]
pub struct RpcRequest {
    #[serde(default)]
    pub id: Value,
    pub op: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Serialize)]
pub struct RpcResponse {
    pub id: Value,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl RpcResponse {
    pub fn ok(id: Value, result: Value) -> Self {
        Self {
            id,
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: Value, error: impl Into<String>) -> Self {
        Self {
            id,
            ok: false,
            result: None,
            error: Some(error.into()),
        }
    }
}

#[derive(Debug, Default)]
pub struct EngineMetrics {
    pub requests_total: u64,
    pub op_counts: HashMap<String, u64>,
}

pub struct EngineState {
    pub started_at: Instant,
    pub dir_cache: DirIndexCache,
    pub code_cache: CodeIndexCache,
    pub memory_cache: MemoryStoreCache,
    pub guard_state: GuardState,
    pub metrics: Mutex<EngineMetrics>,
    pub shutdown_requested: AtomicBool,
    pub is_daemon: AtomicBool,
    pub active_pipe_name: Mutex<Option<String>>,
}

impl EngineState {
    pub fn new() -> Self {
        Self {
            started_at: Instant::now(),
            dir_cache: DirIndexCache::new(),
            code_cache: CodeIndexCache::new(),
            memory_cache: MemoryStoreCache::new(),
            guard_state: GuardState::new(),
            metrics: Mutex::new(EngineMetrics::default()),
            shutdown_requested: AtomicBool::new(false),
            is_daemon: AtomicBool::new(false),
            active_pipe_name: Mutex::new(None),
        }
    }

    pub fn record_op(&self, op: &str) {
        if let Ok(mut m) = self.metrics.lock() {
            m.requests_total += 1;
            *m.op_counts.entry(op.to_string()).or_insert(0) += 1;
        }
    }

    pub fn stats_json(&self) -> Value {
        let (requests_total, op_counts) = self
            .metrics
            .lock()
            .map(|m| (m.requests_total, m.op_counts.clone()))
            .unwrap_or_default();
        let cache_stats = self.dir_cache.stats();
        let (code_hits, code_misses, code_roots) = self.code_cache.stats();
        let pipe_name = self.active_pipe_name.lock().ok().and_then(|g| g.clone());
        serde_json::json!({
            "version": ENGINE_VERSION,
            "binaryHash": current_binary_short_hash(),
            "daemon": self.is_daemon.load(Ordering::Relaxed),
            "pipeName": pipe_name,
            "pid": std::process::id(),
            "uptimeMs": self.started_at.elapsed().as_millis() as u64,
            "requestsTotal": requests_total,
            "cacheHits": cache_stats.hits,
            "cacheMisses": cache_stats.misses,
            "indexedRoots": cache_stats.indexed_roots,
            "codeCacheHits": code_hits,
            "codeCacheMisses": code_misses,
            "codeIndexedRoots": code_roots,
            "memoryCachedDirs": self.memory_cache.cached_dirs_count(),
            "opCounts": op_counts,
        })
    }
}

impl Default for EngineState {
    fn default() -> Self {
        Self::new()
    }
}
