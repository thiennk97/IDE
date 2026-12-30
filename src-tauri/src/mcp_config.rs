use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::Duration;
use tokio::process::Command;
use tokio::sync::Mutex;

const MAX_CONFIG_FILE_BYTES: u64 = 64 * 1024 * 1024;
static CONFIG_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static CONFIG_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

fn config_lock() -> &'static Mutex<()> {
    CONFIG_WRITE_LOCK.get_or_init(|| Mutex::new(()))
}

fn atomic_write_string(path: &Path, content: &str) -> Result<(), String> {
    ensure_parent_dir(path)?;
    let seq = CONFIG_TMP_SEQ.fetch_add(1, Ordering::SeqCst);
    let tmp_name = format!(
        ".{}.matchbox-{}-{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("config"),
        std::process::id(),
        seq
    );
    let tmp_path = path.with_file_name(tmp_name);
    fs::write(&tmp_path, content)
        .map_err(|e| format!("Không thể ghi tạm '{}': {}", tmp_path.display(), e))?;
    if let Err(rename_err) = fs::rename(&tmp_path, path) {
        // Fallback on Windows if target is locked briefly: try direct write then remove tmp
        let fallback = fs::write(path, content);
        let _ = fs::remove_file(&tmp_path);
        fallback.map_err(|e| {
            format!(
                "Không thể ghi '{}' ({}; {})",
                path.display(),
                rename_err,
                e
            )
        })?;
    }
    Ok(())
}

const CODEX_BLOCK_START: &str = "# >>> MatchBoxIDE MCP >>>";
const CODEX_BLOCK_END: &str = "# <<< MatchBoxIDE MCP <<<";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTargets {
    pub antigravity: bool,
    pub claude: bool,
    pub codex: bool,
}

impl Default for McpTargets {
    fn default() -> Self {
        Self {
            antigravity: true,
            claude: true,
            codex: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedMcpServer {
    pub id: String,
    pub transport: String, // "stdio" | "http"
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub targets: McpTargets,
    #[serde(default)]
    pub description: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct UnifiedStoreFile {
    #[serde(default)]
    servers: Vec<UnifiedMcpServer>,
    #[serde(default)]
    managed_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSyncResult {
    pub servers: Vec<UnifiedMcpServer>,
    pub synced_providers: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub scope: String, // "global" | "workspace" | "packages"
    pub path: String,
    pub enabled: bool,
    pub has_mcp: bool,
    pub has_hooks: bool,
    pub has_rules: bool,
    pub skills_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentSkillInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub scope: String, // "workspace" | "packages" | "plugin" | "global"
    pub path: String,
    pub source_label: String,
}

fn home_path() -> PathBuf {
    PathBuf::from(crate::deps::home_dir())
}

fn unified_store_path() -> PathBuf {
    home_path().join(".matchbox-ide").join("mcp_servers.json")
}

fn antigravity_mcp_path() -> PathBuf {
    home_path()
        .join(".gemini")
        .join("config")
        .join("mcp_config.json")
}

fn antigravity_config_path() -> PathBuf {
    home_path()
        .join(".gemini")
        .join("config")
        .join("config.json")
}

fn antigravity_plugins_dir() -> PathBuf {
    home_path().join(".gemini").join("config").join("plugins")
}

fn claude_config_path() -> PathBuf {
    home_path().join(".claude.json")
}

fn codex_config_path() -> PathBuf {
    home_path().join(".codex").join("config.toml")
}

fn packages_mcp_dir() -> PathBuf {
    home_path().join(".matchbox-ide").join("packages").join("mcp")
}

fn packages_plugins_dir() -> PathBuf {
    home_path()
        .join(".matchbox-ide")
        .join("packages")
        .join("plugins")
}

pub fn read_mcp_from_packages_dir(dir: &Path) -> Vec<UnifiedMcpServer> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.to_ascii_lowercase().ends_with(".json") {
            continue;
        }
        let obj = read_json_object(&path);
        if let Some(servers_map) = obj.get("mcpServers").and_then(|v| v.as_object()) {
            for (raw_id, val) in servers_map {
                let id = sanitize_server_id(raw_id);
                if id.is_empty() {
                    continue;
                }
                if let Some(mut srv) = parse_mcp_entry(&id, val, "antigravity") {
                    srv.targets = McpTargets::default();
                    out.push(srv);
                }
            }
        } else {
            let fallback_stem = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("mcp-server");
            let raw_id = obj
                .get("id")
                .or_else(|| obj.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or(fallback_stem);
            let id = sanitize_server_id(raw_id);
            if !id.is_empty() {
                if let Some(mut srv) = parse_mcp_entry(&id, &Value::Object(obj.clone()), "antigravity") {
                    if obj.get("targets").is_none() {
                        srv.targets = McpTargets::default();
                    }
                    out.push(srv);
                }
            }
        }
    }
    out
}

fn ensure_parent_dir(path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Không thể tạo thư mục '{}': {}", parent.display(), e))?;
    }
    Ok(())
}

fn read_json_object(path: &Path) -> Map<String, Value> {
    if let Ok(meta) = fs::metadata(path) {
        if meta.len() > MAX_CONFIG_FILE_BYTES {
            return Map::new();
        }
    }
    let Ok(raw) = fs::read_to_string(path) else {
        return Map::new();
    };
    match serde_json::from_str::<Value>(&raw) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

fn write_json_pretty(path: &Path, val: &Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(val)
        .map_err(|e| format!("Serialize JSON lỗi: {}", e))?;
    atomic_write_string(path, &format!("{}\n", text))
}

pub fn sanitize_server_id(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.' {
            out.push(ch);
        } else if ch.is_whitespace() {
            out.push('-');
        }
    }
    out.trim_matches('-').to_string()
}

fn parse_mcp_entry(id: &str, val: &Value, provider: &str) -> Option<UnifiedMcpServer> {
    let obj = val.as_object()?;
    let url = obj
        .get("url")
        .or_else(|| obj.get("serverUrl"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let command = obj
        .get("command")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let transport = if url.is_some() && command.is_none() {
        "http".to_string()
    } else if obj
        .get("type")
        .and_then(|v| v.as_str())
        .map(|s| s.eq_ignore_ascii_case("http") || s.eq_ignore_ascii_case("streamable-http"))
        .unwrap_or(false)
    {
        "http".to_string()
    } else if command.is_some() {
        "stdio".to_string()
    } else {
        return None;
    };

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
            } else if !v.is_null() {
                env.insert(k.clone(), v.to_string());
            }
        }
    }

    let mut headers = BTreeMap::new();
    if let Some(h_obj) = obj.get("headers").and_then(|v| v.as_object()) {
        for (k, v) in h_obj {
            if let Some(s) = v.as_str() {
                headers.insert(k.clone(), s.to_string());
            }
        }
    }

    let targets = McpTargets {
        antigravity: provider == "antigravity",
        claude: provider == "claude",
        codex: provider == "codex",
    };

    Some(UnifiedMcpServer {
        id: id.to_string(),
        transport,
        command,
        args,
        env,
        url,
        headers,
        enabled: true,
        targets,
        description: None,
    })
}

pub fn read_mcp_from_json_file(path: &Path, provider: &str) -> Vec<UnifiedMcpServer> {
    let root = read_json_object(path);
    let Some(servers_obj) = root.get("mcpServers").and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    let mut list = Vec::new();
    for (id, val) in servers_obj {
        if let Some(entry) = parse_mcp_entry(id, val, provider) {
            list.push(entry);
        }
    }
    list
}

fn unquote_toml_str(raw: &str) -> String {
    let s = raw.trim();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        let inner = &s[1..s.len() - 1];
        inner
            .replace("\\\"", "\"")
            .replace("\\\\", "\\")
            .replace("\\n", "\n")
            .replace("\\t", "\t")
    } else if s.len() >= 2 && s.starts_with('\'') && s.ends_with('\'') {
        s[1..s.len() - 1].to_string()
    } else {
        s.to_string()
    }
}

