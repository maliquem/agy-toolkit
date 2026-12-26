mod code_intel;
mod font;
mod guard;
mod lab;
mod mcp_code;
mod mcp_memory;
mod media;
mod memory;
mod pipe;
mod priority;
mod protocol;
mod review_gate;
mod search;
mod slim;

use clap::{Parser, Subcommand};
use serde_json::Value;
use std::io::{self, BufRead, Read, Write};
use std::sync::Arc;
use std::sync::atomic::Ordering;

use protocol::{
    ENGINE_VERSION, EngineResult, EngineState, RpcRequest, RpcResponse, current_binary_short_hash,
};

#[derive(Parser, Debug)]
#[command(
    name = "agy-engine",
    version = ENGINE_VERSION,
    about = "Pure-Rust persistent search, media & polyglot code-intelligence engine for agy-toolkit"
)]
struct Cli {
    /// Legacy ripwire-compatible top-level MCP flag
    #[arg(long)]
    mcp: bool,
    /// Comma-separated list of MCP tools to expose
    #[arg(long = "mcp-tools")]
    mcp_tools: Option<String>,
    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Persistent newline-delimited JSON-RPC over stdin/stdout
    Worker,
    /// Persistent multi-threaded Win32 Named Pipe daemon with idle self-exit
    Daemon {
        #[arg(long)]
        pipe: Option<String>,
        #[arg(long, default_value_t = 900)]
        idle_secs: u64,
        /// Disable idle auto-exit (for supervised services)
        #[arg(long)]
        supervised: bool,
        /// Keep Normal process priority instead of auto-lowering to BelowNormal
        #[arg(long = "normal-priority")]
        normal_priority: bool,
    },
    /// One-shot stdin (or --input JSON) -> stdout JSON execution
    Exec {
        #[arg(long)]
        op: String,
        /// Optional inline JSON params (skips reading stdin when provided)
        #[arg(long)]
        input: Option<String>,
    },
    /// Native polyglot agy-code MCP stdio server (ripwire-compatible)
    #[command(name = "mcp-code", disable_version_flag = true)]
    McpCode {
        /// Optional legacy --mcp flag (accepted for ripwire-launcher compatibility)
        #[arg(long)]
        mcp: bool,
        /// Comma-separated list of MCP tools to expose
        #[arg(long = "mcp-tools")]
        mcp_tools: Option<String>,
        /// Print ripwire-compatible version banner and exit
        #[arg(short = 'V', long = "version")]
        version: bool,
    },
    /// Native dual-hemisphere agy-memory MCP stdio server
    #[command(name = "mcp-memory", disable_version_flag = true)]
    McpMemory {
        /// Comma-separated list of MCP tools to expose
        #[arg(long = "mcp-tools")]
        mcp_tools: Option<String>,
        /// Print agy-memory version banner and exit
        #[arg(short = 'V', long = "version")]
        version: bool,
    },
    /// Native recomp-lab benchmark runner & ABAB statistical comparator (replaces medir.py)
    #[command(name = "lab-measure")]
    LabMeasure(lab::LabMeasureArgs),
    /// Native recomp-lab hidden game smoke runner for PS1/PS2 (replaces jogo.py)
    #[command(name = "lab-smoke")]
    LabSmoke(lab::LabSmokeArgs),
    /// Native recomp-lab image resize & golden comparison CLI (replaces imagem.py)
    #[command(name = "lab-image")]
    LabImage(lab::LabImageArgs),
    /// Native Win32 process priority adjustment for agents/children (replaces pc-leve.ps1 -SoAgentes)
    #[command(name = "set-priority")]
    SetPriority {
        /// Lower agent hosts and their descendants (default mode)
        #[arg(long)]
        agents: bool,
        /// Restore Normal priority instead of BelowNormal
        #[arg(long)]
        normal: bool,
        /// Specific PID(s) to adjust
        #[arg(long = "pid")]
        pids: Vec<u32>,
    },
}

