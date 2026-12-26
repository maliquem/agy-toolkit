//! Zero-dependency Win32 process priority controller for agent hosts and descendants.
//! Mirrors `scripts/pc-leve.ps1 -SoAgentes` in ~2-5ms without spawning PowerShell/WMI.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::protocol::EngineResult;

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SetPriorityParams {
    /// "agents" (default, mirrors `pc-leve.ps1 -SoAgentes`) or "pids" (explicit PID list)
    #[serde(default)]
    pub mode: Option<String>,
    /// Restore Normal priority instead of BelowNormal
    #[serde(default)]
    pub normal: bool,
    /// Explicit PIDs when mode == "pids" or when non-empty
    #[serde(default)]
    pub pids: Vec<u32>,
    /// Optional override for `%LOCALAPPDATA%\fila-build`
    #[serde(default)]
    pub fila_dir: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetPriorityOutput {
    pub ok: bool,
    pub target: String,
    pub changed: usize,
    pub scanned: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unsupported: Option<bool>,
}

#[derive(Debug, Clone)]
struct ProcInfo {
    pid: u32,
    ppid: u32,
    name_lower: String,
    exe_lower: String,
    cmdline_lower: String,
    creation_time: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProcOrigin {
    None,
    Agent,
    Measurement,
    User,
}

fn is_agent_process(name_lower: &str, exe_lower: &str) -> bool {
    if name_lower == "claude.exe" {
        return !exe_lower.is_empty()
            && !exe_lower.contains("\\app\\claude.exe")
            && !exe_lower.contains("\\windowsapps\\");
    }
    if name_lower == "agy.exe" {
        return true;
    }
    name_lower.starts_with("language_server") && exe_lower.contains("antigravity")
}

fn resolve_fila_dir(override_dir: Option<&str>) -> Option<PathBuf> {
    if let Some(d) = override_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(PathBuf::from(d));
    }
    if let Ok(d) = std::env::var("FILA_BUILD_DIR") {
        let t = d.trim();
        if !t.is_empty() {
            return Some(PathBuf::from(t));
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let t = local.trim();
        if !t.is_empty() {
            return Some(PathBuf::from(t).join("fila-build"));
        }
    }
    None
}

fn is_measurement_cmdline(cmdline_lower: &str) -> bool {
    if cmdline_lower.is_empty() {
        return false;
    }
    if cmdline_lower.contains("preparo-medicao.ps1")
        || cmdline_lower.contains("medir.py")
        || cmdline_lower.contains("lab-measure")
    {
        return true;
    }
    if cmdline_lower.contains("fila-exec") {
        if cmdline_lower.contains("--sozinho") {
            return true;
        }
        if let Some(idx) = cmdline_lower.find("--tipo") {
            let rest = cmdline_lower[idx + 6..].trim_start();
            let rest = rest.trim_start_matches(['"', '\'', '=']);
            if rest.starts_with("medi")
                || rest.starts_with("measurement")
                || rest.starts_with("perf")
            {
                return true;
            }
        }
    }
    false
}

fn insert_pid_field(out: &mut HashSet<u32>, val: &Value, keys: &[&str]) {
    for &k in keys {
        if let Some(pid) = val.get(k).and_then(Value::as_u64) {
            if pid > 0 && pid <= u32::MAX as u64 {
                out.insert(pid as u32);
            }
        }
    }
}

fn read_measuring_pids(fila_dir: Option<&Path>) -> HashSet<u32> {
    let mut out = HashSet::new();
    let Some(dir) = fila_dir else {
        return out;
    };
    let fichas = dir.join("fichas");
    let Ok(rd) = fs::read_dir(&fichas) else {
        return out;
    };
    for ent in rd.flatten() {
        let path = ent.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let clean = raw.strip_prefix('\u{FEFF}').unwrap_or(&raw);
        let Ok(val) = serde_json::from_str::<Value>(clean) else {
            continue;
        };
        let estado = val
            .get("estado")
            .or_else(|| val.get("Estado"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if estado != "rodando" && estado != "running" {
            continue;
        }
        let sozinho = val
            .get("sozinho")
            .or_else(|| val.get("Sozinho"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let tipo = val
            .get("tipo")
            .or_else(|| val.get("Tipo"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let is_med = sozinho || tipo.starts_with("medi") || tipo == "measurement" || tipo == "perf";
        if !is_med {
            continue;
        }
        insert_pid_field(&mut out, &val, &["childPid", "ChildPid", "child_pid"]);
        insert_pid_field(&mut out, &val, &["pid", "Pid", "PID"]);
    }
    out
}

fn classify_origin(
    start_pid: u32,
    by_pid: &HashMap<u32, ProcInfo>,
    measuring_pids: &HashSet<u32>,
) -> ProcOrigin {
    let mut cur_opt = by_pid.get(&start_pid);
    let mut found = ProcOrigin::None;

    for _ in 0..32 {
        let Some(cur) = cur_opt else {
            break;
        };
        if measuring_pids.contains(&cur.pid)
            || cur.name_lower == "perfhelper.exe"
            || is_measurement_cmdline(&cur.cmdline_lower)
        {
            return ProcOrigin::Measurement;
        }
        if found == ProcOrigin::None {
            if is_agent_process(&cur.name_lower, &cur.exe_lower) {
                found = ProcOrigin::Agent;
            } else if cur.name_lower == "explorer.exe" {
                return ProcOrigin::User;
            }
        }
        if cur.ppid == 0 || cur.ppid == cur.pid {
            break;
        }
        match by_pid.get(&cur.ppid) {
            Some(parent) => {
                // Guard against recycled PIDs: parent must not be newer than child when both timestamps are known.
                if parent.creation_time > 0
                    && cur.creation_time > 0
                    && parent.creation_time > cur.creation_time
                {
                    break;
                }
                cur_opt = Some(parent);
            }
            None => break,
        }
    }
    found
}

#[cfg(windows)]
mod win32 {
    use super::*;
    use std::ffi::c_void;
    use std::mem;

    type Handle = *mut c_void;
    const INVALID_HANDLE_VALUE: Handle = (-1isize) as Handle;
    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const PROCESS_SET_INFORMATION: u32 = 0x0200;
    const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;
    pub const NORMAL_PRIORITY_CLASS: u32 = 0x0000_0020;
    pub const IDLE_PRIORITY_CLASS: u32 = 0x0000_0040;
    pub const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;

    #[repr(C)]
    struct FileTime {
        dw_low_date_time: u32,
        dw_high_date_time: u32,
    }

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *const u16,
    }

    #[repr(C)]
    struct ProcessEntry32W {
        dw_size: u32,
        cnt_usage: u32,
        th32_process_id: u32,
        th32_default_heap_id: usize,
        th32_module_id: u32,
        cnt_threads: u32,
        th32_parent_process_id: u32,
        pc_pri_class_base: i32,
        dw_flags: u32,
        sz_exe_file: [u16; 260],
    }

    // SAFETY: Standard Win32 kernel32 process inspection & priority symbols with exact system ABI.
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> Handle;
        fn Process32FirstW(h_snapshot: Handle, lppe: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(h_snapshot: Handle, lppe: *mut ProcessEntry32W) -> i32;
        fn OpenProcess(dw_desired_access: u32, b_inherit_handle: i32, dw_process_id: u32) -> Handle;
        fn QueryFullProcessImageNameW(
            h_process: Handle,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;
        fn GetProcessTimes(
            h_process: Handle,
            lp_creation_time: *mut FileTime,
            lp_exit_time: *mut FileTime,
            lp_kernel_time: *mut FileTime,
            lp_user_time: *mut FileTime,
        ) -> i32;
        fn GetCurrentProcess() -> Handle;
        fn GetPriorityClass(h_process: Handle) -> u32;
        fn SetPriorityClass(h_process: Handle, dw_priority_class: u32) -> i32;
        fn CloseHandle(h_object: Handle) -> i32;
    }

    // SAFETY: Standard Windows ntdll `NtQueryInformationProcess` ABI (ProcessCommandLineInformation = 60, Win 8.1+).
    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn NtQueryInformationProcess(
            process_handle: Handle,
            process_information_class: u32,
            process_information: *mut c_void,
            process_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
    }

    fn utf16z_to_string(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..len])
    }

    fn query_cmdline_from_handle(h: Handle) -> String {
        // Use u64-aligned buffer so leading `UnicodeString` header satisfies strict alignment.
        let mut words = vec![0u64; 128]; // 1024 bytes initial buffer
        let mut ret_len: u32 = 0;

        for attempt in 0..2 {
            let byte_len = (words.len() * mem::size_of::<u64>()) as u32;
            // SAFETY: `words` is a valid, aligned writable buffer of `byte_len` bytes; `h` is open with PROCESS_QUERY_LIMITED_INFORMATION.
            let status = unsafe {
                NtQueryInformationProcess(
                    h,
                    PROCESS_COMMAND_LINE_INFORMATION,
                    words.as_mut_ptr().cast::<c_void>(),
                    byte_len,
                    &mut ret_len,
                )
            };
            if status >= 0 {
                let base = words.as_ptr() as usize;
                let total_bytes = words.len() * mem::size_of::<u64>();
                if total_bytes < mem::size_of::<UnicodeString>() {
                    return String::new();
                }
                // SAFETY: `words` is u64-aligned and at least `size_of::<UnicodeString>()` bytes; kernel populated a valid `UnicodeString`.
                let us = unsafe { &*(words.as_ptr().cast::<UnicodeString>()) };
                let str_bytes = us.length as usize;
                if str_bytes == 0 || str_bytes % 2 != 0 || us.buffer.is_null() {
                    return String::new();
                }
                let ptr_addr = us.buffer as usize;
                if ptr_addr < base || ptr_addr.saturating_add(str_bytes) > base + total_bytes {
                    return String::new();
                }
                let offset = ptr_addr - base;
                // SAFETY: `offset..offset+str_bytes` is bounds-checked inside `words`.
                let raw_bytes = unsafe {
                    std::slice::from_raw_parts(
                        (words.as_ptr().cast::<u8>()).add(offset),
                        str_bytes,
                    )
                };
                let u16s: Vec<u16> = raw_bytes
                    .chunks_exact(2)
                    .map(|c| u16::from_ne_bytes([c[0], c[1]]))
                    .collect();
                return String::from_utf16_lossy(&u16s).to_ascii_lowercase();
            }
            if attempt == 0 && ret_len > byte_len && ret_len <= 65_536 {
                let needed_words = (ret_len as usize).div_ceil(mem::size_of::<u64>()) + 4;
                words.resize(needed_words, 0);
                continue;
            }
            break;
        }
        String::new()
    }

    fn query_proc_details(pid: u32, with_cmdline: bool) -> (String, u64, String) {
        if pid == 0 || pid == 4 {
            return (String::new(), 0, String::new());
        }
        // SAFETY: `OpenProcess` with `PROCESS_QUERY_LIMITED_INFORMATION` is read-only and closed below.
        let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if h.is_null() || h == INVALID_HANDLE_VALUE {
            return (String::new(), 0, String::new());
        }

        let mut path_buf = [0u16; 520];
        let mut size = path_buf.len() as u32;
        // SAFETY: `path_buf` is valid writable UTF-16 buffer of length `size`.
        let exe = unsafe {
            if QueryFullProcessImageNameW(h, 0, path_buf.as_mut_ptr(), &mut size) != 0 {
                let n = (size as usize).min(path_buf.len());
                String::from_utf16_lossy(&path_buf[..n]).to_ascii_lowercase()
            } else {
                String::new()
            }
        };

        let mut create = FileTime {
            dw_low_date_time: 0,
            dw_high_date_time: 0,
        };
        let mut exit_t = FileTime {
            dw_low_date_time: 0,
            dw_high_date_time: 0,
        };
        let mut kernel_t = FileTime {
            dw_low_date_time: 0,
            dw_high_date_time: 0,
        };
        let mut user_t = FileTime {
            dw_low_date_time: 0,
            dw_high_date_time: 0,
        };
        // SAFETY: all 4 FILETIME pointers refer to valid stack structs.
        let creation_time = unsafe {
            if GetProcessTimes(h, &mut create, &mut exit_t, &mut kernel_t, &mut user_t) != 0 {
                ((create.dw_high_date_time as u64) << 32) | (create.dw_low_date_time as u64)
            } else {
                0
            }
        };

        let cmdline = if with_cmdline {
            query_cmdline_from_handle(h)
        } else {
            String::new()
        };

        // SAFETY: `h` is a valid non-null handle returned by `OpenProcess`.
        unsafe { CloseHandle(h) };
        (exe, creation_time, cmdline)
    }

    pub fn snapshot_processes() -> HashMap<u32, ProcInfo> {
        let mut map = HashMap::with_capacity(256);
        // SAFETY: Win32 process snapshot handle closed cleanly before return.
        let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snap.is_null() || snap == INVALID_HANDLE_VALUE {
            return map;
        }

        // SAFETY: `ProcessEntry32W` is a plain C POD struct where all-zero initialization is valid before setting `dw_size`.
        let mut pe: ProcessEntry32W = unsafe { mem::zeroed() };
        pe.dw_size = mem::size_of::<ProcessEntry32W>() as u32;

        // SAFETY: `pe.dw_size` is set to exact struct size per Win32 contract.
        let mut ok = unsafe { Process32FirstW(snap, &mut pe) != 0 };
        while ok {
            let pid = pe.th32_process_id;
            let ppid = pe.th32_parent_process_id;
            let name_lower = utf16z_to_string(&pe.sz_exe_file).to_ascii_lowercase();
            map.insert(
                pid,
                ProcInfo {
                    pid,
                    ppid,
                    name_lower,
                    exe_lower: String::new(),
                    cmdline_lower: String::new(),
                    creation_time: 0,
                },
            );
            // SAFETY: `snap` is a valid Toolhelp snapshot and `pe` was initialized with `dw_size`.
            ok = unsafe { Process32NextW(snap, &mut pe) != 0 };
        }
        // SAFETY: valid snapshot handle.
        unsafe { CloseHandle(snap) };

        // Populate image paths only for potential agent executables or descendants where needed,
        // and creation times + command lines for processes whose chain involves an agent.
        let interesting_pids: Vec<u32> = map
            .values()
            .filter(|p| {
                p.name_lower == "claude.exe"
                    || p.name_lower == "agy.exe"
                    || p.name_lower.starts_with("language_server")
            })
            .map(|p| p.pid)
            .collect();

        if interesting_pids.is_empty() {
            return map;
        }

        for pid in interesting_pids {
            let (exe, ct, cmdline) = query_proc_details(pid, true);
            if let Some(p) = map.get_mut(&pid) {
                p.exe_lower = exe;
                p.creation_time = ct;
                p.cmdline_lower = cmdline;
            }
        }

        // Fill creation_time + cmdline lazily for any process that can reach an agent ancestor by PID chain
        let agent_roots: HashSet<u32> = map
            .values()
            .filter(|p| is_agent_process(&p.name_lower, &p.exe_lower))
            .map(|p| p.pid)
            .collect();

        if !agent_roots.is_empty() {
            let mut need_ct: Vec<u32> = Vec::new();
            for p in map.values() {
                if p.creation_time != 0 || p.pid == 0 || p.pid == 4 {
                    continue;
                }
                let mut cur = p.ppid;
                for _ in 0..32 {
                    if cur == 0 {
                        break;
                    }
                    if agent_roots.contains(&cur) {
                        need_ct.push(p.pid);
                        break;
                    }
                    match map.get(&cur) {
                        Some(par) if par.ppid != cur => cur = par.ppid,
                        _ => break,
                    }
                }
            }
            for pid in need_ct {
                let (exe, ct, cmdline) = query_proc_details(pid, true);
                if let Some(p) = map.get_mut(&pid) {
                    if p.exe_lower.is_empty() {
                        p.exe_lower = exe;
                    }
                    p.creation_time = ct;
                    p.cmdline_lower = cmdline;
                }
            }
        }

        map
    }

    pub fn set_pid_priority(pid: u32, target_class: u32, skip_idle: bool) -> bool {
        if pid == 0 || pid == 4 {
            return false;
        }
        // SAFETY: standard Win32 handle open + close.
        let h = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_INFORMATION,
                0,
                pid,
            )
        };
        if h.is_null() || h == INVALID_HANDLE_VALUE {
            return false;
        }
        // SAFETY: `h` is a valid non-null process handle with QUERY_LIMITED + SET_INFORMATION rights.
        let changed = unsafe {
            let cur = GetPriorityClass(h);
            if cur != 0 && cur != target_class && (!skip_idle || cur != IDLE_PRIORITY_CLASS) {
                SetPriorityClass(h, target_class) != 0
            } else {
                false
            }
        };
        // SAFETY: `h` is a valid non-null handle returned by `OpenProcess`.
        unsafe { CloseHandle(h) };
        changed
    }

    pub fn set_current_below_normal() {
        // SAFETY: `GetCurrentProcess` returns a pseudo-handle that never needs closing; setting priority is thread-safe.
        unsafe {
            let h = GetCurrentProcess();
            let cur = GetPriorityClass(h);
            if cur != IDLE_PRIORITY_CLASS && cur != BELOW_NORMAL_PRIORITY_CLASS {
                let _ = SetPriorityClass(h, BELOW_NORMAL_PRIORITY_CLASS);
            }
        }
    }

    #[cfg(test)]
    pub fn get_pid_priority(pid: u32) -> u32 {
        // SAFETY: read-only process handle closed before returning.
        let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if h.is_null() || h == INVALID_HANDLE_VALUE {
            return 0;
        }
        // SAFETY: `h` is valid with PROCESS_QUERY_LIMITED_INFORMATION.
        let prio = unsafe { GetPriorityClass(h) };
        // SAFETY: `h` is a valid non-null handle.
        unsafe { CloseHandle(h) };
        prio
    }

    #[cfg(test)]
    pub fn get_pid_cmdline(pid: u32) -> String {
        query_proc_details(pid, true).2
    }
}

pub fn set_current_process_below_normal() {
    #[cfg(windows)]
    win32::set_current_below_normal();
}

pub fn execute_set_priority(params: SetPriorityParams) -> SetPriorityOutput {
    let target_label = if params.normal { "Normal" } else { "BelowNormal" };

    #[cfg(not(windows))]
    {
        let _ = (&params.mode, &params.pids, &params.fila_dir);
        return SetPriorityOutput {
            ok: true,
            target: target_label.to_string(),
            changed: 0,
            scanned: 0,
            unsupported: Some(true),
        };
    }

    #[cfg(windows)]
    {
        let target_class = if params.normal {
            win32::NORMAL_PRIORITY_CLASS
        } else {
            win32::BELOW_NORMAL_PRIORITY_CLASS
        };
        let self_pid = std::process::id();

        let mode_norm = params.mode.as_deref().map(str::trim).unwrap_or("");
        let run_pids = !params.pids.is_empty();
        let run_agents = if mode_norm.is_empty() {
            params.pids.is_empty()
        } else {
            mode_norm.eq_ignore_ascii_case("agents") || mode_norm.eq_ignore_ascii_case("both")
        };

        let mut seen_pids = HashSet::new();
        let mut changed = 0usize;
        let mut scanned = 0usize;

        if run_pids {
            for &pid in &params.pids {
                if pid == self_pid || !seen_pids.insert(pid) {
                    continue;
                }
                scanned += 1;
                if win32::set_pid_priority(pid, target_class, true) {
                    changed += 1;
                }
            }
        }

        if run_agents {
            let fila_dir = resolve_fila_dir(params.fila_dir.as_deref());
            let measuring_pids = read_measuring_pids(fila_dir.as_deref());
            let procs = win32::snapshot_processes();
            scanned += procs.len();

            for p in procs.values() {
                if p.pid == self_pid || !seen_pids.insert(p.pid) {
                    continue;
                }
                if p.name_lower == "perfhelper.exe" {
                    if win32::set_pid_priority(p.pid, win32::NORMAL_PRIORITY_CLASS, true) {
                        changed += 1;
                    }
                    continue;
                }
                let origin = classify_origin(p.pid, &procs, &measuring_pids);
                if origin != ProcOrigin::Agent {
                    continue;
                }
                if win32::set_pid_priority(p.pid, target_class, true) {
                    changed += 1;
                }
            }
        }

        SetPriorityOutput {
            ok: true,
            target: target_label.to_string(),
            changed,
            scanned,
            unsupported: None,
        }
    }
}

pub fn run_set_priority(params: Value) -> EngineResult<Value> {
    let req: SetPriorityParams = if params.is_null() {
        SetPriorityParams::default()
    } else {
        serde_json::from_value(params)?
    };
    let out = execute_set_priority(req);
    Ok(serde_json::to_value(out)?)
}

pub fn run_set_priority_cli(agents: bool, normal: bool, pids: Vec<u32>) -> i32 {
    let mode = match (agents, !pids.is_empty()) {
        (true, true) => Some("both".to_string()),
        (false, true) => Some("pids".to_string()),
        _ => Some("agents".to_string()),
    };
    let out = execute_set_priority(SetPriorityParams {
        mode,
        normal,
        pids,
        fila_dir: None,
    });
    if let Ok(text) = serde_json::to_string(&out) {
        println!("{text}");
    }
    if out.ok { 0 } else { 1 }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn agent_and_origin_classification_matches_pc_leve_policy() {
        assert!(is_agent_process("agy.exe", "c:\\users\\u\\appdata\\local\\agy\\bin\\agy.exe"));
        assert!(is_agent_process("claude.exe", "c:\\users\\u\\.local\\bin\\claude.exe"));
        assert!(!is_agent_process("claude.exe", "c:\\program files\\windowsapps\\claude\\app\\claude.exe"));
        assert!(is_agent_process(
            "language_server_windows_x64.exe",
            "c:\\users\\u\\antigravity\\bin\\language_server_windows_x64.exe"
        ));
        assert!(!is_agent_process("explorer.exe", "c:\\windows\\explorer.exe"));

        // Cmdline measurement guard mirrors pc-leve.ps1 + lab-measure
        assert!(is_measurement_cmdline("pwsh -file c:\\scripts\\preparo-medicao.ps1 -janela 30"));
        assert!(is_measurement_cmdline("python -i medir.py -n 10 -- a"));
        assert!(is_measurement_cmdline("agy-engine.exe lab-measure -n 10"));
        assert!(is_measurement_cmdline("node fila-exec.mjs --nome x --sozinho -- app"));
        assert!(is_measurement_cmdline("node fila-exec.mjs --tipo \"medição\" -- app"));
        assert!(!is_measurement_cmdline("node fila-exec.mjs --tipo build -- cargo test"));

        // Ficha reader collects both wrapper `pid` and `childPid`
        let tmp = tempdir().unwrap();
        let fichas = tmp.path().join("fichas");
        fs::create_dir_all(&fichas).unwrap();
        fs::write(
            fichas.join("m1.json"),
            r#"{"estado":"rodando","sozinho":true,"tipo":"Medição","pid":4001,"childPid":4002}"#,
        )
        .unwrap();
        fs::write(
            fichas.join("b1.json"),
            r#"{"estado":"rodando","sozinho":false,"tipo":"Build","pid":5001,"childPid":5002}"#,
        )
        .unwrap();
        let med_pids = read_measuring_pids(Some(tmp.path()));
        assert!(med_pids.contains(&4001), "wrapper pid must be protected");
        assert!(med_pids.contains(&4002), "childPid must be protected");
        assert!(!med_pids.contains(&5001));
        assert!(!med_pids.contains(&5002));

        let mut procs = HashMap::new();
        procs.insert(10, ProcInfo { pid: 10, ppid: 1, name_lower: "explorer.exe".into(), exe_lower: "c:\\windows\\explorer.exe".into(), cmdline_lower: String::new(), creation_time: 100 });
        procs.insert(20, ProcInfo { pid: 20, ppid: 10, name_lower: "agy.exe".into(), exe_lower: "c:\\agy\\agy.exe".into(), cmdline_lower: String::new(), creation_time: 200 });
        procs.insert(30, ProcInfo { pid: 30, ppid: 20, name_lower: "node.exe".into(), exe_lower: "c:\\node\\node.exe".into(), cmdline_lower: "node index.mjs".into(), creation_time: 300 });
        procs.insert(40, ProcInfo { pid: 40, ppid: 30, name_lower: "cargo.exe".into(), exe_lower: "c:\\cargo\\cargo.exe".into(), cmdline_lower: String::new(), creation_time: 400 });
        procs.insert(45, ProcInfo { pid: 45, ppid: 20, name_lower: "pwsh.exe".into(), exe_lower: "c:\\pwsh.exe".into(), cmdline_lower: "pwsh -file preparo-medicao.ps1".into(), creation_time: 350 });
        procs.insert(46, ProcInfo { pid: 46, ppid: 45, name_lower: "bench.exe".into(), exe_lower: "c:\\bench.exe".into(), cmdline_lower: "bench.exe".into(), creation_time: 360 });
        procs.insert(50, ProcInfo { pid: 50, ppid: 10, name_lower: "notepad.exe".into(), exe_lower: "c:\\windows\\notepad.exe".into(), cmdline_lower: String::new(), creation_time: 250 });

        let mut measuring = HashSet::new();
        measuring.insert(40);

        assert_eq!(classify_origin(20, &procs, &measuring), ProcOrigin::Agent);
        assert_eq!(classify_origin(30, &procs, &measuring), ProcOrigin::Agent);
        assert_eq!(classify_origin(40, &procs, &measuring), ProcOrigin::Measurement);
        assert_eq!(classify_origin(45, &procs, &measuring), ProcOrigin::Measurement);
        assert_eq!(classify_origin(46, &procs, &measuring), ProcOrigin::Measurement);
        assert_eq!(classify_origin(50, &procs, &measuring), ProcOrigin::User);
    }

    #[cfg(windows)]
    #[test]
    fn win32_set_pid_priority_lowers_and_restores_child_process() {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let mut child = Command::new("cmd.exe")
            .args(["/d", "/c", "ping -n 6 127.0.0.1 >nul & rem preparo-medicao-probe"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .expect("spawn dummy cmd");
        let pid = child.id();

        let cmdline = win32::get_pid_cmdline(pid);
        assert!(
            cmdline.contains("preparo-medicao-probe"),
            "NtQueryInformationProcess must return child command line, got: {cmdline}"
        );

        let r1 = execute_set_priority(SetPriorityParams {
            mode: Some("pids".into()),
            normal: false,
            pids: vec![pid],
            fila_dir: None,
        });
        assert!(r1.ok);
        assert_eq!(win32::get_pid_priority(pid), win32::BELOW_NORMAL_PRIORITY_CLASS);

        // mode="both" handles explicit PID AND scans agent processes (scanned > 1)
        let r_both = execute_set_priority(SetPriorityParams {
            mode: Some("both".into()),
            normal: true,
            pids: vec![pid],
            fila_dir: None,
        });
        assert!(r_both.ok);
        assert!(r_both.scanned > 1, "mode=both must scan agents in addition to explicit PIDs");
        assert_eq!(win32::get_pid_priority(pid), win32::NORMAL_PRIORITY_CLASS);

        let _ = child.kill();
        let _ = child.wait();
    }
}
