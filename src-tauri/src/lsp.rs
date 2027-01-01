use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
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
    #[serde(default = "default_sync_kind")]
    pub sync_kind: u8,
}

fn default_sync_kind() -> u8 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LspRangePos {
    pub line: u32,
    pub character: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LspRange {
    pub start: LspRangePos,
    pub end: LspRangePos,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LspContentChange {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub range: Option<LspRange>,
    pub text: String,
}

pub fn parse_text_document_sync_kind(init_result: &Value) -> u8 {
    let sync = init_result
        .get("result")
        .and_then(|r| r.get("capabilities"))
        .or_else(|| init_result.get("capabilities"))
        .and_then(|c| c.get("textDocumentSync"));

    match sync {
        Some(Value::Number(n)) => match n.as_u64() {
            Some(0) => 0,
            Some(1) => 1,
            Some(2) => 2,
            _ => 1,
        },
        Some(Value::Object(map)) => match map.get("change").and_then(|v| v.as_u64()) {
            Some(0) => 0,
            Some(1) => 1,
            Some(2) => 2,
            _ => 1,
        },
        _ => 1,
    }
}

pub fn build_did_change_content_changes(
    sync_kind: u8,
    text: Option<String>,
    changes: Option<Vec<LspContentChange>>,
) -> Option<Value> {
    if sync_kind == 0 {
        return None;
    }
    if sync_kind == 2 {
        if let Some(items) = changes.filter(|v| !v.is_empty()) {
            let arr: Vec<Value> = items
                .into_iter()
                .map(|c| {
                    if let Some(range) = c.range {
                        json!({
                            "range": {
                                "start": { "line": range.start.line, "character": range.start.character },
                                "end": { "line": range.end.line, "character": range.end.character }
                            },
                            "text": c.text
                        })
                    } else {
                        json!({ "text": c.text })
                    }
                })
                .collect();
            return Some(Value::Array(arr));
        }
    }
    text.map(|full| json!([{ "text": full }]))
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
    #[serde(default)]
    pub server_key: String,
    pub path: String,
    pub diagnostics: Vec<LspDiagnostic>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CustomLspConfig {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub extensions: Vec<String>,
    #[serde(default)]
    pub exclude_extensions: Vec<String>,
    #[serde(default)]
    pub filenames: Vec<String>,
    #[serde(default)]
    pub language_id: Option<String>,
    #[serde(default)]
    pub initialization_options: Option<Value>,
    #[serde(default)]
    pub settings: Option<Value>,
    #[serde(default = "default_true_lsp")]
    pub enabled: bool,
    #[serde(default)]
    pub source_path: String,
}

fn default_true_lsp() -> bool {
    true
}

struct ResolvedLspSpec {
    bin: String,
    args: Vec<String>,
    env: BTreeMap<String, String>,
    server_name: String,
    initialization_options: Option<Value>,
    settings: Option<Value>,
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
    sync_kind: u8,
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

fn normalize_lsp_ext(raw: &str) -> Option<String> {
    let t = raw.trim().to_ascii_lowercase();
    if t.is_empty() {
        return None;
    }
    if t == "*" {
        return Some("*".to_string());
    }
    if t.starts_with('.') {
        Some(t)
    } else {
        Some(format!(".{}", t))
    }
}

fn parse_single_custom_lsp(
    raw_id: &str,
    obj: &serde_json::Map<String, Value>,
    source_path: &str,
) -> Option<CustomLspConfig> {
    let id_src = obj
        .get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(raw_id);
    let id = id_src
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    if id.is_empty() {
        return None;
    }

    let command = obj
        .get("command")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())?;

    let name = obj
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| id.clone());

    let args = obj
        .get("args")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let mut env = BTreeMap::new();
    if let Some(env_obj) = obj.get("env").and_then(|v| v.as_object()) {
        for (k, v) in env_obj {
            if let Some(s) = v.as_str() {
                env.insert(k.clone(), s.to_string());
            }
        }
    }

    let has_extensions_key = obj.get("extensions").is_some();
    let has_filenames_key = obj.get("filenames").is_some();
    let mut extensions = obj
        .get("extensions")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().and_then(normalize_lsp_ext))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let filenames = obj
        .get("filenames")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.trim().to_ascii_lowercase()))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    if !has_extensions_key && !has_filenames_key && extensions.is_empty() && filenames.is_empty() {
        extensions.push("*".to_string());
    }

    let exclude_extensions = obj
        .get("excludeExtensions")
        .or_else(|| obj.get("exclude_extensions"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().and_then(normalize_lsp_ext))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let language_id = obj
        .get("languageId")
        .or_else(|| obj.get("language_id"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let initialization_options = obj
        .get("initializationOptions")
        .or_else(|| obj.get("initialization_options"))
        .cloned();
    let settings = obj.get("settings").cloned();
    let enabled = obj.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);

    Some(CustomLspConfig {
        id,
        name,
        command,
        args,
        env,
        extensions,
        exclude_extensions,
        filenames,
        language_id,
        initialization_options,
        settings,
        enabled,
        source_path: source_path.to_string(),
    })
}

pub fn parse_custom_lsp_json(raw: &str, fallback_id: &str, source_path: &str) -> Vec<CustomLspConfig> {
    let clean = crate::packages::strip_jsonc(raw);
    let Ok(val) = serde_json::from_str::<Value>(&clean) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    match val {
        Value::Array(arr) => {
            for (idx, item) in arr.iter().enumerate() {
                if let Some(obj) = item.as_object() {
                    let fb = format!("{}-{}", fallback_id, idx + 1);
                    if let Some(cfg) = parse_single_custom_lsp(&fb, obj, source_path) {
                        out.push(cfg);
                    }
                }
            }
        }
        Value::Object(map) => {
            let map_container = map
                .get("lspServers")
                .or_else(|| map.get("servers"))
                .and_then(|v| v.as_object());
            if let Some(servers_map) = map_container {
                for (raw_id, item) in servers_map {
                    if let Some(obj) = item.as_object() {
                        if let Some(cfg) = parse_single_custom_lsp(raw_id, obj, source_path) {
                            out.push(cfg);
                        }
                    }
                }
            } else if let Some(cfg) = parse_single_custom_lsp(fallback_id, &map, source_path) {
                out.push(cfg);
            }
        }
        _ => {}
    }
    out
}

pub fn load_custom_lsp_configs_from_dirs(
    lsp_dirs: &[PathBuf],
    plugin_lsp_files: &[PathBuf],
) -> Vec<CustomLspConfig> {
    let mut out = Vec::new();
    let mut seen_ids = HashSet::new();

    let mut ingest_file = |path: &Path| {
        let Ok(meta) = fs::metadata(path) else {
            return;
        };
        if !meta.is_file() || meta.len() > 2 * 1024 * 1024 {
            return;
        }
        let Ok(raw) = fs::read_to_string(path) else {
            return;
        };
        let fallback_id = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("custom-lsp");
        let src = path.to_string_lossy().to_string();
        for cfg in parse_custom_lsp_json(&raw, fallback_id, &src) {
            if seen_ids.insert(cfg.id.clone()) {
                out.push(cfg);
            }
        }
    };

    for dir in lsp_dirs {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        let mut files: Vec<PathBuf> = entries
            .filter_map(|e| e.ok().map(|x| x.path()))
            .filter(|p| {
                p.is_file()
                    && p.extension()
                        .and_then(|e| e.to_str())
                        .map(|e| e.eq_ignore_ascii_case("json"))
                        .unwrap_or(false)
            })
            .collect();
        files.sort();
        for f in files {
            ingest_file(&f);
        }
    }

    for f in plugin_lsp_files {
        ingest_file(f);
    }

    out
}

pub fn collect_enabled_plugin_lsp_files(
    plugins_dir: &Path,
    overrides: &BTreeMap<String, bool>,
    out: &mut Vec<PathBuf>,
) {
    let Ok(entries) = fs::read_dir(plugins_dir) else {
        return;
    };
    let mut dirs: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|x| x.path()))
        .filter(|p| p.is_dir())
        .collect();
    dirs.sort();
    for pdir in dirs {
        let Some(plugin_id) = pdir.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !overrides.get(plugin_id).copied().unwrap_or(true) {
            continue;
        }
        let candidate = pdir.join("lsp.json");
        if candidate.is_file() {
            out.push(candidate);
        }
    }
}

