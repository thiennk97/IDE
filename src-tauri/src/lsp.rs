use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};

const MAX_LSP_HEADER_LINE_BYTES: usize = 8 * 1024;
const MAX_LSP_MSG_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspStatus {
    pub language: String,
    pub server_name: String,
    pub running: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspLocation {
    pub path: String,
    pub line: usize,
    pub col: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspCompletionItem {
    pub label: String,
    pub detail: Option<String>,
    pub kind: Option<String>,
    pub insert_text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspDiagnostic {
    pub from_line: usize,
    pub from_col: usize,
    pub to_line: usize,
    pub to_col: usize,
    pub severity: String, // "error" | "warning" | "info"
    pub message: String,
    pub source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspDiagnosticsPayload {
    pub path: String,
    pub diagnostics: Vec<LspDiagnostic>,
}

struct LspServerProcess {
    instance_id: u64,
    pid: Option<u32>,
    child: Child,
    stdin: Arc<Mutex<ChildStdin>>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    next_id: AtomicU64,
    server_name: String,
    workspace_dir: String,
}

impl LspServerProcess {
    async fn kill_and_reap(&mut self) {
        {
            let mut map = self.pending.lock().await;
            map.clear();
        }
        if let Some(pid) = self.pid.take() {
            crate::deps::kill_pid_async(pid, true).await;
        }
        let _ = self.child.kill().await;
    }

    fn kill_sync(&mut self) {
        if let Ok(mut map) = self.pending.try_lock() {
            map.clear();
        }
        if let Some(pid) = self.pid.take() {
            crate::deps::kill_pid(pid, true);
        }
        let _ = self.child.start_kill();
    }
}

#[derive(Default)]
pub struct LspState {
    servers: Arc<Mutex<HashMap<String, LspServerProcess>>>,
    next_instance_id: AtomicU64,
}

fn build_enriched_path() -> String {
    crate::deps::build_enriched_path()
}

fn percent_encode_path(normalized: &str) -> String {
    let bytes = normalized.as_bytes();
    let mut out = String::with_capacity(normalized.len() + 16);
    for (idx, &b) in bytes.iter().enumerate() {
        let is_win_drive_colon = b == b':' && idx == 1 && bytes[0].is_ascii_alphabetic();
        let unreserved_or_pchar = b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'/' | b'-'
                    | b'_'
                    | b'.'
                    | b'~'
                    | b'!'
                    | b'$'
                    | b'&'
                    | b'\''
                    | b'('
                    | b')'
                    | b'*'
                    | b'+'
                    | b','
                    | b';'
                    | b'='
                    | b'@'
            )
            || is_win_drive_colon;
        if unreserved_or_pchar {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

pub fn path_to_uri(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    let encoded = percent_encode_path(&normalized);
    if encoded.starts_with('/') {
        format!("file://{}", encoded)
    } else {
        // Windows drive path like C:/Users/... -> file:///C:/Users/...
        format!("file:///{}", encoded)
    }
}

pub fn uri_to_path(uri: &str) -> String {
    let stripped = uri
        .strip_prefix("file://localhost")
        .or_else(|| uri.strip_prefix("file://"))
        .unwrap_or(uri);
    let mut rest = percent_decode_utf8(stripped);
    // Strip leading slash before Windows drive letter: /C:/foo -> C:/foo
    let bytes = rest.as_bytes();
    if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
        rest.remove(0);
    }
    #[cfg(windows)]
    {
        rest = rest.replace('/', "\\");
    }
    rest
}

fn resolve_server_command(language: &str, workspace_dir: &str) -> Result<(String, Vec<String>, String), String> {
    match language {
        "ruby" => {
            if let Some(bin) = crate::deps::resolve_ruby_lsp(Some(workspace_dir)) {
                return Ok((bin, Vec::new(), "ruby-lsp".to_string()));
            }
            Err("ruby-lsp chưa được cài (mở Setup để tự động cài)".to_string())
        }
        "typescript" | "javascript" => {
            if let Some(bin) = crate::deps::resolve_ts_lsp(Some(workspace_dir)) {
                return Ok((
                    bin,
                    vec!["--stdio".to_string()],
                    "typescript-language-server".to_string(),
                ));
            }
            Err("typescript-language-server chưa được cài (mở Setup để tự động cài)".to_string())
        }
        _ => Err(format!("No LSP configured for language '{}'", language)),
    }
}

async fn write_lsp_frame(stdin: &Arc<Mutex<ChildStdin>>, payload: &Value) -> Result<(), String> {
    let body = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    let frame = format!("Content-Length: {}\r\n\r\n{}", body.len(), body);
    let mut guard = stdin.lock().await;
    guard
        .write_all(frame.as_bytes())
        .await
        .map_err(|e| format!("LSP write failed: {}", e))?;
    guard
        .flush()
        .await
        .map_err(|e| format!("LSP flush failed: {}", e))?;
    Ok(())
}

struct LspPendingGuard {
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    id: u64,
    active: bool,
}

impl Drop for LspPendingGuard {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        let id = self.id;
        if let Ok(mut map) = self.pending.try_lock() {
            map.remove(&id);
            return;
        }
        let pending = Arc::clone(&self.pending);
        tokio::spawn(async move {
            let mut map = pending.lock().await;
            map.remove(&id);
        });
    }
}

async fn send_lsp_request(
    stdin: &Arc<Mutex<ChildStdin>>,
    pending: &Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    id: u64,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let (tx, rx) = oneshot::channel();
    {
        let mut map = pending.lock().await;
        map.insert(id, tx);
    }
    let mut guard = LspPendingGuard {
        pending: Arc::clone(pending),
        id,
        active: true,
    };

    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });

    if let Err(e) = write_lsp_frame(stdin, &req).await {
        let mut map = pending.lock().await;
        map.remove(&id);
        guard.active = false;
        return Err(e);
    }

    let resp = match tokio::time::timeout(std::time::Duration::from_secs(15), rx).await {
        Ok(Ok(val)) => {
            guard.active = false;
            val
        }
        Ok(Err(_)) => {
            guard.active = false;
            return Err("LSP server closed".to_string());
        }
        Err(_) => {
            let mut map = pending.lock().await;
            map.remove(&id);
            guard.active = false;
            return Err(format!("LSP '{}' timed out", method));
        }
    };

    if let Some(err) = resp.get("error") {
        let msg = err
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("LSP error");
        return Err(msg.to_string());
    }

    Ok(resp.get("result").cloned().unwrap_or(Value::Null))
}

pub fn parse_diagnostics(params: &Value) -> Option<LspDiagnosticsPayload> {
    let uri = params.get("uri")?.as_str()?;
    let path = uri_to_path(uri);
    let raw_diags = params.get("diagnostics")?.as_array()?;

    let diagnostics = raw_diags
        .iter()
        .map(|d| {
            let start = &d["range"]["start"];
            let end = &d["range"]["end"];
            let severity = match d["severity"].as_u64().unwrap_or(2) {
                1 => "error",
                2 => "warning",
                _ => "info",
            }
            .to_string();

            LspDiagnostic {
                from_line: start["line"].as_u64().unwrap_or(0) as usize,
                from_col: start["character"].as_u64().unwrap_or(0) as usize,
                to_line: end["line"].as_u64().unwrap_or(0) as usize,
                to_col: end["character"].as_u64().unwrap_or(0) as usize,
                severity,
                message: d["message"].as_str().unwrap_or("").to_string(),
                source: d["source"].as_str().map(|s| s.to_string()),
            }
        })
        .collect();

    Some(LspDiagnosticsPayload { path, diagnostics })
}

#[tauri::command]
pub async fn lsp_start(
    app: AppHandle,
    state: State<'_, LspState>,
    workspace_dir: String,
    language: String,
) -> Result<LspStatus, String> {
    let mut old_to_kill: Option<LspServerProcess> = None;
    {
        let mut servers = state.servers.lock().await;
        if let Some(existing) = servers.get_mut(&language) {
            let alive = matches!(existing.child.try_wait(), Ok(None));
            if alive && existing.workspace_dir == workspace_dir {
                return Ok(LspStatus {
                    language,
                    server_name: existing.server_name.clone(),
                    running: true,
                });
            }
            old_to_kill = servers.remove(&language);
        }
    }

    if let Some(mut old) = old_to_kill {
        old.kill_and_reap().await;
    }

    let lang_for_resolve = language.clone();
    let ws_for_resolve = workspace_dir.clone();
    let ((bin, args, server_name), enriched_path) = tokio::task::spawn_blocking(move || {
        let resolved = resolve_server_command(&lang_for_resolve, &ws_for_resolve)?;
        let path = build_enriched_path();
        Ok::<_, String>((resolved, path))
    })
    .await
    .map_err(|e| format!("Failed resolving LSP: {}", e))??;

    let mut cmd = Command::new(&bin);
    crate::deps::configure_tokio_command(&mut cmd);
    cmd.args(&args)
        .current_dir(&workspace_dir)
        .env("PATH", enriched_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed starting {} ({}): {}", server_name, bin, e))?;

    let child_pid = child.id();
    if let Some(pid) = child_pid {
        crate::deps::register_managed_pid(pid);
    }

    let stdin = Arc::new(Mutex::new(
        child.stdin.take().ok_or("Failed to open LSP stdin")?,
    ));
    let stdout = child.stdout.take().ok_or("Failed to open LSP stdout")?;
    let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let instance_id = state.next_instance_id.fetch_add(1, Ordering::SeqCst) + 1;

    // Spawn Content-Length framed reader
    let reader_pending = Arc::clone(&pending);
    let reader_stdin = Arc::clone(&stdin);
    let reader_servers = Arc::clone(&state.servers);
    let reader_app = app.clone();
    let lang_for_task = language.clone();
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut header_buf = Vec::with_capacity(256);
        loop {
            let mut content_length: usize = 0;
            let mut eof = false;
            loop {
                match crate::deps::read_bounded_line(
                    &mut reader,
                    &mut header_buf,
                    MAX_LSP_HEADER_LINE_BYTES,
                )
                .await
                {
                    Ok(None) => {
                        eof = true;
                        break;
                    }
                    Ok(Some(header_line)) => {
                        let trimmed = header_line.trim();
                        if trimmed.is_empty() {
                            break;
                        }
                        if let Some(val) = trimmed.strip_prefix("Content-Length:") {
                            content_length = val.trim().parse().unwrap_or(0);
                        }
                    }
                    Err(_) => {
                        eof = true;
                        break;
                    }
                }
            }
            if eof {
                break;
            }
            if content_length == 0 {
                continue;
            }
            if content_length > MAX_LSP_MSG_BYTES {
                break;
            }

            let mut buf = vec![0u8; content_length];
            if reader.read_exact(&mut buf).await.is_err() {
                break;
            }

            let Ok(msg) = serde_json::from_slice::<Value>(&buf) else {
                continue;
            };

            let method = msg.get("method").and_then(|m| m.as_str());
            let id = msg.get("id").and_then(|v| v.as_u64());

            match (method, id) {
                (None, Some(req_id)) => {
                    let tx = {
                        let mut map = reader_pending.lock().await;
                        map.remove(&req_id)
                    };
                    if let Some(tx) = tx {
                        let _ = tx.send(msg);
                    }
                }
                (Some("textDocument/publishDiagnostics"), _) => {
                    if let Some(params) = msg.get("params") {
                        if let Some(payload) = parse_diagnostics(params) {
                            let _ = reader_app.emit("lsp-diagnostics", payload);
                        }
                    }
                }
                (Some(server_req), Some(req_id)) => {
                    let result = if server_req == "workspace/configuration" {
                        let count = msg["params"]["items"]
                            .as_array()
                            .map(|a| a.len().min(64))
                            .unwrap_or(1);
                        Value::Array(vec![json!({}); count])
                    } else {
                        Value::Null
                    };
                    let resp = json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": result,
                    });
                    // Spawn reply asynchronously so stdout reader never deadlocks waiting on stdin lock
                    let stdin_reply = Arc::clone(&reader_stdin);
                    tokio::spawn(async move {
                        let _ = write_lsp_frame(&stdin_reply, &resp).await;
                    });
                }
                _ => {}
            }
        }
        // Fail all pending callers immediately on EOF/crash
        {
            let mut map = reader_pending.lock().await;
            map.clear();
        }
        // Remove stale dead entry from LspState if it's still this instance
        let dead_proc = {
            let mut servers = reader_servers.lock().await;
            if servers
                .get(&lang_for_task)
                .map(|p| p.instance_id == instance_id)
                .unwrap_or(false)
            {
                servers.remove(&lang_for_task)
            } else {
                None
            }
        };
        if let Some(mut proc) = dead_proc {
            proc.kill_and_reap().await;
        } else if let Some(pid) = child_pid {
            crate::deps::unregister_managed_pid(pid);
        }
        let _ = reader_app.emit("lsp-stopped", json!({ "language": lang_for_task }));
    });

    let root_uri = path_to_uri(&workspace_dir);
    let init_res = send_lsp_request(
        &stdin,
        &pending,
        1,
        "initialize",
        json!({
            "processId": std::process::id(),
            "rootUri": root_uri,
            "workspaceFolders": [{ "uri": root_uri, "name": Path::new(&workspace_dir).file_name().and_then(|n| n.to_str()).unwrap_or("workspace") }],
            "capabilities": {
                "textDocument": {
                    "synchronization": { "didSave": true },
                    "completion": {
                        "completionItem": { "snippetSupport": false }
                    },
                    "hover": { "contentFormat": ["markdown", "plaintext"] },
                    "definition": { "linkSupport": true },
                    "publishDiagnostics": {}
                }
            }
        }),
    )
    .await;

    if let Err(err) = init_res {
        if let Some(pid) = child_pid {
            crate::deps::kill_pid_async(pid, true).await;
        }
        let _ = child.kill().await;
        return Err(err);
    }

    let initialized = json!({
        "jsonrpc": "2.0",
        "method": "initialized",
        "params": {}
    });
    if let Err(err) = write_lsp_frame(&stdin, &initialized).await {
        if let Some(pid) = child_pid {
            crate::deps::kill_pid_async(pid, true).await;
        }
        let _ = child.kill().await;
        return Err(err);
    }

    let proc = LspServerProcess {
        instance_id,
        pid: child_pid,
        child,
        stdin,
        pending,
        next_id: AtomicU64::new(2),
        server_name: server_name.clone(),
        workspace_dir,
    };

    let displaced = {
        let mut servers = state.servers.lock().await;
        servers.insert(language.clone(), proc)
    };
    if let Some(mut old) = displaced {
        old.kill_and_reap().await;
    }

    Ok(LspStatus {
        language,
        server_name,
        running: true,
    })
}

