use serde_json::{Value, json};
use std::io::{self, BufRead, Read, Write};
use std::path::Path;

use crate::memory::{
    DEFAULT_MAX_BYTES, LegacyInboxRow, SearchOptions, SourcesOverride, SyncMode, checkpoint_facts,
    inbox_ack, inbox_import_legacy_batch, inbox_list, inbox_needs_legacy_import, inbox_pop,
    inbox_send, lookup_vaccines, memory_about_with_mode, memory_stats, memory_timeline_with_mode,
    record_vaccine, search_memory, seed_checkpoints, zoom_memory,
};
use crate::protocol::{ENGINE_VERSION, EngineError, EngineResult, EngineState};

pub const MAX_MCP_FRAME_BYTES: usize = 16 * 1024 * 1024;

pub const ALL_MEMORY_TOOLS: &[&str] = &[
    "memory_search",
    "memory_zoom",
    "memory_timeline",
    "memory_about",
    "memory_vaccine",
    "memory_inbox",
    "memory_message_pop",
    "memory_message_send",
    "memory_stats",
];

pub fn mcp_version_banner() -> String {
    format!("agy-memory {ENGINE_VERSION} (agy-engine dual-hemisphere memory)")
}

fn str_opt<'a>(args: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for k in keys {
        if let Some(s) = args.get(*k).and_then(Value::as_str) {
            let t = s.trim();
            if !t.is_empty() {
                return Some(t);
            }
        }
    }
    None
}

fn usize_opt(args: &Value, keys: &[&str], default: usize) -> usize {
    for k in keys {
        if let Some(n) = args.get(*k).and_then(Value::as_u64) {
            return n as usize;
        }
    }
    default
}

fn u64_opt(args: &Value, keys: &[&str], default: u64) -> u64 {
    for k in keys {
        if let Some(n) = args.get(*k).and_then(Value::as_u64) {
            return n;
        }
    }
    default
}

fn bool_opt(args: &Value, keys: &[&str], default: bool) -> bool {
    for k in keys {
        if let Some(b) = args.get(*k).and_then(Value::as_bool) {
            return b;
        }
    }
    default
}

fn string_vec_opt(args: &Value, keys: &[&str]) -> Vec<String> {
    for k in keys {
        if let Some(arr) = args.get(*k).and_then(Value::as_array) {
            return arr
                .iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
        }
        if let Some(s) = args.get(*k).and_then(Value::as_str) {
            let t = s.trim();
            if !t.is_empty() {
                return vec![t.to_string()];
            }
        }
    }
    Vec::new()
}

fn sync_mode_opt(args: &Value) -> SyncMode {
    match args.get("sync").and_then(Value::as_bool) {
        Some(true) => SyncMode::Force,
        Some(false) => SyncMode::Off,
        None => SyncMode::Auto,
    }
}

fn sources_override_opt(args: &Value) -> Option<SourcesOverride> {
    args.get("sources")
        .and_then(|v| serde_json::from_value::<SourcesOverride>(v.clone()).ok())
}

// ---------- Tool Dispatcher (MCP + Persistent Worker IPC) ----------