fn dispatch_op(state: &EngineState, op: &str, params: Value) -> EngineResult<Value> {
    state.record_op(op);
    match op {
        "ping" => {
            let pipe_name = state
                .active_pipe_name
                .lock()
                .ok()
                .and_then(|g| g.clone())
                .unwrap_or_else(pipe::default_pipe_name);
            Ok(serde_json::json!({
                "pong": true,
                "version": ENGINE_VERSION,
                "binaryHash": current_binary_short_hash(),
                "pipeName": pipe_name,
                "daemon": state.is_daemon.load(Ordering::Relaxed),
                "pid": std::process::id(),
            }))
        }
        "shutdown" => {
            state.shutdown_requested.store(true, Ordering::SeqCst);
            Ok(serde_json::json!({
                "ok": true,
                "shuttingDown": true,
                "pid": std::process::id(),
            }))
        }
        "stats" => Ok(state.stats_json()),
        "fast_find" => search::run_fast_find(&state.dir_cache, params),
        "fast_search" => search::run_fast_search(&state.dir_cache, params),
        "fast_search_batch" => search::run_fast_search_batch(&state.dir_cache, params),
        "img_inspect" => media::run_img_inspect(params),
        "img_contact_sheet" => media::run_img_contact_sheet(params),
        "media_compress" => media::run_media_compress(params),
        "slim_output" => slim::run_slim_output(params),
        "guard_check" => guard::run_guard_check(&state.guard_state, params),
        "review_diff" => review_gate::run_review_diff(&state.dir_cache, params),
        "code_intel" => mcp_code::run_code_intel_op(state, params),
        "context_pack" => mcp_code::run_context_pack_op(state, params),
        "memory_op" => mcp_memory::run_memory_op(state, params),
        "lab_measure" => lab::run_lab_measure_rpc(params),
        "lab_image" => lab::run_lab_image_rpc(params),
        "set_priority" => priority::run_set_priority(params),
        other => Err(protocol::EngineError::InvalidInput(format!(
            "Operação inválida: {other}"
        ))),
    }
}

