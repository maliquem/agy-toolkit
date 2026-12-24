//! Zero-dependency Win32 Named Pipe daemon server (`\\.\pipe\agy-engine-v1-<username>`)
//! with overlapped idle self-exit.

use crate::protocol::{EngineError, EngineResult, EngineState};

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
    format!(r"\\.\pipe\agy-engine-v1-{clean}")
}

#[cfg(windows)]
pub fn run_daemon<F>(pipe_name: &str, idle_secs: u64, state: &EngineState, dispatch: F) -> EngineResult<()>
where
    F: Fn(&EngineState, &str) -> String,
{
    use std::ffi::c_void;
    use std::ptr;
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

    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        h_event: Handle,
    }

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
        fn FlushFileBuffers(h_file: Handle) -> i32;
        fn CloseHandle(h_object: Handle) -> i32;
        fn GetLastError() -> u32;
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
            // SAFETY: `GetLastError` reads thread-local Win32 error state with no pointer dereferences.
            let err = unsafe { GetLastError() };
            return Err(EngineError::Other(format!(
                "CreateNamedPipeW failed (err={err})"
            )));
        }
        Ok(p)
    };

    let idle_limit = Duration::from_secs(idle_secs.max(5));
    let mut last_activity = Instant::now();
    let mut next_pipe: Option<Handle> = None;

    loop {
        let elapsed = last_activity.elapsed();
        if elapsed >= idle_limit {
            if let Some(p) = next_pipe.take() {
                // SAFETY: `p` is an owned, non-null pipe handle created by `create_instance`.
                unsafe { CloseHandle(p) };
            }
            break;
        }
        let remaining_ms = (idle_limit - elapsed).as_millis().min(u32::MAX as u128) as u32;

        let pipe = match next_pipe.take() {
            Some(p) => p,
            None => create_instance()?,
        };

        // SAFETY: creating an unnamed manual-reset event with null attributes/name is safe.
        let event = unsafe { CreateEventW(ptr::null_mut(), 1, 0, ptr::null()) };
        if event.is_null() {
            // SAFETY: `pipe` is a valid owned handle not yet passed to any other owner.
            unsafe { CloseHandle(pipe) };
            return Err(EngineError::Other("CreateEventW failed".into()));
        }

        let mut ov = Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            h_event: event,
        };

        // SAFETY: `pipe` and `event` are valid handles; `ov` outlives any pending I/O because
        // `CancelIoEx` + `GetOverlappedResult(..., 1)` completes before `ov` is dropped.
        let connected = unsafe {
            let ok = ConnectNamedPipe(pipe, &mut ov);
            if ok != 0 {
                true
            } else {
                let err = GetLastError();
                if err == ERROR_PIPE_CONNECTED {
                    true
                } else if err == ERROR_IO_PENDING {
                    let wait = WaitForSingleObject(event, remaining_ms);
                    if wait == WAIT_OBJECT_0 {
                        let mut transferred = 0u32;
                        GetOverlappedResult(pipe, &mut ov, &mut transferred, 1) != 0
                    } else {
                        CancelIoEx(pipe, &mut ov);
                        let mut transferred = 0u32;
                        let _ = GetOverlappedResult(pipe, &mut ov, &mut transferred, 1);
                        false
                    }
                } else {
                    false
                }
            }
        };

        if !connected {
            // SAFETY: `ov` I/O has completed or was cancelled synchronously above; closing handles is safe.
            unsafe {
                CloseHandle(event);
                CloseHandle(pipe);
            }
            if last_activity.elapsed() >= idle_limit {
                break;
            }
            continue;
        }

        // Pre-create next listening pipe instance before serving so concurrent clients never hit ENOENT.
        if next_pipe.is_none() {
            next_pipe = create_instance().ok();
        }

        last_activity = Instant::now();
        let mut pending = Vec::<u8>::new();
        let mut chunk = [0u8; 8192];

        'conn: loop {
            let mut ov_read = Overlapped {
                internal: 0,
                internal_high: 0,
                offset: 0,
                offset_high: 0,
                h_event: event,
            };
            let mut bytes_read = 0u32;
            // SAFETY: `pipe` and `event` are valid; `chunk` and `ov_read` remain alive until
            // `GetOverlappedResult(..., 1)` completes (even on timeout/cancellation). Passing
            // `null_mut()` for `lpNumberOfBytesRead` obeys the Win32 overlapped ReadFile contract.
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
                    let wait = WaitForSingleObject(event, 30_000);
                    if wait == WAIT_OBJECT_0 {
                        GetOverlappedResult(pipe, &mut ov_read, &mut bytes_read, 1) != 0
                    } else {
                        CancelIoEx(pipe, &mut ov_read);
                        let mut cancelled = 0u32;
                        let _ = GetOverlappedResult(pipe, &mut ov_read, &mut cancelled, 1);
                        false
                    }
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
                last_activity = Instant::now();
                let mut resp = dispatch(state, trimmed);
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
                    // SAFETY: `resp_bytes[written_total..]` and `ov_write` outlive any pending
                    // write via `GetOverlappedResult(..., 1)`; `null_mut()` obeys overlapped WriteFile.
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
                // SAFETY: `pipe` is a valid connected pipe handle and no I/O is pending on it.
                unsafe { FlushFileBuffers(pipe) };
            }
        }

        // SAFETY: all overlapped I/O on `pipe` has completed; disconnecting and closing handles is safe.
        unsafe {
            DisconnectNamedPipe(pipe);
            CloseHandle(event);
            CloseHandle(pipe);
        }
    }
    if let Some(p) = next_pipe.take() {
        // SAFETY: `p` is an unused listening pipe handle owned by this function.
        unsafe { CloseHandle(p) };
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn run_daemon<F>(_pipe_name: &str, _idle_secs: u64, _state: &EngineState, _dispatch: F) -> EngineResult<()>
where
    F: Fn(&EngineState, &str) -> String,
{
    Err(EngineError::Other("Win32 named pipe daemon is only supported on Windows; use `agy-engine worker`.".into()))
}