pub fn dispatch_memory_tool(
    state: &EngineState,
    tool: &str,
    args: Value,
) -> EngineResult<Value> {
    let mem_dir = str_opt(&args, &["memoryDir", "memory_dir"]).map(String::from);

    match tool {
        "memory_search" => {
            let query = str_opt(&args, &["query", "q"]).unwrap_or("").to_string();
            let lane = str_opt(&args, &["lane"]).unwrap_or("default").to_string();
            let repo = str_opt(&args, &["repo", "project"]).map(String::from);
            let limit = usize_opt(&args, &["limit", "top_k", "topK"], 8);
            let max_bytes = usize_opt(&args, &["maxBytes", "max_bytes"], DEFAULT_MAX_BYTES);
            let since_top = bool_opt(&args, &["since_top", "sinceTop"], true);
            let include_subagents = bool_opt(&args, &["includeSubagents", "include_subagents"], true);
            let sync_mode = sync_mode_opt(&args);
            let include_cold = args
                .get("includeCold")
                .or_else(|| args.get("include_cold"))
                .and_then(Value::as_bool);
            let sources = sources_override_opt(&args);

            state.memory_cache.with_store(mem_dir.as_deref(), |store| {
                search_memory(
                    store,
                    &SearchOptions {
                        query,
                        lane,
                        repo,
                        limit,
                        max_bytes,
                        since_top,
                        include_subagents,
                        sync: sync_mode != SyncMode::Off,
                        sync_mode: Some(sync_mode),
                        include_cold,
                        sources,
                    },
                )
            })
        }
        "memory_zoom" => {
            let handle = str_opt(&args, &["handle", "id"]).unwrap_or("").to_string();
            let ctx = usize_opt(&args, &["contextTurns", "context_turns", "context"], 2);
            let max_bytes = usize_opt(&args, &["maxBytes", "max_bytes"], 6000);
            state
                .memory_cache
                .with_store(mem_dir.as_deref(), |store| zoom_memory(store, &handle, ctx, max_bytes))
        }
        "memory_timeline" => {
            let repo = str_opt(&args, &["repo", "project"]).map(String::from);
            let days = u64_opt(&args, &["days"], 30);
            let limit = usize_opt(&args, &["limit"], 15);
            let include_repeats = bool_opt(&args, &["includeRepeats", "include_repeats"], false);
            let sync_mode = sync_mode_opt(&args);
            let sources = sources_override_opt(&args);
            state.memory_cache.with_store(mem_dir.as_deref(), |store| {
                memory_timeline_with_mode(
                    store,
                    repo.as_deref(),
                    days,
                    limit,
                    include_repeats,
                    sync_mode,
                    sources.as_ref(),
                )
            })
        }
        "memory_about" => {
            let target = str_opt(&args, &["target", "symbol", "file", "query"])
                .unwrap_or("")
                .to_string();
            let path_opt = str_opt(&args, &["path", "root", "repoPath", "repo_path"]).map(String::from);
            let repo = str_opt(&args, &["repo", "project"]).map(String::from);
            let max_bytes = usize_opt(&args, &["maxBytes", "max_bytes"], DEFAULT_MAX_BYTES);
            let sync_mode = sync_mode_opt(&args);
            let sources = sources_override_opt(&args);

            // Couple in-process to Phase 3 RepoCodeIndex when repo path exists on disk
            let code_idx = path_opt.as_deref().and_then(|p| {
                let pb = Path::new(p);
                if pb.exists() {
                    state.code_cache.get_or_update(&state.dir_cache, pb).ok()
                } else {
                    None
                }
            });

            state.memory_cache.with_store(mem_dir.as_deref(), |store| {
                memory_about_with_mode(
                    store,
                    &target,
                    code_idx.as_deref(),
                    repo.as_deref(),
                    max_bytes,
                    sync_mode,
                    sources.as_ref(),
                )
            })
        }
        "memory_vaccine" => {
            let action = str_opt(&args, &["action"]).unwrap_or("lookup").to_ascii_lowercase();
            let repo = str_opt(&args, &["repo", "project"]).unwrap_or("").to_string();
            match action.as_str() {
                "record" | "add" | "upsert" => {
                    let sig = str_opt(&args, &["signature", "error"]).unwrap_or("").to_string();
                    let cause = str_opt(&args, &["cause"]).unwrap_or("").to_string();
                    let fix = str_opt(&args, &["fix", "resolution"]).unwrap_or("").to_string();
                    let tags = string_vec_opt(&args, &["tags"]);
                    state.memory_cache.with_procedural_store(mem_dir.as_deref(), |store| {
                        record_vaccine(store, &sig, &cause, &fix, &repo, tags)
                    })
                }
                "list" => {
                    let tag_filter = str_opt(&args, &["tag"]).map(|s| s.to_ascii_lowercase());
                    let repo_low = repo.to_ascii_lowercase();
                    state.memory_cache.with_procedural_store(mem_dir.as_deref(), |store| {
                        let items: Vec<Value> = store
                            .procedural
                            .vaccines
                            .iter()
                            .filter(|v| {
                                if !repo_low.is_empty() && v.repo.to_ascii_lowercase() != repo_low {
                                    return false;
                                }
                                if let Some(ref tf) = tag_filter {
                                    if !v.tags.iter().any(|t| t.eq_ignore_ascii_case(tf)) {
                                        return false;
                                    }
                                }
                                true
                            })
                            .map(|v| json!(v))
                            .collect();
                        Ok(json!({ "count": items.len(), "vaccines": items }))
                    })
                }
                _ => {
                    let err_txt = str_opt(&args, &["error", "query", "signature"])
                        .unwrap_or("")
                        .to_string();
                    let limit = usize_opt(&args, &["limit"], 5);
                    let repo_opt = if repo.is_empty() { None } else { Some(repo.as_str()) };
                    state.memory_cache.with_procedural_store(mem_dir.as_deref(), |store| {
                        let matches = lookup_vaccines(store, &err_txt, repo_opt, limit);
                        Ok(json!({ "count": matches.len(), "matches": matches }))
                    })
                }
            }
        }
        "memory_inbox" => handle_inbox_action(state, mem_dir.as_deref(), &args),
        "memory_message_send" => {
            let mut merged = args;
            if let Some(obj) = merged.as_object_mut() {
                obj.insert("action".into(), json!("send"));
            }
            handle_inbox_action(state, mem_dir.as_deref(), &merged)
        }
        "memory_message_pop" => {
            let mut merged = args;
            if let Some(obj) = merged.as_object_mut() {
                obj.insert("action".into(), json!("pop"));
            }
            handle_inbox_action(state, mem_dir.as_deref(), &merged)
        }
        "memory_stats" => {
            let sync = bool_opt(&args, &["sync"], true);
            let include_repeats = bool_opt(&args, &["includeRepeats", "include_repeats"], false);
            let sources = sources_override_opt(&args);
            state.memory_cache.with_store(mem_dir.as_deref(), |store| {
                memory_stats(store, sync, include_repeats, sources.as_ref())
            })
        }
        "checkpoint_facts" => {
            let ws = str_opt(&args, &["workspaceDir", "workspace_dir", "path"]).unwrap_or("");
            let branch = str_opt(&args, &["gitBranch", "git_branch"]);
            let dirty = args.get("dirtyCount").or_else(|| args.get("dirty_count")).and_then(Value::as_u64);
            state.memory_cache.with_procedural_store(mem_dir.as_deref(), |store| {
                Ok(checkpoint_facts(store, ws, branch, dirty))
            })
        }
        "seed_checkpoints" => {
            state
                .memory_cache
                .with_store(mem_dir.as_deref(), seed_checkpoints)
        }
        other => Err(EngineError::InvalidInput(format!(
            "Ferramenta agy-memory inválida: {other}"
        ))),
    }
}