pub fn collect_custom_lsp_configs(workspace_dir: Option<&str>) -> Vec<CustomLspConfig> {
    let overrides = crate::mcp_config::read_plugin_overrides();
    let mut lsp_dirs = Vec::new();
    let mut plugin_files = Vec::new();

    if let Some(ws) = workspace_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let ws_path = Path::new(ws);
        lsp_dirs.push(ws_path.join(".matchbox").join("lsp"));
        collect_enabled_plugin_lsp_files(
            &ws_path.join(".agents").join("plugins"),
            &overrides,
            &mut plugin_files,
        );
        collect_enabled_plugin_lsp_files(
            &ws_path.join(".agent").join("plugins"),
            &overrides,
            &mut plugin_files,
        );
    }

    let home = crate::deps::home_dir();
    if !home.is_empty() {
        let pkg_root = PathBuf::from(&home).join(".matchbox-ide").join("packages");
        lsp_dirs.push(pkg_root.join("lsp"));
        collect_enabled_plugin_lsp_files(&pkg_root.join("plugins"), &overrides, &mut plugin_files);
    }

    load_custom_lsp_configs_from_dirs(&lsp_dirs, &plugin_files)
}

fn is_exec_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn find_local_bin(dir: &Path, name: &str) -> Option<String> {
    #[cfg(windows)]
    {
        let has_ext = Path::new(name).extension().is_some();
        if has_ext {
            let exact = dir.join(name);
            if is_exec_file(&exact) {
                return Some(exact.to_string_lossy().to_string());
            }
        }
        for ext in [".exe", ".cmd", ".bat", ".com"] {
            let p = dir.join(format!("{}{}", name, ext));
            if is_exec_file(&p) {
                return Some(p.to_string_lossy().to_string());
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        let p = dir.join(name);
        if is_exec_file(&p) {
            Some(p.to_string_lossy().to_string())
        } else {
            None
        }
    }
}

pub fn resolve_custom_lsp_binary(command: &str, workspace_dir: &str) -> Option<String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }

    let expanded = if let Some(rest) = trimmed.strip_prefix("~/") {
        let home = crate::deps::home_dir();
        if !home.is_empty() {
            PathBuf::from(home).join(rest).to_string_lossy().to_string()
        } else {
            trimmed.to_string()
        }
    } else {
        trimmed.to_string()
    };

    if expanded.contains('/') || expanded.contains('\\') {
        let p = Path::new(&expanded);
        let candidate = if p.is_absolute() {
            p.to_path_buf()
        } else {
            Path::new(workspace_dir).join(p)
        };
        if is_exec_file(&candidate) {
            return Some(candidate.to_string_lossy().to_string());
        }
        return None;
    }

    if !workspace_dir.trim().is_empty() {
        let ws = Path::new(workspace_dir);
        for rel in [
            Path::new("node_modules").join(".bin"),
            Path::new("frontend").join("node_modules").join(".bin"),
        ] {
            if let Some(found) = find_local_bin(&ws.join(rel), &expanded) {
                return Some(found);
            }
        }
        let vendor_ruby = ws.join("vendor").join("bundle").join("ruby");
        if let Ok(entries) = fs::read_dir(&vendor_ruby) {
            let mut dirs: Vec<PathBuf> = entries
                .filter_map(|e| e.ok().map(|x| x.path()))
                .filter(|p| p.is_dir())
                .collect();
            dirs.sort();
            dirs.reverse();
            for d in dirs {
                if let Some(found) = find_local_bin(&d.join("bin"), &expanded) {
                    return Some(found);
                }
            }
        }
    }

    crate::deps::find_executable(&expanded)
}