fn parse_toml_string_array(raw: &str) -> Vec<String> {
    let s = raw.trim();
    if !(s.starts_with('[') && s.ends_with(']')) {
        return Vec::new();
    }
    let inner = &s[1..s.len() - 1];
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quote: Option<char> = None;
    let mut escaped = false;
    for ch in inner.chars() {
        if escaped {
            cur.push(ch);
            escaped = false;
            continue;
        }
        if let Some(q) = in_quote {
            if q == '"' && ch == '\\' {
                cur.push(ch);
                escaped = true;
            } else if ch == q {
                cur.push(ch);
                in_quote = None;
            } else {
                cur.push(ch);
            }
        } else if ch == '"' || ch == '\'' {
            cur.push(ch);
            in_quote = Some(ch);
        } else if ch == ',' {
            let trimmed = cur.trim();
            if !trimmed.is_empty() {
                out.push(unquote_toml_str(trimmed));
            }
            cur.clear();
        } else {
            cur.push(ch);
        }
    }
    let trimmed = cur.trim();
    if !trimmed.is_empty() {
        out.push(unquote_toml_str(trimmed));
    }
    out
}

fn parse_codex_header(line: &str) -> Option<(String, Option<String>)> {
    let trimmed = line.trim();
    if !(trimmed.starts_with('[') && trimmed.ends_with(']')) || trimmed.starts_with("[[") {
        return None;
    }
    let body = trimmed[1..trimmed.len() - 1].trim();
    let rest = body.strip_prefix("mcp_servers.")?;

    // Handle optional quoted name like "my-server" or "my-server".env
    let (name, sub) = if let Some(after_open) = rest.strip_prefix('"') {
        let end_quote = after_open.find('"')?;
        let name = after_open[..end_quote].to_string();
        let tail = after_open[end_quote + 1..].trim();
        let sub = tail
            .strip_prefix('.')
            .map(|s| s.trim().trim_matches('"').to_string());
        (name, sub)
    } else if let Some((n, s)) = rest.split_once('.') {
        (n.trim().to_string(), Some(s.trim().trim_matches('"').to_string()))
    } else {
        (rest.trim().to_string(), None)
    };

    if name.is_empty() {
        None
    } else {
        Some((name, sub))
    }
}