fn handle_inbox_action(
    state: &EngineState,
    mem_dir: Option<&str>,
    args: &Value,
) -> EngineResult<Value> {
    let action = str_opt(args, &["action"]).unwrap_or("list").to_ascii_lowercase();
    match action.as_str() {
        "send" => {
            let workspace = str_opt(args, &["workspace", "to_workspace"]);
            let project = str_opt(args, &["project", "to_project"]);
            let repo_path = str_opt(args, &["repoPath", "repo_path", "path"]);
            let from_agent = str_opt(args, &["fromAgent", "from_agent", "from"]);
            let kind = str_opt(args, &["kind"]);
            let subject = str_opt(args, &["subject"]).unwrap_or("");
            let body = str_opt(args, &["body", "message"]).unwrap_or("");
            state.memory_cache.with_procedural_store(mem_dir, |store| {
                inbox_send(store, workspace, project, repo_path, from_agent, kind, subject, body)
            })
        }
        "list" | "check_for_paths" => {
            let cands = string_vec_opt(args, &["candidatePaths", "candidate_paths", "paths"]);
            let workspace = str_opt(args, &["workspace"]);
            let project = str_opt(args, &["project"]);
            let st = str_opt(args, &["state"]);
            let limit = usize_opt(args, &["limit"], 50);
            state.memory_cache.with_procedural_store(mem_dir, |store| {
                Ok(inbox_list(store, &cands, workspace, project, st, limit))
            })
        }
        "pop" => {
            let workspace = str_opt(args, &["workspace"]);
            let project = str_opt(args, &["project"]);
            let cands = string_vec_opt(args, &["candidatePaths", "candidate_paths", "repoPath", "repo_path"]);
            let limit = usize_opt(args, &["limit"], 20);
            let allow_all = bool_opt(args, &["all"], false);
            state.memory_cache.with_procedural_store(mem_dir, |store| {
                inbox_pop(store, workspace, project, &cands, limit, allow_all)
            })
        }
        "ack" => {
            let ids = string_vec_opt(args, &["ids", "id"]);
            state
                .memory_cache
                .with_procedural_store(mem_dir, |store| inbox_ack(store, &ids))
        }
        "needs_legacy_import" => {
            let src = str_opt(args, &["sourcePath", "source_path"]).unwrap_or("");
            let mtime = args.get("sourceMtimeMs").or_else(|| args.get("mtimeMs")).and_then(Value::as_i64).unwrap_or(0);
            let size = args.get("sourceSize").or_else(|| args.get("size")).and_then(Value::as_u64).unwrap_or(0);
            state.memory_cache.with_procedural_store(mem_dir, |store| {
                Ok(inbox_needs_legacy_import(store, src, mtime, size))
            })
        }
        "import_legacy" | "import_legacy_batch" => {
            let src = str_opt(args, &["sourcePath", "source_path"]).unwrap_or("legacy.sqlite");
            let mtime = args.get("sourceMtimeMs").or_else(|| args.get("mtimeMs")).and_then(Value::as_i64).unwrap_or(0);
            let size = args.get("sourceSize").or_else(|| args.get("size")).and_then(Value::as_u64).unwrap_or(0);
            let rows: Vec<LegacyInboxRow> = args
                .get("messages")
                .cloned()
                .map(serde_json::from_value)
                .transpose()?
                .unwrap_or_default();
            state.memory_cache.with_procedural_store(mem_dir, |store| {
                inbox_import_legacy_batch(store, src, mtime, size, rows)
            })
        }
        other => Err(EngineError::InvalidInput(format!(
            "Ação de inbox inválida: {other}"
        ))),
    }
}