#[tauri::command]
pub async fn lsp_did_open(
    state: State<'_, LspState>,
    language: String,
    path: String,
    language_id: String,
    text: String,
    version: i64,
) -> Result<(), String> {
    let stdin = {
        let servers = state.servers.lock().await;
        let Some(proc) = servers.get(&language) else {
            return Ok(());
        };
        Arc::clone(&proc.stdin)
    };

    let notif = json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didOpen",
        "params": {
            "textDocument": {
                "uri": path_to_uri(&path),
                "languageId": language_id,
                "version": version,
                "text": text
            }
        }
    });
    write_lsp_frame(&stdin, &notif).await
}

#[tauri::command]
pub async fn lsp_did_change(
    state: State<'_, LspState>,
    language: String,
    path: String,
    text: String,
    version: i64,
) -> Result<(), String> {
    let stdin = {
        let servers = state.servers.lock().await;
        let Some(proc) = servers.get(&language) else {
            return Ok(());
        };
        Arc::clone(&proc.stdin)
    };

    let notif = json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didChange",
        "params": {
            "textDocument": {
                "uri": path_to_uri(&path),
                "version": version
            },
            "contentChanges": [{ "text": text }]
        }
    });
    write_lsp_frame(&stdin, &notif).await
}

#[tauri::command]
pub async fn lsp_did_save(
    state: State<'_, LspState>,
    language: String,
    path: String,
) -> Result<(), String> {
    let stdin = {
        let servers = state.servers.lock().await;
        let Some(proc) = servers.get(&language) else {
            return Ok(());
        };
        Arc::clone(&proc.stdin)
    };

    let notif = json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didSave",
        "params": {
            "textDocument": { "uri": path_to_uri(&path) }
        }
    });
    write_lsp_frame(&stdin, &notif).await
}

