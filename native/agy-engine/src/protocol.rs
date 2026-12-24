use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Instant;
use thiserror::Error;

use crate::code_intel::CodeIndexCache;
use crate::guard::GuardState;
use crate::memory::MemoryStoreCache;
use crate::search::DirIndexCache;

pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");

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
        serde_json::json!({
            "version": ENGINE_VERSION,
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
