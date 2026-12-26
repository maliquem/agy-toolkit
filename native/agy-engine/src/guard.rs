use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::protocol::{EngineError, EngineResult};

const DEFAULT_DUP_WINDOW: usize = 12;
const DEFAULT_LOOP_WARN: usize = 3;
const DEFAULT_HARD_LIMIT: usize = 4;
const MAX_TRACKED_READS: usize = 128;
const MAX_CACHED_SESSIONS: usize = 32;
const MAX_STUB_FILES: usize = 64;
const MAX_STATE_FILES: usize = 32;
const MAX_FP_DEPTH: usize = 6;
const MAX_FP_ENTRIES: usize = 512;
const PRUNE_EVERY_N_TURNS: u64 = 16;

static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardCheckParams {
    pub kind: String, // "read" | "command"
    pub session_key: String,
    pub state_path: String,
    pub file_path: Option<String>,
    pub start_line: Option<i64>,
    pub end_line: Option<i64>,
    pub byte_offset: Option<i64>,
    pub stub_dir: Option<String>,
    pub command: Option<String>,
    pub cwd: Option<String>,
    pub duplicate_read_window_turns: Option<usize>,
    pub command_overwrite: Option<bool>,
    pub loop_warn_threshold: Option<usize>,
    pub hard_loop_limit: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardCheckOutput {
    pub action: String, // "allow" | "warn" | "overwrite"
    pub count: usize,
    pub unchanged: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stub_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadStamp {
    size: u64,
    mtime_ms: u64,
    count: usize,
    last_turn: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionGuardData {
    turn_seq: u64,
    reads: HashMap<String, ReadStamp>,
    #[serde(default)]
    last_command: String,
    #[serde(default)]
    last_workspace_fp: String,
    #[serde(default)]
    last_command_at_ms: u64,
    #[serde(default)]
    command_streak: usize,
}

struct CachedSession {
    disk_mtime_ms: u64,
    data: SessionGuardData,
}

pub struct GuardState {
    sessions: Mutex<HashMap<String, CachedSession>>,
}

impl GuardState {
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
        }
    }
}

impl Default for GuardState {
    fn default() -> Self {
        Self::new()
    }
}

fn system_time_to_ms(st: SystemTime) -> u64 {
    st.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn file_mtime_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .map(system_time_to_ms)
        .unwrap_or(0)
}

fn canonical_path_key(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = resolved.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        s.to_ascii_lowercase()
    } else {
        s
    }
}

fn fnv1a_hex(s: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn load_session(state: &GuardState, state_path: &Path) -> SessionGuardData {
    let path_key = state_path.to_string_lossy().to_string();
    let disk_mtime = file_mtime_ms(state_path);

    if let Ok(guard) = state.sessions.lock() {
        if let Some(cached) = guard.get(&path_key) {
            if disk_mtime != 0 && cached.disk_mtime_ms == disk_mtime {
                return cached.data.clone();
            }
        }
    }

    if let Ok(raw) = fs::read_to_string(state_path) {
        if let Ok(parsed) = serde_json::from_str::<SessionGuardData>(&raw) {
            return parsed;
        }
    }
    SessionGuardData::default()
}

fn prune_dir_by_prefix(dir: &Path, prefix: &str, suffix: &str, max_keep: usize) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, u64)> = Vec::new();
    for ent in rd.flatten() {
        let name = ent.file_name();
        let ns = name.to_string_lossy();
        if !ns.starts_with(prefix) || !ns.ends_with(suffix) {
            continue;
        }
        let mt = ent
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .map(system_time_to_ms)
            .unwrap_or(0);
        files.push((ent.path(), mt));
    }
    if files.len() <= max_keep {
        return;
    }
    files.sort_by(|a, b| b.1.cmp(&a.1));
    for (p, _) in files.into_iter().skip(max_keep) {
        let _ = fs::remove_file(p);
    }
}

fn atomic_rename_with_backoff(tmp: &Path, dest: &Path) -> bool {
    for attempt in 0..5u64 {
        if fs::rename(tmp, dest).is_ok() {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(5 * (attempt + 1)));
    }
    let _ = fs::remove_file(tmp);
    false
}

