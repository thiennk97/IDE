use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::mpsc;

const TERM_BATCH_MAX_BYTES: usize = 64 * 1024;
const TERM_BATCH_WINDOW_MS: u64 = 12;

struct TerminalSession {
    pid: Option<u32>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer_tx: Mutex<Option<std::sync::mpsc::Sender<Vec<u8>>>>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
}

#[derive(Default)]
pub struct TerminalState {
    sessions: Arc<Mutex<HashMap<String, Arc<TerminalSession>>>>,
    counter: AtomicU64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TermOutputPayload {
    id: String,
    data: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TermExitPayload {
    id: String,
}

impl TerminalState {
    pub fn kill_all_sync(&self) {
        let drained: Vec<Arc<TerminalSession>> = self
            .sessions
            .lock()
            .map(|mut map| map.drain().map(|(_, s)| s).collect())
            .unwrap_or_default();
        for sess in drained {
            if let Ok(mut tx) = sess.writer_tx.lock() {
                tx.take();
            }
            if let Some(pid) = sess.pid {
                crate::deps::kill_pid(pid, true);
            }
            if let Ok(mut child) = sess.child.lock() {
                let _ = child.kill();
                let _ = child.try_wait();
            }
        }
    }
}

fn default_shell() -> (String, Vec<String>) {
    #[cfg(windows)]
    {
        if let Some(pwsh) = crate::deps::find_executable("pwsh") {
            return (pwsh, vec!["-NoLogo".to_string()]);
        }
        ("powershell.exe".to_string(), vec!["-NoLogo".to_string()])
    }
    #[cfg(not(windows))]
    {
        let shell = std::env::var("SHELL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "/bin/zsh".to_string());
        (shell, vec!["-l".to_string()])
    }
}

/// Decodes as much valid UTF-8 as possible from `carry`, keeping any incomplete trailing
/// multi-byte sequence (1..3 bytes) for the next read chunk.
pub fn decode_utf8_streaming(carry: &mut Vec<u8>) -> String {
    let mut out = String::new();
    let mut offset = 0usize;
    while offset < carry.len() {
        match std::str::from_utf8(&carry[offset..]) {
            Ok(valid) => {
                out.push_str(valid);
                offset = carry.len();
                break;
            }
            Err(e) => {
                let valid_len = e.valid_up_to();
                if valid_len > 0 {
                    if let Ok(valid) = std::str::from_utf8(&carry[offset..offset + valid_len]) {
                        out.push_str(valid);
                    }
                    offset += valid_len;
                }
                if let Some(err_len) = e.error_len() {
                    out.push('\u{FFFD}');
                    offset += err_len;
                } else {
                    // Incomplete multi-byte sequence at the end of buffer: keep for next read
                    break;
                }
            }
        }
    }
    if offset > 0 {
        carry.drain(..offset);
    }
    out
}

#[tauri::command]
pub async fn term_spawn(
    app: AppHandle,
    state: State<'_, TerminalState>,
    cwd: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<String, String> {
    let sessions = Arc::clone(&state.sessions);
    let id = format!(
        "term-{}",
        state.counter.fetch_add(1, Ordering::SeqCst) + 1
    );
    let id_for_spawn = id.clone();

    let (reader, session_pid) = tokio::task::spawn_blocking(move || -> Result<(Box<dyn Read + Send>, Option<u32>), String> {
        let pty_system = native_pty_system();
        let size = PtySize {
            rows: rows.unwrap_or(24).max(4),
            cols: cols.unwrap_or(100).max(20),
            pixel_width: 0,
            pixel_height: 0,
        };

        let pair = pty_system
            .openpty(size)
            .map_err(|e| format!("Failed to open PTY: {}", e))?;

        let (shell_bin, shell_args) = default_shell();
        let mut cmd = CommandBuilder::new(&shell_bin);
        for arg in &shell_args {
            cmd.arg(arg);
        }

        let target_cwd = cwd
            .filter(|s| !s.trim().is_empty() && std::path::Path::new(s).is_dir())
            .unwrap_or_else(crate::fs_ops::default_workspace_dir);
        if std::path::Path::new(&target_cwd).is_dir() {
            cmd.cwd(&target_cwd);
        }
        cmd.env("PATH", crate::deps::build_enriched_path());
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("CLICOLOR", "1");
        cmd.env("TERM_PROGRAM", "MatchBoxIDE");
        #[cfg(not(windows))]
        {
            if std::env::var("LANG")
                .map(|v| v.trim().is_empty())
                .unwrap_or(true)
            {
                cmd.env("LANG", "en_US.UTF-8");
            }
            if std::env::var("LC_CTYPE")
                .map(|v| v.trim().is_empty())
                .unwrap_or(true)
            {
                cmd.env("LC_CTYPE", "en_US.UTF-8");
            }
            if std::env::var("EDITOR")
                .map(|v| v.trim().is_empty())
                .unwrap_or(true)
                && std::env::var("VISUAL")
                    .map(|v| v.trim().is_empty())
                    .unwrap_or(true)
                && crate::deps::find_executable("vim").is_some()
            {
                cmd.env("EDITOR", "vim");
            }
        }

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn shell '{}': {}", shell_bin, e))?;
        drop(pair.slave);

        let pid = child.process_id();

        let reader = match pair.master.try_clone_reader() {
            Ok(r) => r,
            Err(e) => {
                let _ = child.kill();
                let _ = child.try_wait();
                return Err(format!("Failed to open PTY reader: {}", e));
            }
        };
        let writer = match pair.master.take_writer() {
            Ok(w) => w,
            Err(e) => {
                let _ = child.kill();
                let _ = child.try_wait();
                return Err(format!("Failed to open PTY writer: {}", e));
            }
        };

        if let Some(p) = pid {
            crate::deps::register_managed_pid(p);
        }

        // Dedicated FIFO writer thread guarantees strict keystroke / escape-sequence ordering
        let (writer_tx, writer_rx) = std::sync::mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || {
            let mut writer = writer;
            while let Ok(bytes) = writer_rx.recv() {
                if writer.write_all(&bytes).is_err() {
                    break;
                }
                let _ = writer.flush();
            }
        });

        let session = Arc::new(TerminalSession {
            pid,
            master: Mutex::new(pair.master),
            writer_tx: Mutex::new(Some(writer_tx)),
            child: Mutex::new(child),
        });

        {
            let mut map = sessions
                .lock()
                .map_err(|_| "Terminal state lock poisoned".to_string())?;
            map.insert(id_for_spawn, session);
        }

        Ok((reader, pid))
    })
    .await
    .map_err(|e| format!("Terminal spawn task failed: {}", e))??;

    // Bounded channel provides automatic backpressure under high-output commands (e.g. `yes` / huge logs)
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(64);
    std::thread::spawn(move || {
        let mut reader = reader;
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if tx.blocking_send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    let sessions_cleanup = Arc::clone(&state.sessions);
    let id_for_task = id.clone();
    tokio::spawn(async move {
        let mut carry: Vec<u8> = Vec::with_capacity(8192);
        let batch_window = Duration::from_millis(TERM_BATCH_WINDOW_MS);

        while let Some(first) = rx.recv().await {
            carry.extend_from_slice(&first);
            let deadline = tokio::time::Instant::now() + batch_window;
            while carry.len() < TERM_BATCH_MAX_BYTES {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                if remaining.is_zero() {
                    break;
                }
                match tokio::time::timeout(remaining, rx.recv()).await {
                    Ok(Some(more)) => carry.extend_from_slice(&more),
                    _ => break,
                }
            }
            let text = decode_utf8_streaming(&mut carry);
            if !text.is_empty() {
                let _ = app.emit(
                    "term-output",
                    TermOutputPayload {
                        id: id_for_task.clone(),
                        data: text,
                    },
                );
            }
        }

        // Flush any remaining trailing incomplete bytes as replacement chars
        if !carry.is_empty() {
            let tail = String::from_utf8_lossy(&carry).into_owned();
            let _ = app.emit(
                "term-output",
                TermOutputPayload {
                    id: id_for_task.clone(),
                    data: tail,
                },
            );
        }

        // Remove exited session and reap child process on blocking pool
        let removed = sessions_cleanup
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&id_for_task));
        if let Some(sess) = removed {
            if let Ok(mut tx) = sess.writer_tx.lock() {
                tx.take();
            }
            let _ = tokio::task::spawn_blocking(move || {
                if let Ok(mut child) = sess.child.lock() {
                    let _ = child.try_wait();
                }
            })
            .await;
        }
        if let Some(pid) = session_pid {
            crate::deps::unregister_managed_pid(pid);
        }

        let _ = app.emit("term-exit", TermExitPayload { id: id_for_task });
    });

    Ok(id)
}

#[tauri::command]
pub async fn term_write(
    state: State<'_, TerminalState>,
    id: String,
    data: String,
) -> Result<(), String> {
    let sess = {
        let map = state
            .sessions
            .lock()
            .map_err(|_| "Terminal state lock poisoned".to_string())?;
        map.get(&id).cloned()
    };
    if let Some(sess) = sess {
        let tx = {
            let guard = sess
                .writer_tx
                .lock()
                .map_err(|_| "Terminal writer lock poisoned".to_string())?;
            guard.clone()
        };
        if let Some(tx) = tx {
            let _ = tx.send(data.into_bytes());
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn term_resize(
    state: State<'_, TerminalState>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let sess = {
        let map = state
            .sessions
            .lock()
            .map_err(|_| "Terminal state lock poisoned".to_string())?;
        map.get(&id).cloned()
    };
    if let Some(sess) = sess {
        let _ = tokio::task::spawn_blocking(move || {
            if let Ok(master) = sess.master.lock() {
                let _ = master.resize(PtySize {
                    rows: rows.max(2),
                    cols: cols.max(10),
                    pixel_width: 0,
                    pixel_height: 0,
                });
            }
        })
        .await;
    }
    Ok(())
}

#[tauri::command]
pub async fn term_kill(state: State<'_, TerminalState>, id: String) -> Result<(), String> {
    let sess = {
        let mut map = state
            .sessions
            .lock()
            .map_err(|_| "Terminal state lock poisoned".to_string())?;
        map.remove(&id)
    };
    if let Some(sess) = sess {
        if let Ok(mut tx) = sess.writer_tx.lock() {
            tx.take();
        }
        if let Some(pid) = sess.pid {
            crate::deps::kill_pid_async(pid, true).await;
        }
        let _ = tokio::task::spawn_blocking(move || {
            if let Ok(mut child) = sess.child.lock() {
                let _ = child.kill();
                let _ = child.wait();
            }
        })
        .await;
    }
    Ok(())
}