/// Persistent worker IPC wrapper (`dispatch_op("memory_op", { tool, arguments })`).
pub fn run_memory_op(state: &EngineState, params: Value) -> EngineResult<Value> {
    let tool = params
        .get("tool")
        .and_then(Value::as_str)
        .ok_or_else(|| EngineError::InvalidInput("Campo `tool` é obrigatório em memory_op.".into()))?;
    let arguments = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    dispatch_memory_tool(state, tool, arguments)
}

// ---------- MCP Tool Schemas ----------

fn tool_schema_entry(name: &str) -> Option<Value> {
    let ro = json!({ "readOnlyHint": true, "destructiveHint": false, "openWorldHint": false });
    let rw = json!({ "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false });
    let entry = match name {
        "memory_search" => json!({
            "name": "memory_search",
            "description": "Hybrid 768-bit 1-bit POPCNT + 256-entry byte LUT + BM25 RRF search across Antigravity transcripts, Carbon Loop cycles, Claude logs, and procedural vaccines/inbox. Returns compact leanReply JSON with @m handles and optional sinceTopChain.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query (PT-BR, EN, code symbols, file paths, or hex addresses like 0x80012340)." },
                    "lane": { "type": "string", "enum": ["default", "transcript", "tool", "document", "procedural", "all"], "description": "Isolated search lane (default excludes noisy tool outputs)." },
                    "repo": { "type": "string", "description": "Optional repo name or path for affinity boost." },
                    "limit": { "type": "integer", "description": "Max hits (1..30, default 8)." },
                    "maxBytes": { "type": "integer", "description": "Strict UTF-8 byte budget for leanReply (512..32768, default 4000)." },
                    "since_top": { "type": "boolean", "description": "Attach up to 5 newer related turns from the top hit's session (default true)." },
                    "includeSubagents": { "type": "boolean", "description": "Include subagent sessions (default true)." },
                    "includeCold": { "type": "boolean", "description": "Cold monthly shard control: omit for automatic lazy full-history recall, false for hot-only (<=30d), true to eagerly load all cold shards." },
                    "sync": { "type": "boolean", "description": "Run incremental watermarked source sync before searching (default auto with 30s cooldown; explicit true forces rescan)." }
                },
                "required": ["query"]
            },
            "annotations": ro
        }),
        "memory_zoom" => json!({
            "name": "memory_zoom",
            "description": "Expands a short handle (@m1..@mK, @t1..@tK, turn:<id>, vaccine:<id>, msg:<id>) returned by memory_search or memory_timeline into full text and neighboring session turns.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "handle": { "type": "string", "description": "Handle from memory_search/memory_timeline (e.g. @m1)." },
                    "contextTurns": { "type": "integer", "description": "Neighboring turns before/after to include (0..8, default 2)." },
                    "maxBytes": { "type": "integer", "description": "Max UTF-8 bytes for expanded text (default 6000)." }
                },
                "required": ["handle"]
            },
            "annotations": ro
        }),
        "memory_timeline" => json!({
            "name": "memory_timeline",
            "description": "Lists recent cross-agent sessions (Antigravity, Carbon Loop, Claude Code) chronologically with optional Repeats prompt-cluster detection across >=2 distinct sessions.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "repo": { "type": "string" },
                    "days": { "type": "integer", "description": "Lookback window in days (default 30, 0 for all)." },
                    "limit": { "type": "integer", "description": "Max sessions (1..50, default 15)." },
                    "includeRepeats": { "type": "boolean", "description": "Cluster recurring user prompt instructions across >=2 sessions (default false)." },
                    "sync": { "type": "boolean" }
                }
            },
            "annotations": ro
        }),
        "memory_about" => json!({
            "name": "memory_about",
            "description": "Coupled in-process with agy-code (RepoCodeIndex): resolves a file, symbol, or 0x hex address to its signature and direct callers, fused with episodic history, vaccines, and inbox messages.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "File path, symbol name, or hex address (e.g. 0x80012340)." },
                    "path": { "type": "string", "description": "Optional repository root path for live agy-code resolution." },
                    "repo": { "type": "string" },
                    "maxBytes": { "type": "integer" },
                    "sync": { "type": "boolean" }
                },
                "required": ["target"]
            },
            "annotations": ro
        }),
        "memory_vaccine" => json!({
            "name": "memory_vaccine",
            "description": "Procedural error-signature -> verified-fix vaccine store. Lookup compiler/runtime errors via BM25 + 1-bit LUT similarity, record verified fixes, or list stored vaccines.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["lookup", "record", "list"] },
                    "error": { "type": "string", "description": "Error log or diagnostic text for lookup." },
                    "signature": { "type": "string", "description": "Error signature for record." },
                    "cause": { "type": "string" },
                    "fix": { "type": "string" },
                    "repo": { "type": "string" },
                    "tags": { "type": "array", "items": { "type": "string" } },
                    "limit": { "type": "integer" }
                }
            },
            "annotations": rw
        }),
        "memory_inbox" => json!({
            "name": "memory_inbox",
            "description": "Typed cross-project agent inbox (send, list, check_for_paths, pop, ack) replacing external ai-memory daemon.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["send", "list", "check_for_paths", "pop", "ack"] },
                    "workspace": { "type": "string" },
                    "project": { "type": "string" },
                    "repoPath": { "type": "string" },
                    "candidatePaths": { "type": "array", "items": { "type": "string" } },
                    "fromAgent": { "type": "string" },
                    "kind": { "type": "string", "enum": ["info", "handoff", "bug", "contract_change", "vaccine"] },
                    "subject": { "type": "string" },
                    "body": { "type": "string" },
                    "state": { "type": "string", "enum": ["pending", "read", "all"] },
                    "id": { "type": "string" },
                    "ids": { "type": "array", "items": { "type": "string" } },
                    "limit": { "type": "integer" }
                }
            },
            "annotations": rw
        }),
        "memory_message_pop" => json!({
            "name": "memory_message_pop",
            "description": "Atomically pops pending cross-project inbox messages for workspace/project (or repoPath), marking them read and tagging bodies as untrusted external data. Requires a scope filter (workspace, project, or repoPath) unless all=true.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspace": { "type": "string" },
                    "project": { "type": "string" },
                    "repoPath": { "type": "string" },
                    "all": { "type": "boolean" },
                    "limit": { "type": "integer" }
                }
            },
            "annotations": rw
        }),
        "memory_message_send" => json!({
            "name": "memory_message_send",
            "description": "Sends a typed pending message to another project's agy-memory inbox.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspace": { "type": "string" },
                    "project": { "type": "string" },
                    "repoPath": { "type": "string" },
                    "fromAgent": { "type": "string" },
                    "kind": { "type": "string", "enum": ["info", "handoff", "bug", "contract_change", "vaccine"] },
                    "subject": { "type": "string" },
                    "body": { "type": "string" }
                },
                "required": ["body"]
            },
            "annotations": rw
        }),
        "memory_stats" => json!({
            "name": "memory_stats",
            "description": "Returns episodic + procedural storage stats, 1-bit vector counts, Refusal Shield counters, pending inbox count, and optional Repeats summary.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sync": { "type": "boolean" },
                    "includeRepeats": { "type": "boolean" }
                }
            },
            "annotations": ro
        }),
        _ => return None,
    };
    Some(entry)
}