fn save_session(state: &GuardState, state_path: &Path, data: &SessionGuardData) {
    if let Some(parent) = state_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string(data) {
        let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let tmp = state_path.with_extension(format!("{}.{}.tmp", std::process::id(), seq));
        if fs::write(&tmp, &json).is_ok() {
            let _ = atomic_rename_with_backoff(&tmp, state_path);
        }
        if data.turn_seq % PRUNE_EVERY_N_TURNS == 0 {
            if let Some(parent) = state_path.parent() {
                prune_dir_by_prefix(parent, "guard_state_", ".json", MAX_STATE_FILES);
            }
        }
    }

    let disk_mtime = file_mtime_ms(state_path);
    let path_key = state_path.to_string_lossy().to_string();
    if let Ok(mut guard) = state.sessions.lock() {
        if guard.len() >= MAX_CACHED_SESSIONS && !guard.contains_key(&path_key) {
            if let Some(k) = guard.keys().next().cloned() {
                guard.remove(&k);
            }
        }
        guard.insert(
            path_key,
            CachedSession {
                disk_mtime_ms: disk_mtime,
                data: data.clone(),
            },
        );
    }
}

struct GitContext {
    repo_root: PathBuf,
    git_dir: PathBuf,
    common_dir: PathBuf,
}

fn resolve_git_context(cwd: &Path) -> Option<GitContext> {
    let mut cur = cwd.to_path_buf();
    for _ in 0..16 {
        let dot_git = cur.join(".git");
        if let Ok(meta) = fs::metadata(&dot_git) {
            if meta.is_dir() {
                return Some(GitContext {
                    repo_root: cur,
                    common_dir: dot_git.clone(),
                    git_dir: dot_git,
                });
            }
            if meta.is_file() {
                if let Ok(raw) = fs::read_to_string(&dot_git) {
                    if let Some(rest) = raw.lines().find_map(|l| l.trim().strip_prefix("gitdir:")) {
                        let p = PathBuf::from(rest.trim());
                        let git_dir = if p.is_absolute() { p } else { cur.join(p) };
                        let common_dir = fs::read_to_string(git_dir.join("commondir"))
                            .ok()
                            .and_then(|s| s.lines().find(|l| !l.trim().is_empty()).map(|l| l.trim().to_string()))
                            .map(|rel| {
                                let cp = PathBuf::from(&rel);
                                if cp.is_absolute() { cp } else { git_dir.join(cp) }
                            })
                            .unwrap_or_else(|| git_dir.clone());
                        return Some(GitContext {
                            repo_root: cur,
                            git_dir,
                            common_dir,
                        });
                    }
                }
            }
        }
        if !cur.pop() {
            break;
        }
    }
    None
}

fn run_git_status_z(repo_root: &Path) -> Option<Vec<u8>> {
    let mut cmd = Command::new("git");
    cmd.args(["--no-optional-locks", "status", "--porcelain=v1", "-z"])
        .current_dir(repo_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    match rx.recv_timeout(Duration::from_millis(1500)) {
        Ok(buf) => {
            if child.wait().ok()?.success() {
                Some(buf)
            } else {
                None
            }
        }
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            None
        }
    }
}