pub fn read_mcp_from_codex_toml(path: &Path) -> Vec<UnifiedMcpServer> {
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut map: BTreeMap<String, UnifiedMcpServer> = BTreeMap::new();
    let mut current: Option<(String, Option<String>)> = None;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if trimmed.starts_with('[') {
            current = parse_codex_header(trimmed);
            if let Some((ref id, _)) = current {
                map.entry(id.clone()).or_insert_with(|| UnifiedMcpServer {
                    id: id.clone(),
                    transport: "stdio".to_string(),
                    command: None,
                    args: Vec::new(),
                    env: BTreeMap::new(),
                    url: None,
                    headers: BTreeMap::new(),
                    enabled: true,
                    targets: McpTargets {
                        antigravity: false,
                        claude: false,
                        codex: true,
                    },
                    description: None,
                });
            }
            continue;
        }
        let Some((ref id, ref sub)) = current else {
            continue;
        };
        let Some((k_raw, v_raw)) = trimmed.split_once('=') else {
            continue;
        };
        let key = k_raw.trim().trim_matches('"').trim_matches('\'');
        let val = v_raw.trim();
        let Some(entry) = map.get_mut(id) else {
            continue;
        };

        match sub.as_deref() {
            None => match key {
                "command" => {
                    let c = unquote_toml_str(val);
                    if !c.is_empty() {
                        entry.command = Some(c);
                        entry.transport = "stdio".to_string();
                    }
                }
                "args" => {
                    entry.args = parse_toml_string_array(val);
                }
                "url" => {
                    let u = unquote_toml_str(val);
                    if !u.is_empty() {
                        entry.url = Some(u);
                        entry.transport = "http".to_string();
                    }
                }
                _ => {}
            },
            Some("env") => {
                entry.env.insert(key.to_string(), unquote_toml_str(val));
            }
            Some("http_headers") | Some("headers") => {
                entry.headers.insert(key.to_string(), unquote_toml_str(val));
            }
            _ => {}
        }
    }

    map.into_values()
        .filter(|s| s.command.is_some() || s.url.is_some())
        .collect()
}

fn load_unified_store() -> UnifiedStoreFile {
    let path = unified_store_path();
    let Ok(raw) = fs::read_to_string(&path) else {
        return UnifiedStoreFile::default();
    };
    serde_json::from_str::<UnifiedStoreFile>(&raw).unwrap_or_default()
}

fn escape_toml_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

fn toml_key(key: &str) -> String {
    if !key.is_empty()
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        key.to_string()
    } else {
        escape_toml_str(key)
    }
}

fn server_to_json_value(s: &UnifiedMcpServer, include_type: bool) -> Value {
    let mut obj = Map::new();
    if s.transport == "http" {
        if include_type {
            obj.insert("type".to_string(), json!("http"));
        }
        if let Some(ref url) = s.url {
            obj.insert("url".to_string(), json!(url));
        }
        if !s.headers.is_empty() {
            let mut h = Map::new();
            for (k, v) in &s.headers {
                if !k.trim().is_empty() {
                    h.insert(k.trim().to_string(), json!(v));
                }
            }
            if !h.is_empty() {
                obj.insert("headers".to_string(), Value::Object(h));
            }
        }
    } else {
        if include_type {
            obj.insert("type".to_string(), json!("stdio"));
        }
        if let Some(ref cmd) = s.command {
            obj.insert("command".to_string(), json!(cmd));
        }
        if !s.args.is_empty() {
            obj.insert("args".to_string(), json!(s.args));
        }
        if !s.env.is_empty() {
            let mut e = Map::new();
            for (k, v) in &s.env {
                if !k.trim().is_empty() {
                    e.insert(k.trim().to_string(), json!(v));
                }
            }
            if !e.is_empty() {
                obj.insert("env".to_string(), Value::Object(e));
            }
        }
    }
    Value::Object(obj)
}

pub fn sync_json_mcp_file(
    path: &Path,
    servers: &[UnifiedMcpServer],
    managed_ids: &HashSet<String>,
    include_type: bool,
    predicate: impl Fn(&UnifiedMcpServer) -> bool,
) -> Result<(), String> {
    let mut root = read_json_object(path);
    let mut mcp_map = root
        .get("mcpServers")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    // Remove previously or currently managed IDs so toggles/deletions propagate cleanly
    for id in managed_ids {
        mcp_map.remove(id);
    }
    for s in servers {
        mcp_map.remove(&s.id);
    }

    // Re-insert enabled servers targeting this provider
    for s in servers {
        if s.enabled && predicate(s) {
            mcp_map.insert(s.id.clone(), server_to_json_value(s, include_type));
        }
    }

    root.insert("mcpServers".to_string(), Value::Object(mcp_map));
    write_json_pretty(path, &Value::Object(root))
}