// ---------- JSON-RPC 2.0 MCP Stdio Server (Dual Framing + 16 MiB Cap) ----------

pub fn parse_allowed_tools(csv: Option<&str>) -> Vec<String> {
    match csv {
        Some(s) if !s.trim().is_empty() => {
            let mut out = Vec::new();
            for part in s.split(',') {
                let t = part.trim();
                if ALL_MEMORY_TOOLS.contains(&t) && !out.iter().any(|x| x == t) {
                    out.push(t.to_string());
                }
            }
            if out.is_empty() {
                ALL_MEMORY_TOOLS.iter().map(|s| (*s).to_string()).collect()
            } else {
                out
            }
        }
        _ => ALL_MEMORY_TOOLS.iter().map(|s| (*s).to_string()).collect(),
    }
}

pub fn handle_mcp_request(
    state: &EngineState,
    allowed_tools: &[String],
    req: &Value,
) -> Option<Value> {
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
    let id = req.get("id").cloned();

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
                        "name": "agy-memory",
                        "version": ENGINE_VERSION
                    },
                    "capabilities": {
                        "tools": {}
                    },
                    "instructions": "Native dual-hemisphere agy-memory (Episodic POPCNT+256-LUT+BM25 RRF + Procedural Inbox & Vaccines). Use memory_search -> memory_zoom for lean recall, memory_about for symbol+history fusion, memory_vaccine for error->fix lookup, and memory_message_pop/send for cross-project inbox."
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
            let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("");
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

            state.record_op(&format!("memory:{tool_name}"));
            match dispatch_memory_tool(state, tool_name, arguments) {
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

fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
    out: &mut String,
) -> io::Result<(usize, bool)> {
    out.clear();
    let limit = (max_bytes as u64).saturating_add(1);
    let n = reader.by_ref().take(limit).read_line(out)?;
    let exceeded = n > max_bytes;
    Ok((n, exceeded))
}