fn dispatch_line(state: &EngineState, line: &str) -> String {
    let req: RpcRequest = match serde_json::from_str(line) {
        Ok(r) => r,
        Err(e) => {
            let resp = RpcResponse::err(Value::Null, format!("JSON inválido: {e}"));
            return serde_json::to_string(&resp).unwrap_or_else(|_| r#"{"id":null,"ok":false,"error":"serialize"}"#.into());
        }
    };
    let resp = match dispatch_op(state, &req.op, req.params) {
        Ok(result) => RpcResponse::ok(req.id, result),
        Err(e) => RpcResponse::err(req.id, e.to_string()),
    };
    serde_json::to_string(&resp)
        .unwrap_or_else(|_| r#"{"id":null,"ok":false,"error":"serialize"}"#.into())
}

fn run_worker(state: &EngineState) -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = io::BufReader::with_capacity(64 * 1024, stdin.lock());
    let mut writer = io::BufWriter::with_capacity(64 * 1024, stdout.lock());
    let mut line = String::new();

    loop {
        if state.shutdown_requested.load(Ordering::Acquire) {
            break;
        }
        line.clear();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            break; // Clean exit on stdin EOF
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resp = dispatch_line(state, trimmed);
        writer.write_all(resp.as_bytes())?;
        writer.write_all(b"\n")?;
        writer.flush()?;
    }
    Ok(())
}

fn main() {
    // Scale Rayon pool to min(8, max(2, cores / 2)) — fast search/indexing while staying polite at BelowNormal priority
    let avail = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let rayon_threads = (avail / 2).clamp(2, 8);
    let _ = rayon::ThreadPoolBuilder::new()
        .num_threads(rayon_threads)
        .build_global();

    let cli = Cli::parse();
    let state = Arc::new(EngineState::new());

    match cli.command {
        Some(Commands::Worker) => {
            if let Err(e) = run_worker(&state) {
                eprintln!("[agy-engine] worker error: {e}");
                std::process::exit(1);
            }
        }
        Some(Commands::Daemon {
            pipe,
            idle_secs,
            supervised,
            normal_priority,
        }) => {
            if !normal_priority {
                priority::set_current_process_below_normal();
            }
            let pipe_name = pipe.unwrap_or_else(pipe::default_pipe_name);
            let disp = Arc::new(dispatch_line);
            if let Err(e) = pipe::run_daemon(&pipe_name, idle_secs, supervised, Arc::clone(&state), disp) {
                eprintln!("[agy-engine] daemon error: {e}");
                std::process::exit(1);
            }
        }
        Some(Commands::Exec { op, input }) => {
            let raw = match input {
                Some(s) => s,
                None => {
                    let mut buf = String::new();
                    if let Err(e) = io::stdin().read_to_string(&mut buf) {
                        eprintln!("[agy-engine] stdin error: {e}");
                        std::process::exit(1);
                    }
                    buf
                }
            };
            let params: Value = if raw.trim().is_empty() {
                Value::Object(Default::default())
            } else {
                match serde_json::from_str(&raw) {
                    Ok(v) => v,
                    Err(e) => {
                        eprintln!("JSON inválido: {e}");
                        std::process::exit(1);
                    }
                }
            };
            match dispatch_op(&state, &op, params) {
                Ok(val) => {
                    println!("{}", serde_json::to_string(&val).unwrap_or_else(|_| "{}".into()));
                }
                Err(e) => {
                    eprintln!("{e}");
                    std::process::exit(1);
                }
            }
        }
        Some(Commands::McpCode {
            mcp: _,
            mcp_tools,
            version,
        }) => {
            if version {
                println!("{}", mcp_code::mcp_version_banner());
                return;
            }
            if let Err(e) = mcp_code::run_mcp_stdio(&state, mcp_tools.as_deref()) {
                eprintln!("[agy-engine] mcp-code error: {e}");
                std::process::exit(1);
            }
        }
        Some(Commands::McpMemory { mcp_tools, version }) => {
            if version {
                println!("{}", mcp_memory::mcp_version_banner());
                return;
            }
            if let Err(e) = mcp_memory::run_mcp_stdio(&state, mcp_tools.as_deref()) {
                eprintln!("[agy-engine] mcp-memory error: {e}");
                std::process::exit(1);
            }
        }
        Some(Commands::LabMeasure(args)) => {
            std::process::exit(lab::run_lab_measure_cli(args));
        }
        Some(Commands::LabSmoke(args)) => {
            std::process::exit(lab::run_lab_smoke_cli(args));
        }
        Some(Commands::LabImage(args)) => {
            std::process::exit(lab::run_lab_image_cli(args));
        }
        Some(Commands::SetPriority {
            agents,
            normal,
            pids,
        }) => {
            std::process::exit(priority::run_set_priority_cli(agents, normal, pids));
        }
        None => {
            if cli.mcp {
                if let Err(e) = mcp_code::run_mcp_stdio(&state, cli.mcp_tools.as_deref()) {
                    eprintln!("[agy-engine] mcp-code error: {e}");
                    std::process::exit(1);
                }
            } else {
                eprintln!("Missing subcommand (use worker, daemon, exec, mcp-code, or --mcp).");
                std::process::exit(2);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rpc_ping_and_stats_dispatch() {
        let state = EngineState::new();
        let p_resp: Value =
            serde_json::from_str(&dispatch_line(&state, r#"{"id":1,"op":"ping","params":{}}"#))
                .unwrap();
        assert_eq!(p_resp["ok"], true);
        assert_eq!(p_resp["result"]["pong"], true);

        let s_resp: Value =
            serde_json::from_str(&dispatch_line(&state, r#"{"id":2,"op":"stats","params":{}}"#))
                .unwrap();
        assert_eq!(s_resp["ok"], true);
        assert_eq!(s_resp["result"]["requestsTotal"], 2);
    }
}