#[tauri::command]
pub async fn lsp_hover(
    state: State<'_, LspState>,
    language: String,
    path: String,
    line: usize,
    character: usize,
) -> Result<Option<String>, String> {
    let (stdin, pending, id) = {
        let servers = state.servers.lock().await;
        let Some(proc) = servers.get(&language) else {
            return Ok(None);
        };
        (
            Arc::clone(&proc.stdin),
            Arc::clone(&proc.pending),
            proc.next_id.fetch_add(1, Ordering::SeqCst),
        )
    };

    let res = send_lsp_request(
        &stdin,
        &pending,
        id,
        "textDocument/hover",
        json!({
            "textDocument": { "uri": path_to_uri(&path) },
            "position": { "line": line, "character": character }
        }),
    )
    .await?;

    if res.is_null() {
        return Ok(None);
    }

    let extract_hover_item = |item: &Value| -> Option<String> {
        if let Some(s) = item.as_str() {
            let t = s.trim();
            return if t.is_empty() { None } else { Some(t.to_string()) };
        }
        let val = item.get("value").and_then(|x| x.as_str())?.trim();
        if val.is_empty() {
            return None;
        }
        if let Some(lang) = item.get("language").and_then(|x| x.as_str()) {
            if !val.starts_with("```") {
                return Some(format!("```{}\n{}\n```", lang.trim(), val));
            }
        }
        Some(val.to_string())
    };

    let contents = &res["contents"];
    let text = if let Some(arr) = contents.as_array() {
        arr.iter()
            .filter_map(&extract_hover_item)
            .collect::<Vec<_>>()
            .join("\n\n---\n\n")
    } else {
        extract_hover_item(contents).unwrap_or_default()
    };

    let trimmed = text.trim().to_string();
    Ok(if trimmed.is_empty() { None } else { Some(trimmed) })
}