fn is_http_header_line(trimmed: &str) -> bool {
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        return false;
    }
    if let Some(colon) = trimmed.find(':') {
        let name = &trimmed[..colon];
        !name.is_empty()
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    } else {
        false
    }
}

pub fn run_mcp_io<R: BufRead, W: Write>(
    state: &EngineState,
    allowed: &[String],
    reader: &mut R,
    writer: &mut W,
) -> io::Result<()> {
    const MAX_HEADER_LINE_BYTES: usize = 8192;
    const MAX_HEADERS_PER_FRAME: usize = 64;
    let mut line = String::new();

    loop {
        let (n, exceeded) = read_bounded_line(reader, MAX_MCP_FRAME_BYTES, &mut line)?;
        if n == 0 {
            break;
        }
        if exceeded {
            let err_resp = json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32600, "message": format!("Frame exceeds {} bytes cap", MAX_MCP_FRAME_BYTES) }
            });
            write_mcp_response(writer, &err_resp, false)?;
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let (payload, use_content_length) = if is_http_header_line(trimmed) {
            // Parse arbitrary-order HTTP/LSP-style header block (e.g. Content-Type before Content-Length)
            let mut content_length: Option<usize> = None;
            let mut header_count = 0usize;
            let mut cur_trimmed = trimmed.to_string();
            let mut bad_header = false;
            loop {
                header_count += 1;
                if header_count > MAX_HEADERS_PER_FRAME {
                    bad_header = true;
                    break;
                }
                if let Some((k, v)) = cur_trimmed.split_once(':') {
                    if k.trim().eq_ignore_ascii_case("content-length") {
                        match v.trim().parse::<usize>() {
                            Ok(clen) => content_length = Some(clen),
                            Err(_) => {
                                bad_header = true;
                                break;
                            }
                        }
                    }
                }
                let (hn, hexceed) = read_bounded_line(reader, MAX_HEADER_LINE_BYTES, &mut line)?;
                if hexceed {
                    bad_header = true;
                    break;
                }
                if hn == 0 || line.trim().is_empty() {
                    break;
                }
                cur_trimmed = line.trim().to_string();
            }

            let clen = if bad_header { 0 } else { content_length.unwrap_or(0) };
            if clen == 0 || clen > MAX_MCP_FRAME_BYTES {
                let err_resp = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32600, "message": format!("Invalid Content-Length: {clen}") }
                });
                write_mcp_response(writer, &err_resp, true)?;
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
                write_mcp_response(writer, &err_resp, use_content_length)?;
                continue;
            }
        };

        if let Some(resp) = handle_mcp_request(state, allowed, &req) {
            write_mcp_response(writer, &resp, use_content_length)?;
        }
    }
    Ok(())
}