fn bounded_walk_fingerprint(cwd: &Path) -> (String, u64) {
    let mut max_mtime: u64 = file_mtime_ms(cwd);
    let mut count: u64 = 0;
    let mut total_size: u64 = 0;
    let mut hash_mix: u64 = 0xcbf2_9ce4_8422_2325;

    let mix = |h: &mut u64, v: u64| {
        *h ^= v;
        *h = h.wrapping_mul(0x0100_0000_01b3);
    };

    let is_skip = |name: &str| {
        matches!(
            name,
            ".git"
                | "node_modules"
                | "target"
                | ".venv"
                | "__pycache__"
                | "dist"
                | "_deps"
                | "vendor"
                | "third_party"
        ) || name.starts_with("build")
            || name.starts_with("guard_state_")
    };

    let mut stack: Vec<(PathBuf, usize)> = vec![(cwd.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        if depth >= MAX_FP_DEPTH || count as usize >= MAX_FP_ENTRIES {
            continue;
        }
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for ent in rd.flatten() {
            if count as usize >= MAX_FP_ENTRIES {
                break;
            }
            let name = ent.file_name();
            let name_str = name.to_string_lossy();
            if is_skip(&name_str) {
                continue;
            }
            let Ok(ft) = ent.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if let Ok(m) = ent.metadata() {
                let mt = m.modified().ok().map(system_time_to_ms).unwrap_or(0);
                if mt > max_mtime {
                    max_mtime = mt;
                }
                count += 1;
                if ft.is_file() {
                    total_size = total_size.wrapping_add(m.len());
                    mix(&mut hash_mix, mt ^ m.len());
                } else if ft.is_dir() && depth + 1 < MAX_FP_DEPTH {
                    stack.push((ent.path(), depth + 1));
                }
            }
        }
    }

    (
        format!("{max_mtime}:{count}:{total_size}:{hash_mix:016x}"),
        max_mtime,
    )
}

/// Accurate Git + linked worktree (`commondir`) + unstaged working-tree fingerprint on
/// repeating commands (`normCmd == lastCommand`), with bounded-walk fallback for non-Git
/// workspaces or when `git` CLI is unavailable.
/// Returns `(fingerprint, max_mtime_ms)`.
fn workspace_fingerprint(cwd: &Path) -> (String, u64) {
    if !cwd.exists() {
        return ("missing".to_string(), 0);
    }

    if let Some(git_ctx) = resolve_git_context(cwd) {
        let mut max_mtime: u64 = file_mtime_ms(cwd);
        let mut parts: Vec<String> = Vec::with_capacity(8);
        let mut touch = |label: &str, p: &Path| {
            if let Ok(m) = fs::metadata(p) {
                let mt = m.modified().ok().map(system_time_to_ms).unwrap_or(0);
                if mt > max_mtime {
                    max_mtime = mt;
                }
                parts.push(format!("{label}:{mt}:{}", m.len()));
            }
        };
        touch("idx", &git_ctx.git_dir.join("index"));
        let head_path = git_ctx.git_dir.join("HEAD");
        touch("head", &head_path);
        touch("merge", &git_ctx.git_dir.join("MERGE_HEAD"));
        touch("packed", &git_ctx.git_dir.join("packed-refs"));
        let has_common = git_ctx.common_dir != git_ctx.git_dir;
        if has_common {
            touch("cpacked", &git_ctx.common_dir.join("packed-refs"));
        }
        if let Ok(head_txt) = fs::read_to_string(&head_path) {
            if let Some(r) = head_txt.trim().strip_prefix("ref:") {
                let ref_rel = r.trim();
                if !ref_rel.is_empty() && !ref_rel.contains("..") {
                    touch("ref", &git_ctx.git_dir.join(ref_rel));
                    if has_common {
                        touch("cref", &git_ctx.common_dir.join(ref_rel));
                    }
                }
            }
        }

        if let Some(raw_status) = run_git_status_z(&git_ctx.repo_root) {
            let mut wt_count: usize = 0;
            let mut wt_hash: u64 = 0xcbf2_9ce4_8422_2325;
            let mix_bytes = |h: &mut u64, bytes: &[u8]| {
                for &b in bytes {
                    *h ^= b as u64;
                    *h = h.wrapping_mul(0x0100_0000_01b3);
                }
            };
            let mix_u64 = |h: &mut u64, v: u64| {
                *h ^= v;
                *h = h.wrapping_mul(0x0100_0000_01b3);
            };
            let mut skip_next = false;
            for tok in raw_status.split(|&b| b == 0) {
                if tok.is_empty() {
                    continue;
                }
                if skip_next {
                    mix_bytes(&mut wt_hash, tok);
                    skip_next = false;
                    continue;
                }
                if wt_count >= MAX_FP_ENTRIES {
                    mix_u64(&mut wt_hash, tok.len() as u64);
                    wt_count += 1;
                    continue;
                }
                if tok.len() < 4 {
                    continue;
                }
                let x = tok[0];
                let y = tok[1];
                if x == b'R' || x == b'C' || y == b'R' || y == b'C' {
                    skip_next = true;
                }
                mix_bytes(&mut wt_hash, tok);
                let rel = String::from_utf8_lossy(&tok[3..]);
                let full = git_ctx.repo_root.join(rel.as_ref());
                if let Ok(m) = fs::metadata(&full) {
                    let mt = m.modified().ok().map(system_time_to_ms).unwrap_or(0);
                    if mt > max_mtime {
                        max_mtime = mt;
                    }
                    mix_u64(&mut wt_hash, mt ^ m.len());
                } else {
                    mix_u64(&mut wt_hash, 0xDEAD_BEEF_CAFE_BABE);
                }
                wt_count += 1;
            }
            return (
                format!("git|{}|{}|wt:{wt_count}:{wt_hash:016x}", max_mtime, parts.join("|")),
                max_mtime,
            );
        }

        let (walk_fp, walk_mtime) = bounded_walk_fingerprint(cwd);
        if walk_mtime > max_mtime {
            max_mtime = walk_mtime;
        }
        return (
            format!("git|{}|{}|walk:{walk_fp}", max_mtime, parts.join("|")),
            max_mtime,
        );
    }

    bounded_walk_fingerprint(cwd)
}

fn check_read(state: &GuardState, req: &GuardCheckParams) -> EngineResult<GuardCheckOutput> {
    let raw_file = match req.file_path.as_deref() {
        Some(p) if !p.trim().is_empty() => p.trim(),
        _ => {
            return Ok(GuardCheckOutput {
                action: "allow".into(),
                count: 0,
                unchanged: false,
                reason: None,
                stub_path: None,
                saved_bytes: None,
                file_size: None,
            })
        }
    };

    let file_path = PathBuf::from(raw_file);
    let meta = match fs::metadata(&file_path) {
        Ok(m) if m.is_file() => m,
        _ => {
            return Ok(GuardCheckOutput {
                action: "allow".into(),
                count: 0,
                unchanged: false,
                reason: None,
                stub_path: None,
                saved_bytes: None,
                file_size: None,
            })
        }
    };

    let size = meta.len();
    let mtime_ms = meta.modified().ok().map(system_time_to_ms).unwrap_or(0);
    let canon = canonical_path_key(&file_path);

    let start = req.start_line.unwrap_or(0);
    let end = req.end_line.unwrap_or(0);
    let offset = req.byte_offset.unwrap_or(0);
    let read_key = format!("{canon}|{start}|{end}|{offset}");

    let window = req
        .duplicate_read_window_turns
        .unwrap_or(DEFAULT_DUP_WINDOW)
        .max(1) as u64;
    let hard_limit = req.hard_loop_limit.unwrap_or(DEFAULT_HARD_LIMIT).max(2);
    let allow_overwrite = req.command_overwrite.unwrap_or(true);

    let state_path = PathBuf::from(&req.state_path);
    let mut sess = load_session(state, &state_path);
    sess.turn_seq = sess.turn_seq.saturating_add(1);
    let cur_turn = sess.turn_seq;

    // Prune stale read entries outside the sliding turn window
    sess.reads
        .retain(|_, v| cur_turn.saturating_sub(v.last_turn) <= window);

    let mut is_unchanged = false;
    let new_count = if let Some(entry) = sess.reads.get_mut(&read_key) {
        if entry.size == size && entry.mtime_ms == mtime_ms {
            is_unchanged = true;
            entry.count = entry.count.saturating_add(1);
            entry.last_turn = cur_turn;
            entry.count
        } else {
            // File changed on disk: immediately reset counter and allow full read
            entry.size = size;
            entry.mtime_ms = mtime_ms;
            entry.count = 1;
            entry.last_turn = cur_turn;
            1
        }
    } else {
        if sess.reads.len() >= MAX_TRACKED_READS {
            if let Some(oldest_k) = sess
                .reads
                .iter()
                .min_by_key(|(_, v)| v.last_turn)
                .map(|(k, _)| k.clone())
            {
                sess.reads.remove(&oldest_k);
            }
        }
        sess.reads.insert(
            read_key.clone(),
            ReadStamp {
                size,
                mtime_ms,
                count: 1,
                last_turn: cur_turn,
            },
        );
        1
    };

    save_session(state, &state_path, &sess);

    if !is_unchanged || new_count <= 1 {
        return Ok(GuardCheckOutput {
            action: "allow".into(),
            count: new_count,
            unchanged: false,
            reason: None,
            stub_path: None,
            saved_bytes: None,
            file_size: Some(size),
        });
    }

    if new_count >= hard_limit && allow_overwrite {
        let basename = file_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("arquivo");
        let range_label = match (req.start_line, req.end_line) {
            (Some(s), Some(e)) => format!("L{s}-L{e}"),
            (Some(s), None) => format!("L{s}+"),
            (None, Some(e)) => format!("L1-L{e}"),
            (None, None) => "arquivo inteiro".to_string(),
        };
        let stub_body = format!(
            "[agy-guard] {basename} ({range_label}, {size} B) está 100% inalterado desde as leituras anteriores nesta sessão. Use o conteúdo já lido no contexto ou informe outro intervalo StartLine/EndLine (use [force-read] no prompt se precisar forçar).\n"
        );
        let stub_dir = req
            .stub_dir
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| std::env::temp_dir().join("agy-guard-stubs"));
        let _ = fs::create_dir_all(&stub_dir);
        let stub_name = format!(
            "stub_{}_{}.txt",
            fnv1a_hex(&req.session_key),
            fnv1a_hex(&read_key)
        );
        let stub_path = stub_dir.join(stub_name);
        if fs::write(&stub_path, &stub_body).is_ok() {
            prune_dir_by_prefix(&stub_dir, "stub_", ".txt", MAX_STUB_FILES);
            let saved = size.saturating_sub(stub_body.len() as u64);
            return Ok(GuardCheckOutput {
                action: "overwrite".into(),
                count: new_count,
                unchanged: true,
                reason: Some(format!(
                    "[agy-guard] Arquivo inalterado desde leituras anteriores (#{new_count}x, 0 bytes mudaram); substituído por stub curto para economizar tokens (use [force-read] para forçar)."
                )),
                stub_path: Some(stub_path.to_string_lossy().to_string()),
                saved_bytes: Some(saved),
                file_size: Some(size),
            });
        }
    }

    Ok(GuardCheckOutput {
        action: "warn".into(),
        count: new_count,
        unchanged: true,
        reason: Some(
            "[agy-guard] Arquivo inalterado desde leitura recente nesta sessão (0 bytes mudaram); reutilize o trecho já presente no contexto."
                .into(),
        ),
        stub_path: None,
        saved_bytes: Some(0),
        file_size: Some(size),
    })
}