#[tauri::command]
pub async fn lsp_list_configs(workspace_dir: Option<String>) -> Result<Vec<CustomLspConfig>, String> {
    tokio::task::spawn_blocking(move || collect_custom_lsp_configs(workspace_dir.as_deref()))
        .await
        .map_err(|e| format!("lsp_list_configs failed: {}", e))
}

fn resolve_server_spec_from_configs(
    language: &str,
    workspace_dir: &str,
    custom_configs: Vec<CustomLspConfig>,
) -> Result<ResolvedLspSpec, String> {
    if let Some(cfg) = custom_configs.into_iter().find(|c| c.id == language) {
        if !cfg.enabled {
            return Err(format!("LSP '{}' đang bị tắt trong cấu hình JSON", cfg.name));
        }
        let bin = resolve_custom_lsp_binary(&cfg.command, workspace_dir).ok_or_else(|| {
            format!(
                "Không tìm thấy lệnh '{}' cho {} (hãy cài binary vào PATH)",
                cfg.command, cfg.name
            )
        })?;
        return Ok(ResolvedLspSpec {
            bin,
            args: cfg.args,
            env: cfg.env,
            server_name: cfg.name,
            initialization_options: cfg.initialization_options,
            settings: cfg.settings,
        });
    }

    match language {
        "ruby" => {
            if let Some(bin) = crate::deps::resolve_ruby_lsp(Some(workspace_dir)) {
                return Ok(ResolvedLspSpec {
                    bin,
                    args: Vec::new(),
                    env: BTreeMap::new(),
                    server_name: "ruby-lsp".to_string(),
                    initialization_options: None,
                    settings: None,
                });
            }
            Err("ruby-lsp chưa được cài (mở Setup để tự động cài)".to_string())
        }
        "typescript" | "javascript" => {
            if let Some(bin) = crate::deps::resolve_ts_lsp(Some(workspace_dir)) {
                return Ok(ResolvedLspSpec {
                    bin,
                    args: vec!["--stdio".to_string()],
                    env: BTreeMap::new(),
                    server_name: "typescript-language-server".to_string(),
                    initialization_options: None,
                    settings: None,
                });
            }
            Err("typescript-language-server chưa được cài (mở Setup để tự động cài)".to_string())
        }
        _ => Err(format!("No LSP configured for language '{}'", language)),
    }
}