pub fn strip_codex_managed_block(raw: &str) -> String {
    let mut out_lines: Vec<&str> = Vec::new();
    let mut inside = false;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed == CODEX_BLOCK_START {
            inside = true;
            continue;
        }
        if trimmed == CODEX_BLOCK_END {
            inside = false;
            continue;
        }
        if !inside {
            out_lines.push(line);
        }
    }
    let mut joined = out_lines.join("\n");
    while joined.ends_with('\n') {
        joined.pop();
    }
    joined
}

fn collect_codex_existing_server_ids(raw_without_block: &str) -> HashSet<String> {
    let mut ids = HashSet::new();
    for line in raw_without_block.lines() {
        if let Some((id, _)) = parse_codex_header(line) {
            ids.insert(id);
        }
    }
    ids
}

pub fn sync_codex_toml_file(
    path: &Path,
    servers: &[UnifiedMcpServer],
    warnings: &mut Vec<String>,
) -> Result<(), String> {
    let existing = fs::read_to_string(path).unwrap_or_default();
    let base = strip_codex_managed_block(&existing);
    let external_ids = collect_codex_existing_server_ids(&base);

    let mut block_lines: Vec<String> = Vec::new();
    for s in servers {
        if !(s.enabled && s.targets.codex) {
            continue;
        }
        if external_ids.contains(&s.id) {
            warnings.push(format!(
                "Codex config.toml đã có sẵn [mcp_servers.{}] ngoài vùng quản lý, bỏ qua để tránh trùng.",
                s.id
            ));
            continue;
        }
        let table_key = toml_key(&s.id);
        block_lines.push(format!("[mcp_servers.{}]", table_key));
        if s.transport == "http" {
            if let Some(ref url) = s.url {
                block_lines.push(format!("url = {}", escape_toml_str(url)));
            }
            if !s.headers.is_empty() {
                block_lines.push(format!("[mcp_servers.{}.http_headers]", table_key));
                for (k, v) in &s.headers {
                    if !k.trim().is_empty() {
                        block_lines.push(format!(
                            "{} = {}",
                            toml_key(k.trim()),
                            escape_toml_str(v)
                        ));
                    }
                }
            }
        } else {
            if let Some(ref cmd) = s.command {
                block_lines.push(format!("command = {}", escape_toml_str(cmd)));
            }
            if !s.args.is_empty() {
                let args_str = s
                    .args
                    .iter()
                    .map(|a| escape_toml_str(a))
                    .collect::<Vec<_>>()
                    .join(", ");
                block_lines.push(format!("args = [{}]", args_str));
            }
            if !s.env.is_empty() {
                block_lines.push(format!("[mcp_servers.{}.env]", table_key));
                for (k, v) in &s.env {
                    if !k.trim().is_empty() {
                        block_lines.push(format!(
                            "{} = {}",
                            toml_key(k.trim()),
                            escape_toml_str(v)
                        ));
                    }
                }
            }
        }
        block_lines.push(String::new());
    }

    let mut final_content = base;
    if !block_lines.is_empty() {
        if !final_content.is_empty() {
            final_content.push_str("\n\n");
        }
        final_content.push_str(CODEX_BLOCK_START);
        final_content.push('\n');
        final_content.push_str(block_lines.join("\n").trim_end());
        final_content.push('\n');
        final_content.push_str(CODEX_BLOCK_END);
    }
    if !final_content.is_empty() {
        final_content.push('\n');
    }

    atomic_write_string(path, &final_content)
}

#[tauri::command]
pub async fn mcp_list_servers() -> Result<Vec<UnifiedMcpServer>, String> {
    let _guard = config_lock().lock().await;
    tokio::task::spawn_blocking(move || {
        let store = load_unified_store();
        let mut by_id: BTreeMap<String, UnifiedMcpServer> = BTreeMap::new();
        let mut order: Vec<String> = Vec::new();

        for s in store.servers {
            if !by_id.contains_key(&s.id) {
                order.push(s.id.clone());
                by_id.insert(s.id.clone(), s);
            }
        }

        // Merge servers discovered from native CLI configs & drop-in packages/mcp/*.json
        let discovered: Vec<(&str, Vec<UnifiedMcpServer>)> = vec![
            (
                "packages",
                read_mcp_from_packages_dir(&packages_mcp_dir()),
            ),
            (
                "antigravity",
                read_mcp_from_json_file(&antigravity_mcp_path(), "antigravity"),
            ),
            (
                "claude",
                read_mcp_from_json_file(&claude_config_path(), "claude"),
            ),
            ("codex", read_mcp_from_codex_toml(&codex_config_path())),
        ];

        for (provider, entries) in discovered {
            for entry in entries {
                if let Some(existing) = by_id.get_mut(&entry.id) {
                    // Only auto-check target if it wasn't already explicitly disabled in unified store
                    if !store.managed_ids.contains(&entry.id) {
                        match provider {
                            "antigravity" => existing.targets.antigravity = true,
                            "claude" => existing.targets.claude = true,
                            "codex" => existing.targets.codex = true,
                            _ => {}
                        }
                    }
                } else {
                    order.push(entry.id.clone());
                    by_id.insert(entry.id.clone(), entry);
                }
            }
        }

        Ok(order
            .into_iter()
            .filter_map(|id| by_id.remove(&id))
            .collect())
    })
    .await
    .map_err(|e| format!("mcp_list_servers failed: {}", e))?
}

