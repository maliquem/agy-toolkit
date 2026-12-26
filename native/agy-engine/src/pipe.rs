//! Zero-dependency multi-threaded Win32 Named Pipe daemon server
//! (`\\.\pipe\agy-engine-v2-<username>-<shortHash>`) sharing one `Arc<EngineState>`
//! across up to 32 concurrent client connections with overlapped I/O, graceful
//! `shutdown` RPC support, and configurable idle self-exit.

use std::sync::Arc;

use crate::protocol::{EngineError, EngineResult, EngineState, current_binary_short_hash};

pub const MAX_CONCURRENT_CONNS: usize = 32;
const CONN_IDLE_READ_TIMEOUT_MS: u64 = 60_000;

pub fn default_pipe_name() -> String {
    let raw_user = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "user".to_string());
    let clean: String = raw_user
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect();
    let short_hash = current_binary_short_hash();
    format!(r"\\.\pipe\agy-engine-v2-{clean}-{short_hash}")
}

#[cfg(windows)]
pub fn run_daemon<F>(
    pipe_name: &str,
    idle_secs: u64,
    supervised: bool,
    state: Arc<EngineState>,
    dispatch: Arc<F>,
) -> EngineResult<()>
where
    F: Fn(&EngineState, &str) -> String + Send + Sync + 'static,
{
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
    use std::time::{Duration, Instant};

    type Handle = *mut c_void;
    const INVALID_HANDLE_VALUE: Handle = (-1isize) as Handle;
    const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
    const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
    const PIPE_TYPE_BYTE: u32 = 0x0000_0000;
    const PIPE_READMODE_BYTE: u32 = 0x0000_0000;
    const PIPE_WAIT: u32 = 0x0000_0000;
    const PIPE_REJECT_REMOTE_CLIENTS: u32 = 0x0000_0008;
    const PIPE_UNLIMITED_INSTANCES: u32 = 255;
    const MAX_PENDING_BYTES: usize = 16 * 1024 * 1024;
    const ERROR_IO_PENDING: u32 = 997;
    const ERROR_PIPE_CONNECTED: u32 = 535;
    const WAIT_OBJECT_0: u32 = 0x0000_0000;
    const WAIT_FAILED: u32 = 0xFFFF_FFFF;

    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        h_event: Handle,
    }

    // SAFETY: Standard Win32 kernel32 overlapped named-pipe API with exact system ABI.
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateNamedPipeW(
            lp_name: *const u16,
            dw_open_mode: u32,
            dw_pipe_mode: u32,
            n_max_instances: u32,
            n_out_buffer_size: u32,
            n_in_buffer_size: u32,
            n_default_timeout: u32,
            lp_security_attributes: *mut c_void,
        ) -> Handle;
        fn ConnectNamedPipe(h_named_pipe: Handle, lp_overlapped: *mut Overlapped) -> i32;
        fn DisconnectNamedPipe(h_named_pipe: Handle) -> i32;
        fn CreateEventW(
            lp_event_attributes: *mut c_void,
            b_manual_reset: i32,
            b_initial_state: i32,
            lp_name: *const u16,
        ) -> Handle;
        fn ResetEvent(h_event: Handle) -> i32;
        fn WaitForSingleObject(h_handle: Handle, dw_milliseconds: u32) -> u32;
        fn CancelIoEx(h_file: Handle, lp_overlapped: *mut Overlapped) -> i32;
        fn ReadFile(
            h_file: Handle,
            lp_buffer: *mut u8,
            n_number_of_bytes_to_read: u32,
            lp_number_of_bytes_read: *mut u32,
            lp_overlapped: *mut Overlapped,
        ) -> i32;
        fn WriteFile(
            h_file: Handle,
            lp_buffer: *const u8,
            n_number_of_bytes_to_write: u32,
            lp_number_of_bytes_written: *mut u32,
            lp_overlapped: *mut Overlapped,
        ) -> i32;
        fn GetOverlappedResult(
            h_file: Handle,
            lp_overlapped: *mut Overlapped,
            lp_number_of_bytes_transferred: *mut u32,
            b_wait: i32,
        ) -> i32;
        fn CloseHandle(h_object: Handle) -> i32;
        fn GetLastError() -> u32;
    }

    struct EventGuard(Handle);

    impl Drop for EventGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is an owned Win32 event handle with no pending overlapped I/O.
                unsafe { CloseHandle(self.0) };
            }
        }
    }

    struct SendHandle(Handle);
    // SAFETY: Win32 kernel pipe handles are process-wide and safe to move to one owning worker thread.
    unsafe impl Send for SendHandle {}

    struct DaemonControl {
        origin: Instant,
        last_activity_ms: AtomicU64,
        active_conns: AtomicUsize,
    }

    impl DaemonControl {
        fn touch(&self) {
            let ms = self.origin.elapsed().as_millis() as u64;
            self.last_activity_ms.store(ms, Ordering::Release);
        }

        fn idle_elapsed(&self) -> Duration {
            let now = self.origin.elapsed().as_millis() as u64;
            let last = self.last_activity_ms.load(Ordering::Acquire);
            Duration::from_millis(now.saturating_sub(last))
        }
    }

    struct ConnGuard {
        pipe: Handle,
        event: Handle,
        ctrl: Arc<DaemonControl>,
    }

    impl Drop for ConnGuard {
        fn drop(&mut self) {
            // SAFETY: all overlapped I/O on `pipe` has completed before `ConnGuard` drops.
            unsafe {
                DisconnectNamedPipe(self.pipe);
                if !self.event.is_null() {
                    CloseHandle(self.event);
                }
                CloseHandle(self.pipe);
            }
            self.ctrl.touch();
            self.ctrl.active_conns.fetch_sub(1, Ordering::AcqRel);
        }
    }

    fn serve_connection<F>(
        pipe_handle: SendHandle,
        state: Arc<EngineState>,
        dispatch: Arc<F>,
        ctrl: Arc<DaemonControl>,
    ) where
        F: Fn(&EngineState, &str) -> String + Send + Sync + 'static,
    {
        let pipe = pipe_handle.0;
        // SAFETY: creating an unnamed manual-reset Win32 event with default attributes.
        let event = unsafe { CreateEventW(ptr::null_mut(), 1, 0, ptr::null()) };
        let _guard = ConnGuard {
            pipe,
            event,
            ctrl: Arc::clone(&ctrl),
        };
        if event.is_null() {
            return;
        }

        let mut pending = Vec::<u8>::new();
        let mut chunk = [0u8; 16_384];

        'conn: loop {
            if state.shutdown_requested.load(Ordering::Acquire) {
                break;
            }
            let mut ov_read = Overlapped {
                internal: 0,
                internal_high: 0,
                offset: 0,
                offset_high: 0,
                h_event: event,
            };
            let mut bytes_read = 0u32;
            let read_started = Instant::now();

            // SAFETY: `pipe` and `event` are valid; `chunk` and `ov_read` stay alive until
            // `GetOverlappedResult(..., 1)` completes (including after `CancelIoEx`).
            let read_ok = unsafe {
                let _ = ResetEvent(event);
                let r = ReadFile(
                    pipe,
                    chunk.as_mut_ptr(),
                    chunk.len() as u32,
                    ptr::null_mut(),
                    &mut ov_read,
                );
                if r != 0 {
                    GetOverlappedResult(pipe, &mut ov_read, &mut bytes_read, 1) != 0
                } else if GetLastError() == ERROR_IO_PENDING {
                    let mut ok = false;
                    loop {
                        let wait = WaitForSingleObject(event, 500);
                        if wait == WAIT_OBJECT_0 {
                            ok = GetOverlappedResult(pipe, &mut ov_read, &mut bytes_read, 1) != 0;
                            break;
                        }
                        if wait == WAIT_FAILED
                            || state.shutdown_requested.load(Ordering::Acquire)
                            || read_started.elapsed().as_millis() as u64 >= CONN_IDLE_READ_TIMEOUT_MS
                        {
                            CancelIoEx(pipe, &mut ov_read);
                            let mut cancelled = 0u32;
                            let _ = GetOverlappedResult(pipe, &mut ov_read, &mut cancelled, 1);
                            break;
                        }
                    }
                    ok
                } else {
                    false
                }
            };

            if !read_ok || bytes_read == 0 {
                break;
            }
            if pending.len().saturating_add(bytes_read as usize) > MAX_PENDING_BYTES {
                break;
            }
            pending.extend_from_slice(&chunk[..bytes_read as usize]);

            while let Some(nl_pos) = pending.iter().position(|&b| b == b'\n') {
                let line_bytes: Vec<u8> = pending.drain(..=nl_pos).collect();
                let line_str = String::from_utf8_lossy(&line_bytes);
                let trimmed = line_str.trim();
                if trimmed.is_empty() {
                    continue;
                }
                ctrl.touch();
                let mut resp = dispatch(&state, trimmed);
                resp.push('\n');
                let resp_bytes = resp.as_bytes();
                let mut written_total = 0usize;
                let mut write_failed = false;

                while written_total < resp_bytes.len() {
                    let mut ov_write = Overlapped {
                        internal: 0,
                        internal_high: 0,
                        offset: 0,
                        offset_high: 0,
                        h_event: event,
                    };
                    let mut written = 0u32;
                    // SAFETY: `resp_bytes[written_total..]` and `ov_write` outlive pending I/O
                    // via `GetOverlappedResult(..., 1)` before returning.
                    let w_ok = unsafe {
                        let _ = ResetEvent(event);
                        let r = WriteFile(
                            pipe,
                            resp_bytes[written_total..].as_ptr(),
                            (resp_bytes.len() - written_total) as u32,
                            ptr::null_mut(),
                            &mut ov_write,
                        );
                        if r != 0 {
                            GetOverlappedResult(pipe, &mut ov_write, &mut written, 1) != 0
                        } else if GetLastError() == ERROR_IO_PENDING {
                            if WaitForSingleObject(event, 30_000) == WAIT_OBJECT_0 {
                                GetOverlappedResult(pipe, &mut ov_write, &mut written, 1) != 0
                            } else {
                                CancelIoEx(pipe, &mut ov_write);
                                let mut cancelled = 0u32;
                                let _ = GetOverlappedResult(pipe, &mut ov_write, &mut cancelled, 1);
                                false
                            }
                        } else {
                            false
                        }
                    };
                    if !w_ok || written == 0 {
                        write_failed = true;
                        break;
                    }
                    written_total += written as usize;
                }
                if write_failed {
                    break 'conn;
                }
                if state.shutdown_requested.load(Ordering::Acquire) {
                    // Wait briefly (interruptibly, max 250ms) for client to read the shutdown ack
                    // and close its end before `DisconnectNamedPipe`, without uninterruptible FlushFileBuffers.
                    let mut drain_buf = [0u8; 64];
                    let mut ov_drain = Overlapped {
                        internal: 0,
                        internal_high: 0,
                        offset: 0,
                        offset_high: 0,
                        h_event: event,
                    };
                    // SAFETY: `pipe`, `event`, `drain_buf`, and `ov_drain` outlive overlapped I/O
                    // via `CancelIoEx` + `GetOverlappedResult(..., 1)`.
                    unsafe {
                        let _ = ResetEvent(event);
                        let r = ReadFile(
                            pipe,
                            drain_buf.as_mut_ptr(),
                            drain_buf.len() as u32,
                            ptr::null_mut(),
                            &mut ov_drain,
                        );
                        if r == 0 && GetLastError() == ERROR_IO_PENDING {
                            if WaitForSingleObject(event, 250) != WAIT_OBJECT_0 {
                                CancelIoEx(pipe, &mut ov_drain);
                            }
                            let mut dummy = 0u32;
                            let _ = GetOverlappedResult(pipe, &mut ov_drain, &mut dummy, 1);
                        }
                    }
                    break 'conn;
                }
            }
        }
    }

    state.is_daemon.store(true, Ordering::Release);
    if let Ok(mut guard) = state.active_pipe_name.lock() {
        *guard = Some(pipe_name.to_string());
    }

    let wide_name: Vec<u16> = pipe_name.encode_utf16().chain(std::iter::once(0)).collect();
    let create_instance = || -> EngineResult<Handle> {
        // SAFETY: `wide_name` is NUL-terminated UTF-16 valid for the call; null security attrs use default DACL.
        let p = unsafe {
            CreateNamedPipeW(
                wide_name.as_ptr(),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                65536,
                65536,
                0,
                ptr::null_mut(),
            )
        };
        if p == INVALID_HANDLE_VALUE || p.is_null() {
            // SAFETY: `GetLastError` reads thread-local Win32 error state.
            let err = unsafe { GetLastError() };
            return Err(EngineError::Other(format!(
                "CreateNamedPipeW failed (err={err})"
            )));
        }
        Ok(p)
    };

    // SAFETY: creating an unnamed manual-reset accept event wrapped in RAII EventGuard (zero leak on early ?).
    let accept_event_raw = unsafe { CreateEventW(ptr::null_mut(), 1, 0, ptr::null()) };
    if accept_event_raw.is_null() {
        return Err(EngineError::Other("CreateEventW failed".into()));
    }
    let accept_event_guard = EventGuard(accept_event_raw);
    let accept_event = accept_event_guard.0;

    let idle_limit = Duration::from_secs(idle_secs.max(5));
    let ctrl = Arc::new(DaemonControl {
        origin: Instant::now(),
        last_activity_ms: AtomicU64::new(0),
        active_conns: AtomicUsize::new(0),
    });

    // Pre-create initial listening pipe immediately so clients can connect right away.
    let mut next_pipe: Option<Handle> = Some(create_instance()?);

    loop {
        if state.shutdown_requested.load(Ordering::Acquire) {
            break;
        }
        if !supervised
            && ctrl.active_conns.load(Ordering::Acquire) == 0
            && ctrl.idle_elapsed() >= idle_limit
        {
            break;
        }

        // Respect max concurrent connection cap while keeping a listening instance open.
        if ctrl.active_conns.load(Ordering::Acquire) >= MAX_CONCURRENT_CONNS {
            std::thread::sleep(Duration::from_millis(10));
            continue;
        }

        let pipe = match next_pipe.take() {
            Some(p) => p,
            None => create_instance()?,
        };

        let mut ov = Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            h_event: accept_event,
        };

        // SAFETY: `pipe` and `accept_event` are valid; `ov` completes via `GetOverlappedResult(..., 1)`
        // before being dropped even on cancellation.
        let connected = unsafe {
            let _ = ResetEvent(accept_event);
            let ok = ConnectNamedPipe(pipe, &mut ov);
            if ok != 0 {
                true
            } else {
                let err = GetLastError();
                if err == ERROR_PIPE_CONNECTED {
                    true
                } else if err == ERROR_IO_PENDING {
                    let mut got = false;
                    loop {
                        let wait = WaitForSingleObject(accept_event, 500);
                        if wait == WAIT_OBJECT_0 {
                            let mut transferred = 0u32;
                            got = GetOverlappedResult(pipe, &mut ov, &mut transferred, 1) != 0;
                            break;
                        }
                        let should_exit = wait == WAIT_FAILED
                            || state.shutdown_requested.load(Ordering::Acquire)
                            || (!supervised
                                && ctrl.active_conns.load(Ordering::Acquire) == 0
                                && ctrl.idle_elapsed() >= idle_limit);
                        if should_exit {
                            CancelIoEx(pipe, &mut ov);
                            let mut transferred = 0u32;
                            let _ = GetOverlappedResult(pipe, &mut ov, &mut transferred, 1);
                            break;
                        }
                    }
                    got
                } else {
                    false
                }
            }
        };

        if !connected {
            // SAFETY: overlapped connect has completed or been cancelled above.
            unsafe { CloseHandle(pipe) };
            continue;
        }

        // Immediately pre-create the next listening pipe instance so concurrent clients never hit ENOENT.
        if next_pipe.is_none() {
            next_pipe = create_instance().ok();
        }

        ctrl.touch();
        ctrl.active_conns.fetch_add(1, Ordering::AcqRel);

        let st_clone = Arc::clone(&state);
        let disp_clone = Arc::clone(&dispatch);
        let ctrl_clone = Arc::clone(&ctrl);
        let send_pipe = SendHandle(pipe);
        if std::thread::Builder::new()
            .name("agy-pipe-conn".into())
            .spawn(move || serve_connection(send_pipe, st_clone, disp_clone, ctrl_clone))
            .is_err()
        {
            // Failed to spawn thread: close pipe cleanly and restore active_conns count.
            // SAFETY: `pipe` has no pending I/O and ownership did not move.
            unsafe {
                DisconnectNamedPipe(pipe);
                CloseHandle(pipe);
            }
            ctrl.active_conns.fetch_sub(1, Ordering::AcqRel);
        }
    }

    if let Some(p) = next_pipe.take() {
        // SAFETY: `p` is an unused listening pipe handle owned by this function.
        unsafe { CloseHandle(p) };
    }
    drop(accept_event_guard);

    // Allow in-flight worker threads (e.g. flushing `shutdown` response) up to 2s to finish cleanly.
    let drain_deadline = Instant::now() + Duration::from_secs(2);
    while ctrl.active_conns.load(Ordering::Acquire) > 0 && Instant::now() < drain_deadline {
        std::thread::sleep(Duration::from_millis(15));
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn run_daemon<F>(
    _pipe_name: &str,
    _idle_secs: u64,
    _supervised: bool,
    _state: Arc<EngineState>,
    _dispatch: Arc<F>,
) -> EngineResult<()>
where
    F: Fn(&EngineState, &str) -> String + Send + Sync + 'static,
{
    Err(EngineError::Other(
        "Win32 named pipe daemon is only supported on Windows; use `agy-engine worker`.".into(),
    ))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::fs::OpenOptions;
    use std::io::{BufRead, BufReader, Write};
    use std::sync::atomic::Ordering;
    use std::time::{Duration, Instant};

    #[test]
    fn multi_threaded_daemon_handles_concurrent_clients_and_graceful_shutdown() {
        let state = Arc::new(EngineState::new());
        let pipe_name = format!(
            r"\\.\pipe\agy-engine-mt-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let st_srv = Arc::clone(&state);
        let pipe_srv = pipe_name.clone();
        let dispatch = Arc::new(|st: &EngineState, line: &str| -> String {
            let v: serde_json::Value = serde_json::from_str(line).unwrap_or_default();
            let id = v["id"].clone();
            let op = v["op"].as_str().unwrap_or("");
            st.record_op(op);
            if op == "slow_ping" {
                std::thread::sleep(Duration::from_millis(60));
            } else if op == "shutdown" {
                st.shutdown_requested.store(true, Ordering::SeqCst);
            }
            serde_json::json!({
                "id": id,
                "ok": true,
                "result": { "op": op, "pid": std::process::id() }
            })
            .to_string()
        });

        let srv_handle = std::thread::spawn(move || {
            run_daemon(&pipe_srv, 30, false, st_srv, dispatch).unwrap();
        });

        // Wait for pipe to come up
        let deadline = Instant::now() + Duration::from_secs(3);
        let connect = move |pname: &str| -> std::fs::File {
            loop {
                match OpenOptions::new().read(true).write(true).open(pname) {
                    Ok(f) => return f,
                    Err(_) if Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(e) => panic!("failed to open test pipe {pname}: {e}"),
                }
            }
        };

        // Fire 8 concurrent clients each doing a 60ms op: sequential would take >=480ms, parallel <250ms
        let t0 = Instant::now();
        let mut client_handles = Vec::new();
        for cid in 1..=8u64 {
            let pname = pipe_name.clone();
            client_handles.push(std::thread::spawn(move || {
                let mut f = connect(&pname);
                let req = serde_json::json!({ "id": cid, "op": "slow_ping", "params": {} }).to_string();
                writeln!(f, "{req}").unwrap();
                f.flush().unwrap();
                let mut reader = BufReader::new(f);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let resp: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
                assert_eq!(resp["id"], cid);
                assert_eq!(resp["ok"], true);
                assert_eq!(resp["result"]["op"], "slow_ping");
            }));
        }
        for h in client_handles {
            h.join().unwrap();
        }
        let elapsed = t0.elapsed();
        assert!(
            elapsed < Duration::from_millis(420),
            "8x 60ms concurrent pipe calls must run in parallel (<420ms), took {elapsed:?}"
        );

        // Send graceful shutdown RPC and confirm daemon exits promptly
        let mut f = connect(&pipe_name);
        writeln!(f, r#"{{"id":99,"op":"shutdown","params":{{}}}}"#).unwrap();
        f.flush().unwrap();
        let mut reader = BufReader::new(f);
        let mut resp_line = String::new();
        reader.read_line(&mut resp_line).unwrap();
        let resp: serde_json::Value = serde_json::from_str(resp_line.trim()).unwrap();
        assert_eq!(resp["ok"], true);
        drop(reader);

        srv_handle.join().expect("daemon thread must exit cleanly after shutdown RPC");
        assert!(state.stats_json()["requestsTotal"].as_u64().unwrap() >= 9);
    }
}