fn resolve_server_spec(language: &str, workspace_dir: &str) -> Result<ResolvedLspSpec, String> {
    resolve_server_spec_from_configs(
        language,
        workspace_dir,
        collect_custom_lsp_configs(Some(workspace_dir)),
    )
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

    Some(LspDiagnosticsPayload {
        server_key: String::new(),
        path,
        diagnostics,
    })
}

pub type LspDiagSink = Arc<dyn Fn(LspDiagnosticsPayload) + Send + Sync>;
pub type LspStoppedSink = Arc<dyn Fn(&str) + Send + Sync>;

pub async fn lsp_start_with_configs(
    state: &LspState,
    workspace_dir: String,
    language: String,
    custom_configs_override: Option<Vec<CustomLspConfig>>,
    diag_sink: Option<LspDiagSink>,
    stopped_sink: Option<LspStoppedSink>,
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
                    sync_kind: existing.sync_kind,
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
    let (spec, enriched_path) = tokio::task::spawn_blocking(move || {
        let resolved = match custom_configs_override {
            Some(cfgs) => resolve_server_spec_from_configs(&lang_for_resolve, &ws_for_resolve, cfgs)?,
            None => resolve_server_spec(&lang_for_resolve, &ws_for_resolve)?,
        };
        let path = build_enriched_path();
        Ok::<_, String>((resolved, path))
    })
    .await
    .map_err(|e| format!("Failed resolving LSP: {}", e))??;

    let server_name = spec.server_name.clone();
    let mut cmd = Command::new(&spec.bin);
    crate::deps::configure_tokio_command(&mut cmd);
    cmd.args(&spec.args)
        .current_dir(&workspace_dir)
        .env("PATH", enriched_path)
        .envs(&spec.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed starting {} ({}): {}", server_name, spec.bin, e))?;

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
    let lang_for_task = language.clone();
    let server_name_for_task = server_name.clone();
    let settings_for_task = spec.settings.clone();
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
                        if let Some(mut payload) = parse_diagnostics(params) {
                            payload.server_key = lang_for_task.clone();
                            for d in &mut payload.diagnostics {
                                if d.source.is_none() {
                                    d.source = Some(server_name_for_task.clone());
                                }
                            }
                            if let Some(ref sink) = diag_sink {
                                sink(payload);
                            }
                        }
                    }
                }
                (Some(server_req), Some(req_id)) => {
                    let result = if server_req == "workspace/configuration" {
                        let count = msg["params"]["items"]
                            .as_array()
                            .map(|a| a.len().min(64))
                            .unwrap_or(1);
                        let item_val = settings_for_task.clone().unwrap_or_else(|| json!({}));
                        Value::Array(vec![item_val; count])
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
        if let Some(ref sink) = stopped_sink {
            sink(&lang_for_task);
        }
    });

    let root_uri = path_to_uri(&workspace_dir);
    let mut init_params = json!({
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
    });
    if let Some(opts) = spec.initialization_options {
        init_params["initializationOptions"] = opts;
    }
    let init_res = send_lsp_request(&stdin, &pending, 1, "initialize", init_params).await;

    let init_val = match init_res {
        Ok(val) => val,
        Err(err) => {
            if let Some(pid) = child_pid {
                crate::deps::kill_pid_async(pid, true).await;
            }
            let _ = child.kill().await;
            return Err(err);
        }
    };
    let sync_kind = parse_text_document_sync_kind(&init_val);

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
        sync_kind,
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
        sync_kind,
    })
}