fn check_command(state: &GuardState, req: &GuardCheckParams) -> EngineResult<GuardCheckOutput> {
    let raw_cmd = req.command.as_deref().unwrap_or("");
    let norm_cmd = raw_cmd.split_whitespace().collect::<Vec<_>>().join(" ");
    if norm_cmd.is_empty() {
        return Ok(GuardCheckOutput {
            action: "allow".into(),
            count: 0,
            unchanged: false,
            reason: None,
            stub_path: None,
            saved_bytes: None,
            file_size: None,
        });
    }

    let warn_threshold = req.loop_warn_threshold.unwrap_or(DEFAULT_LOOP_WARN).max(2);
    let cwd = req
        .cwd
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));

    let state_path = PathBuf::from(&req.state_path);
    let mut sess = load_session(state, &state_path);
    sess.turn_seq = sess.turn_seq.saturating_add(1);
    let now_ms = system_time_to_ms(SystemTime::now());
    let unchanged: bool;

    if sess.last_command != norm_cmd {
        // 0ms fast path on non-repeating commands when warn_threshold > 2
        unchanged = false;
        sess.last_command = norm_cmd.clone();
        sess.last_command_at_ms = now_ms;
        sess.command_streak = 1;
        if warn_threshold <= 2 {
            let (fp, _) = workspace_fingerprint(&cwd);
            sess.last_workspace_fp = fp;
        } else {
            sess.last_workspace_fp.clear();
        }
    } else {
        let (fp, max_mtime) = workspace_fingerprint(&cwd);
        if sess.last_workspace_fp.is_empty() {
            if max_mtime > sess.last_command_at_ms && sess.last_command_at_ms > 0 {
                unchanged = false;
                sess.command_streak = 1;
            } else {
                unchanged = true;
                sess.command_streak = sess.command_streak.max(1).saturating_add(1);
            }
            sess.last_workspace_fp = fp;
            sess.last_command_at_ms = now_ms;
        } else if sess.last_workspace_fp == fp {
            unchanged = true;
            sess.command_streak = sess.command_streak.saturating_add(1);
            sess.last_command_at_ms = now_ms;
        } else {
            unchanged = false;
            sess.last_workspace_fp = fp;
            sess.command_streak = 1;
            sess.last_command_at_ms = now_ms;
        }
    }
    let streak = sess.command_streak;
    save_session(state, &state_path, &sess);

    if streak >= warn_threshold {
        let short_cmd: String = norm_cmd.chars().take(80).collect();
        return Ok(GuardCheckOutput {
            action: "warn".into(),
            count: streak,
            unchanged: true,
            reason: Some(format!(
                "[agy-guard] Loop detectado ({streak}x consecutivas sem mudanças no workspace): `{short_cmd}` — ajuste a estratégia antes de repetir."
            )),
            stub_path: None,
            saved_bytes: None,
            file_size: None,
        });
    }

    Ok(GuardCheckOutput {
        action: "allow".into(),
        count: streak,
        unchanged,
        reason: None,
        stub_path: None,
        saved_bytes: None,
        file_size: None,
    })
}