pub fn parse_lsp_location(loc: &Value) -> Option<LspLocation> {
    // Supports both Location ({uri, range}) and LocationLink ({targetUri, targetSelectionRange})
    let uri = loc
        .get("uri")
        .or_else(|| loc.get("targetUri"))
        .and_then(|u| u.as_str())?;
    let range = loc
        .get("range")
        .or_else(|| loc.get("targetSelectionRange"))
        .or_else(|| loc.get("targetRange"))?;

    let target_line = (range["start"]["line"].as_u64().unwrap_or(0) as usize).saturating_add(1);
    let target_col = (range["start"]["character"].as_u64().unwrap_or(0) as usize).saturating_add(1);

    Some(LspLocation {
        path: uri_to_path(uri),
        line: target_line,
        col: target_col,
    })
}

#[tauri::command]
pub async fn lsp_definition(
    state: State<'_, LspState>,
    language: String,
    path: String,
    line: usize,
    character: usize,
) -> Result<Vec<LspLocation>, String> {
    let (stdin, pending, id) = {
        let servers = state.servers.lock().await;
        let Some(proc) = servers.get(&language) else {
            return Ok(Vec::new());
        };
        (
            Arc::clone(&proc.stdin),
            Arc::clone(&proc.pending),
            proc.next_id.fetch_add(1, Ordering::SeqCst),
        )
    };

    let res = send_lsp_request(
        &stdin,
        &pending,
        id,
        "textDocument/definition",
        json!({
            "textDocument": { "uri": path_to_uri(&path) },
            "position": { "line": line, "character": character }
        }),
    )
    .await?;

    let mut locations: Vec<LspLocation> = Vec::new();
    if let Some(arr) = res.as_array() {
        for item in arr {
            if let Some(parsed) = parse_lsp_location(item) {
                if !locations
                    .iter()
                    .any(|x| x.path == parsed.path && x.line == parsed.line && x.col == parsed.col)
                {
                    locations.push(parsed);
                }
            }
        }
    } else if res.is_object() {
        if let Some(parsed) = parse_lsp_location(&res) {
            locations.push(parsed);
        }
    }

    // Prefer actual source implementations over ambient `.d.ts` declarations when both exist
    locations.sort_by_key(|loc| {
        let lower = loc.path.to_ascii_lowercase();
        let is_dts = lower.ends_with(".d.ts") || lower.ends_with(".d.mts") || lower.ends_with(".d.cts");
        let is_node_modules = lower.contains("/node_modules/") || lower.contains("\\node_modules\\");
        (is_node_modules, is_dts)
    });

    Ok(locations)
}