pub fn run_mcp_stdio(state: &EngineState, mcp_tools_csv: Option<&str>) -> io::Result<()> {
    let allowed = parse_allowed_tools(mcp_tools_csv);
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = io::BufReader::with_capacity(64 * 1024, stdin.lock());
    let mut writer = io::BufWriter::with_capacity(64 * 1024, stdout.lock());
    run_mcp_io(state, &allowed, &mut reader, &mut writer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::code_intel::CodeIndexCache;
    use crate::guard::GuardState;
    use crate::memory::MemoryStoreCache;
    use crate::search::DirIndexCache;
    use std::io::Cursor;
    use std::sync::Mutex;
    use std::time::Instant;
    use tempfile::tempdir;

    fn test_state(mem_dir: std::path::PathBuf, code_cache_dir: std::path::PathBuf) -> EngineState {
        EngineState {
            started_at: Instant::now(),
            dir_cache: DirIndexCache::new(),
            code_cache: CodeIndexCache::with_cache_dir(code_cache_dir),
            memory_cache: MemoryStoreCache::with_dir(mem_dir),
            guard_state: GuardState::new(),
            metrics: Mutex::new(Default::default()),
            ..EngineState::new()
        }
    }

    #[test]
    fn mcp_memory_all_9_tools_dual_framing_and_frame_cap_guard() {
        let dir = tempdir().unwrap();
        let mem_dir = dir.path().join("mem");
        let code_dir = dir.path().join("code_cache");
        let state = test_state(mem_dir, code_dir);
        let allowed = parse_allowed_tools(None);
        assert_eq!(allowed.len(), 9);

        // 1. Newline framing: initialize + tools/list + send + pop + vaccine + stats
        let init_req = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}});
        let list_req = json!({"jsonrpc":"2.0","id":2,"method":"tools/list"});
        let send_req = json!({
            "jsonrpc":"2.0","id":3,"method":"tools/call",
            "params":{"name":"memory_message_send","arguments":{"workspace":"default","project":"demo","repoPath":"C:\\src\\demo","subject":"Hello","body":"Cross-project handoff note"}}
        });
        let pop_req = json!({
            "jsonrpc":"2.0","id":4,"method":"tools/call",
            "params":{"name":"memory_message_pop","arguments":{"workspace":"default","project":"demo"}}
        });
        let vac_rec = json!({
            "jsonrpc":"2.0","id":5,"method":"tools/call",
            "params":{"name":"memory_vaccine","arguments":{"action":"record","signature":"E0382 borrow of moved value","cause":"Value moved into closure","fix":"Clone Arc before move","repo":"demo"}}
        });
        let vac_look = json!({
            "jsonrpc":"2.0","id":6,"method":"tools/call",
            "params":{"name":"memory_vaccine","arguments":{"action":"lookup","error":"error[E0382]: borrow of moved value in closure","repo":"demo"}}
        });
        let stats_req = json!({
            "jsonrpc":"2.0","id":7,"method":"tools/call",
            "params":{"name":"memory_stats","arguments":{"sync":false}}
        });

        let input = [init_req, list_req, send_req, pop_req, vac_rec, vac_look, stats_req]
            .iter()
            .map(|v| v.to_string())
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";

        let mut reader = Cursor::new(input.into_bytes());
        let mut out_buf = Vec::new();
        run_mcp_io(&state, &allowed, &mut reader, &mut out_buf).unwrap();

        let replies: Vec<Value> = String::from_utf8(out_buf)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(replies.len(), 7);
        assert_eq!(replies[0]["result"]["serverInfo"]["name"], "agy-memory");
        assert_eq!(replies[1]["result"]["tools"].as_array().unwrap().len(), 9);
        assert_eq!(replies[2]["result"]["structuredContent"]["ok"], true);
        assert_eq!(replies[3]["result"]["structuredContent"]["count"], 1);
        assert_eq!(replies[4]["result"]["structuredContent"]["ok"], true);
        assert_eq!(replies[5]["result"]["structuredContent"]["count"], 1);
        assert_eq!(replies[6]["result"]["structuredContent"]["procedural"]["vaccines"], 1);

        // 2. Content-Type before Content-Length works & oversized Content-Length (> 16 MiB) is rejected
        let ping_body = r#"{"jsonrpc":"2.0","id":10,"method":"ping"}"#;
        let cl_input = format!(
            "Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: {}\r\n\r\n{}Content-Length: {}\r\n\r\n",
            ping_body.len(),
            ping_body,
            MAX_MCP_FRAME_BYTES + 1
        );
        let mut r2 = Cursor::new(cl_input.into_bytes());
        let mut o2 = Vec::new();
        run_mcp_io(&state, &allowed, &mut r2, &mut o2).unwrap();
        let o2_str = String::from_utf8(o2).unwrap();
        assert!(o2_str.contains("Content-Length:"));
        assert!(o2_str.contains("\"id\":10"));
        assert!(o2_str.contains("Invalid Content-Length"));
    }

    #[test]
    fn procedural_tools_keep_episodic_lazy_until_episodic_query() {
        let dir = tempdir().unwrap();
        let mem_dir = dir.path().join("mem");
        let carbon = dir.path().join("state.json");
        std::fs::write(
            &carbon,
            r#"{"cycles":[{"id":"c-lazy","repo":"agy-toolkit","task":"LazyCheck","summary":"Distinctive episodic token ZXQ_LAZY_91827 for lazy snapshot loading verification."}]}"#,
        )
        .unwrap();

        // Populate episodic.agymem on disk using a separate EngineState
        {
            let seed_state = test_state(mem_dir.clone(), dir.path().join("code_seed"));
            let seeded = dispatch_memory_tool(
                &seed_state,
                "memory_search",
                json!({
                    "query": "ZXQ_LAZY_91827",
                    "sync": true,
                    "sources": {
                        "carbonLoopState": carbon.to_string_lossy(),
                        "antigravityBrainDir": dir.path().join("empty_brain").to_string_lossy(),
                        "claudeProjectsDir": dir.path().join("empty_claude").to_string_lossy()
                    }
                }),
            )
            .unwrap();
            assert!(!seeded["hits"].as_array().unwrap().is_empty());
            assert!(
                mem_dir.join("episodic-hot.agymem").is_file()
                    || mem_dir.join("episodic.agymem").is_file()
            );
        }

        // Fresh EngineState: procedural inbox & vaccine operations must NOT load episodic.agymem
        let state = test_state(mem_dir.clone(), dir.path().join("code_fresh"));
        assert!(!state.memory_cache.is_episodic_loaded(None));

        let sent = dispatch_memory_tool(
            &state,
            "memory_inbox",
            json!({"action": "send", "workspace": "default", "project": "demo", "subject": "Ping", "body": "Lazy check"}),
        )
        .unwrap();
        assert_eq!(sent["ok"], true);
        assert!(!state.memory_cache.is_episodic_loaded(None));

        let listed = dispatch_memory_tool(
            &state,
            "memory_inbox",
            json!({"action": "list", "state": "pending"}),
        )
        .unwrap();
        assert_eq!(listed["count"], 1);
        assert!(!state.memory_cache.is_episodic_loaded(None));

        let vac_rec = dispatch_memory_tool(
            &state,
            "memory_vaccine",
            json!({"action": "record", "signature": "E0507 move out of borrowed", "cause": "Moved field", "fix": "Borrow or clone", "repo": "demo"}),
        )
        .unwrap();
        assert_eq!(vac_rec["ok"], true);
        assert!(!state.memory_cache.is_episodic_loaded(None));

        let vac_look = dispatch_memory_tool(
            &state,
            "memory_vaccine",
            json!({"action": "lookup", "error": "E0507 move out of borrowed", "repo": "demo"}),
        )
        .unwrap();
        assert_eq!(vac_look["count"], 1);
        assert!(!state.memory_cache.is_episodic_loaded(None));

        // Subsequent memory_search on the same EngineState loads episodic.agymem and finds the match
        let found = dispatch_memory_tool(
            &state,
            "memory_search",
            json!({"query": "ZXQ_LAZY_91827", "sync": false}),
        )
        .unwrap();
        assert!(state.memory_cache.is_episodic_loaded(None));
        let hits = found["hits"].as_array().unwrap();
        assert!(!hits.is_empty(), "expected episodic hit after lazy load");
        assert!(
            hits.iter().any(|h| h["snippet"].as_str().unwrap_or("").contains("ZXQ_LAZY_91827")),
            "expected ZXQ_LAZY_91827 in hits: {hits:?}"
        );
    }
}