#[tauri::command]
pub async fn mcp_save_and_sync(servers: Vec<UnifiedMcpServer>) -> Result<McpSyncResult, String> {
    let _guard = config_lock().lock().await;
    tokio::task::spawn_blocking(move || {
        let prev_store = load_unified_store();
        let mut prev_managed: HashSet<String> = prev_store.managed_ids.into_iter().collect();

        let mut cleaned: Vec<UnifiedMcpServer> = Vec::new();
        let mut seen_ids: HashSet<String> = HashSet::new();

        for mut s in servers {
            let id = sanitize_server_id(&s.id);
            if id.is_empty() || seen_ids.contains(&id) {
                continue;
            }
            seen_ids.insert(id.clone());
            s.id = id;
            s.transport = if s.transport.eq_ignore_ascii_case("http") {
                "http".to_string()
            } else {
                "stdio".to_string()
            };
            if s.transport == "http" {
                s.url = s
                    .url
                    .as_deref()
                    .map(|u| u.trim().to_string())
                    .filter(|u| !u.is_empty());
                if s.url.is_none() {
                    continue;
                }
                s.command = None;
                s.args.clear();
            } else {
                s.command = s
                    .command
                    .as_deref()
                    .map(|c| c.trim().to_string())
                    .filter(|c| !c.is_empty());
                if s.command.is_none() {
                    continue;
                }
                s.url = None;
            }
            prev_managed.insert(s.id.clone());
            cleaned.push(s);
        }

        let next_managed: Vec<String> = cleaned.iter().map(|s| s.id.clone()).collect();
        let store_payload = UnifiedStoreFile {
            servers: cleaned.clone(),
            managed_ids: next_managed,
        };

        let store_val = serde_json::to_value(&store_payload)
            .map_err(|e| format!("Serialize store lỗi: {}", e))?;
        write_json_pretty(&unified_store_path(), &store_val)?;

        let mut synced_providers: Vec<String> = Vec::new();
        let mut warnings: Vec<String> = Vec::new();

        // 1. Sync Antigravity (~/.gemini/config/mcp_config.json)
        match sync_json_mcp_file(
            &antigravity_mcp_path(),
            &cleaned,
            &prev_managed,
            false,
            |s| s.targets.antigravity,
        ) {
            Ok(()) => synced_providers.push("Antigravity".to_string()),
            Err(e) => warnings.push(format!("Antigravity: {}", e)),
        }

        // 2. Sync Claude Code (~/.claude.json)
        match sync_json_mcp_file(
            &claude_config_path(),
            &cleaned,
            &prev_managed,
            true,
            |s| s.targets.claude,
        ) {
            Ok(()) => synced_providers.push("Claude".to_string()),
            Err(e) => warnings.push(format!("Claude: {}", e)),
        }

        // 3. Sync Codex (~/.codex/config.toml)
        match sync_codex_toml_file(&codex_config_path(), &cleaned, &mut warnings) {
            Ok(()) => synced_providers.push("Codex".to_string()),
            Err(e) => warnings.push(format!("Codex: {}", e)),
        }

        Ok(McpSyncResult {
            servers: cleaned,
            synced_providers,
            warnings,
        })
    })
    .await
    .map_err(|e| format!("mcp_save_and_sync failed: {}", e))?
}

pub fn read_plugin_overrides() -> BTreeMap<String, bool> {
    let root = read_json_object(&antigravity_config_path());
    let mut map = BTreeMap::new();
    if let Some(plugins_obj) = root.get("plugins").and_then(|v| v.as_object()) {
        for (id, val) in plugins_obj {
            if let Some(en) = val.get("enabled").and_then(|v| v.as_bool()) {
                map.insert(id.clone(), en);
            }
        }
    }
    map
}

