use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

struct TerminalSession {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
}

#[derive(Default)]
pub struct TerminalState {
    sessions: Mutex<HashMap<String, Arc<TerminalSession>>>,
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
        if let Ok(mut map) = self.sessions.lock() {
            for (_, sess) in map.drain() {
                if let Ok(mut child) = sess.child.lock() {
                    let _ = child.kill();
                }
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
        (
            "powershell.exe".to_string(),
            vec!["-NoLogo".to_string()],
        )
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

#[tauri::command]
pub fn term_spawn(
    app: AppHandle,
    state: State<'_, TerminalState>,
    cwd: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<String, String> {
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

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("Failed to spawn shell '{}': {}", shell_bin, e))?;
    drop(pair.slave);

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("Failed to open PTY reader: {}", e))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("Failed to open PTY writer: {}", e))?;

    let id = format!(
        "term-{}",
        state.counter.fetch_add(1, Ordering::SeqCst) + 1
    );

    let session = Arc::new(TerminalSession {
        master: Mutex::new(pair.master),
        writer: Mutex::new(writer),
        child: Mutex::new(child),
    });

    {
        let mut map = state
            .sessions
            .lock()
            .map_err(|_| "Terminal state lock poisoned".to_string())?;
        map.insert(id.clone(), session);
    }

    let id_for_thread = id.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let text = String::from_utf8_lossy(&buf[..n]).to_string();
                    let _ = app.emit(
                        "term-output",
                        TermOutputPayload {
                            id: id_for_thread.clone(),
                            data: text,
                        },
                    );
                }
                Err(_) => break,
            }
        }
        let _ = app.emit(
            "term-exit",
            TermExitPayload {
                id: id_for_thread,
            },
        );
    });

    Ok(id)
}

#[tauri::command]
pub fn term_write(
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
        let mut writer = sess
            .writer
            .lock()
            .map_err(|_| "Terminal writer lock poisoned".to_string())?;
        writer
            .write_all(data.as_bytes())
            .map_err(|e| format!("Terminal write failed: {}", e))?;
        let _ = writer.flush();
    }
    Ok(())
}

#[tauri::command]
pub fn term_resize(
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
        let master = sess
            .master
            .lock()
            .map_err(|_| "Terminal master lock poisoned".to_string())?;
        let _ = master.resize(PtySize {
            rows: rows.max(2),
            cols: cols.max(10),
            pixel_width: 0,
            pixel_height: 0,
        });
    }
    Ok(())
}

#[tauri::command]
pub fn term_kill(state: State<'_, TerminalState>, id: String) -> Result<(), String> {
    let sess = {
        let mut map = state
            .sessions
            .lock()
            .map_err(|_| "Terminal state lock poisoned".to_string())?;
        map.remove(&id)
    };
    if let Some(sess) = sess {
        if let Ok(mut child) = sess.child.lock() {
            let _ = child.kill();
        }
    }
    Ok(())
}