pub fn run_guard_check(state: &GuardState, params: Value) -> EngineResult<Value> {
    let req: GuardCheckParams = serde_json::from_value(params)?;
    let out = match req.kind.as_str() {
        "read" => check_read(state, &req)?,
        "command" => check_command(state, &req)?,
        other => {
            return Err(EngineError::InvalidInput(format!(
                "guard_check kind inválido: {other}"
            )))
        }
    };
    Ok(serde_json::to_value(out)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use std::time::Duration;
    use tempfile::tempdir;

    #[test]
    fn duplicate_read_warns_overwrites_and_resets_on_file_edit() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("big.rs");
        fs::write(&target, "fn main() {}\n".repeat(1000)).unwrap();
        let state_file = dir.path().join("guard_state_s1.json");
        let stub_dir = dir.path().join("stubs");
        let gs = GuardState::new();

        let mk = || GuardCheckParams {
            kind: "read".into(),
            session_key: "s1".into(),
            state_path: state_file.to_string_lossy().into(),
            file_path: Some(target.to_string_lossy().into()),
            start_line: Some(1),
            end_line: Some(200),
            byte_offset: None,
            stub_dir: Some(stub_dir.to_string_lossy().into()),
            command: None,
            cwd: None,
            duplicate_read_window_turns: Some(12),
            command_overwrite: Some(true),
            loop_warn_threshold: Some(3),
            hard_loop_limit: Some(4),
        };

        let r1 = check_read(&gs, &mk()).unwrap();
        assert_eq!(r1.action, "allow");
        assert_eq!(r1.count, 1);

        let r2 = check_read(&gs, &mk()).unwrap();
        assert_eq!(r2.action, "warn");
        assert_eq!(r2.count, 2);

        let r3 = check_read(&gs, &mk()).unwrap();
        assert_eq!(r3.action, "warn");
        assert_eq!(r3.count, 3);

        let r4 = check_read(&gs, &mk()).unwrap();
        assert_eq!(r4.action, "overwrite");
        assert_eq!(r4.count, 4);
        assert!(r4.stub_path.as_deref().map(Path::new).unwrap().exists());
        assert!(r4.saved_bytes.unwrap_or(0) > 10_000);

        // Modify file on disk -> counter immediately resets to 1 & allows full read
        thread::sleep(Duration::from_millis(25));
        fs::write(&target, "fn main() { println!(\"changed\"); }\n".repeat(1001)).unwrap();
        let r5 = check_read(&gs, &mk()).unwrap();
        assert_eq!(r5.action, "allow");
        assert_eq!(r5.count, 1);
    }

    #[test]
    fn command_loop_warns_only_without_workspace_changes() {
        let dir = tempdir().unwrap();
        let state_dir = tempdir().unwrap();
        let src = dir.path().join("app.mjs");
        fs::write(&src, "export const v = 1;\n").unwrap();
        let state_file = state_dir.path().join("guard_state_cmd.json");
        let gs = GuardState::new();

        let mk = |cmd: &str| GuardCheckParams {
            kind: "command".into(),
            session_key: "s2".into(),
            state_path: state_file.to_string_lossy().into(),
            file_path: None,
            start_line: None,
            end_line: None,
            byte_offset: None,
            stub_dir: None,
            command: Some(cmd.into()),
            cwd: Some(dir.path().to_string_lossy().into()),
            duplicate_read_window_turns: None,
            command_overwrite: None,
            loop_warn_threshold: Some(3),
            hard_loop_limit: None,
        };

        assert_eq!(check_command(&gs, &mk("npm test")).unwrap().action, "allow");
        assert_eq!(check_command(&gs, &mk("npm   test")).unwrap().action, "allow");
        let c3 = check_command(&gs, &mk("npm test")).unwrap();
        assert_eq!(c3.action, "warn");
        assert_eq!(c3.count, 3);

        // Edit workspace file at depth 4 -> must reset streak cleanly
        let deep_dir = dir.path().join("modules").join("dev-toolbox").join("lib");
        fs::create_dir_all(&deep_dir).unwrap();
        let deep_file = deep_dir.join("deep.mjs");
        fs::write(&deep_file, "export const x = 1;\n").unwrap();
        assert_eq!(check_command(&gs, &mk("npm test")).unwrap().action, "allow");
        assert_eq!(check_command(&gs, &mk("npm test")).unwrap().action, "allow");
        assert_eq!(check_command(&gs, &mk("npm test")).unwrap().action, "warn");

        thread::sleep(Duration::from_millis(25));
        fs::write(&deep_file, "export const x = 2;\n// modified at depth 4\n").unwrap();
        let c4 = check_command(&gs, &mk("npm test")).unwrap();
        assert_eq!(c4.action, "allow");
        assert_eq!(c4.count, 1);
    }

    #[test]
    fn git_unstaged_subdir_edit_resets_loop_and_worktree_commondir_resolves() {
        let dir = tempdir().unwrap();
        let state_dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        let sub = repo.join("src").join("nested");
        fs::create_dir_all(&sub).unwrap();
        let tracked = sub.join("lib.rs");
        fs::write(&tracked, "pub fn a() -> i32 { 1 }\n").unwrap();

        let run_git = |cwd: &Path, args: &[&str]| {
            let status = Command::new("git")
                .args(args)
                .current_dir(cwd)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .expect("git must be installed");
            assert!(status.success(), "git {args:?} failed");
        };
        run_git(&repo, &["init"]);
        run_git(&repo, &["config", "user.email", "test@example.com"]);
        run_git(&repo, &["config", "user.name", "Test"]);
        run_git(&repo, &["add", "."]);
        run_git(&repo, &["commit", "-m", "init"]);

        let state_file = state_dir.path().join("guard_state_git.json");
        let gs = GuardState::new();
        let mk = |cwd: &Path, cmd: &str| GuardCheckParams {
            kind: "command".into(),
            session_key: "s_git".into(),
            state_path: state_file.to_string_lossy().into(),
            file_path: None,
            start_line: None,
            end_line: None,
            byte_offset: None,
            stub_dir: None,
            command: Some(cmd.into()),
            cwd: Some(cwd.to_string_lossy().into()),
            duplicate_read_window_turns: None,
            command_overwrite: None,
            loop_warn_threshold: Some(3),
            hard_loop_limit: None,
        };

        // Run command twice -> streak 2
        assert_eq!(check_command(&gs, &mk(&repo, "cargo test")).unwrap().action, "allow");
        assert_eq!(check_command(&gs, &mk(&repo, "cargo test")).unwrap().action, "allow");

        // Unstaged edit to tracked file in nested subdir -> MUST reset streak (no false-positive 3x warn!)
        thread::sleep(Duration::from_millis(25));
        fs::write(&tracked, "pub fn a() -> i32 { 2 }\n").unwrap();
        let after_edit = check_command(&gs, &mk(&repo, "cargo test")).unwrap();
        assert_eq!(after_edit.action, "allow");
        assert_eq!(after_edit.count, 1);

        // Two more runs without edits -> warns on 3rd
        assert_eq!(check_command(&gs, &mk(&repo, "cargo test")).unwrap().action, "allow");
        assert_eq!(check_command(&gs, &mk(&repo, "cargo test")).unwrap().action, "warn");

        // Linked worktree resolves commondir != git_dir and detects unstaged edits in worktree
        let wt = dir.path().join("wt1");
        run_git(&repo, &["worktree", "add", "-b", "wt-branch", &wt.to_string_lossy()]);
        let ctx = resolve_git_context(&wt).expect("worktree git context must resolve");
        assert_ne!(ctx.git_dir, ctx.common_dir, "linked worktree must resolve separate commondir");
        assert!(ctx.common_dir.join("refs").exists() || ctx.common_dir.join("packed-refs").exists());

        let (fp1, _) = workspace_fingerprint(&wt);
        assert!(fp1.contains("|cref:") || fp1.contains("|cpacked:"), "worktree fp must track commondir refs: {fp1}");
        thread::sleep(Duration::from_millis(25));
        fs::write(wt.join("src").join("nested").join("lib.rs"), "pub fn a() -> i32 { 99 }\n").unwrap();
        let (fp2, _) = workspace_fingerprint(&wt);
        assert_ne!(fp1, fp2, "worktree unstaged edit must change fingerprint");
    }
}