pub fn scan_plugins_dir(
    dir: &Path,
    scope: &str,
    overrides: &BTreeMap<String, bool>,
    out: &mut Vec<PluginInfo>,
    seen: &mut HashSet<String>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut dirs: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|x| x.path()))
        .filter(|p| p.is_dir())
        .collect();
    dirs.sort();

    for pdir in dirs {
        let Some(folder_name) = pdir.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let id = folder_name.to_string();
        let dedupe_key = format!("{}::{}", scope, id);
        if seen.contains(&dedupe_key) {
            continue;
        }

        // Support native plugin.json, .antigravity-plugin/plugin.json, .gemini-plugin/plugin.json, or gemini-extension.json
        let manifest_candidates = [
            pdir.join("plugin.json"),
            pdir.join(".antigravity-plugin").join("plugin.json"),
            pdir.join(".gemini-plugin").join("plugin.json"),
            pdir.join(".claude-plugin").join("plugin.json"),
            pdir.join("gemini-extension.json"),
        ];
        let manifest_path = manifest_candidates.iter().find(|p| p.is_file());
        let manifest_obj = manifest_path
            .map(|p| read_json_object(p))
            .unwrap_or_default();

        let has_mcp = pdir.join("mcp_config.json").is_file()
            || manifest_obj.get("mcpServers").is_some();
        let has_hooks = pdir.join("hooks.json").is_file()
            || pdir.join("hooks").join("hooks.json").is_file();
        let has_rules = pdir.join("rules").is_dir();
        let skills_count = fs::read_dir(pdir.join("skills"))
            .map(|rd| {
                rd.filter_map(|e| e.ok())
                    .filter(|e| e.path().join("SKILL.md").is_file())
                    .count()
            })
            .unwrap_or(0);

        if manifest_path.is_none() && !has_mcp && !has_hooks && !has_rules && skills_count == 0 {
            continue;
        }

        let name = manifest_obj
            .get("name")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| id.clone());
        let description = manifest_obj
            .get("description")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        let manifest_disabled = manifest_obj
            .get("disabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let enabled = overrides.get(&id).copied().unwrap_or(!manifest_disabled);

        seen.insert(dedupe_key);
        out.push(PluginInfo {
            id,
            name,
            description,
            scope: scope.to_string(),
            path: pdir.to_string_lossy().to_string(),
            enabled,
            has_mcp,
            has_hooks,
            has_rules,
            skills_count,
        });
    }
}

fn collect_plugins(workspace_dir: Option<&str>) -> Vec<PluginInfo> {
    let overrides = read_plugin_overrides();
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    if let Some(ws) = workspace_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let ws_path = Path::new(ws);
        for rel in [".agents/plugins", ".agent/plugins"] {
            scan_plugins_dir(&ws_path.join(rel), "workspace", &overrides, &mut out, &mut seen);
        }
    }

    scan_plugins_dir(
        &packages_plugins_dir(),
        "packages",
        &overrides,
        &mut out,
        &mut seen,
    );

    scan_plugins_dir(
        &antigravity_plugins_dir(),
        "global",
        &overrides,
        &mut out,
        &mut seen,
    );

    out
}

#[tauri::command]
pub async fn plugins_list(workspace_dir: Option<String>) -> Result<Vec<PluginInfo>, String> {
    let _guard = config_lock().lock().await;
    tokio::task::spawn_blocking(move || collect_plugins(workspace_dir.as_deref()))
        .await
        .map_err(|e| format!("plugins_list failed: {}", e))
}

#[tauri::command]
pub async fn plugin_set_enabled(
    plugin_id: String,
    enabled: bool,
    workspace_dir: Option<String>,
) -> Result<Vec<PluginInfo>, String> {
    let _guard = config_lock().lock().await;
    tokio::task::spawn_blocking(move || {
        let id = plugin_id.trim();
        if id.is_empty() {
            return Err("Plugin ID không hợp lệ".to_string());
        }

        let cfg_path = antigravity_config_path();
        let mut root = read_json_object(&cfg_path);
        let mut plugins_map = root
            .get("plugins")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();

        let mut entry = plugins_map
            .get(id)
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        entry.insert("enabled".to_string(), Value::Bool(enabled));
        plugins_map.insert(id.to_string(), Value::Object(entry));
        root.insert("plugins".to_string(), Value::Object(plugins_map));

        write_json_pretty(&cfg_path, &Value::Object(root))?;
        Ok(collect_plugins(workspace_dir.as_deref()))
    })
    .await
    .map_err(|e| format!("plugin_set_enabled failed: {}", e))?
}

#[tauri::command]
pub async fn plugin_install(
    source: String,
    workspace_dir: Option<String>,
) -> Result<String, String> {
    let src = source.trim().to_string();
    if src.is_empty() {
        return Err("Vui lòng nhập tên, đường dẫn hoặc URL plugin".to_string());
    }
    let (agy_bin, enriched_path) = tokio::task::spawn_blocking(|| {
        (
            crate::deps::resolve_agy_bin(),
            crate::deps::build_enriched_path(),
        )
    })
    .await
    .map_err(|e| format!("Failed resolving agy binary: {}", e))?;

    let mut cmd = Command::new(&agy_bin);
    crate::deps::configure_tokio_command(&mut cmd);
    cmd.arg("plugin").arg("install").arg(&src);
    if let Some(ws) = workspace_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        cmd.current_dir(ws);
    }
    cmd.env("PATH", enriched_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let child = cmd
        .spawn()
        .map_err(|e| format!("Không thể chạy '{} plugin install': {}", agy_bin, e))?;
    let pid = child.id();
    if let Some(p) = pid {
        crate::deps::register_managed_pid(p);
    }

    let output = match tokio::time::timeout(Duration::from_secs(120), child.wait_with_output()).await
    {
        Ok(Ok(o)) => {
            if let Some(p) = pid {
                crate::deps::unregister_managed_pid(p);
            }
            o
        }
        Ok(Err(e)) => {
            if let Some(p) = pid {
                crate::deps::kill_pid_async(p, true).await;
            }
            return Err(format!("Không thể chạy '{} plugin install': {}", agy_bin, e));
        }
        Err(_) => {
            if let Some(p) = pid {
                crate::deps::kill_pid_async(p, true).await;
            }
            return Err("Quá thời gian cài plugin (2 phút)".to_string());
        }
    };

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(if detail.is_empty() {
            format!("Cài plugin thất bại (exit {:?})", output.status.code())
        } else {
            detail
        });
    }

    Ok(if !stdout.is_empty() {
        stdout
    } else if !stderr.is_empty() {
        stderr
    } else {
        format!("Đã cài plugin '{}'", src)
    })
}