#[tauri::command]
pub async fn lsp_start(
    app: AppHandle,
    state: State<'_, LspState>,
    workspace_dir: String,
    language: String,
) -> Result<LspStatus, String> {
    let app_diag = app.clone();
    let app_stop = app.clone();
    lsp_start_with_configs(
        &state,
        workspace_dir,
        language,
        None,
        Some(Arc::new(move |payload| {
            let _ = app_diag.emit("lsp-diagnostics", payload);
        })),
        Some(Arc::new(move |lang| {
            let _ = app_stop.emit("lsp-stopped", json!({ "language": lang }));
        })),
    )
    .await
}

pub async fn lsp_did_open_with_state(
    state: &LspState,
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
pub async fn lsp_did_open(
    state: State<'_, LspState>,
    language: String,
    path: String,
    language_id: String,
    text: String,
    version: i64,
) -> Result<(), String> {
    lsp_did_open_with_state(&state, language, path, language_id, text, version).await
}

pub async fn lsp_did_change_with_state(
    state: &LspState,
    language: String,
    path: String,
    text: Option<String>,
    version: i64,
    changes: Option<Vec<LspContentChange>>,
) -> Result<(), String> {
    let (stdin, sync_kind) = {
        let servers = state.servers.lock().await;
        let Some(proc) = servers.get(&language) else {
            return Ok(());
        };
        (Arc::clone(&proc.stdin), proc.sync_kind)
    };

    let Some(content_changes) = build_did_change_content_changes(sync_kind, text, changes) else {
        return Ok(());
    };

    let notif = json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didChange",
        "params": {
            "textDocument": {
                "uri": path_to_uri(&path),
                "version": version
            },
            "contentChanges": content_changes
        }
    });
    write_lsp_frame(&stdin, &notif).await
}

#[tauri::command]
pub async fn lsp_did_change(
    state: State<'_, LspState>,
    language: String,
    path: String,
    text: Option<String>,
    version: i64,
    changes: Option<Vec<LspContentChange>>,
) -> Result<(), String> {
    lsp_did_change_with_state(&state, language, path, text, version, changes).await
}

pub async fn lsp_did_save_with_state(
    state: &LspState,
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
pub async fn lsp_did_save(
    state: State<'_, LspState>,
    language: String,
    path: String,
) -> Result<(), String> {
    lsp_did_save_with_state(&state, language, path).await
}

pub async fn lsp_hover_with_state(
    state: &LspState,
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

#[tauri::command]
pub async fn lsp_hover(
    state: State<'_, LspState>,
    language: String,
    path: String,
    line: usize,
    character: usize,
) -> Result<Option<String>, String> {
    lsp_hover_with_state(&state, language, path, line, character).await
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

pub async fn lsp_definition_with_state(
    state: &LspState,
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

#[tauri::command]
pub async fn lsp_definition(
    state: State<'_, LspState>,
    language: String,
    path: String,
    line: usize,
    character: usize,
) -> Result<Vec<LspLocation>, String> {
    lsp_definition_with_state(&state, language, path, line, character).await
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

pub async fn lsp_completion_with_state(
    state: &LspState,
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

#[tauri::command]
pub async fn lsp_completion(
    state: State<'_, LspState>,
    language: String,
    path: String,
    line: usize,
    character: usize,
) -> Result<Vec<LspCompletionItem>, String> {
    lsp_completion_with_state(&state, language, path, line, character).await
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

pub async fn lsp_stop_all_with_state(state: &LspState) -> Result<(), String> {
    let drained: Vec<LspServerProcess> = {
        let mut servers = state.servers.lock().await;
        servers.drain().map(|(_, p)| p).collect()
    };
    for mut proc in drained {
        proc.kill_and_reap().await;
    }
    Ok(())
}

#[tauri::command]
pub async fn lsp_stop_all(state: State<'_, LspState>) -> Result<(), String> {
    lsp_stop_all_with_state(&state).await
}