pub fn completion_kind_name(kind: u64) -> &'static str {
    match kind {
        2 | 3 => "function",
        4 => "method",
        5 | 10 => "property",
        6 => "variable",
        7 | 8 | 9 => "class",
        14 => "keyword",
        21 => "constant",
        _ => "text",
    }
}

#[tauri::command]
pub async fn lsp_completion(
    state: State<'_, LspState>,
    language: String,
    path: String,
    line: usize,
    character: usize,
) -> Result<Vec<LspCompletionItem>, String> {
    let (stdin, pending, id) = {
        let servers = state.servers.lock().await;
        let Some(proc) = servers.get(&language) else {
            return Ok(Vec::new());
        };
        (
            Arc::clone(&proc.stdin),
            Arc::clone(&proc.pending),
            proc.next_id.fetch_add(1, Ordering::SeqCst),
        )
    };

    let res = send_lsp_request(
        &stdin,
        &pending,
        id,
        "textDocument/completion",
        json!({
            "textDocument": { "uri": path_to_uri(&path) },
            "position": { "line": line, "character": character }
        }),
    )
    .await?;

    let items = if let Some(arr) = res.as_array() {
        arr
    } else if let Some(arr) = res.get("items").and_then(|i| i.as_array()) {
        arr
    } else {
        return Ok(Vec::new());
    };

    let parsed = items
        .iter()
        .take(60)
        .filter_map(|item| {
            let label = item.get("label")?.as_str()?.to_string();
            let detail = item
                .get("detail")
                .and_then(|d| d.as_str())
                .map(|s| s.to_string());
            let kind = item
                .get("kind")
                .and_then(|k| k.as_u64())
                .map(|k| completion_kind_name(k).to_string());
            let insert_text = item
                .get("insertText")
                .and_then(|t| t.as_str())
                .map(|s| s.to_string());
            Some(LspCompletionItem {
                label,
                detail,
                kind,
                insert_text,
            })
        })
        .collect();

    Ok(parsed)
}

impl LspState {
    pub fn kill_all_sync(&self) {
        if let Ok(mut servers) = self.servers.try_lock() {
            for (_, mut proc) in servers.drain() {
                proc.kill_sync();
            }
        }
    }
}

#[tauri::command]
pub async fn lsp_stop_all(state: State<'_, LspState>) -> Result<(), String> {
    let drained: Vec<LspServerProcess> = {
        let mut servers = state.servers.lock().await;
        servers.drain().map(|(_, p)| p).collect()
    };
    for mut proc in drained {
        proc.kill_and_reap().await;
    }
    Ok(())
}