const MAX_SKILL_FILE_BYTES: u64 = 256 * 1024;

fn unquote_yaml_scalar(raw: &str) -> String {
    let t = raw.trim();
    if t.len() >= 2
        && ((t.starts_with('"') && t.ends_with('"'))
            || (t.starts_with('\'') && t.ends_with('\'')))
    {
        return t[1..t.len() - 1].trim().to_string();
    }
    t.to_string()
}

fn sanitize_skill_id(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        } else if ch.is_whitespace() || ch == '.' {
            out.push('-');
        }
    }
    out.trim_matches('-').to_string()
}

pub fn parse_skill_markdown(raw: &str, fallback_name: &str) -> (String, String) {
    let normalized = raw.replace("\r\n", "\n");
    let mut name = String::new();
    let mut description = String::new();
    let mut body_start_idx = 0usize;

    let all_lines: Vec<&str> = normalized.lines().collect();
    if all_lines
        .first()
        .map(|l| l.trim() == "---")
        .unwrap_or(false)
    {
        let mut closing_idx: Option<usize> = None;
        for (idx, line) in all_lines.iter().enumerate().skip(1) {
            if line.trim() == "---" {
                closing_idx = Some(idx);
                break;
            }
        }
        if let Some(end_idx) = closing_idx {
            body_start_idx = end_idx + 1;
            let mut i = 1usize;
            while i < end_idx {
                let line = all_lines[i];
                let trimmed = line.trim();
                if let Some(rest) = trimmed.strip_prefix("name:") {
                    let val = unquote_yaml_scalar(rest);
                    if !val.is_empty() {
                        name = val;
                    }
                    i += 1;
                    continue;
                }
                if let Some(rest) = trimmed.strip_prefix("description:") {
                    let val_trim = rest.trim();
                    if matches!(val_trim, ">-" | ">" | "|-" | "|") {
                        let mut parts: Vec<String> = Vec::new();
                        i += 1;
                        while i < end_idx {
                            let cont = all_lines[i];
                            if cont.starts_with(' ') || cont.starts_with('\t') {
                                let piece = cont.trim();
                                if !piece.is_empty() {
                                    parts.push(piece.to_string());
                                }
                                i += 1;
                            } else if cont.trim().is_empty() {
                                i += 1;
                            } else {
                                break;
                            }
                        }
                        if !parts.is_empty() {
                            description = parts.join(" ");
                        }
                        continue;
                    } else {
                        let val = unquote_yaml_scalar(rest);
                        if !val.is_empty() {
                            description = val;
                        }
                    }
                }
                i += 1;
            }
        }
    }

    if description.is_empty() {
        for line in all_lines.iter().skip(body_start_idx) {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') || trimmed == "---" {
                continue;
            }
            description = trimmed.to_string();
            break;
        }
    }

    let collapsed_desc = description.split_whitespace().collect::<Vec<_>>().join(" ");
    let final_desc = if collapsed_desc.chars().count() > 180 {
        let mut s: String = collapsed_desc.chars().take(177).collect();
        s.push_str("...");
        s
    } else {
        collapsed_desc
    };

    let final_name = if name.trim().is_empty() {
        fallback_name.to_string()
    } else {
        name.trim().to_string()
    };
    (final_name, final_desc)
}

fn read_skill_file_bounded(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    if meta.len() > MAX_SKILL_FILE_BYTES {
        use std::io::Read;
        let mut file = fs::File::open(path).ok()?;
        let mut buf = vec![0u8; MAX_SKILL_FILE_BYTES as usize];
        let n = file.read(&mut buf).ok()?;
        buf.truncate(n);
        return Some(String::from_utf8_lossy(&buf).into_owned());
    }
    fs::read_to_string(path).ok()
}

pub fn collect_skills_from_roots(roots: &[(PathBuf, String, String, bool)]) -> Vec<AgentSkillInfo> {
    let mut out = Vec::new();
    let mut seen_ids = HashSet::new();

    for (dir, scope, source_label, is_flat_md) in roots {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        let mut paths: Vec<PathBuf> = entries
            .filter_map(|e| e.ok().map(|x| x.path()))
            .collect();
        paths.sort();

        if *is_flat_md {
            for file_path in paths {
                if !file_path.is_file() {
                    continue;
                }
                let Some(file_name) = file_path.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if !file_name.to_ascii_lowercase().ends_with(".md")
                    || file_name.eq_ignore_ascii_case("README.md")
                {
                    continue;
                }
                let Some(stem) = file_path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                let id = sanitize_skill_id(stem);
                if id.is_empty() || !seen_ids.insert(id.to_ascii_lowercase()) {
                    continue;
                }
                let Some(raw) = read_skill_file_bounded(&file_path) else {
                    continue;
                };
                let (name, description) = parse_skill_markdown(&raw, &id);
                out.push(AgentSkillInfo {
                    id,
                    name,
                    description,
                    scope: scope.clone(),
                    path: file_path.to_string_lossy().to_string(),
                    source_label: source_label.clone(),
                });
            }
        } else {
            for subdir in paths {
                if !subdir.is_dir() {
                    continue;
                }
                let skill_file = subdir.join("SKILL.md");
                if !skill_file.is_file() {
                    continue;
                }
                let Some(folder_name) = subdir.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                let id = sanitize_skill_id(folder_name);
                if id.is_empty() || !seen_ids.insert(id.to_ascii_lowercase()) {
                    continue;
                }
                let Some(raw) = read_skill_file_bounded(&skill_file) else {
                    continue;
                };
                let (name, description) = parse_skill_markdown(&raw, &id);
                out.push(AgentSkillInfo {
                    id,
                    name,
                    description,
                    scope: scope.clone(),
                    path: skill_file.to_string_lossy().to_string(),
                    source_label: source_label.clone(),
                });
            }
        }
    }

    out
}

pub fn push_enabled_plugin_skill_roots(
    plugins_dir: &Path,
    overrides: &BTreeMap<String, bool>,
    roots: &mut Vec<(PathBuf, String, String, bool)>,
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
        let skills_dir = pdir.join("skills");
        if skills_dir.is_dir() {
            roots.push((
                skills_dir,
                "plugin".to_string(),
                plugin_id.to_string(),
                false,
            ));
        }
    }
}

pub fn collect_skills(
    workspace_dir: Option<&str>,
    extra_dirs: Option<&[String]>,
) -> Vec<AgentSkillInfo> {
    let overrides = read_plugin_overrides();
    let mut roots: Vec<(PathBuf, String, String, bool)> = Vec::new();
    let mut seen_ws = HashSet::new();

    let mut ws_candidates: Vec<&str> = Vec::new();
    if let Some(ws) = workspace_dir.map(str::trim).filter(|s| !s.is_empty()) {
        ws_candidates.push(ws);
    }
    if let Some(extras) = extra_dirs {
        for d in extras {
            let trimmed = d.trim();
            if !trimmed.is_empty() {
                ws_candidates.push(trimmed);
            }
        }
    }

    for ws in ws_candidates {
        let key = ws.trim_end_matches(&['/', '\\'][..]).to_string();
        if !seen_ws.insert(key) {
            continue;
        }
        let ws_path = Path::new(ws);
        for rel in [".agents/skills", ".agent/skills", ".claude/skills"] {
            roots.push((
                ws_path.join(rel),
                "workspace".to_string(),
                "Workspace".to_string(),
                false,
            ));
        }
        roots.push((
            ws_path.join(".claude").join("commands"),
            "workspace".to_string(),
            "Claude Cmd".to_string(),
            true,
        ));
        for rel in [".agents/plugins", ".agent/plugins"] {
            push_enabled_plugin_skill_roots(&ws_path.join(rel), &overrides, &mut roots);
        }
    }

    let pkg_root = home_path().join(".matchbox-ide").join("packages");
    roots.push((
        pkg_root.join("skills"),
        "packages".to_string(),
        "Packages".to_string(),
        false,
    ));
    push_enabled_plugin_skill_roots(&pkg_root.join("plugins"), &overrides, &mut roots);

    let home = home_path();
    roots.push((
        home.join(".gemini").join("antigravity").join("skills"),
        "global".to_string(),
        "Antigravity".to_string(),
        false,
    ));
    roots.push((
        home.join(".gemini").join("skills"),
        "global".to_string(),
        "Gemini".to_string(),
        false,
    ));
    push_enabled_plugin_skill_roots(&antigravity_plugins_dir(), &overrides, &mut roots);
    roots.push((
        home.join(".claude").join("skills"),
        "global".to_string(),
        "Claude".to_string(),
        false,
    ));
    roots.push((
        home.join(".claude").join("commands"),
        "global".to_string(),
        "Claude Cmd".to_string(),
        true,
    ));
    roots.push((
        home.join(".codex").join("skills"),
        "global".to_string(),
        "Codex".to_string(),
        false,
    ));

    collect_skills_from_roots(&roots)
}

#[tauri::command]
pub async fn skills_list(
    workspace_dir: Option<String>,
    extra_dirs: Option<Vec<String>>,
) -> Result<Vec<AgentSkillInfo>, String> {
    tokio::task::spawn_blocking(move || collect_skills(workspace_dir.as_deref(), extra_dirs.as_deref()))
        .await
        .map_err(|e| format!("skills_list failed: {}", e))
}
