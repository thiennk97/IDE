use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};

const MAX_ACP_LINE_BYTES: usize = 16 * 1024 * 1024;
const MAX_ACP_LOG_LINE_BYTES: usize = 64 * 1024;
const MAX_JSONL_LINE_BYTES: usize = 8 * 1024 * 1024;
const MAX_JSONL_REPLAY_LINES: usize = 4_000;
const MAX_AGY_WORKERS: usize = 8;
const MAX_INLINE_IMAGES: usize = 10;
const MAX_INLINE_IMAGE_B64_LEN: usize = 28 * 1024 * 1024; // ~20MB raw
const RPC_CONTROL_TIMEOUT_SECS: u64 = 45;
const CLI_ONESHOT_TIMEOUT_SECS: u64 = 25;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentProvider {
    Antigravity,
    Codex,
    Claude,
}

impl Default for AgentProvider {
    fn default() -> Self {
        Self::Antigravity
    }
}

impl AgentProvider {
    fn parse(raw: Option<String>) -> Self {
        match raw.as_deref().map(|s| s.trim().to_ascii_lowercase()) {
            Some(ref s) if s == "codex" => Self::Codex,
            Some(ref s) if s == "claude" => Self::Claude,
            _ => Self::Antigravity,
        }
    }

    fn as_str(&self) -> &'static str {
        match self {
            Self::Antigravity => "antigravity",
            Self::Codex => "codex",
            Self::Claude => "claude",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaBucket {
    pub id: String,
    pub name: String,
    pub window: String,
    pub remaining_percent: Option<u32>,
    pub reset_time: Option<String>,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaGroup {
    pub name: String,
    pub description: String,
    pub buckets: Vec<QuotaBucket>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountQuotaResponse {
    pub description: String,
    pub groups: Vec<QuotaGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpModel {
    pub model_id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionInfo {
    pub provider: String,
    pub session_id: String,
    pub models: Vec<AcpModel>,
    pub current_model_id: String,
    pub agent_name: String,
    pub agent_version: String,
    pub tier_name: String,
    pub authenticated: bool,
    pub account_email: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionSummary {
    pub session_id: String,
    pub cwd: String,
    pub title: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatusInfo {
    pub provider: String,
    pub authenticated: bool,
    pub plan: String,
    pub email: String,
    pub detail: String,
}

struct ActiveCodexTurn {
    turn_id: Option<String>,
    cancel_requested: bool,
    done_tx: Option<oneshot::Sender<Result<Value, String>>>,
}

struct AgyWorker {
    pid: Option<u32>,
    child: Mutex<Option<Child>>,
    stdin: Arc<Mutex<ChildStdin>>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    next_id: AtomicU64,
    in_flight: AtomicUsize,
    closed: Arc<AtomicBool>,
    suppress_updates: Arc<AtomicBool>,
    session_tag: Arc<Mutex<Option<String>>>,
}

struct CounterGuard<'a>(&'a AtomicUsize);

impl<'a> CounterGuard<'a> {
    fn new(counter: &'a AtomicUsize) -> Self {
        counter.fetch_add(1, Ordering::SeqCst);
        Self(counter)
    }
}

impl Drop for CounterGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

struct BoolResetGuard(Arc<AtomicBool>);

impl Drop for BoolResetGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl AgyWorker {
    async fn spawn(
        app: AppHandle,
        workspace_dir: &str,
        auto_approve: bool,
        initial_session_tag: Option<String>,
    ) -> Result<(Arc<Self>, String, String), String> {
        let agy_bin = resolve_agy_bin();
        let mut cmd = Command::new(&agy_bin);
        crate::deps::configure_tokio_command(&mut cmd);
        cmd.arg("acp");
        if auto_approve {
            cmd.arg("--dangerously-skip-permissions");
        }
        cmd.current_dir(workspace_dir)
            .env("PATH", build_enriched_path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to launch '{} acp': {}", agy_bin, e))?;

        let child_pid = child.id();
        if let Some(pid) = child_pid {
            crate::deps::register_managed_pid(pid);
        }

        let stdin = Arc::new(Mutex::new(
            child.stdin.take().ok_or("Failed to open ACP stdin")?,
        ));
        let stdout = child.stdout.take().ok_or("Failed to open ACP stdout")?;
        let stderr = child.stderr.take();

        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let closed = Arc::new(AtomicBool::new(false));
        let suppress_updates = Arc::new(AtomicBool::new(false));
        let session_tag = Arc::new(Mutex::new(initial_session_tag));

        // Spawn stdout JSON-RPC reader
        let reader_pending = Arc::clone(&pending);
        let reader_stdin = Arc::clone(&stdin);
        let reader_closed = Arc::clone(&closed);
        let reader_suppress = Arc::clone(&suppress_updates);
        let reader_tag = Arc::clone(&session_tag);
        let reader_app = app.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut line_buf = Vec::with_capacity(4096);
            let mut line_total_read = 0usize;
            let mut coalescer = StreamDeltaCoalescer::new(reader_app.clone());
            loop {
                let maybe_line = if let Some(deadline) = coalescer.flush_deadline() {
                    tokio::select! {
                        biased;
                        res = crate::deps::read_bounded_line_resumable(
                            &mut reader,
                            &mut line_buf,
                            &mut line_total_read,
                            MAX_ACP_LINE_BYTES,
                        ) => res,
                        _ = tokio::time::sleep_until(deadline) => {
                            coalescer.flush();
                            continue;
                        }
                    }
                } else {
                    crate::deps::read_bounded_line_resumable(
                        &mut reader,
                        &mut line_buf,
                        &mut line_total_read,
                        MAX_ACP_LINE_BYTES,
                    )
                    .await
                };

                let Ok(Some(line)) = maybe_line else {
                    break;
                };
                if line.trim().is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };

                let has_method = msg.get("method").and_then(|m| m.as_str());
                let raw_id = msg.get("id").filter(|v| !v.is_null());
                let num_id = raw_id.and_then(|i| i.as_u64());

                match (has_method, raw_id) {
                    (None, Some(_)) => {
                        coalescer.flush();
                        if let Some(id) = num_id {
                            let tx = {
                                let mut map = reader_pending.lock().await;
                                map.remove(&id)
                            };
                            if let Some(tx) = tx {
                                let _ = tx.send(msg);
                            }
                        }
                    }
                    (Some("session/update"), _) => {
                        if reader_suppress.load(Ordering::SeqCst) {
                            continue;
                        }
                        if let Some(params) = msg.get("params") {
                            if let Some((sid, kind, text)) = extract_coalesceable_acp_delta(params)
                            {
                                coalescer.push(sid, kind, text);
                            } else {
                                coalescer.flush();
                                let _ = reader_app.emit("acp-update", params);
                            }
                        }
                    }
                    (Some("session/request_permission"), Some(req_id)) => {
                        coalescer.flush();
                        let option_id = msg["params"]["options"]
                            .as_array()
                            .and_then(|opts| {
                                opts.iter()
                                    .find(|o| {
                                        o["kind"]
                                            .as_str()
                                            .map(|k| k.starts_with("allow"))
                                            .unwrap_or(false)
                                            || o["optionId"]
                                                .as_str()
                                                .or_else(|| o["id"].as_str())
                                                .map(|id| id.to_ascii_lowercase().contains("allow"))
                                                .unwrap_or(false)
                                    })
                                    .or_else(|| opts.first())
                            })
                            .and_then(|o| o["optionId"].as_str().or_else(|| o["id"].as_str()))
                            .unwrap_or("allow_once")
                            .to_string();

                        let resp = json!({
                            "jsonrpc": "2.0",
                            "id": req_id.clone(),
                            "result": {
                                "outcome": {
                                    "outcome": "selected",
                                    "optionId": option_id
                                }
                            }
                        });
                        let stdin_for_reply = Arc::clone(&reader_stdin);
                        tokio::spawn(async move {
                            let _ = send_raw(&stdin_for_reply, &resp).await;
                        });
                    }
                    (Some(unknown_method), Some(req_id)) => {
                        coalescer.flush();
                        let resp = json!({
                            "jsonrpc": "2.0",
                            "id": req_id.clone(),
                            "error": {
                                "code": -32601,
                                "message": format!("Method not supported by client: {}", unknown_method)
                            }
                        });
                        let stdin_for_reply = Arc::clone(&reader_stdin);
                        tokio::spawn(async move {
                            let _ = send_raw(&stdin_for_reply, &resp).await;
                        });
                    }
                    _ => {}
                }
            }
            coalescer.flush();
            // Mark worker closed & unblock all pending callers immediately
            let was_closed = reader_closed.swap(true, Ordering::SeqCst);
            {
                let mut map = reader_pending.lock().await;
                map.clear();
            }
            if let Some(pid) = child_pid {
                crate::deps::unregister_managed_pid(pid);
            }
            if !was_closed {
                if let Some(s) = reader_tag.lock().await.clone() {
                    let payload = json!({ "provider": "antigravity", "sessionId": s });
                    let _ = reader_app.emit("acp-disconnected", payload);
                }
            }
        });

        // Drain stderr silently so child never blocks (binary-safe, zero line allocation)
        if let Some(mut stderr) = stderr {
            tokio::spawn(async move {
                let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
            });
        }

        let init_res = send_request_with_timeout(
            &stdin,
            &pending,
            1,
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": {
                    "name": "MatchBoxIDE",
                    "version": "0.1.0"
                }
            }),
            Some(Duration::from_secs(RPC_CONTROL_TIMEOUT_SECS)),
        )
        .await;

        let init_res = match init_res {
            Ok(v) => v,
            Err(e) => {
                closed.store(true, Ordering::SeqCst);
                if let Some(pid) = child_pid {
                    crate::deps::kill_pid_async(pid, true).await;
                }
                let _ = child.kill().await;
                return Err(e);
            }
        };

        let agent_name = init_res["agentInfo"]["name"]
            .as_str()
            .unwrap_or("Antigravity ACP")
            .to_string();
        let agent_version = init_res["agentInfo"]["version"]
            .as_str()
            .unwrap_or("")
            .to_string();

        let worker = Arc::new(Self {
            pid: child_pid,
            child: Mutex::new(Some(child)),
            stdin,
            pending,
            next_id: AtomicU64::new(2),
            in_flight: AtomicUsize::new(0),
            closed,
            suppress_updates,
            session_tag,
        });

        Ok((worker, agent_name, agent_version))
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let _guard = CounterGuard::new(&self.in_flight);
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let timeout = if method == "session/prompt" {
            None
        } else {
            Some(Duration::from_secs(RPC_CONTROL_TIMEOUT_SECS))
        };
        send_request_with_timeout(&self.stdin, &self.pending, id, method, params, timeout).await
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let notif = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        send_raw(&self.stdin, &notif).await
    }

    async fn set_session_tag(&self, sid: String) {
        let mut guard = self.session_tag.lock().await;
        *guard = Some(sid);
    }

    fn is_idle(&self) -> bool {
        !self.closed.load(Ordering::SeqCst) && self.in_flight.load(Ordering::SeqCst) == 0
    }

    fn kill_sync(&self) {
        self.closed.store(true, Ordering::SeqCst);
        if let Ok(mut map) = self.pending.try_lock() {
            map.clear();
        }
        if let Some(pid) = self.pid {
            crate::deps::kill_pid(pid, true);
        }
        if let Ok(mut guard) = self.child.try_lock() {
            if let Some(mut c) = guard.take() {
                let _ = c.start_kill();
            }
        }
    }

    async fn kill_async(&self) {
        self.closed.store(true, Ordering::SeqCst);
        {
            let mut map = self.pending.lock().await;
            map.clear();
        }
        if let Some(pid) = self.pid {
            crate::deps::kill_pid_async(pid, true).await;
        }
        let mut guard = self.child.lock().await;
        if let Some(mut c) = guard.take() {
            let _ = c.kill().await;
        }
    }
}

async fn insert_agy_worker_capped(
    agy_workers: &Arc<Mutex<HashMap<String, Arc<AgyWorker>>>>,
    session_id: String,
    worker: Arc<AgyWorker>,
) {
    let mut to_kill: Vec<Arc<AgyWorker>> = Vec::new();
    {
        let mut map = agy_workers.lock().await;
        // Prune dead workers first
        let dead_keys: Vec<String> = map
            .iter()
            .filter(|(_, w)| w.closed.load(Ordering::SeqCst))
            .map(|(k, _)| k.clone())
            .collect();
        for k in dead_keys {
            if let Some(w) = map.remove(&k) {
                to_kill.push(w);
            }
        }
        if let Some(old) = map.insert(session_id.clone(), worker) {
            to_kill.push(old);
        }
        // Evict idle workers if exceeding pool cap
        while map.len() > MAX_AGY_WORKERS {
            let candidate = map
                .iter()
                .find(|(k, w)| **k != session_id && w.is_idle())
                .map(|(k, _)| k.clone());
            if let Some(evict_key) = candidate {
                if let Some(w) = map.remove(&evict_key) {
                    to_kill.push(w);
                }
            } else {
                break;
            }
        }
    }
    for w in to_kill {
        w.kill_async().await;
    }
}

struct AcpProcess {
    provider: AgentProvider,
    child_pid: Option<u32>,
    child: Option<Child>,
    stdin: Option<Arc<Mutex<ChildStdin>>>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    next_id: AtomicU64,
    session_id: String,
    workspace_dir: String,
    claude_bin: String,
    agent_name: String,
    agent_version: String,
    auto_approve: bool,
    models: Vec<AcpModel>,
    default_model_id: String,
    tier_name: String,
    authenticated: bool,
    account_email: String,
    thread_models: Arc<Mutex<HashMap<String, String>>>,
    active_turns: Arc<Mutex<HashMap<String, ActiveCodexTurn>>>,
    claude_started_sessions: Arc<Mutex<HashSet<String>>>,
    claude_active_pids: Arc<Mutex<HashMap<String, u32>>>,
    agy_workers: Arc<Mutex<HashMap<String, Arc<AgyWorker>>>>,
    agy_control_worker: Arc<Mutex<Option<Arc<AgyWorker>>>>,
}

impl AcpProcess {
    fn kill_agy_workers_sync(&self) {
        if let Ok(mut map) = self.agy_workers.try_lock() {
            for (_, w) in map.drain() {
                w.kill_sync();
            }
        }
        if let Ok(mut ctrl) = self.agy_control_worker.try_lock() {
            if let Some(w) = ctrl.take() {
                w.kill_sync();
            }
        }
    }

    async fn kill_agy_workers_async(&self) {
        let workers: Vec<Arc<AgyWorker>> = {
            let mut map = self.agy_workers.lock().await;
            map.drain().map(|(_, w)| w).collect()
        };
        for w in workers {
            w.kill_async().await;
        }
        let ctrl = {
            let mut guard = self.agy_control_worker.lock().await;
            guard.take()
        };
        if let Some(w) = ctrl {
            w.kill_async().await;
        }
    }
}

fn make_context_key(provider: AgentProvider, workspace_dir: &str) -> String {
    let norm = workspace_dir
        .trim()
        .trim_end_matches(&['/', '\\'][..])
        .replace('\\', "/");
    #[cfg(windows)]
    let norm = norm.to_ascii_lowercase();
    format!("{}::{}", provider.as_str(), norm)
}

impl AcpProcess {
    fn to_session_info(&self) -> AcpSessionInfo {
        AcpSessionInfo {
            provider: self.provider.as_str().to_string(),
            session_id: self.session_id.clone(),
            models: self.models.clone(),
            current_model_id: self.default_model_id.clone(),
            agent_name: self.agent_name.clone(),
            agent_version: self.agent_version.clone(),
            tier_name: self.tier_name.clone(),
            authenticated: self.authenticated,
            account_email: self.account_email.clone(),
        }
    }

    async fn shutdown_async(mut self) {
        {
            let mut map = self.pending.lock().await;
            map.clear();
        }
        if let Some(pid) = self.child_pid.take() {
            crate::deps::kill_pid_async(pid, true).await;
        }
        if let Some(mut child) = self.child.take() {
            let _ = child.kill().await;
        }
        self.kill_agy_workers_async().await;
        let active_pids: Vec<u32> = {
            let mut pids = self.claude_active_pids.lock().await;
            pids.drain().map(|(_, pid)| pid).collect()
        };
        for pid in active_pids {
            crate::deps::kill_pid_async(pid, false).await;
        }
    }

    fn shutdown_sync(mut self) {
        if let Ok(mut map) = self.pending.try_lock() {
            map.clear();
        }
        if let Some(pid) = self.child_pid.take() {
            crate::deps::kill_pid(pid, true);
        }
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
        }
        self.kill_agy_workers_sync();
        if let Ok(mut pids) = self.claude_active_pids.try_lock() {
            for (_, pid) in pids.drain() {
                crate::deps::kill_pid(pid, false);
            }
        }
    }
}

#[derive(Default)]
pub struct AcpState {
    active_provider: Mutex<AgentProvider>,
    active_key: Mutex<Option<String>>,
    contexts: Mutex<HashMap<String, AcpProcess>>,
    session_owners: Mutex<HashMap<String, String>>,
    login_stdin: Mutex<Option<Arc<Mutex<ChildStdin>>>>,
    login_pid: Mutex<Option<u32>>,
}

impl AcpState {
    async fn resolve_key(&self, session_id: Option<&str>) -> Option<String> {
        if let Some(sid) = session_id.filter(|s| !s.trim().is_empty()) {
            let owners = self.session_owners.lock().await;
            if let Some(k) = owners.get(sid) {
                return Some(k.clone());
            }
        }
        self.active_key.lock().await.clone()
    }

    async fn register_session(&self, session_id: &str, key: &str) {
        if session_id.trim().is_empty() {
            return;
        }
        let mut owners = self.session_owners.lock().await;
        owners.insert(session_id.to_string(), key.to_string());
    }

    pub fn kill_all_sync(&self) {
        if let Ok(mut map) = self.contexts.try_lock() {
            for (_, proc) in map.drain() {
                proc.shutdown_sync();
            }
        }
        if let Ok(mut pid_guard) = self.login_pid.try_lock() {
            if let Some(pid) = pid_guard.take() {
                crate::deps::kill_pid(pid, true);
            }
        }
    }
}

fn resolve_agy_bin() -> String {
    crate::deps::resolve_agy_bin()
}

fn resolve_codex_bin() -> String {
    crate::deps::resolve_codex_bin()
}

fn resolve_claude_bin() -> String {
    crate::deps::resolve_claude_bin()
}

static UUID_COUNTER: AtomicU64 = AtomicU64::new(1);

fn splitmix64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9e3779b97f4a7c15);
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d049bb133111eb);
    x ^ (x >> 31)
}

fn generate_uuid_v4() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let seq = UUID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id() as u64;
    let hi = splitmix64(nanos ^ (pid << 32) ^ seq);
    let lo = splitmix64(hi ^ seq.wrapping_mul(0x517cc1b727220a95));
    let mut b = [0u8; 16];
    b[..8].copy_from_slice(&hi.to_be_bytes());
    b[8..].copy_from_slice(&lo.to_be_bytes());
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    )
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", head)
    } else {
        head
    }
}

fn format_claude_plan(sub: &str, method: &str) -> String {
    let s = sub.trim().to_ascii_lowercase();
    match s.as_str() {
        "pro" => "Claude Pro".to_string(),
        "max" => "Claude Max".to_string(),
        "team" => "Claude Team".to_string(),
        "enterprise" => "Claude Enterprise".to_string(),
        "" => {
            if method.to_ascii_lowercase().contains("api") {
                "Anthropic API".to_string()
            } else {
                "Claude Account".to_string()
            }
        }
        other => {
            let mut chars = other.chars();
            match chars.next() {
                Some(first) => format!("Claude {}{}", first.to_ascii_uppercase(), chars.as_str()),
                None => "Claude Account".to_string(),
            }
        }
    }
}

pub fn parse_claude_auth_status(stdout: &str, stderr: &str, success: bool) -> (bool, String, String, String) {
    let raw = if !stdout.trim().is_empty() {
        stdout.trim()
    } else {
        stderr.trim()
    };
    if let Ok(v) = serde_json::from_str::<Value>(raw) {
        let logged_in = v["loggedIn"].as_bool().unwrap_or(success);
        let email = v["email"].as_str().unwrap_or("").to_string();
        let sub = v["subscriptionType"].as_str().unwrap_or("");
        let method = v["authMethod"].as_str().unwrap_or("");
        if logged_in {
            let plan = format_claude_plan(sub, method);
            let detail = if !email.is_empty() {
                email.clone()
            } else if !method.is_empty() {
                format!("Auth: {}", method)
            } else {
                "Đã đăng nhập Claude Code".to_string()
            };
            return (true, plan, email, detail);
        }
    }

    if std::env::var("ANTHROPIC_API_KEY")
        .map(|k| !k.trim().is_empty())
        .unwrap_or(false)
    {
        return (
            true,
            "Anthropic API Key".to_string(),
            String::new(),
            "ANTHROPIC_API_KEY".to_string(),
        );
    }

    let detail = if !raw.is_empty() {
        truncate_chars(raw, 120)
    } else {
        "Chưa đăng nhập Anthropic / Claude.ai".to_string()
    };
    (false, "Chưa đăng nhập".to_string(), String::new(), detail)
}

fn claude_default_models() -> Vec<AcpModel> {
    let mut models = vec![
        AcpModel {
            model_id: "default".to_string(),
            name: "Claude Default (Auto)".to_string(),
        },
        AcpModel {
            model_id: "sonnet".to_string(),
            name: "Claude Sonnet (Latest)".to_string(),
        },
        AcpModel {
            model_id: "opus".to_string(),
            name: "Claude Opus (Latest)".to_string(),
        },
        AcpModel {
            model_id: "haiku".to_string(),
            name: "Claude Haiku (Latest)".to_string(),
        },
    ];

    let home = crate::deps::home_dir();
    if !home.is_empty() {
        let settings_path = Path::new(&home).join(".claude").join("settings.json");
        if let Ok(raw) = std::fs::read_to_string(settings_path) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let Some(m) = v["model"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    if !models.iter().any(|x| x.model_id == m) {
                        models.insert(
                            1,
                            AcpModel {
                                model_id: m.to_string(),
                                name: m.to_string(),
                            },
                        );
                    }
                }
            }
        }
    }
    models
}

pub fn encode_claude_project_slug(workspace_dir: &str) -> String {
    workspace_dir
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect()
}

fn claude_projects_root() -> Option<PathBuf> {
    let home = crate::deps::home_dir();
    if home.is_empty() {
        return None;
    }
    let p = PathBuf::from(home).join(".claude").join("projects");
    if p.is_dir() {
        Some(p)
    } else {
        None
    }
}

fn find_claude_project_dirs(workspace_dir: Option<&str>) -> Vec<PathBuf> {
    let Some(root) = claude_projects_root() else {
        return Vec::new();
    };
    let Some(ws) = workspace_dir.map(str::trim).filter(|s| !s.is_empty()) else {
        return std::fs::read_dir(&root)
            .ok()
            .into_iter()
            .flatten()
            .filter_map(|e| e.ok().map(|x| x.path()))
            .filter(|p| p.is_dir())
            .collect();
    };

    let normalized_ws = ws.trim_end_matches(&['/', '\\'][..]);
    let slug = encode_claude_project_slug(normalized_ws);
    let exact = root.join(&slug);
    let mut dirs = Vec::new();
    if exact.is_dir() {
        dirs.push(exact);
    }

    if dirs.is_empty() {
        let slug_trim = slug.trim_start_matches('-');
        if let Ok(rd) = std::fs::read_dir(&root) {
            for entry in rd.flatten() {
                let p = entry.path();
                if !p.is_dir() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                if name.trim_start_matches('-') == slug_trim {
                    dirs.push(p);
                }
            }
        }
    }
    dirs
}

pub fn extract_claude_message_text(content: &Value) -> String {
    if let Some(s) = content.as_str() {
        return s.to_string();
    }
    if let Some(arr) = content.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            if item["type"].as_str() == Some("text") {
                if let Some(t) = item["text"].as_str() {
                    parts.push(t.to_string());
                }
            }
        }
        return parts.join("\n");
    }
    String::new()
}

fn normalize_plan_status(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "completed" | "done" | "finished" | "success" => "completed",
        "in_progress" | "inprogress" | "running" | "active" => "in_progress",
        "failed" | "error" => "failed",
        "skipped" | "cancelled" | "canceled" => "skipped",
        _ => "pending",
    }
}

pub fn extract_claude_todo_entries(input: &Value) -> Option<Vec<Value>> {
    let arr = input.get("todos")?.as_array()?;
    let mut entries = Vec::new();
    for item in arr {
        let content = item
            .get("content")
            .or_else(|| item.get("title"))
            .or_else(|| item.get("activeForm"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(text) = content {
            let status = normalize_plan_status(
                item.get("status").and_then(|v| v.as_str()).unwrap_or("pending"),
            );
            entries.push(json!({
                "content": text,
                "status": status
            }));
        }
    }
    if entries.is_empty() {
        None
    } else {
        Some(entries)
    }
}

pub fn describe_claude_tool(name: &str, input: &Value) -> (String, String) {
    let lower = name.to_ascii_lowercase();
    let title = match lower.as_str() {
        "bash" => {
            let cmd = input["command"]
                .as_str()
                .or_else(|| input["description"].as_str())
                .unwrap_or("shell command");
            format!("Run: {}", truncate_chars(cmd.trim(), 72))
        }
        "read" | "edit" | "write" | "multiedit" | "notebookedit" => {
            let fp = input["file_path"]
                .as_str()
                .or_else(|| input["notebook_path"].as_str())
                .unwrap_or("");
            let short = fp.rsplit(&['/', '\\'][..]).next().unwrap_or(fp);
            if short.is_empty() {
                name.to_string()
            } else {
                format!("{} {}", name, short)
            }
        }
        "grep" | "glob" => {
            let pat = input["pattern"].as_str().unwrap_or("");
            if pat.is_empty() {
                name.to_string()
            } else {
                format!("{} {}", name, truncate_chars(pat, 56))
            }
        }
        "websearch" => {
            let q = input["query"].as_str().unwrap_or("");
            if q.is_empty() {
                "WebSearch".to_string()
            } else {
                format!("Search: {}", truncate_chars(q, 56))
            }
        }
        "webfetch" => {
            let u = input["url"].as_str().unwrap_or("");
            if u.is_empty() {
                "WebFetch".to_string()
            } else {
                format!("Fetch: {}", truncate_chars(u, 56))
            }
        }
        _ => {
            if let Some(desc) = input["description"].as_str().filter(|s| !s.trim().is_empty()) {
                format!("{}: {}", name, truncate_chars(desc.trim(), 56))
            } else {
                name.to_string()
            }
        }
    };
    let kind = match lower.as_str() {
        "bash" => "command",
        "edit" | "write" | "multiedit" | "notebookedit" => "file_change",
        "read" | "grep" | "glob" => "read",
        "websearch" | "webfetch" => "web_search",
        _ => "tool",
    };
    (title, kind.to_string())
}

fn read_bounded_line_sync<R: std::io::BufRead>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<Option<String>> {
    buf.clear();
    let mut total_read = 0usize;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if total_read == 0 {
                return Ok(None);
            }
            break;
        }
        if let Some(nl_pos) = available.iter().position(|&b| b == b'\n') {
            let chunk = &available[..nl_pos];
            if buf.len() < max_bytes {
                let take = (max_bytes - buf.len()).min(chunk.len());
                buf.extend_from_slice(&chunk[..take]);
            }
            reader.consume(nl_pos + 1);
            break;
        } else {
            if buf.len() < max_bytes {
                let take = (max_bytes - buf.len()).min(available.len());
                buf.extend_from_slice(&available[..take]);
            }
            let len = available.len();
            total_read += len;
            reader.consume(len);
        }
    }
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    Ok(Some(String::from_utf8_lossy(buf).into_owned()))
}

const STREAM_COALESCE_WINDOW: Duration = Duration::from_millis(24);
const STREAM_COALESCE_MAX_BYTES: usize = 4096;

#[derive(Debug, PartialEq, Eq)]
struct CoalescedDelta {
    session_id: String,
    kind: &'static str,
    text: String,
}

struct DeltaCoalescerCore {
    session_id: String,
    kind: &'static str,
    buf: String,
    first_buffered_at: Option<tokio::time::Instant>,
}

impl DeltaCoalescerCore {
    fn new() -> Self {
        Self {
            session_id: String::new(),
            kind: "",
            buf: String::new(),
            first_buffered_at: None,
        }
    }

    fn flush_deadline(&self) -> Option<tokio::time::Instant> {
        self.first_buffered_at.map(|t| t + STREAM_COALESCE_WINDOW)
    }

    fn push(&mut self, session_id: &str, kind: &'static str, text: &str) -> Vec<CoalescedDelta> {
        let mut emitted = Vec::new();
        if text.is_empty() {
            return emitted;
        }
        if !self.buf.is_empty() && (self.session_id != session_id || self.kind != kind) {
            if let Some(d) = self.take_flush() {
                emitted.push(d);
            }
        }
        if self.buf.is_empty() {
            self.session_id.clear();
            self.session_id.push_str(session_id);
            self.kind = kind;
            self.first_buffered_at = Some(tokio::time::Instant::now());
        }
        self.buf.push_str(text);
        let expired = self
            .first_buffered_at
            .map(|t| t.elapsed() >= STREAM_COALESCE_WINDOW)
            .unwrap_or(false);
        if self.buf.len() >= STREAM_COALESCE_MAX_BYTES || expired {
            if let Some(d) = self.take_flush() {
                emitted.push(d);
            }
        }
        emitted
    }

    fn take_flush(&mut self) -> Option<CoalescedDelta> {
        if self.buf.is_empty() {
            self.first_buffered_at = None;
            return None;
        }
        let text = std::mem::take(&mut self.buf);
        self.first_buffered_at = None;
        Some(CoalescedDelta {
            session_id: self.session_id.clone(),
            kind: self.kind,
            text,
        })
    }
}

/// Returns `Some((session_id, kind, text))` only when `params` is a pure text/thought delta
/// with no extra fields, guaranteeing coalescing never drops or alters any ACP metadata.
fn extract_coalesceable_acp_delta(params: &Value) -> Option<(&str, &'static str, &str)> {
    let params_obj = params.as_object()?;
    if params_obj.len() != 2 {
        return None;
    }
    let sid = params_obj.get("sessionId")?.as_str()?;
    let upd_obj = params_obj.get("update")?.as_object()?;
    if upd_obj.len() != 2 {
        return None;
    }
    let kind: &'static str = match upd_obj.get("sessionUpdate")?.as_str()? {
        "agent_message_chunk" => "agent_message_chunk",
        "agent_thought_chunk" => "agent_thought_chunk",
        _ => return None,
    };
    let content_obj = upd_obj.get("content")?.as_object()?;
    let text = content_obj.get("text")?.as_str()?;
    if text.is_empty() {
        return None;
    }
    if content_obj.len() == 2 {
        if content_obj.get("type").and_then(|v| v.as_str()) != Some("text") {
            return None;
        }
    } else if content_obj.len() != 1 {
        return None;
    }
    Some((sid, kind, text))
}

struct StreamDeltaCoalescer {
    app: AppHandle,
    core: DeltaCoalescerCore,
}

impl StreamDeltaCoalescer {
    fn new(app: AppHandle) -> Self {
        Self {
            app,
            core: DeltaCoalescerCore::new(),
        }
    }

    fn flush_deadline(&self) -> Option<tokio::time::Instant> {
        self.core.flush_deadline()
    }

    fn emit_delta(&self, d: CoalescedDelta) {
        emit_acp_chunk(
            &self.app,
            &d.session_id,
            json!({
                "sessionUpdate": d.kind,
                "content": { "type": "text", "text": d.text }
            }),
        );
    }

    fn push(&mut self, session_id: &str, kind: &'static str, text: &str) {
        for d in self.core.push(session_id, kind, text) {
            self.emit_delta(d);
        }
    }

    fn flush(&mut self) {
        if let Some(d) = self.core.take_flush() {
            self.emit_delta(d);
        }
    }
}

struct TempFilesGuard(Vec<PathBuf>);
impl Drop for TempFilesGuard {
    fn drop(&mut self) {
        for f in self.0.drain(..) {
            let _ = std::fs::remove_file(f);
        }
    }
}

async fn run_cmd_output_timeout(
    cmd: &mut Command,
    timeout_secs: u64,
    label: &str,
) -> Result<std::process::Output, String> {
    cmd.kill_on_drop(true);
    let child = cmd
        .spawn()
        .map_err(|e| format!("Failed running {}: {}", label, e))?;
    let pid = child.id();
    if let Some(p) = pid {
        crate::deps::register_managed_pid(p);
    }
    let res = tokio::time::timeout(Duration::from_secs(timeout_secs), child.wait_with_output()).await;
    match res {
        Ok(Ok(out)) => {
            if let Some(p) = pid {
                crate::deps::unregister_managed_pid(p);
            }
            Ok(out)
        }
        Ok(Err(e)) => {
            if let Some(p) = pid {
                crate::deps::kill_pid_async(p, true).await;
            }
            Err(format!("Failed waiting for {}: {}", label, e))
        }
        Err(_) => {
            if let Some(p) = pid {
                crate::deps::kill_pid_async(p, true).await;
            }
            Err(format!("Timed out running {}", label))
        }
    }
}

fn normalize_path_for_scope(p: &str) -> String {
    let trimmed = p.trim().replace('\\', "/");
    let stripped = trimmed.trim_end_matches('/');
    if cfg!(windows) {
        stripped.to_lowercase()
    } else {
        stripped.to_string()
    }
}

fn is_non_root_path(norm: &str) -> bool {
    if norm.is_empty() || norm == "/" {
        return false;
    }
    // Exclude bare Windows drive root like "c:"
    !(norm.len() == 2 && norm.as_bytes()[1] == b':')
}

pub fn sanitize_session_title(raw: &str) -> String {
    let mut s = raw.trim();
    if s.is_empty() {
        return String::new();
    }

    // Strip trailing [MatchBox Context] section emitted by MatchBoxIDE
    if let Some(idx) = s.find("[MatchBox Context]") {
        s = s[..idx].trim();
    }

    // Strip leading injected metadata prefixes (Focus project, Open workspace folders, Mode, attached image headers, @[ref])
    loop {
        let trimmed = s.trim_start();
        if trimmed.is_empty() {
            return String::new();
        }
        let mut advanced = false;

        for prefix in ["[Focus project:", "[Open workspace folders:", "[Mode:"] {
            if trimmed.starts_with(prefix) {
                if let Some(close_idx) = trimmed.find(']') {
                    s = &trimmed[close_idx + 1..];
                    advanced = true;
                    break;
                } else {
                    // Title was truncated inside the injected metadata bracket
                    return String::new();
                }
            }
        }
        if advanced {
            continue;
        }

        if let Some(rest) =
            trimmed.strip_prefix("Attached image file(s) (please use the Read tool to view them):")
        {
            let mut lines = rest.lines();
            let mut remaining_offset = 0usize;
            for line in lines.by_ref() {
                let lt = line.trim();
                if lt.is_empty() || lt.starts_with("- ") {
                    remaining_offset += line.len() + 1;
                } else {
                    break;
                }
            }
            s = rest.get(remaining_offset.min(rest.len())..).unwrap_or("");
            continue;
        }

        if trimmed.starts_with("@[") {
            if let Some(close_idx) = trimmed.find(']') {
                s = &trimmed[close_idx + 1..];
                continue;
            }
            return String::new();
        }

        s = trimmed;
        break;
    }

    let cleaned = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.is_empty() {
        String::new()
    } else {
        truncate_chars(&cleaned, 64)
    }
}

fn is_home_umbrella(norm_ws: &str, open_projects: &[String]) -> bool {
    if open_projects.is_empty() {
        return false;
    }
    let home_norm = normalize_path_for_scope(&crate::deps::home_dir());
    if !is_non_root_path(&home_norm) || norm_ws != home_norm {
        return false;
    }
    !open_projects
        .iter()
        .any(|p| normalize_path_for_scope(p) == home_norm)
}

pub fn session_matches_workspace(
    session_cwd: &str,
    workspace_dir: Option<&str>,
    open_projects: &[String],
) -> bool {
    let mut roots: Vec<String> = Vec::new();
    if let Some(ws) = workspace_dir {
        let n = normalize_path_for_scope(ws);
        if is_non_root_path(&n) && !is_home_umbrella(&n, open_projects) {
            roots.push(n);
        }
    }
    for proj in open_projects {
        let n = normalize_path_for_scope(proj);
        if is_non_root_path(&n) && !roots.contains(&n) {
            roots.push(n);
        }
    }
    if roots.is_empty() {
        return true;
    }
    let cwd = normalize_path_for_scope(session_cwd);
    if cwd.is_empty() {
        return true;
    }
    let home_norm = normalize_path_for_scope(&crate::deps::home_dir());
    for r in &roots {
        if cwd == *r {
            return true;
        }
        // Session inside an open workspace/project (e.g., workspace is common parent)
        if cwd.starts_with(r) && cwd.as_bytes().get(r.len()) == Some(&b'/') {
            return true;
        }
        // Session created in a common ancestor directory of the open project(s), excluding bare $HOME
        if is_non_root_path(&cwd)
            && cwd != home_norm
            && r.starts_with(&cwd)
            && r.as_bytes().get(cwd.len()) == Some(&b'/')
        {
            return true;
        }
    }
    false
}

fn find_claude_project_dirs_for_scope(
    workspace_dir: Option<&str>,
    open_projects: &[String],
    include_all: bool,
) -> Vec<PathBuf> {
    let Some(root) = claude_projects_root() else {
        return Vec::new();
    };
    if include_all {
        return find_claude_project_dirs(None);
    }

    let home_norm = normalize_path_for_scope(&crate::deps::home_dir());
    let mut targets: Vec<String> = Vec::new();
    if let Some(ws) = workspace_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let norm_ws = normalize_path_for_scope(ws);
        if !is_home_umbrella(&norm_ws, open_projects) {
            targets.push(ws.to_string());
        }
        if let Some(parent) = std::path::Path::new(ws).parent().and_then(|p| p.to_str()) {
            let norm_p = normalize_path_for_scope(parent);
            if is_non_root_path(&norm_p) && norm_p != home_norm && !is_home_umbrella(&norm_p, open_projects) {
                targets.push(parent.to_string());
            }
        }
    }
    for proj in open_projects {
        let p = proj.trim();
        if !p.is_empty() && !targets.iter().any(|t| t == p) {
            targets.push(p.to_string());
        }
    }
    if targets.is_empty() {
        return find_claude_project_dirs(None);
    }

    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    for target in &targets {
        for d in find_claude_project_dirs(Some(target)) {
            if seen.insert(d.clone()) {
                dirs.push(d);
            }
        }
    }
    // Also include child project dirs encoded under any target slug
    if let Ok(rd) = std::fs::read_dir(&root) {
        let slugs: Vec<String> = targets
            .iter()
            .map(|t| {
                encode_claude_project_slug(t.trim_end_matches(&['/', '\\'][..]))
                    .trim_start_matches('-')
                    .to_string()
            })
            .filter(|s| !s.is_empty())
            .collect();
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_dir() || seen.contains(&p) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let trimmed = name.trim_start_matches('-');
            if slugs.iter().any(|s| {
                trimmed == s
                    || (trimmed.starts_with(s) && trimmed.as_bytes().get(s.len()) == Some(&b'-'))
            }) {
                seen.insert(p.clone());
                dirs.push(p);
            }
        }
    }
    dirs
}

fn list_claude_sessions(
    workspace_dir: Option<&str>,
    open_projects: &[String],
    include_all: bool,
) -> Vec<AcpSessionSummary> {
    let dirs = find_claude_project_dirs_for_scope(workspace_dir, open_projects, include_all);
    let mut sessions = Vec::new();
    let mut seen = HashSet::new();

    for dir in dirs {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut files: Vec<(PathBuf, i64)> = rd
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                if p.extension().and_then(|x| x.to_str()) != Some("jsonl") {
                    return None;
                }
                let fname = p.file_name()?.to_string_lossy().to_string();
                if fname.starts_with("agent-") {
                    return None;
                }
                let mtime = std::fs::metadata(&p)
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0);
                Some((p, mtime))
            })
            .collect();

        files.sort_by(|a, b| b.1.cmp(&a.1));

        for (path, mtime) in files.into_iter().take(60) {
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if !seen.insert(stem.to_string()) {
                continue;
            }
            let Ok(file) = std::fs::File::open(&path) else {
                continue;
            };
            let mut reader = std::io::BufReader::new(file);
            let mut title = String::new();
            let mut cwd = workspace_dir.unwrap_or("").to_string();
            let mut line_buf = Vec::with_capacity(4096);

            for _ in 0..80 {
                let Ok(Some(line)) =
                    read_bounded_line_sync(&mut reader, &mut line_buf, MAX_JSONL_LINE_BYTES)
                else {
                    break;
                };
                if line.trim().is_empty() {
                    continue;
                }
                let Ok(v) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if cwd.is_empty() {
                    if let Some(c) = v["cwd"].as_str().filter(|s| !s.is_empty()) {
                        cwd = c.to_string();
                    }
                }
                if title.is_empty()
                    && v["type"].as_str() == Some("user")
                    && !v["isMeta"].as_bool().unwrap_or(false)
                {
                    let txt = extract_claude_message_text(&v["message"]["content"]);
                    let trimmed_txt = txt.trim();
                    if !trimmed_txt.is_empty() && !trimmed_txt.starts_with("<command-") {
                        let cleaned = sanitize_session_title(trimmed_txt);
                        if !cleaned.is_empty() {
                            title = cleaned;
                            break;
                        }
                    }
                }
            }

            if title.is_empty() {
                continue;
            }

            sessions.push(AcpSessionSummary {
                session_id: stem.to_string(),
                cwd,
                title,
                updated_at: unix_secs_to_iso8601(mtime),
            });
        }
    }

    sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    sessions.truncate(50);
    sessions
}

fn find_claude_session_file(workspace_dir: &str, session_id: &str) -> Option<PathBuf> {
    let fname = format!("{}.jsonl", session_id);
    for dir in find_claude_project_dirs(Some(workspace_dir)) {
        let candidate = dir.join(&fname);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    if let Some(root) = claude_projects_root() {
        if let Ok(rd) = std::fs::read_dir(root) {
            for entry in rd.flatten() {
                let candidate = entry.path().join(&fname);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

fn replay_claude_session_file(
    app: &AppHandle,
    workspace_dir: &str,
    session_id: &str,
) -> Option<String> {
    let path = find_claude_session_file(workspace_dir, session_id)?;
    let file = std::fs::File::open(path).ok()?;
    let mut reader = std::io::BufReader::new(file);
    let mut last_model: Option<String> = None;
    let mut line_buf = Vec::with_capacity(4096);

    for _ in 0..MAX_JSONL_REPLAY_LINES {
        let Ok(Some(line)) =
            read_bounded_line_sync(&mut reader, &mut line_buf, MAX_JSONL_LINE_BYTES)
        else {
            break;
        };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let kind = v["type"].as_str().unwrap_or("");
        match kind {
            "user" => {
                if v["isMeta"].as_bool().unwrap_or(false) {
                    continue;
                }
                let content = &v["message"]["content"];
                let text = extract_claude_message_text(content);
                if !text.trim().is_empty() {
                    emit_acp_chunk(
                        app,
                        session_id,
                        json!({
                            "sessionUpdate": "user_message_chunk",
                            "content": { "type": "text", "text": text }
                        }),
                    );
                }
            }
            "assistant" => {
                if let Some(m) = v["message"]["model"].as_str().filter(|s| !s.is_empty()) {
                    last_model = Some(m.to_string());
                }
                if let Some(arr) = v["message"]["content"].as_array() {
                    for block in arr {
                        match block["type"].as_str().unwrap_or("") {
                            "thinking" => {
                                if let Some(t) = block["thinking"].as_str().filter(|s| !s.is_empty())
                                {
                                    emit_acp_chunk(
                                        app,
                                        session_id,
                                        json!({
                                            "sessionUpdate": "agent_thought_chunk",
                                            "content": { "type": "text", "text": format!("{}\n", t) }
                                        }),
                                    );
                                }
                            }
                            "text" => {
                                if let Some(t) = block["text"].as_str().filter(|s| !s.is_empty()) {
                                    emit_acp_chunk(
                                        app,
                                        session_id,
                                        json!({
                                            "sessionUpdate": "agent_message_chunk",
                                            "content": { "type": "text", "text": t }
                                        }),
                                    );
                                }
                            }
                            "tool_use" => {
                                let call_id = block["id"]
                                    .as_str()
                                    .unwrap_or("tool")
                                    .to_string();
                                let name = block["name"].as_str().unwrap_or("Tool");
                                if name.eq_ignore_ascii_case("TodoWrite") {
                                    if let Some(entries) = extract_claude_todo_entries(&block["input"]) {
                                        emit_acp_chunk(
                                            app,
                                            session_id,
                                            json!({
                                                "sessionUpdate": "plan",
                                                "entries": entries
                                            }),
                                        );
                                        continue;
                                    }
                                }
                                let (title, tool_kind) =
                                    describe_claude_tool(name, &block["input"]);
                                emit_acp_chunk(
                                    app,
                                    session_id,
                                    json!({
                                        "sessionUpdate": "tool_call",
                                        "toolCallId": call_id,
                                        "title": title,
                                        "status": "completed",
                                        "kind": tool_kind
                                    }),
                                );
                            }
                            _ => {}
                        }
                    }
                }
            }
            _ => {}
        }
    }

    last_model
}

fn build_enriched_path() -> String {
    crate::deps::build_enriched_path()
}

pub fn unix_secs_to_iso8601(secs: i64) -> String {
    if secs <= 0 {
        return String::new();
    }
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    // Howard Hinnant's civil_from_days
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year, m, d, hour, minute, second
    )
}

async fn send_raw(stdin: &Arc<Mutex<ChildStdin>>, payload: &Value) -> Result<(), String> {
    let mut line = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    line.push('\n');
    let mut guard = stdin.lock().await;
    guard
        .write_all(line.as_bytes())
        .await
        .map_err(|e| format!("Failed writing to agent stdin: {}", e))?;
    guard
        .flush()
        .await
        .map_err(|e| format!("Failed flushing agent stdin: {}", e))?;
    Ok(())
}

struct PendingRequestGuard {
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    id: u64,
    active: bool,
}

impl Drop for PendingRequestGuard {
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

async fn send_request_with_timeout(
    stdin: &Arc<Mutex<ChildStdin>>,
    pending: &Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    id: u64,
    method: &str,
    params: Value,
    timeout: Option<Duration>,
) -> Result<Value, String> {
    let (tx, rx) = oneshot::channel();
    {
        let mut map = pending.lock().await;
        map.insert(id, tx);
    }
    let mut guard = PendingRequestGuard {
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

    if let Err(err) = send_raw(stdin, &req).await {
        let mut map = pending.lock().await;
        map.remove(&id);
        guard.active = false;
        return Err(err);
    }

    let resp = match timeout {
        Some(dur) => match tokio::time::timeout(dur, rx).await {
            Ok(Ok(v)) => {
                guard.active = false;
                v
            }
            Ok(Err(_)) => {
                guard.active = false;
                return Err("Agent server closed before responding".to_string());
            }
            Err(_) => {
                let mut map = pending.lock().await;
                map.remove(&id);
                guard.active = false;
                return Err(format!("Agent request '{}' timed out", method));
            }
        },
        None => match rx.await {
            Ok(v) => {
                guard.active = false;
                v
            }
            Err(_) => {
                guard.active = false;
                return Err("Agent server closed before responding".to_string());
            }
        },
    };

    if let Some(err) = resp.get("error") {
        let msg = err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("Agent error");
        return Err(format!("Agent error: {}", msg));
    }

    Ok(resp.get("result").cloned().unwrap_or(Value::Null))
}

async fn send_request(
    stdin: &Arc<Mutex<ChildStdin>>,
    pending: &Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    id: u64,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    send_request_with_timeout(
        stdin,
        pending,
        id,
        method,
        params,
        Some(Duration::from_secs(RPC_CONTROL_TIMEOUT_SECS)),
    )
    .await
}

pub fn parse_session_info(result: &Value, agent_name: &str, agent_version: &str) -> AcpSessionInfo {
    let session_id = result["sessionId"].as_str().unwrap_or("").to_string();
    let current_model_id = result["models"]["currentModelId"]
        .as_str()
        .unwrap_or("")
        .to_string();
    let models = result["models"]["availableModels"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|m| {
                    let id = m["modelId"].as_str()?.to_string();
                    let name = m["name"].as_str().unwrap_or(&id).to_string();
                    Some(AcpModel { model_id: id, name })
                })
                .collect()
        })
        .unwrap_or_default();

    let tier_name = result["_meta"]["antigravity"]["tier"]["name"]
        .as_str()
        .unwrap_or("")
        .to_string();

    AcpSessionInfo {
        provider: AgentProvider::Antigravity.as_str().to_string(),
        session_id,
        models,
        current_model_id,
        agent_name: agent_name.to_string(),
        agent_version: agent_version.to_string(),
        tier_name,
        authenticated: true,
        account_email: String::new(),
    }
}

fn is_model_available(models: &[AcpModel], model_id: &str) -> bool {
    let trimmed = model_id.trim();
    if trimmed.is_empty() {
        return false;
    }
    models.is_empty() || models.iter().any(|m| m.model_id == trimmed)
}

async fn apply_agy_worker_model(
    worker: &AgyWorker,
    session_id: &str,
    target_model_id: &str,
    available_models: &[AcpModel],
    current_model_id: &str,
) -> Option<String> {
    let trimmed = target_model_id.trim();
    if session_id.is_empty() || !is_model_available(available_models, trimmed) {
        return None;
    }
    if current_model_id == trimmed {
        return Some(trimmed.to_string());
    }
    match worker
        .request(
            "session/set_model",
            json!({
                "sessionId": session_id,
                "modelId": trimmed
            }),
        )
        .await
    {
        Ok(_) => Some(trimmed.to_string()),
        Err(_) => None,
    }
}

pub fn parse_codex_account(account_res: &Value) -> (bool, String, String) {
    let requires_auth = account_res["requiresOpenaiAuth"].as_bool().unwrap_or(true);
    let acc = &account_res["account"];
    if acc.is_null() {
        return (!requires_auth, "Chưa đăng nhập".to_string(), String::new());
    }
    match acc["type"].as_str().unwrap_or("") {
        "chatgpt" => {
            let plan_raw = acc["planType"].as_str().unwrap_or("chatgpt");
            let plan = match plan_raw {
                "free" => "ChatGPT Free",
                "plus" => "ChatGPT Plus",
                "pro" => "ChatGPT Pro",
                "team" => "ChatGPT Team",
                "business" => "ChatGPT Business",
                "enterprise" => "ChatGPT Enterprise",
                "edu" => "ChatGPT Edu",
                other => other,
            }
            .to_string();
            let email = acc["email"].as_str().unwrap_or("").to_string();
            (true, plan, email)
        }
        "apiKey" => (true, "OpenAI API Key".to_string(), "API Key".to_string()),
        other => (
            true,
            if other.is_empty() {
                "Codex Account".to_string()
            } else {
                other.to_string()
            },
            String::new(),
        ),
    }
}

pub fn describe_codex_item(item: &Value) -> Option<(String, String, String, String)> {
    let item_type = item["type"].as_str()?;
    let id = item["id"].as_str().unwrap_or("").to_string();
    if id.is_empty() {
        return None;
    }

    let raw_status = item["status"].as_str().unwrap_or("");
    let mapped_status = match raw_status {
        "failed" | "declined" => "failed",
        "completed" => "completed",
        _ => "in_progress",
    }
    .to_string();

    match item_type {
        "commandExecution" => {
            let cmd = item["command"].as_str().unwrap_or("shell command");
            let short = truncate_chars(cmd, 72);
            Some((id, format!("Run: {}", short), mapped_status, "execute".to_string()))
        }
        "fileChange" => {
            let count = item["changes"].as_array().map(|a| a.len()).unwrap_or(0);
            let first_path = item["changes"]
                .as_array()
                .and_then(|a| a.first())
                .and_then(|c| c["path"].as_str())
                .map(|p| p.rsplit(&['/', '\\'][..]).next().unwrap_or(p).to_string());
            let title = match (first_path, count) {
                (Some(f), n) if n > 1 => format!("Edit {} (+{} files)", f, n - 1),
                (Some(f), _) => format!("Edit {}", f),
                _ => "Edit files".to_string(),
            };
            Some((id, title, mapped_status, "edit".to_string()))
        }
        "mcpToolCall" => {
            let server = item["server"].as_str().unwrap_or("mcp");
            let tool = item["tool"].as_str().unwrap_or("tool");
            Some((id, format!("MCP {}:{}", server, tool), mapped_status, "mcp".to_string()))
        }
        "webSearch" => {
            let q = item["query"].as_str().unwrap_or("");
            let title = if q.is_empty() {
                "Web search".to_string()
            } else {
                format!("Search: {}", q)
            };
            Some((id, title, mapped_status, "search".to_string()))
        }
        "dynamicToolCall" | "collabAgentToolCall" => {
            let tool = item["tool"].as_str().unwrap_or("agent tool");
            Some((id, format!("Tool: {}", tool), mapped_status, "tool".to_string()))
        }
        "imageView" => {
            let p = item["path"].as_str().unwrap_or("image");
            let name = p.rsplit(&['/', '\\'][..]).next().unwrap_or(p);
            Some((id, format!("View {}", name), mapped_status, "read".to_string()))
        }
        _ => None,
    }
}

fn emit_acp_chunk(app: &AppHandle, session_id: &str, update: Value) {
    let _ = app.emit(
        "acp-update",
        json!({
            "sessionId": session_id,
            "update": update
        }),
    );
}

fn replay_codex_turns(app: &AppHandle, session_id: &str, turns: &[Value]) {
    for turn in turns {
        let Some(items) = turn["items"].as_array() else {
            continue;
        };
        for item in items {
            match item["type"].as_str().unwrap_or("") {
                "userMessage" => {
                    if let Some(content) = item["content"].as_array() {
                        let mut parts = Vec::new();
                        for part in content {
                            if let Some(t) = part["text"].as_str() {
                                if !t.is_empty() {
                                    parts.push(t.to_string());
                                }
                            }
                        }
                        if !parts.is_empty() {
                            emit_acp_chunk(
                                app,
                                session_id,
                                json!({
                                    "sessionUpdate": "user_message_chunk",
                                    "content": { "type": "text", "text": parts.join("\n") }
                                }),
                            );
                        }
                    }
                }
                "reasoning" => {
                    let mut text = String::new();
                    if let Some(summary) = item["summary"].as_array() {
                        for s in summary {
                            if let Some(st) = s.as_str() {
                                if !text.is_empty() {
                                    text.push('\n');
                                }
                                text.push_str(st);
                            }
                        }
                    }
                    if text.is_empty() {
                        if let Some(content) = item["content"].as_array() {
                            for s in content {
                                if let Some(st) = s.as_str() {
                                    if !text.is_empty() {
                                        text.push('\n');
                                    }
                                    text.push_str(st);
                                }
                            }
                        }
                    }
                    if !text.is_empty() {
                        emit_acp_chunk(
                            app,
                            session_id,
                            json!({
                                "sessionUpdate": "agent_thought_chunk",
                                "content": { "type": "text", "text": text }
                            }),
                        );
                    }
                }
                "agentMessage" => {
                    if let Some(t) = item["text"].as_str() {
                        if !t.is_empty() {
                            emit_acp_chunk(
                                app,
                                session_id,
                                json!({
                                    "sessionUpdate": "agent_message_chunk",
                                    "content": { "type": "text", "text": t }
                                }),
                            );
                        }
                    }
                }
                _ => {
                    if let Some((id, title, status, kind)) = describe_codex_item(item) {
                        let final_status = if status == "in_progress" {
                            "completed".to_string()
                        } else {
                            status
                        };
                        emit_acp_chunk(
                            app,
                            session_id,
                            json!({
                                "sessionUpdate": "tool_call",
                                "toolCallId": id,
                                "title": title,
                                "status": final_status,
                                "kind": kind
                            }),
                        );
                    }
                }
            }
        }
    }
}

fn prewarm_agy_control_worker(
    app: AppHandle,
    workspace_dir: String,
    auto_approve: bool,
    agy_control_worker: Arc<Mutex<Option<Arc<AgyWorker>>>>,
) {
    tokio::spawn(async move {
        {
            let guard = agy_control_worker.lock().await;
            if guard.as_ref().map(|w| !w.closed.load(Ordering::SeqCst)).unwrap_or(false) {
                return;
            }
        }
        if let Ok((w, _, _)) = AgyWorker::spawn(app, &workspace_dir, auto_approve, None).await {
            let mut guard = agy_control_worker.lock().await;
            if guard.as_ref().map(|existing| !existing.closed.load(Ordering::SeqCst)).unwrap_or(false) {
                drop(guard);
                w.kill_async().await;
            } else {
                *guard = Some(w);
            }
        }
    });
}

async fn start_antigravity_acp(
    app: AppHandle,
    workspace_dir: String,
    auto_approve: bool,
) -> Result<(AcpProcess, AcpSessionInfo), String> {
    let (worker, agent_name, agent_version) =
        AgyWorker::spawn(app.clone(), &workspace_dir, auto_approve, None).await?;

    let sess_res = match worker
        .request(
            "session/new",
            json!({
                "cwd": workspace_dir,
                "mcpServers": []
            }),
        )
        .await
    {
        Ok(v) => v,
        Err(e) => {
            worker.kill_async().await;
            return Err(e);
        }
    };

    let info = parse_session_info(&sess_res, &agent_name, &agent_version);
    let agy_workers = Arc::new(Mutex::new(HashMap::new()));
    let agy_control_worker = Arc::new(Mutex::new(None));
    if !info.session_id.is_empty() {
        worker.set_session_tag(info.session_id.clone()).await;
        let mut map = agy_workers.lock().await;
        map.insert(info.session_id.clone(), worker);
        drop(map);
        // Pre-warm 1 spare worker in background so clicking '+' (New Thread) is instant (~15ms)
        prewarm_agy_control_worker(
            app,
            workspace_dir.clone(),
            auto_approve,
            Arc::clone(&agy_control_worker),
        );
    } else {
        let mut ctrl = agy_control_worker.lock().await;
        *ctrl = Some(worker);
    }

    let proc = AcpProcess {
        provider: AgentProvider::Antigravity,
        child_pid: None,
        child: None,
        stdin: None,
        pending: Arc::new(Mutex::new(HashMap::new())),
        next_id: AtomicU64::new(100),
        session_id: info.session_id.clone(),
        workspace_dir,
        claude_bin: String::new(),
        agent_name,
        agent_version,
        auto_approve,
        models: info.models.clone(),
        default_model_id: info.current_model_id.clone(),
        tier_name: info.tier_name.clone(),
        authenticated: true,
        account_email: String::new(),
        thread_models: Arc::new(Mutex::new(HashMap::new())),
        active_turns: Arc::new(Mutex::new(HashMap::new())),
        claude_started_sessions: Arc::new(Mutex::new(HashSet::new())),
        claude_active_pids: Arc::new(Mutex::new(HashMap::new())),
        agy_workers,
        agy_control_worker,
    };

    Ok((proc, info))
}

async fn start_codex_app_server(
    app: AppHandle,
    workspace_dir: String,
    auto_approve: bool,
) -> Result<(AcpProcess, AcpSessionInfo), String> {
    let codex_bin = resolve_codex_bin();
    let mut cmd = Command::new(&codex_bin);
    crate::deps::configure_tokio_command(&mut cmd);
    cmd.args(["app-server", "--stdio"])
        .current_dir(&workspace_dir)
        .env("PATH", build_enriched_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd.spawn().map_err(|e| {
        format!(
            "Không khởi động được Codex CLI ('{} app-server --stdio'): {}. Hãy cài bằng: npm i -g @openai/codex",
            codex_bin, e
        )
    })?;

    let child_pid = child.id();
    if let Some(pid) = child_pid {
        crate::deps::register_managed_pid(pid);
    }

    let stdin = Arc::new(Mutex::new(
        child.stdin.take().ok_or("Failed to open Codex stdin")?,
    ));
    let stdout = child.stdout.take().ok_or("Failed to open Codex stdout")?;
    let stderr = child.stderr.take();

    let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let active_turns: Arc<Mutex<HashMap<String, ActiveCodexTurn>>> =
        Arc::new(Mutex::new(HashMap::new()));

    // Spawn Codex JSON-RPC reader & event translator
    let reader_pending = Arc::clone(&pending);
    let reader_stdin = Arc::clone(&stdin);
    let reader_turns = Arc::clone(&active_turns);
    let reader_app = app.clone();
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut line_buf = Vec::with_capacity(4096);
        let mut line_total_read = 0usize;
        let mut coalescer = StreamDeltaCoalescer::new(reader_app.clone());
        loop {
            let maybe_line = if let Some(deadline) = coalescer.flush_deadline() {
                tokio::select! {
                    biased;
                    res = crate::deps::read_bounded_line_resumable(
                        &mut reader,
                        &mut line_buf,
                        &mut line_total_read,
                        MAX_ACP_LINE_BYTES,
                    ) => res,
                    _ = tokio::time::sleep_until(deadline) => {
                        coalescer.flush();
                        continue;
                    }
                }
            } else {
                crate::deps::read_bounded_line_resumable(
                    &mut reader,
                    &mut line_buf,
                    &mut line_total_read,
                    MAX_ACP_LINE_BYTES,
                )
                .await
            };

            let Ok(Some(line)) = maybe_line else {
                break;
            };
            if line.trim().is_empty() {
                continue;
            }
            let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                continue;
            };

            let method = msg.get("method").and_then(|m| m.as_str());
            let raw_id = msg.get("id");
            let num_id = raw_id.and_then(|i| i.as_u64());

            match (method, raw_id) {
                // Response to our request
                (None, Some(_)) => {
                    coalescer.flush();
                    if let Some(id) = num_id {
                        let tx = {
                            let mut map = reader_pending.lock().await;
                            map.remove(&id)
                        };
                        if let Some(tx) = tx {
                            let _ = tx.send(msg);
                        }
                    }
                }
                // Server-initiated request (approvals, etc.)
                (Some(m), Some(req_id)) => {
                    coalescer.flush();
                    let result = match m {
                        "item/commandExecution/requestApproval"
                        | "item/fileChange/requestApproval"
                        | "item/mcpToolCall/requestApproval" => {
                            json!({ "decision": "acceptForSession" })
                        }
                        "execCommandApproval" | "applyPatchApproval" => {
                            json!({ "decision": "approved" })
                        }
                        "item/permissions/requestApproval" => {
                            let perms = msg["params"]["permissions"].clone();
                            json!({ "permissions": perms, "scope": "session" })
                        }
                        _ => json!({}),
                    };
                    let resp = json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": result
                    });
                    let stdin_for_reply = Arc::clone(&reader_stdin);
                    tokio::spawn(async move {
                        let _ = send_raw(&stdin_for_reply, &resp).await;
                    });
                }
                // Server notifications -> translate to unified `acp-update` events
                (Some(m), None) => {
                    let params = &msg["params"];
                    match m {
                        "item/agentMessage/delta" => {
                            if let (Some(tid), Some(delta)) = (
                                params["threadId"].as_str(),
                                params["delta"].as_str(),
                            ) {
                                coalescer.push(tid, "agent_message_chunk", delta);
                            }
                        }
                        "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                            if let (Some(tid), Some(delta)) = (
                                params["threadId"].as_str(),
                                params["delta"].as_str(),
                            ) {
                                coalescer.push(tid, "agent_thought_chunk", delta);
                            }
                        }
                        "item/reasoning/summaryPartAdded" => {
                            if let Some(tid) = params["threadId"].as_str() {
                                coalescer.push(tid, "agent_thought_chunk", "\n");
                            }
                        }
                        "item/started" => {
                            coalescer.flush();
                            if let Some(tid) = params["threadId"].as_str() {
                                if let Some((id, title, _, kind)) =
                                    describe_codex_item(&params["item"])
                                {
                                    emit_acp_chunk(
                                        &reader_app,
                                        tid,
                                        json!({
                                            "sessionUpdate": "tool_call",
                                            "toolCallId": id,
                                            "title": title,
                                            "status": "in_progress",
                                            "kind": kind
                                        }),
                                    );
                                }
                            }
                        }
                        "item/completed" => {
                            coalescer.flush();
                            if let Some(tid) = params["threadId"].as_str() {
                                if let Some((id, title, status, kind)) =
                                    describe_codex_item(&params["item"])
                                {
                                    let final_status = if status == "in_progress" {
                                        "completed".to_string()
                                    } else {
                                        status
                                    };
                                    emit_acp_chunk(
                                        &reader_app,
                                        tid,
                                        json!({
                                            "sessionUpdate": "tool_call_update",
                                            "toolCallId": id,
                                            "title": title,
                                            "status": final_status,
                                            "kind": kind
                                        }),
                                    );
                                }
                            }
                        }
                        "turn/plan/updated" => {
                            coalescer.flush();
                            if let Some(tid) = params["threadId"].as_str() {
                                if let Some(arr) = params["plan"].as_array() {
                                    let entries: Vec<Value> = arr
                                        .iter()
                                        .filter_map(|item| {
                                            let text = item["step"]
                                                .as_str()
                                                .or_else(|| item["content"].as_str())
                                                .or_else(|| item["title"].as_str())
                                                .map(str::trim)
                                                .filter(|s| !s.is_empty())?;
                                            let status = normalize_plan_status(
                                                item["status"].as_str().unwrap_or("pending"),
                                            );
                                            Some(json!({
                                                "content": text,
                                                "status": status
                                            }))
                                        })
                                        .collect();
                                    if !entries.is_empty() {
                                        emit_acp_chunk(
                                            &reader_app,
                                            tid,
                                            json!({
                                                "sessionUpdate": "plan",
                                                "entries": entries
                                            }),
                                        );
                                    }
                                }
                            }
                        }
                        "thread/tokenUsage/updated" => {
                            if let Some(tid) = params["threadId"].as_str() {
                                let used = params["tokenUsage"]["last"]["totalTokens"]
                                    .as_u64()
                                    .or_else(|| {
                                        params["tokenUsage"]["total"]["totalTokens"].as_u64()
                                    })
                                    .unwrap_or(0);
                                let size = params["tokenUsage"]["modelContextWindow"]
                                    .as_u64()
                                    .unwrap_or(272_000);
                                emit_acp_chunk(
                                    &reader_app,
                                    tid,
                                    json!({
                                        "sessionUpdate": "usage_update",
                                        "used": used,
                                        "size": size
                                    }),
                                );
                            }
                        }
                        "turn/completed" => {
                            coalescer.flush();
                            if let Some(tid) = params["threadId"].as_str() {
                                let turn = params["turn"].clone();
                                let turn_status = turn["status"].as_str().unwrap_or("completed");
                                let res = if turn_status == "failed" {
                                    let msg = turn["error"]["message"]
                                        .as_str()
                                        .unwrap_or("Codex turn failed")
                                        .to_string();
                                    Err(msg)
                                } else {
                                    Ok(turn)
                                };
                                let entry = {
                                    let mut map = reader_turns.lock().await;
                                    map.remove(tid)
                                };
                                if let Some(mut active) = entry {
                                    if let Some(tx) = active.done_tx.take() {
                                        let _ = tx.send(res);
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }

        coalescer.flush();
        // Fail all pending RPC requests & in-flight turns immediately when Codex disconnects
        {
            let mut map = reader_pending.lock().await;
            map.clear();
        }
        {
            let mut map = reader_turns.lock().await;
            for (_, mut active) in map.drain() {
                if let Some(tx) = active.done_tx.take() {
                    let _ = tx.send(Err("Codex server disconnected".to_string()));
                }
            }
        }
        if let Some(pid) = child_pid {
            crate::deps::unregister_managed_pid(pid);
        }
        let _ = reader_app.emit("acp-disconnected", json!({ "provider": "codex" }));
    });

    // Drain stderr silently so child never blocks (binary-safe, zero line allocation)
    if let Some(mut stderr) = stderr {
        tokio::spawn(async move {
            let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
        });
    }

    let init_res = send_request(
        &stdin,
        &pending,
        1,
        "initialize",
        json!({
            "clientInfo": {
                "name": "MatchBoxIDE",
                "version": "0.1.0"
            }
        }),
    )
    .await?;

    let _ = send_raw(
        &stdin,
        &json!({
            "jsonrpc": "2.0",
            "method": "initialized",
            "params": {}
        }),
    )
    .await;

    let ua = init_res["userAgent"].as_str().unwrap_or("");
    let agent_version = ua
        .split_whitespace()
        .next()
        .and_then(|s| s.split('/').nth(1))
        .unwrap_or("")
        .to_string();
    let agent_name = "Codex".to_string();

    let account_res = send_request(&stdin, &pending, 2, "account/read", json!({}))
        .await
        .unwrap_or_else(|_| json!({ "account": null, "requiresOpenaiAuth": true }));
    let (authenticated, tier_name, account_email) = parse_codex_account(&account_res);

    let models_res = send_request(
        &stdin,
        &pending,
        3,
        "model/list",
        json!({ "limit": 50 }),
    )
    .await
    .unwrap_or_else(|_| json!({ "data": [] }));

    let mut default_model_id = String::new();
    let models: Vec<AcpModel> = models_res["data"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter(|m| !m["hidden"].as_bool().unwrap_or(false))
                .filter_map(|m| {
                    let id = m["model"]
                        .as_str()
                        .or_else(|| m["id"].as_str())?
                        .to_string();
                    let name = m["displayName"].as_str().unwrap_or(&id).to_string();
                    if m["isDefault"].as_bool().unwrap_or(false) && default_model_id.is_empty() {
                        default_model_id = id.clone();
                    }
                    Some(AcpModel { model_id: id, name })
                })
                .collect()
        })
        .unwrap_or_default();

    let approval_policy = if auto_approve { "never" } else { "on-request" };
    let sandbox = if auto_approve {
        "danger-full-access"
    } else {
        "workspace-write"
    };

    let thread_res = send_request(
        &stdin,
        &pending,
        4,
        "thread/start",
        json!({
            "cwd": workspace_dir,
            "approvalPolicy": approval_policy,
            "sandbox": sandbox
        }),
    )
    .await?;

    let session_id = thread_res["thread"]["id"]
        .as_str()
        .unwrap_or("")
        .to_string();
    let current_model_id = thread_res["model"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .or_else(|| {
            if !default_model_id.is_empty() {
                Some(default_model_id.clone())
            } else {
                models.first().map(|m| m.model_id.clone())
            }
        })
        .unwrap_or_default();

    if default_model_id.is_empty() {
        default_model_id = current_model_id.clone();
    }

    let thread_models = Arc::new(Mutex::new(HashMap::new()));
    if !session_id.is_empty() && !current_model_id.is_empty() {
        let mut map = thread_models.lock().await;
        map.insert(session_id.clone(), current_model_id.clone());
    }

    let info = AcpSessionInfo {
        provider: AgentProvider::Codex.as_str().to_string(),
        session_id: session_id.clone(),
        models: models.clone(),
        current_model_id,
        agent_name: agent_name.clone(),
        agent_version: agent_version.clone(),
        tier_name: tier_name.clone(),
        authenticated,
        account_email: account_email.clone(),
    };

    let proc = AcpProcess {
        provider: AgentProvider::Codex,
        child_pid,
        child: Some(child),
        stdin: Some(stdin),
        pending,
        next_id: AtomicU64::new(5),
        session_id,
        workspace_dir,
        claude_bin: String::new(),
        agent_name,
        agent_version,
        auto_approve,
        models,
        default_model_id,
        tier_name,
        authenticated,
        account_email,
        thread_models,
        active_turns,
        claude_started_sessions: Arc::new(Mutex::new(HashSet::new())),
        claude_active_pids: Arc::new(Mutex::new(HashMap::new())),
        agy_workers: Arc::new(Mutex::new(HashMap::new())),
        agy_control_worker: Arc::new(Mutex::new(None)),
    };

    Ok((proc, info))
}

async fn start_claude_session(
    workspace_dir: String,
    auto_approve: bool,
) -> Result<(AcpProcess, AcpSessionInfo), String> {
    let claude_bin = resolve_claude_bin();
    let mut ver_cmd = Command::new(&claude_bin);
    crate::deps::configure_tokio_command(&mut ver_cmd);
    ver_cmd
        .arg("--version")
        .env("PATH", build_enriched_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let ver_output = run_cmd_output_timeout(&mut ver_cmd, CLI_ONESHOT_TIMEOUT_SECS, "claude --version")
        .await
        .map_err(|e| {
            format!(
                "Không tìm thấy Claude Code CLI ('{}'): {}. Hãy mở Setup để tự cài hoặc chạy: curl -fsSL https://claude.ai/install.sh | bash",
                claude_bin, e
            )
        })?;

    if !ver_output.status.success() {
        let err = String::from_utf8_lossy(&ver_output.stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("Không khởi động được Claude Code CLI ('{}')", claude_bin)
        } else {
            err
        });
    }

    let ver_stdout = String::from_utf8_lossy(&ver_output.stdout);
    let agent_version = ver_stdout
        .split_whitespace()
        .next()
        .unwrap_or("")
        .trim()
        .to_string();

    let mut auth_cmd = Command::new(&claude_bin);
    crate::deps::configure_tokio_command(&mut auth_cmd);
    auth_cmd
        .args(["auth", "status"])
        .env("PATH", build_enriched_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let auth_out = run_cmd_output_timeout(&mut auth_cmd, CLI_ONESHOT_TIMEOUT_SECS, "claude auth status").await;

    let (authenticated, tier_name, account_email) = match auth_out {
        Ok(o) => {
            let out_s = String::from_utf8_lossy(&o.stdout).to_string();
            let err_s = String::from_utf8_lossy(&o.stderr).to_string();
            let (ok, plan, email, _) = parse_claude_auth_status(&out_s, &err_s, o.status.success());
            (ok, plan, email)
        }
        Err(_) => (false, "Chưa đăng nhập".to_string(), String::new()),
    };

    let models = claude_default_models();
    let default_model_id = models
        .first()
        .map(|m| m.model_id.clone())
        .unwrap_or_else(|| "default".to_string());
    let session_id = generate_uuid_v4();
    let thread_models = Arc::new(Mutex::new(HashMap::new()));
    {
        let mut map = thread_models.lock().await;
        map.insert(session_id.clone(), default_model_id.clone());
    }

    let agent_name = "Claude".to_string();
    let info = AcpSessionInfo {
        provider: AgentProvider::Claude.as_str().to_string(),
        session_id: session_id.clone(),
        models: models.clone(),
        current_model_id: default_model_id.clone(),
        agent_name: agent_name.clone(),
        agent_version: agent_version.clone(),
        tier_name: tier_name.clone(),
        authenticated,
        account_email: account_email.clone(),
    };

    let proc = AcpProcess {
        provider: AgentProvider::Claude,
        child_pid: None,
        child: None,
        stdin: None,
        pending: Arc::new(Mutex::new(HashMap::new())),
        next_id: AtomicU64::new(1),
        session_id,
        workspace_dir,
        claude_bin,
        agent_name,
        agent_version,
        auto_approve,
        models,
        default_model_id,
        tier_name,
        authenticated,
        account_email,
        thread_models,
        active_turns: Arc::new(Mutex::new(HashMap::new())),
        claude_started_sessions: Arc::new(Mutex::new(HashSet::new())),
        claude_active_pids: Arc::new(Mutex::new(HashMap::new())),
        agy_workers: Arc::new(Mutex::new(HashMap::new())),
        agy_control_worker: Arc::new(Mutex::new(None)),
    };

    Ok((proc, info))
}

#[tauri::command]
pub async fn acp_start(
    app: AppHandle,
    state: State<'_, AcpState>,
    workspace_dir: String,
    auto_approve: Option<bool>,
    provider: Option<String>,
    force_restart: Option<bool>,
    preferred_model_id: Option<String>,
) -> Result<AcpSessionInfo, String> {
    let target_provider = AgentProvider::parse(provider);
    let approve = auto_approve.unwrap_or(true);
    let key = make_context_key(target_provider, &workspace_dir);
    let force = force_restart.unwrap_or(false);
    let normalized_pref = preferred_model_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    {
        let mut prov_guard = state.active_provider.lock().await;
        *prov_guard = target_provider;
        let mut key_guard = state.active_key.lock().await;
        *key_guard = Some(key.clone());
    }

    // Reuse existing live context for this (provider, workspace) so switching projects/providers
    // never interrupts background streaming threads in other contexts!
    if !force {
        let existing_info = {
            let mut map = state.contexts.lock().await;
            if let Some(existing) = map.get_mut(&key) {
                let child_alive = match existing.provider {
                    AgentProvider::Antigravity => {
                        let workers_alive = {
                            let wmap = existing.agy_workers.lock().await;
                            wmap.values().any(|w| !w.closed.load(Ordering::SeqCst))
                        };
                        let ctrl_alive = {
                            let cguard = existing.agy_control_worker.lock().await;
                            cguard
                                .as_ref()
                                .map(|w| !w.closed.load(Ordering::SeqCst))
                                .unwrap_or(false)
                        };
                        workers_alive || ctrl_alive
                    }
                    AgentProvider::Codex => match existing.child.as_mut() {
                        Some(c) => matches!(c.try_wait(), Ok(None)),
                        None => false,
                    },
                    AgentProvider::Claude => true,
                };
                if child_alive && existing.auto_approve == approve {
                    if let Some(ref pref) = normalized_pref {
                        if is_model_available(&existing.models, pref) {
                            existing.default_model_id = pref.clone();
                        }
                    }
                    let mut info = existing.to_session_info();
                    let active_thread_model = {
                        let tmap = existing.thread_models.lock().await;
                        tmap.get(&existing.session_id).cloned()
                    };
                    if let Some(m) = active_thread_model.filter(|s| !s.is_empty()) {
                        info.current_model_id = m;
                    }
                    Some(info)
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(info) = existing_info {
            return Ok(info);
        }
    }

    // Stop previous process ONLY for this specific (provider, workspace) key
    let prev = {
        let mut map = state.contexts.lock().await;
        map.remove(&key)
    };
    let prev_default_model = prev
        .as_ref()
        .map(|p| p.default_model_id.clone())
        .filter(|s| !s.is_empty());
    if let Some(existing) = prev {
        existing.shutdown_async().await;
    }
    {
        let mut owners = state.session_owners.lock().await;
        owners.retain(|_, v| v != &key);
    }

    let (mut proc, mut info) = match target_provider {
        AgentProvider::Antigravity => start_antigravity_acp(app, workspace_dir, approve).await?,
        AgentProvider::Codex => start_codex_app_server(app, workspace_dir, approve).await?,
        AgentProvider::Claude => start_claude_session(workspace_dir, approve).await?,
    };

    let desired_model = normalized_pref.or(prev_default_model);
    if let Some(ref target) = desired_model {
        if is_model_available(&info.models, target) {
            match target_provider {
                AgentProvider::Antigravity => {
                    let worker = {
                        let wmap = proc.agy_workers.lock().await;
                        wmap.get(&info.session_id).cloned()
                    };
                    if let Some(w) = worker {
                        if let Some(applied) = apply_agy_worker_model(
                            &w,
                            &info.session_id,
                            target,
                            &info.models,
                            &info.current_model_id,
                        )
                        .await
                        {
                            info.current_model_id = applied.clone();
                            proc.default_model_id = applied;
                        }
                    } else {
                        info.current_model_id = target.clone();
                        proc.default_model_id = target.clone();
                    }
                }
                AgentProvider::Codex | AgentProvider::Claude => {
                    info.current_model_id = target.clone();
                    proc.default_model_id = target.clone();
                }
            }
        }
    }
    if !info.session_id.is_empty() && !info.current_model_id.is_empty() {
        let mut tmap = proc.thread_models.lock().await;
        tmap.insert(info.session_id.clone(), info.current_model_id.clone());
    }

    state.register_session(&info.session_id, &key).await;
    let displaced = {
        let mut map = state.contexts.lock().await;
        map.insert(key, proc)
    };
    if let Some(old) = displaced {
        old.shutdown_async().await;
    }

    Ok(info)
}

#[tauri::command]
pub async fn acp_new_session(
    app: AppHandle,
    state: State<'_, AcpState>,
    workspace_dir: String,
    model_id: Option<String>,
    reuse_session_id: Option<String>,
) -> Result<AcpSessionInfo, String> {
    let (
        ctx_key,
        provider,
        stdin,
        pending,
        id,
        agent_name,
        agent_version,
        auto_approve,
        models,
        default_model_id,
        tier_name,
        authenticated,
        account_email,
        thread_models,
        agy_workers,
        agy_control_worker,
    ) = {
        let active_prov = *state.active_provider.lock().await;
        let ws_key = make_context_key(active_prov, &workspace_dir);
        let fallback_key = state.resolve_key(None).await;
        let map = state.contexts.lock().await;
        let key = if map.contains_key(&ws_key) {
            ws_key
        } else {
            fallback_key.ok_or("Agent not started")?
        };
        let proc = map.get(&key).ok_or("Agent not started")?;
        (
            key,
            proc.provider,
            proc.stdin.clone(),
            Arc::clone(&proc.pending),
            proc.next_id.fetch_add(1, Ordering::SeqCst),
            proc.agent_name.clone(),
            proc.agent_version.clone(),
            proc.auto_approve,
            proc.models.clone(),
            proc.default_model_id.clone(),
            proc.tier_name.clone(),
            proc.authenticated,
            proc.account_email.clone(),
            Arc::clone(&proc.thread_models),
            Arc::clone(&proc.agy_workers),
            Arc::clone(&proc.agy_control_worker),
        )
    };

    let target_model = model_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .filter(|s| is_model_available(&models, s))
        .unwrap_or_else(|| default_model_id.clone());

    let reuse_sid = reuse_session_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let info = match provider {
        AgentProvider::Antigravity => {
            // Fast path 1 (Clear Chat): reuse the idle worker of the cleared session.
            // Fast path 2 (New Parallel Thread): take the pre-warmed spare worker from agy_control_worker (~15ms vs ~1500ms cold spawn).
            let mut took_spare = false;
            let recycled_worker = if let Some(ref old_sid) = reuse_sid {
                let mut map = agy_workers.lock().await;
                if map.get(old_sid).map(|w| w.is_idle()).unwrap_or(false) {
                    map.remove(old_sid)
                } else {
                    None
                }
            } else {
                let mut ctrl = agy_control_worker.lock().await;
                if ctrl.as_ref().map(|w| w.is_idle()).unwrap_or(false) {
                    took_spare = true;
                    ctrl.take()
                } else {
                    None
                }
            };

            let (worker, w_name, w_ver, sess_res) = if let Some(w) = recycled_worker {
                match w
                    .request(
                        "session/new",
                        json!({
                            "cwd": workspace_dir,
                            "mcpServers": []
                        }),
                    )
                    .await
                {
                    Ok(v) => (w, agent_name.clone(), agent_version.clone(), v),
                    Err(_) => {
                        w.kill_async().await;
                        let (fresh, wn, wv) =
                            AgyWorker::spawn(app.clone(), &workspace_dir, auto_approve, None).await?;
                        let v = match fresh
                            .request(
                                "session/new",
                                json!({
                                    "cwd": workspace_dir,
                                    "mcpServers": []
                                }),
                            )
                            .await
                        {
                            Ok(v) => v,
                            Err(e) => {
                                fresh.kill_async().await;
                                return Err(e);
                            }
                        };
                        (fresh, wn, wv, v)
                    }
                }
            } else {
                // Spawn a dedicated agy acp worker process for every parallel thread so multiple
                // threads execute concurrently without blocking each other (just like Antigravity).
                let (fresh, wn, wv) =
                    AgyWorker::spawn(app.clone(), &workspace_dir, auto_approve, None).await?;
                let v = match fresh
                    .request(
                        "session/new",
                        json!({
                            "cwd": workspace_dir,
                            "mcpServers": []
                        }),
                    )
                    .await
                {
                    Ok(v) => v,
                    Err(e) => {
                        fresh.kill_async().await;
                        return Err(e);
                    }
                };
                (fresh, wn, wv, v)
            };

            if took_spare {
                prewarm_agy_control_worker(
                    app.clone(),
                    workspace_dir.clone(),
                    auto_approve,
                    Arc::clone(&agy_control_worker),
                );
            }

            if let Some(ref old_sid) = reuse_sid {
                let mut map = thread_models.lock().await;
                map.remove(old_sid);
                let mut owners = state.session_owners.lock().await;
                owners.remove(old_sid);
            }

            let mut info = parse_session_info(
                &sess_res,
                if w_name.is_empty() { &agent_name } else { &w_name },
                if w_ver.is_empty() { &agent_version } else { &w_ver },
            );
            if !info.session_id.is_empty() {
                if !target_model.is_empty() {
                    if let Some(applied) = apply_agy_worker_model(
                        &worker,
                        &info.session_id,
                        &target_model,
                        &info.models,
                        &info.current_model_id,
                    )
                    .await
                    {
                        info.current_model_id = applied;
                    }
                }
                if !info.current_model_id.is_empty() {
                    let mut map = thread_models.lock().await;
                    map.insert(info.session_id.clone(), info.current_model_id.clone());
                }
                worker.set_session_tag(info.session_id.clone()).await;
                insert_agy_worker_capped(&agy_workers, info.session_id.clone(), worker).await;
            } else {
                worker.kill_async().await;
            }
            info
        }
        AgentProvider::Codex => {
            let stdin = stdin.ok_or("Agent stdin unavailable")?;
            let approval_policy = if auto_approve { "never" } else { "on-request" };
            let sandbox = if auto_approve {
                "danger-full-access"
            } else {
                "workspace-write"
            };
            let thread_res = send_request(
                &stdin,
                &pending,
                id,
                "thread/start",
                json!({
                    "cwd": workspace_dir,
                    "model": if target_model.is_empty() { Value::Null } else { json!(target_model) },
                    "approvalPolicy": approval_policy,
                    "sandbox": sandbox
                }),
            )
            .await?;
            let session_id = thread_res["thread"]["id"]
                .as_str()
                .unwrap_or("")
                .to_string();
            let current_model_id = if !target_model.is_empty() {
                target_model.clone()
            } else {
                thread_res["model"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .unwrap_or(default_model_id)
            };
            if !session_id.is_empty() && !current_model_id.is_empty() {
                let mut map = thread_models.lock().await;
                map.insert(session_id.clone(), current_model_id.clone());
            }
            AcpSessionInfo {
                provider: AgentProvider::Codex.as_str().to_string(),
                session_id,
                models,
                current_model_id,
                agent_name,
                agent_version,
                tier_name,
                authenticated,
                account_email,
            }
        }
        AgentProvider::Claude => {
            let session_id = generate_uuid_v4();
            let current_model_id = if target_model.is_empty() {
                "default".to_string()
            } else {
                target_model.clone()
            };
            {
                let mut map = thread_models.lock().await;
                map.insert(session_id.clone(), current_model_id.clone());
            }
            AcpSessionInfo {
                provider: AgentProvider::Claude.as_str().to_string(),
                session_id,
                models,
                current_model_id,
                agent_name,
                agent_version,
                tier_name,
                authenticated,
                account_email,
            }
        }
    };

    state.register_session(&info.session_id, &ctx_key).await;
    {
        let mut map = state.contexts.lock().await;
        if let Some(proc) = map.get_mut(&ctx_key) {
            proc.session_id = info.session_id.clone();
            if !info.models.is_empty() && proc.models.is_empty() {
                proc.models = info.models.clone();
            }
            if !target_model.is_empty() && info.current_model_id == target_model {
                proc.default_model_id = target_model;
            }
        }
    }

    Ok(info)
}

#[tauri::command]
pub async fn acp_list_sessions(
    app: AppHandle,
    state: State<'_, AcpState>,
    workspace_dir: Option<String>,
    open_projects: Option<Vec<String>>,
    include_all: Option<bool>,
) -> Result<Vec<AcpSessionSummary>, String> {
    let projects_list = open_projects.unwrap_or_default();
    let show_all = include_all.unwrap_or(false);
    let (provider, stdin, pending, id, default_ws, auto_approve, agy_workers, agy_control_worker) = {
        let active_prov = *state.active_provider.lock().await;
        let ws_key = workspace_dir
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(|ws| make_context_key(active_prov, ws));
        let fallback_key = state.resolve_key(None).await;
        let map = state.contexts.lock().await;
        let key = match ws_key {
            Some(ref k) if map.contains_key(k) => k.clone(),
            _ => fallback_key.ok_or("Agent not started")?,
        };
        let proc = map.get(&key).ok_or("Agent not started")?;
        (
            proc.provider,
            proc.stdin.clone(),
            Arc::clone(&proc.pending),
            proc.next_id.fetch_add(1, Ordering::SeqCst),
            proc.workspace_dir.clone(),
            proc.auto_approve,
            Arc::clone(&proc.agy_workers),
            Arc::clone(&proc.agy_control_worker),
        )
    };

    match provider {
        AgentProvider::Antigravity => {
            // Query without exact cwd filter so multi-project common-ancestor and sibling-project
            // threads are never dropped by agy acp's exact-string cwd matching; filter below.
            let params = json!({});

            // Pick an idle worker so listing history never blocks on streaming threads
            let idle_worker = {
                let map = agy_workers.lock().await;
                map.values().find(|w| w.is_idle()).cloned()
            };
            let mut ephemeral_worker: Option<Arc<AgyWorker>> = None;
            let worker = if let Some(w) = idle_worker {
                w
            } else {
                let existing_ctrl = {
                    let guard = agy_control_worker.lock().await;
                    guard.as_ref().filter(|w| w.is_idle()).cloned()
                };
                if let Some(w) = existing_ctrl {
                    w
                } else {
                    let ws = workspace_dir
                        .as_deref()
                        .filter(|d| !d.trim().is_empty())
                        .unwrap_or(&default_ws);
                    let (w, _, _) = AgyWorker::spawn(app, ws, auto_approve, None).await?;
                    let occupied = {
                        let mut guard = agy_control_worker.lock().await;
                        let live = guard
                            .as_ref()
                            .map(|e| !e.closed.load(Ordering::SeqCst))
                            .unwrap_or(false);
                        if live {
                            true
                        } else {
                            *guard = Some(Arc::clone(&w));
                            false
                        }
                    };
                    if occupied {
                        ephemeral_worker = Some(Arc::clone(&w));
                    }
                    w
                }
            };

            let res_result = worker.request("session/list", params).await;
            if let Some(eph) = ephemeral_worker {
                eph.kill_async().await;
            }
            let res = res_result?;

            let mut sessions: Vec<AcpSessionSummary> = res["sessions"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| {
                            let session_id = item["sessionId"].as_str()?.to_string();
                            let cwd = item["cwd"].as_str().unwrap_or("").to_string();
                            if !show_all
                                && !session_matches_workspace(
                                    &cwd,
                                    workspace_dir.as_deref(),
                                    &projects_list,
                                )
                            {
                                return None;
                            }
                            let title = item["title"]
                                .as_str()
                                .map(sanitize_session_title)
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| "Untitled thread".to_string());
                            let updated_at = item["updatedAt"].as_str().unwrap_or("").to_string();
                            Some(AcpSessionSummary {
                                session_id,
                                cwd,
                                title,
                                updated_at,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();

            sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
            Ok(sessions)
        }
        AgentProvider::Codex => {
            let stdin = stdin.ok_or("Agent stdin unavailable")?;
            let params = json!({
                "limit": 50,
                "sortKey": "updated_at",
                "sortDirection": "desc"
            });

            let res = send_request(&stdin, &pending, id, "thread/list", params).await?;

            let mut sessions: Vec<AcpSessionSummary> = res["data"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| {
                            let session_id = item["id"].as_str()?.to_string();
                            let cwd = item["cwd"].as_str().unwrap_or("").to_string();
                            if !show_all
                                && !session_matches_workspace(
                                    &cwd,
                                    workspace_dir.as_deref(),
                                    &projects_list,
                                )
                            {
                                return None;
                            }
                            let name_clean = item["name"]
                                .as_str()
                                .map(sanitize_session_title)
                                .unwrap_or_default();
                            let preview_clean = item["preview"]
                                .as_str()
                                .map(sanitize_session_title)
                                .unwrap_or_default();
                            let title = if !name_clean.is_empty() {
                                name_clean
                            } else if !preview_clean.is_empty() {
                                preview_clean
                            } else {
                                "Untitled thread".to_string()
                            };
                            let updated_secs = item["updatedAt"].as_i64().unwrap_or(0);
                            let updated_at = unix_secs_to_iso8601(updated_secs);
                            Some(AcpSessionSummary {
                                session_id,
                                cwd,
                                title,
                                updated_at,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();

            sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
            Ok(sessions)
        }
        AgentProvider::Claude => {
            let ws = workspace_dir;
            tokio::task::spawn_blocking(move || {
                list_claude_sessions(ws.as_deref(), &projects_list, show_all)
            })
            .await
            .map_err(|e| format!("Failed listing Claude sessions: {}", e))
        }
    }
}

#[tauri::command]
pub async fn acp_load_session(
    app: AppHandle,
    state: State<'_, AcpState>,
    workspace_dir: String,
    session_id: String,
    preferred_model_id: Option<String>,
) -> Result<AcpSessionInfo, String> {
    let (
        ctx_key,
        provider,
        stdin,
        pending,
        id,
        agent_name,
        agent_version,
        auto_approve,
        models,
        default_model_id,
        tier_name,
        authenticated,
        account_email,
        thread_models,
        claude_started_sessions,
        agy_workers,
    ) = {
        let active_prov = *state.active_provider.lock().await;
        let owner_key = state.resolve_key(Some(&session_id)).await;
        let ws_key = make_context_key(active_prov, &workspace_dir);
        let fallback_key = state.resolve_key(None).await;
        let map = state.contexts.lock().await;
        let key = if let Some(k) = owner_key.filter(|k| map.contains_key(k)) {
            k
        } else if map.contains_key(&ws_key) {
            ws_key
        } else if let Some(k) = fallback_key.filter(|k| map.contains_key(k)) {
            k
        } else {
            return Err("Agent not started".to_string());
        };
        let proc = map.get(&key).ok_or("Agent not started")?;
        (
            key,
            proc.provider,
            proc.stdin.clone(),
            Arc::clone(&proc.pending),
            proc.next_id.fetch_add(1, Ordering::SeqCst),
            proc.agent_name.clone(),
            proc.agent_version.clone(),
            proc.auto_approve,
            proc.models.clone(),
            proc.default_model_id.clone(),
            proc.tier_name.clone(),
            proc.authenticated,
            proc.account_email.clone(),
            Arc::clone(&proc.thread_models),
            Arc::clone(&proc.claude_started_sessions),
            Arc::clone(&proc.agy_workers),
        )
    };

    let info = match provider {
        AgentProvider::Antigravity => {
            // Reuse existing worker for this session or spawn a dedicated one so loading
            // history never interrupts or waits for other running threads.
            let existing = {
                let map = agy_workers.lock().await;
                map.get(&session_id).filter(|w| !w.closed.load(Ordering::SeqCst)).cloned()
            };
            let worker = if let Some(w) = existing {
                w
            } else {
                let (w, _, _) = AgyWorker::spawn(
                    app.clone(),
                    &workspace_dir,
                    auto_approve,
                    Some(session_id.clone()),
                )
                .await?;
                insert_agy_worker_capped(&agy_workers, session_id.clone(), Arc::clone(&w)).await;
                w
            };

            let sess_res = worker
                .request(
                    "session/load",
                    json!({
                        "sessionId": session_id,
                        "cwd": workspace_dir,
                        "mcpServers": []
                    }),
                )
                .await?;

            let mut info = parse_session_info(&sess_res, &agent_name, &agent_version);
            if info.session_id.is_empty() {
                info.session_id = session_id;
            }
            let saved_thread_model = {
                let map = thread_models.lock().await;
                map.get(&info.session_id).cloned()
            };
            let target_model = saved_thread_model
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    preferred_model_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
                .or_else(|| {
                    if default_model_id.is_empty() {
                        None
                    } else {
                        Some(default_model_id.clone())
                    }
                });
            if let Some(ref target) = target_model {
                if let Some(applied) = apply_agy_worker_model(
                    &worker,
                    &info.session_id,
                    target,
                    &info.models,
                    &info.current_model_id,
                )
                .await
                {
                    info.current_model_id = applied;
                }
            }
            if !info.session_id.is_empty() && !info.current_model_id.is_empty() {
                let mut map = thread_models.lock().await;
                map.insert(info.session_id.clone(), info.current_model_id.clone());
            }
            info
        }
        AgentProvider::Codex => {
            let stdin = stdin.ok_or("Agent stdin unavailable")?;
            let approval_policy = if auto_approve { "never" } else { "on-request" };
            let sandbox = if auto_approve {
                "danger-full-access"
            } else {
                "workspace-write"
            };
            let res = send_request(
                &stdin,
                &pending,
                id,
                "thread/resume",
                json!({
                    "threadId": session_id,
                    "cwd": workspace_dir,
                    "approvalPolicy": approval_policy,
                    "sandbox": sandbox
                }),
            )
            .await?;

            let mut turns = res["thread"]["turns"]
                .as_array()
                .cloned()
                .unwrap_or_default();

            if turns.is_empty() {
                let read_id = {
                    let key = state.resolve_key(Some(&session_id)).await;
                    let map = state.contexts.lock().await;
                    key.and_then(|k| map.get(&k))
                        .map(|p| p.next_id.fetch_add(1, Ordering::SeqCst))
                        .unwrap_or(id + 1)
                };
                if let Ok(read_res) = send_request(
                    &stdin,
                    &pending,
                    read_id,
                    "thread/read",
                    json!({
                        "threadId": session_id,
                        "includeTurns": true
                    }),
                )
                .await
                {
                    if let Some(arr) = read_res["thread"]["turns"].as_array() {
                        turns = arr.clone();
                    }
                }
            }

            replay_codex_turns(&app, &session_id, &turns);

            let saved_thread_model = {
                let map = thread_models.lock().await;
                map.get(&session_id).cloned()
            };
            let current_model_id = saved_thread_model
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    preferred_model_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| is_model_available(&models, s))
                        .map(str::to_string)
                })
                .or_else(|| {
                    if is_model_available(&models, &default_model_id) {
                        Some(default_model_id.clone())
                    } else {
                        None
                    }
                })
                .or_else(|| {
                    res["model"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string())
                })
                .unwrap_or(default_model_id);
            if !current_model_id.is_empty() {
                let mut map = thread_models.lock().await;
                map.insert(session_id.clone(), current_model_id.clone());
            }

            AcpSessionInfo {
                provider: AgentProvider::Codex.as_str().to_string(),
                session_id,
                models,
                current_model_id,
                agent_name,
                agent_version,
                tier_name,
                authenticated,
                account_email,
            }
        }
        AgentProvider::Claude => {
            let app_clone = app.clone();
            let ws_clone = workspace_dir.clone();
            let sid_clone = session_id.clone();
            let _last_model = tokio::task::spawn_blocking(move || {
                replay_claude_session_file(&app_clone, &ws_clone, &sid_clone)
            })
            .await
            .ok()
            .flatten();

            {
                let mut started = claude_started_sessions.lock().await;
                started.insert(session_id.clone());
            }

            let current_model_id = {
                let mut map = thread_models.lock().await;
                let resolved = map
                    .get(&session_id)
                    .cloned()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| {
                        preferred_model_id
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| is_model_available(&models, s))
                            .map(str::to_string)
                    })
                    .unwrap_or_else(|| default_model_id.clone());
                if !resolved.is_empty() {
                    map.insert(session_id.clone(), resolved.clone());
                }
                resolved
            };

            AcpSessionInfo {
                provider: AgentProvider::Claude.as_str().to_string(),
                session_id,
                models,
                current_model_id,
                agent_name,
                agent_version,
                tier_name,
                authenticated,
                account_email,
            }
        }
    };

    state.register_session(&info.session_id, &ctx_key).await;
    {
        let mut map = state.contexts.lock().await;
        if let Some(proc) = map.get_mut(&ctx_key) {
            proc.session_id = info.session_id.clone();
        }
    }

    Ok(info)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineImageAttachment {
    pub mime_type: String,
    pub data_base64: String,
}

pub fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((bytes.len() + 2) / 3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

pub fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity((input.len() * 3) / 4);
    let mut chunk = [0u8; 4];
    let mut len = 0usize;
    for b in input.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\n' | b'\r' | b' ' | b'\t' => continue,
            _ => return None,
        };
        chunk[len] = v;
        len += 1;
        if len == 4 {
            out.push((chunk[0] << 2) | (chunk[1] >> 4));
            out.push((chunk[1] << 4) | (chunk[2] >> 2));
            out.push((chunk[2] << 6) | chunk[3]);
            len = 0;
        }
    }
    if len >= 2 {
        out.push((chunk[0] << 2) | (chunk[1] >> 4));
    }
    if len >= 3 {
        out.push((chunk[1] << 4) | (chunk[2] >> 2));
    }
    Some(out)
}

pub fn image_mime_for_path(path: &str) -> Option<&'static str> {
    let lower = path.to_lowercase();
    if lower.ends_with(".png") {
        Some("image/png")
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        Some("image/jpeg")
    } else if lower.ends_with(".webp") {
        Some("image/webp")
    } else if lower.ends_with(".gif") {
        Some("image/gif")
    } else if lower.ends_with(".bmp") {
        Some("image/bmp")
    } else if lower.ends_with(".ico") {
        Some("image/x-icon")
    } else if lower.ends_with(".avif") {
        Some("image/avif")
    } else if lower.ends_with(".svg") {
        Some("image/svg+xml")
    } else if lower.ends_with(".heic") {
        Some("image/heic")
    } else if lower.ends_with(".tif") || lower.ends_with(".tiff") {
        Some("image/tiff")
    } else {
        None
    }
}

pub fn resolve_attachment_path(workspace_dir: &str, raw: &str) -> String {
    let stripped = raw.trim().strip_prefix("file://").unwrap_or(raw.trim());
    let p = Path::new(stripped);
    if p.is_absolute() || workspace_dir.trim().is_empty() {
        stripped.to_string()
    } else {
        Path::new(workspace_dir)
            .join(p)
            .to_string_lossy()
            .to_string()
    }
}

fn ext_for_mime(mime: &str) -> &'static str {
    if mime.contains("jpeg") || mime.contains("jpg") {
        "jpg"
    } else if mime.contains("webp") {
        "webp"
    } else if mime.contains("gif") {
        "gif"
    } else {
        "png"
    }
}

#[tauri::command]
pub async fn acp_prompt(
    app: AppHandle,
    state: State<'_, AcpState>,
    session_id: Option<String>,
    prompt: String,
    attached_paths: Option<Vec<String>>,
    inline_images: Option<Vec<InlineImageAttachment>>,
    cwd: Option<String>,
) -> Result<Value, String> {
    let (
        ctx_key,
        provider,
        stdin,
        pending,
        id,
        target_session_id,
        thread_models,
        active_turns,
        workspace_dir,
        claude_bin,
        auto_approve,
        claude_started_sessions,
        claude_active_pids,
        agy_workers,
        default_model_id,
    ) = {
        let key = state
            .resolve_key(session_id.as_deref())
            .await
            .ok_or("Agent not started")?;
        let map = state.contexts.lock().await;
        let proc = map.get(&key).ok_or("Agent not started")?;
        let sid = session_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| proc.session_id.clone());
        (
            key,
            proc.provider,
            proc.stdin.clone(),
            Arc::clone(&proc.pending),
            proc.next_id.fetch_add(1, Ordering::SeqCst),
            sid,
            Arc::clone(&proc.thread_models),
            Arc::clone(&proc.active_turns),
            proc.workspace_dir.clone(),
            proc.claude_bin.clone(),
            proc.auto_approve,
            Arc::clone(&proc.claude_started_sessions),
            Arc::clone(&proc.claude_active_pids),
            Arc::clone(&proc.agy_workers),
            proc.default_model_id.clone(),
        )
    };

    let effective_ws = cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&workspace_dir)
        .to_string();

    match provider {
        AgentProvider::Antigravity => {
            let existing = {
                let map = agy_workers.lock().await;
                map.get(&target_session_id)
                    .filter(|w| !w.closed.load(Ordering::SeqCst))
                    .cloned()
            };
            let worker = if let Some(w) = existing {
                w
            } else {
                // Recover seamlessly by spawning a dedicated worker and silently loading the session
                // (suppress historical replay chunks so old chat never bleeds into the new answer bubble)
                let (w, _, _) = AgyWorker::spawn(
                    app.clone(),
                    &effective_ws,
                    auto_approve,
                    Some(target_session_id.clone()),
                )
                .await?;
                let load_res = {
                    w.suppress_updates.store(true, Ordering::SeqCst);
                    let _suppress_guard = BoolResetGuard(Arc::clone(&w.suppress_updates));
                    w.request(
                        "session/load",
                        json!({
                            "sessionId": target_session_id,
                            "cwd": &effective_ws,
                            "mcpServers": []
                        }),
                    )
                    .await
                };
                let loaded_model = load_res
                    .as_ref()
                    .ok()
                    .and_then(|v| v["models"]["currentModelId"].as_str())
                    .unwrap_or("");
                let target_model = {
                    let map = thread_models.lock().await;
                    map.get(&target_session_id).cloned()
                }
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| default_model_id.clone());
                if !target_model.is_empty() {
                    let _ = apply_agy_worker_model(
                        &w,
                        &target_session_id,
                        &target_model,
                        &[],
                        loaded_model,
                    )
                    .await;
                }
                insert_agy_worker_capped(&agy_workers, target_session_id.clone(), Arc::clone(&w))
                    .await;
                w
            };

            let mut prompt_blocks: Vec<Value> = Vec::new();
            let mut path_refs: Vec<String> = Vec::new();

            if let Some(paths) = attached_paths {
                for raw_p in paths {
                    let p = resolve_attachment_path(&effective_ws, &raw_p);
                    path_refs.push(format!("@[{}]", p));
                    if let Some(mime) = image_mime_for_path(&p) {
                        if let Ok(meta) = tokio::fs::metadata(&p).await {
                            if meta.len() <= 20 * 1024 * 1024 {
                                if let Ok(bytes) = tokio::fs::read(&p).await {
                                    let encoded = tokio::task::spawn_blocking(move || encode_base64(&bytes))
                                        .await
                                        .unwrap_or_default();
                                    if !encoded.is_empty() {
                                        prompt_blocks.push(json!({
                                            "type": "image",
                                            "mimeType": mime,
                                            "data": encoded
                                        }));
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if let Some(imgs) = inline_images {
                for img in imgs.into_iter().take(MAX_INLINE_IMAGES) {
                    if img.data_base64.len() <= MAX_INLINE_IMAGE_B64_LEN {
                        prompt_blocks.push(json!({
                            "type": "image",
                            "mimeType": img.mime_type,
                            "data": img.data_base64
                        }));
                    }
                }
            }

            let final_text = if path_refs.is_empty() {
                prompt
            } else {
                format!("{}\n{}", path_refs.join(" "), prompt)
            };

            prompt_blocks.insert(
                0,
                json!({
                    "type": "text",
                    "text": final_text
                }),
            );

            worker
                .request(
                    "session/prompt",
                    json!({
                        "sessionId": target_session_id,
                        "prompt": prompt_blocks
                    }),
                )
                .await
        }
        AgentProvider::Codex => {
            let stdin = stdin.ok_or("Agent stdin unavailable")?;
            let mut input_items: Vec<Value> = Vec::new();
            let mut path_refs: Vec<String> = Vec::new();
            let mut temp_files = TempFilesGuard(Vec::new());

            if let Some(paths) = attached_paths {
                for raw_p in paths {
                    let p = resolve_attachment_path(&effective_ws, &raw_p);
                    if image_mime_for_path(&p).is_some() {
                        input_items.push(json!({
                            "type": "localImage",
                            "path": p
                        }));
                    } else {
                        path_refs.push(format!("@[{}]", p));
                    }
                }
            }

            if let Some(imgs) = inline_images {
                for (idx, img) in imgs.into_iter().take(MAX_INLINE_IMAGES).enumerate() {
                    if img.data_base64.len() > MAX_INLINE_IMAGE_B64_LEN {
                        continue;
                    }
                    let b64 = img.data_base64;
                    let ext = ext_for_mime(&img.mime_type);
                    let decoded = tokio::task::spawn_blocking(move || decode_base64(&b64))
                        .await
                        .ok()
                        .flatten();
                    if let Some(bytes) = decoded {
                        let tmp = std::env::temp_dir().join(format!(
                            "matchbox-codex-img-{}-{}-{}.{}",
                            std::process::id(),
                            id,
                            idx,
                            ext
                        ));
                        if tokio::fs::write(&tmp, bytes).await.is_ok() {
                            input_items.push(json!({
                                "type": "localImage",
                                "path": tmp.to_string_lossy().to_string()
                            }));
                            temp_files.0.push(tmp);
                        }
                    }
                }
            }

            let final_text = if path_refs.is_empty() {
                prompt
            } else {
                format!("{}\n{}", path_refs.join(" "), prompt)
            };

            input_items.insert(
                0,
                json!({
                    "type": "text",
                    "text": final_text,
                    "text_elements": []
                }),
            );

            let selected_model = {
                let map = thread_models.lock().await;
                map.get(&target_session_id).cloned()
            };

            let (done_tx, done_rx) = oneshot::channel();
            {
                let mut map = active_turns.lock().await;
                map.insert(
                    target_session_id.clone(),
                    ActiveCodexTurn {
                        turn_id: None,
                        cancel_requested: false,
                        done_tx: Some(done_tx),
                    },
                );
            }

            struct ActiveTurnGuard {
                active_turns: Arc<Mutex<HashMap<String, ActiveCodexTurn>>>,
                sid: String,
                active: bool,
            }
            impl Drop for ActiveTurnGuard {
                fn drop(&mut self) {
                    if !self.active {
                        return;
                    }
                    if let Ok(mut map) = self.active_turns.try_lock() {
                        map.remove(&self.sid);
                        return;
                    }
                    let turns = Arc::clone(&self.active_turns);
                    let sid = self.sid.clone();
                    tokio::spawn(async move {
                        let mut map = turns.lock().await;
                        map.remove(&sid);
                    });
                }
            }
            let mut turn_guard = ActiveTurnGuard {
                active_turns: Arc::clone(&active_turns),
                sid: target_session_id.clone(),
                active: true,
            };

            let mut params = json!({
                "threadId": target_session_id,
                "input": input_items
            });
            if let Some(m) = selected_model.filter(|s| !s.is_empty()) {
                params["model"] = json!(m);
            }

            let start_res = send_request(&stdin, &pending, id, "turn/start", params).await;
            let start_val = match start_res {
                Ok(v) => v,
                Err(e) => {
                    let mut map = active_turns.lock().await;
                    map.remove(&target_session_id);
                    turn_guard.active = false;
                    return Err(e);
                }
            };

            if let Some(turn_id) = start_val["turn"]["id"].as_str() {
                let should_interrupt = {
                    let mut map = active_turns.lock().await;
                    if let Some(active) = map.get_mut(&target_session_id) {
                        active.turn_id = Some(turn_id.to_string());
                        active.cancel_requested
                    } else {
                        false
                    }
                };
                if should_interrupt {
                    let interrupt_id = {
                        let map = state.contexts.lock().await;
                        map.get(&ctx_key)
                            .map(|p| p.next_id.fetch_add(1, Ordering::SeqCst))
                            .unwrap_or_else(|| id.wrapping_add(1))
                    };
                    let _ = send_request(
                        &stdin,
                        &pending,
                        interrupt_id,
                        "turn/interrupt",
                        json!({
                            "threadId": target_session_id,
                            "turnId": turn_id
                        }),
                    )
                    .await;
                }
            }

            let result = match done_rx.await {
                Ok(res) => res,
                Err(_) => Err("Codex turn interrupted before completion".to_string()),
            };
            turn_guard.active = false;
            let _ = temp_files;
            result
        }
        AgentProvider::Claude => {
            let mut path_refs: Vec<String> = Vec::new();
            let mut image_paths: Vec<String> = Vec::new();
            let mut temp_files = TempFilesGuard(Vec::new());

            if let Some(paths) = attached_paths {
                for raw_p in paths {
                    let p = resolve_attachment_path(&effective_ws, &raw_p);
                    if image_mime_for_path(&p).is_some() {
                        image_paths.push(p);
                    } else {
                        path_refs.push(format!("@[{}]", p));
                    }
                }
            }

            if let Some(imgs) = inline_images {
                for (idx, img) in imgs.into_iter().take(MAX_INLINE_IMAGES).enumerate() {
                    if img.data_base64.len() > MAX_INLINE_IMAGE_B64_LEN {
                        continue;
                    }
                    let b64 = img.data_base64;
                    let ext = ext_for_mime(&img.mime_type);
                    let decoded = tokio::task::spawn_blocking(move || decode_base64(&b64))
                        .await
                        .ok()
                        .flatten();
                    if let Some(bytes) = decoded {
                        let tmp = std::env::temp_dir().join(format!(
                            "matchbox-claude-img-{}-{}-{}.{}",
                            std::process::id(),
                            id,
                            idx,
                            ext
                        ));
                        if tokio::fs::write(&tmp, bytes).await.is_ok() {
                            image_paths.push(tmp.to_string_lossy().to_string());
                            temp_files.0.push(tmp);
                        }
                    }
                }
            }

            let mut header_parts: Vec<String> = Vec::new();
            if !path_refs.is_empty() {
                header_parts.push(path_refs.join(" "));
            }
            if !image_paths.is_empty() {
                let list = image_paths
                    .iter()
                    .map(|p| format!("- {}", p))
                    .collect::<Vec<_>>()
                    .join("\n");
                header_parts.push(format!(
                    "Attached image file(s) (please use the Read tool to view them):\n{}",
                    list
                ));
            }
            let final_text = if header_parts.is_empty() {
                prompt
            } else {
                format!("{}\n\n{}", header_parts.join("\n"), prompt)
            };

            let selected_model = {
                let map = thread_models.lock().await;
                map.get(&target_session_id).cloned()
            };

            let already_started = {
                let started = claude_started_sessions.lock().await;
                started.contains(&target_session_id)
            };
            let should_resume = if already_started {
                true
            } else {
                let ws_c = effective_ws.clone();
                let sid_c = target_session_id.clone();
                tokio::task::spawn_blocking(move || {
                    find_claude_session_file(&ws_c, &sid_c).is_some()
                })
                .await
                .unwrap_or(false)
            };

            let bin = if claude_bin.is_empty() {
                resolve_claude_bin()
            } else {
                claude_bin
            };

            let mut cmd = Command::new(&bin);
            crate::deps::configure_tokio_command(&mut cmd);
            cmd.args([
                "-p",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
            ]);
            if auto_approve {
                cmd.args(["--permission-mode", "bypassPermissions"]);
            }
            if let Some(m) = selected_model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "default")
            {
                cmd.args(["--model", m]);
            }
            if should_resume {
                cmd.args(["--resume", &target_session_id]);
            } else {
                cmd.args(["--session-id", &target_session_id]);
            }

            cmd.current_dir(&effective_ws)
                .env("PATH", build_enriched_path())
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);

            let mut child = cmd
                .spawn()
                .map_err(|e| format!("Không thể chạy Claude CLI ('{}'): {}", bin, e))?;

            let my_pid = child.id();
            if let Some(pid) = my_pid {
                crate::deps::register_managed_pid(pid);
                let displaced_pid = {
                    let mut pids = claude_active_pids.lock().await;
                    pids.insert(target_session_id.clone(), pid)
                };
                if let Some(old_pid) = displaced_pid {
                    if old_pid != pid {
                        crate::deps::kill_pid_async(old_pid, true).await;
                    }
                }
            }

            struct ClaudePidGuard {
                pids: Arc<Mutex<HashMap<String, u32>>>,
                sid: String,
                my_pid: Option<u32>,
            }
            impl Drop for ClaudePidGuard {
                fn drop(&mut self) {
                    let Some(pid) = self.my_pid else {
                        return;
                    };
                    crate::deps::unregister_managed_pid(pid);
                    if let Ok(mut map) = self.pids.try_lock() {
                        if map.get(&self.sid) == Some(&pid) {
                            map.remove(&self.sid);
                        }
                        return;
                    }
                    let pids = Arc::clone(&self.pids);
                    let sid = self.sid.clone();
                    tokio::spawn(async move {
                        let mut map = pids.lock().await;
                        if map.get(&sid) == Some(&pid) {
                            map.remove(&sid);
                        }
                    });
                }
            }
            let _pid_guard = ClaudePidGuard {
                pids: Arc::clone(&claude_active_pids),
                sid: target_session_id.clone(),
                my_pid,
            };

            let stdout = child.stdout.take();
            let stderr = child.stderr.take();
            // Write stdin concurrently AFTER taking stdout/stderr to prevent OS pipe deadlock
            let stdin_task = child.stdin.take().map(|mut child_stdin| {
                tokio::spawn(async move {
                    let _ = child_stdin.write_all(final_text.as_bytes()).await;
                    let _ = child_stdin.flush().await;
                    drop(child_stdin);
                })
            });

            let err_task = tokio::spawn(async move {
                let mut tail: Vec<String> = Vec::new();
                if let Some(err) = stderr {
                    let mut reader = BufReader::new(err);
                    let mut buf = Vec::with_capacity(512);
                    while let Ok(Some(line)) =
                        crate::deps::read_bounded_line(&mut reader, &mut buf, MAX_ACP_LOG_LINE_BYTES)
                            .await
                    {
                        if !line.trim().is_empty() {
                            tail.push(line);
                            if tail.len() > 8 {
                                tail.remove(0);
                            }
                        }
                    }
                }
                tail.join("\n")
            });

            let mut streamed_text_in_msg = false;
            let mut result_error: Option<String> = None;
            let mut coalescer = StreamDeltaCoalescer::new(app.clone());

            if let Some(out) = stdout {
                let mut reader = BufReader::new(out);
                let mut buf = Vec::with_capacity(4096);
                let mut total_read = 0usize;
                loop {
                    let maybe_line = if let Some(deadline) = coalescer.flush_deadline() {
                        tokio::select! {
                            biased;
                            res = crate::deps::read_bounded_line_resumable(
                                &mut reader,
                                &mut buf,
                                &mut total_read,
                                MAX_ACP_LINE_BYTES,
                            ) => res,
                            _ = tokio::time::sleep_until(deadline) => {
                                coalescer.flush();
                                continue;
                            }
                        }
                    } else {
                        crate::deps::read_bounded_line_resumable(
                            &mut reader,
                            &mut buf,
                            &mut total_read,
                            MAX_ACP_LINE_BYTES,
                        )
                        .await
                    };

                    let Ok(Some(line)) = maybe_line else {
                        break;
                    };
                    if line.trim().is_empty() {
                        continue;
                    }
                    let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };

                    match msg["type"].as_str().unwrap_or("") {
                        "system" => {
                            if msg["subtype"].as_str() == Some("init") {
                                let mut started = claude_started_sessions.lock().await;
                                started.insert(target_session_id.clone());
                            }
                        }
                        "stream_event" => {
                            let ev = &msg["event"];
                            match ev["type"].as_str().unwrap_or("") {
                                "message_start" => {
                                    coalescer.flush();
                                    streamed_text_in_msg = false;
                                    if let Some(usage) = ev["message"]["usage"].as_object() {
                                        let used = usage
                                            .get("input_tokens")
                                            .and_then(|v| v.as_u64())
                                            .unwrap_or(0)
                                            + usage
                                                .get("cache_creation_input_tokens")
                                                .and_then(|v| v.as_u64())
                                                .unwrap_or(0)
                                            + usage
                                                .get("cache_read_input_tokens")
                                                .and_then(|v| v.as_u64())
                                                .unwrap_or(0);
                                        if used > 0 {
                                            emit_acp_chunk(
                                                &app,
                                                &target_session_id,
                                                json!({
                                                    "sessionUpdate": "usage_update",
                                                    "used": used,
                                                    "size": 200000
                                                }),
                                            );
                                        }
                                    }
                                }
                                "content_block_start" => {
                                    let cb = &ev["content_block"];
                                    if cb["type"].as_str() == Some("tool_use") {
                                        coalescer.flush();
                                        let call_id = cb["id"]
                                            .as_str()
                                            .unwrap_or("tool")
                                            .to_string();
                                        let name = cb["name"].as_str().unwrap_or("Tool");
                                        let (title, kind) =
                                            describe_claude_tool(name, &cb["input"]);
                                        emit_acp_chunk(
                                            &app,
                                            &target_session_id,
                                            json!({
                                                "sessionUpdate": "tool_call",
                                                "toolCallId": call_id,
                                                "title": title,
                                                "status": "in_progress",
                                                "kind": kind
                                            }),
                                        );
                                    }
                                }
                                "content_block_delta" => {
                                    let delta = &ev["delta"];
                                    match delta["type"].as_str().unwrap_or("") {
                                        "text_delta" => {
                                            if let Some(txt) =
                                                delta["text"].as_str().filter(|s| !s.is_empty())
                                            {
                                                streamed_text_in_msg = true;
                                                coalescer.push(
                                                    &target_session_id,
                                                    "agent_message_chunk",
                                                    txt,
                                                );
                                            }
                                        }
                                        "thinking_delta" => {
                                            if let Some(th) =
                                                delta["thinking"].as_str().filter(|s| !s.is_empty())
                                            {
                                                coalescer.push(
                                                    &target_session_id,
                                                    "agent_thought_chunk",
                                                    th,
                                                );
                                            }
                                        }
                                        _ => {}
                                    }
                                }
                                _ => {}
                            }
                        }
                        "assistant" => {
                            coalescer.flush();
                            if let Some(arr) = msg["message"]["content"].as_array() {
                                for block in arr {
                                    match block["type"].as_str().unwrap_or("") {
                                        "tool_use" => {
                                            let call_id = block["id"]
                                                .as_str()
                                                .unwrap_or("tool")
                                                .to_string();
                                            let name = block["name"].as_str().unwrap_or("Tool");
                                            if name.eq_ignore_ascii_case("TodoWrite") {
                                                if let Some(entries) =
                                                    extract_claude_todo_entries(&block["input"])
                                                {
                                                    emit_acp_chunk(
                                                        &app,
                                                        &target_session_id,
                                                        json!({
                                                            "sessionUpdate": "plan",
                                                            "entries": entries
                                                        }),
                                                    );
                                                }
                                            }
                                            let (title, kind) =
                                                describe_claude_tool(name, &block["input"]);
                                            emit_acp_chunk(
                                                &app,
                                                &target_session_id,
                                                json!({
                                                    "sessionUpdate": "tool_call_update",
                                                    "toolCallId": call_id,
                                                    "title": title,
                                                    "status": "in_progress",
                                                    "kind": kind
                                                }),
                                            );
                                        }
                                        "text" if !streamed_text_in_msg => {
                                            if let Some(txt) =
                                                block["text"].as_str().filter(|s| !s.is_empty())
                                            {
                                                emit_acp_chunk(
                                                    &app,
                                                    &target_session_id,
                                                    json!({
                                                        "sessionUpdate": "agent_message_chunk",
                                                        "content": { "type": "text", "text": txt }
                                                    }),
                                                );
                                            }
                                        }
                                        _ => {}
                                    }
                                }
                            }
                            if let Some(usage) = msg["message"]["usage"].as_object() {
                                let used = usage
                                    .get("input_tokens")
                                    .and_then(|v| v.as_u64())
                                    .unwrap_or(0)
                                    + usage
                                        .get("cache_creation_input_tokens")
                                        .and_then(|v| v.as_u64())
                                        .unwrap_or(0)
                                    + usage
                                        .get("cache_read_input_tokens")
                                        .and_then(|v| v.as_u64())
                                        .unwrap_or(0)
                                    + usage
                                        .get("output_tokens")
                                        .and_then(|v| v.as_u64())
                                        .unwrap_or(0);
                                if used > 0 {
                                    emit_acp_chunk(
                                        &app,
                                        &target_session_id,
                                        json!({
                                            "sessionUpdate": "usage_update",
                                            "used": used,
                                            "size": 200000
                                        }),
                                    );
                                }
                            }
                            streamed_text_in_msg = false;
                        }
                        "user" => {
                            coalescer.flush();
                            if let Some(arr) = msg["message"]["content"].as_array() {
                                for block in arr {
                                    if block["type"].as_str() == Some("tool_result") {
                                        if let Some(call_id) = block["tool_use_id"].as_str() {
                                            let is_err =
                                                block["is_error"].as_bool().unwrap_or(false);
                                            emit_acp_chunk(
                                                &app,
                                                &target_session_id,
                                                json!({
                                                    "sessionUpdate": "tool_call_update",
                                                    "toolCallId": call_id,
                                                    "status": if is_err { "failed" } else { "completed" }
                                                }),
                                            );
                                        }
                                    }
                                }
                            }
                        }
                        "result" => {
                            coalescer.flush();
                            if msg["is_error"].as_bool().unwrap_or(false) {
                                let err_msg = msg["result"]
                                    .as_str()
                                    .filter(|s| !s.trim().is_empty())
                                    .unwrap_or("Claude turn failed")
                                    .to_string();
                                result_error = Some(err_msg);
                            }
                        }
                        _ => {}
                    }
                }
            }

            coalescer.flush();
            if let Some(t) = stdin_task {
                t.abort();
            }
            let status = child.wait().await;
            {
                let mut started = claude_started_sessions.lock().await;
                started.insert(target_session_id.clone());
            }
            let err_str = tokio::time::timeout(Duration::from_secs(2), err_task)
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();

            let _ = temp_files;

            if let Some(err) = result_error {
                return Err(err);
            }
            match status {
                Ok(s) if s.success() => Ok(json!({ "status": "completed" })),
                Ok(s) => {
                    if !err_str.is_empty() {
                        Err(err_str)
                    } else {
                        Err(format!("Claude exited with status {:?}", s.code()))
                    }
                }
                Err(e) => Err(format!("Failed waiting for Claude: {}", e)),
            }
        }
    }
}

#[tauri::command]
pub async fn acp_cancel(
    state: State<'_, AcpState>,
    session_id: Option<String>,
) -> Result<(), String> {
    let (provider, stdin, pending, id, target_session_id, active_turns, claude_active_pids, agy_workers) = {
        let key = state
            .resolve_key(session_id.as_deref())
            .await
            .ok_or("Agent not started")?;
        let map = state.contexts.lock().await;
        let proc = map.get(&key).ok_or("Agent not started")?;
        let sid = session_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| proc.session_id.clone());
        (
            proc.provider,
            proc.stdin.clone(),
            Arc::clone(&proc.pending),
            proc.next_id.fetch_add(1, Ordering::SeqCst),
            sid,
            Arc::clone(&proc.active_turns),
            Arc::clone(&proc.claude_active_pids),
            Arc::clone(&proc.agy_workers),
        )
    };

    match provider {
        AgentProvider::Antigravity => {
            let worker = {
                let map = agy_workers.lock().await;
                map.get(&target_session_id).cloned()
            };
            if let Some(w) = worker {
                w.notify("session/cancel", json!({ "sessionId": target_session_id }))
                    .await
            } else if let Some(stdin) = stdin {
                let notif = json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": target_session_id }
                });
                send_raw(&stdin, &notif).await
            } else {
                Ok(())
            }
        }
        AgentProvider::Codex => {
            let stdin = stdin.ok_or("Agent stdin unavailable")?;
            let turn_id = {
                let mut map = active_turns.lock().await;
                if let Some(active) = map.get_mut(&target_session_id) {
                    if let Some(ref tid) = active.turn_id {
                        Some(tid.clone())
                    } else {
                        active.cancel_requested = true;
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(tid) = turn_id {
                let _ = send_request(
                    &stdin,
                    &pending,
                    id,
                    "turn/interrupt",
                    json!({
                        "threadId": target_session_id,
                        "turnId": tid
                    }),
                )
                .await;
            }
            Ok(())
        }
        AgentProvider::Claude => {
            let pid = {
                let mut map = claude_active_pids.lock().await;
                map.remove(&target_session_id)
            };
            if let Some(pid) = pid {
                crate::deps::kill_pid_async(pid, false).await;
            }
            Ok(())
        }
    }
}

#[tauri::command]
pub async fn acp_set_model(
    state: State<'_, AcpState>,
    session_id: Option<String>,
    model_id: String,
) -> Result<(), String> {
    let (ctx_key, provider, stdin, pending, id, target_session_id, thread_models, agy_workers) = {
        let key = state
            .resolve_key(session_id.as_deref())
            .await
            .ok_or("Agent not started")?;
        let map = state.contexts.lock().await;
        let proc = map.get(&key).ok_or("Agent not started")?;
        let sid = session_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| proc.session_id.clone());
        (
            key,
            proc.provider,
            proc.stdin.clone(),
            Arc::clone(&proc.pending),
            proc.next_id.fetch_add(1, Ordering::SeqCst),
            sid,
            Arc::clone(&proc.thread_models),
            Arc::clone(&proc.agy_workers),
        )
    };

    match provider {
        AgentProvider::Antigravity => {
            let worker = {
                let map = agy_workers.lock().await;
                map.get(&target_session_id)
                    .filter(|w| !w.closed.load(Ordering::SeqCst))
                    .cloned()
            };
            if let Some(w) = worker {
                let _ = w
                    .request(
                        "session/set_model",
                        json!({
                            "sessionId": target_session_id,
                            "modelId": model_id
                        }),
                    )
                    .await?;
            } else if let Some(stdin) = stdin {
                let _ = send_request(
                    &stdin,
                    &pending,
                    id,
                    "session/set_model",
                    json!({
                        "sessionId": target_session_id,
                        "modelId": model_id
                    }),
                )
                .await?;
            }
        }
        AgentProvider::Codex | AgentProvider::Claude => {}
    }

    {
        let mut map = state.contexts.lock().await;
        if let Some(proc) = map.get_mut(&ctx_key) {
            proc.default_model_id = model_id.clone();
        }
    }
    if !target_session_id.is_empty() {
        let mut map = thread_models.lock().await;
        map.insert(target_session_id, model_id);
    }
    Ok(())
}

#[tauri::command]
pub async fn acp_close_session(
    state: State<'_, AcpState>,
    session_id: String,
) -> Result<(), String> {
    let (agy_workers, thread_models, claude_active_pids, claude_started_sessions) = {
        let Some(key) = state.resolve_key(Some(&session_id)).await else {
            return Ok(());
        };
        let map = state.contexts.lock().await;
        let Some(proc) = map.get(&key) else {
            return Ok(());
        };
        (
            Arc::clone(&proc.agy_workers),
            Arc::clone(&proc.thread_models),
            Arc::clone(&proc.claude_active_pids),
            Arc::clone(&proc.claude_started_sessions),
        )
    };

    let worker = {
        let mut map = agy_workers.lock().await;
        map.remove(&session_id)
    };
    if let Some(w) = worker {
        w.kill_async().await;
    }
    {
        let mut map = thread_models.lock().await;
        map.remove(&session_id);
    }
    {
        let mut started = claude_started_sessions.lock().await;
        started.remove(&session_id);
    }
    let pid_to_kill = {
        let mut pids = claude_active_pids.lock().await;
        pids.remove(&session_id)
    };
    if let Some(pid) = pid_to_kill {
        crate::deps::kill_pid_async(pid, false).await;
    }
    {
        let mut owners = state.session_owners.lock().await;
        owners.remove(&session_id);
    }
    Ok(())
}

#[tauri::command]
pub async fn acp_stop(state: State<'_, AcpState>) -> Result<(), String> {
    let procs: Vec<AcpProcess> = {
        let mut map = state.contexts.lock().await;
        map.drain().map(|(_, p)| p).collect()
    };
    for proc in procs {
        proc.shutdown_async().await;
    }
    {
        let mut owners = state.session_owners.lock().await;
        owners.clear();
    }
    Ok(())
}

pub fn parse_agy_login_status(stdout: &str, stderr: &str, success: bool) -> (bool, String, String) {
    let raw = if !stdout.trim().is_empty() {
        stdout.trim()
    } else {
        stderr.trim()
    };
    let lower = raw.to_ascii_lowercase();
    let logged_in = success && !lower.contains("not signed in") && !lower.contains("not logged in");

    // Extract email from e.g. "Signed in as user@gmail.com (Google OAuth)."
    let mut email = String::new();
    for token in raw.split_whitespace() {
        let cleaned = token
            .trim_matches(|c: char| matches!(c, '(' | ')' | '.' | ',' | ';' | '"' | '\'' | '<' | '>'));
        if let Some((local, domain)) = cleaned.split_once('@') {
            if !local.is_empty() && domain.contains('.') && !domain.ends_with('.') {
                email = cleaned.to_string();
                break;
            }
        }
    }

    (logged_in, email, raw.to_string())
}

async fn fetch_agy_login_status() -> Option<(bool, String, String)> {
    let agy_bin = resolve_agy_bin();
    let mut cmd = Command::new(&agy_bin);
    crate::deps::configure_tokio_command(&mut cmd);
    let fut = cmd
        .args(["login", "--status"])
        .env("PATH", build_enriched_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output();

    let output = tokio::time::timeout(Duration::from_secs(6), fut)
        .await
        .ok()?
        .ok()?;
    let out = String::from_utf8_lossy(&output.stdout).to_string();
    let err = String::from_utf8_lossy(&output.stderr).to_string();
    Some(parse_agy_login_status(&out, &err, output.status.success()))
}

#[tauri::command]
pub async fn acp_auth_status(
    state: State<'_, AcpState>,
    provider: Option<String>,
) -> Result<AuthStatusInfo, String> {
    let target = match provider {
        Some(p) => AgentProvider::parse(Some(p)),
        None => *state.active_provider.lock().await,
    };

    match target {
        AgentProvider::Antigravity => {
            let live_meta = {
                let map = state.contexts.lock().await;
                map.values()
                    .find(|p| p.provider == AgentProvider::Antigravity)
                    .map(|p| {
                        (
                            p.tier_name.clone(),
                            p.agent_name.clone(),
                            p.agent_version.clone(),
                        )
                    })
            };

            let cli_status = fetch_agy_login_status().await;
            let (cli_logged_in, email, cli_detail) = cli_status.unwrap_or((false, String::new(), String::new()));

            if let Some((tier_name, agent_name, agent_version)) = live_meta {
                let agent_label = format!("{} {}", agent_name, agent_version).trim().to_string();
                return Ok(AuthStatusInfo {
                    provider: "antigravity".to_string(),
                    authenticated: true,
                    plan: if tier_name.is_empty() {
                        "Google Account".to_string()
                    } else {
                        tier_name
                    },
                    email,
                    detail: if !agent_label.is_empty() {
                        agent_label
                    } else {
                        cli_detail
                    },
                });
            }

            Ok(AuthStatusInfo {
                provider: "antigravity".to_string(),
                authenticated: cli_logged_in,
                plan: if cli_logged_in {
                    "Google Account".to_string()
                } else {
                    "Chưa đăng nhập".to_string()
                },
                email,
                detail: if !cli_detail.is_empty() {
                    cli_detail
                } else {
                    "Antigravity ACP".to_string()
                },
            })
        }
        AgentProvider::Codex => {
            let live_rpc = {
                let map = state.contexts.lock().await;
                map.values()
                    .find(|p| p.provider == AgentProvider::Codex)
                    .and_then(|p| {
                        Some((
                            p.stdin.clone()?,
                            Arc::clone(&p.pending),
                            p.next_id.fetch_add(1, Ordering::SeqCst),
                        ))
                    })
            };

            if let Some((stdin, pending, id)) = live_rpc {
                if let Ok(res) = send_request(&stdin, &pending, id, "account/read", json!({})).await
                {
                    let (authenticated, plan, email) = parse_codex_account(&res);
                    return Ok(AuthStatusInfo {
                        provider: "codex".to_string(),
                        authenticated,
                        plan,
                        email: email.clone(),
                        detail: if authenticated {
                            if email.is_empty() {
                                "Đã đăng nhập Codex".to_string()
                            } else {
                                email
                            }
                        } else {
                            "Chưa đăng nhập OpenAI / ChatGPT".to_string()
                        },
                    });
                }
            }

            let codex_bin = resolve_codex_bin();
            let mut status_cmd = Command::new(&codex_bin);
            crate::deps::configure_tokio_command(&mut status_cmd);
            status_cmd
                .args(["login", "status"])
                .env("PATH", build_enriched_path())
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let output = run_cmd_output_timeout(
                &mut status_cmd,
                CLI_ONESHOT_TIMEOUT_SECS,
                "codex login status",
            )
            .await?;

            let out = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let detail = if !out.is_empty() { out } else { err };
            let logged_in = output.status.success()
                && !detail.to_ascii_lowercase().contains("not logged in");

            Ok(AuthStatusInfo {
                provider: "codex".to_string(),
                authenticated: logged_in,
                plan: if logged_in {
                    "Codex Account".to_string()
                } else {
                    "Chưa đăng nhập".to_string()
                },
                email: String::new(),
                detail,
            })
        }
        AgentProvider::Claude => {
            let claude_bin = resolve_claude_bin();
            let mut status_cmd = Command::new(&claude_bin);
            crate::deps::configure_tokio_command(&mut status_cmd);
            status_cmd
                .args(["auth", "status"])
                .env("PATH", build_enriched_path())
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let output = run_cmd_output_timeout(
                &mut status_cmd,
                CLI_ONESHOT_TIMEOUT_SECS,
                "claude auth status",
            )
            .await?;

            let out = String::from_utf8_lossy(&output.stdout).to_string();
            let err = String::from_utf8_lossy(&output.stderr).to_string();
            let (authenticated, plan, email, detail) =
                parse_claude_auth_status(&out, &err, output.status.success());

            Ok(AuthStatusInfo {
                provider: "claude".to_string(),
                authenticated,
                plan,
                email,
                detail,
            })
        }
    }
}

#[tauri::command]
pub async fn acp_logout(
    state: State<'_, AcpState>,
    provider: Option<String>,
) -> Result<(), String> {
    let target = match provider {
        Some(p) => AgentProvider::parse(Some(p)),
        None => *state.active_provider.lock().await,
    };

    // Stop all contexts belonging to this provider
    let (removed_keys, to_stop): (HashSet<String>, Vec<AcpProcess>) = {
        let mut map = state.contexts.lock().await;
        let keys: Vec<String> = map
            .iter()
            .filter(|(_, p)| p.provider == target)
            .map(|(k, _)| k.clone())
            .collect();
        let key_set: HashSet<String> = keys.iter().cloned().collect();
        let procs = keys.into_iter().filter_map(|k| map.remove(&k)).collect();
        (key_set, procs)
    };
    {
        let mut owners = state.session_owners.lock().await;
        owners.retain(|_, v| !removed_keys.contains(v));
    }
    for proc in to_stop {
        proc.shutdown_async().await;
    }

    match target {
        AgentProvider::Antigravity => {
            let mut c = Command::new(resolve_agy_bin());
            crate::deps::configure_tokio_command(&mut c);
            c.arg("logout")
                .env("PATH", build_enriched_path())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let _ = run_cmd_output_timeout(&mut c, CLI_ONESHOT_TIMEOUT_SECS, "agy logout").await;
        }
        AgentProvider::Codex => {
            let mut c = Command::new(resolve_codex_bin());
            crate::deps::configure_tokio_command(&mut c);
            c.arg("logout")
                .env("PATH", build_enriched_path())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let _ = run_cmd_output_timeout(&mut c, CLI_ONESHOT_TIMEOUT_SECS, "codex logout").await;
        }
        AgentProvider::Claude => {
            let mut c = Command::new(resolve_claude_bin());
            crate::deps::configure_tokio_command(&mut c);
            c.args(["auth", "logout"])
                .env("PATH", build_enriched_path())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let _ = run_cmd_output_timeout(&mut c, CLI_ONESHOT_TIMEOUT_SECS, "claude auth logout").await;
        }
    }

    Ok(())
}

#[tauri::command]
pub async fn acp_login(
    app: AppHandle,
    state: State<'_, AcpState>,
    no_browser: Option<bool>,
    provider: Option<String>,
    codex_mode: Option<String>,
    api_key: Option<String>,
) -> Result<String, String> {
    let target = match provider {
        Some(p) => AgentProvider::parse(Some(p)),
        None => *state.active_provider.lock().await,
    };

    // Cancel any previous in-flight login process (release lock before killing)
    let old_login_pid = {
        let mut pid_guard = state.login_pid.lock().await;
        let old = pid_guard.take();
        let mut stdin_guard = state.login_stdin.lock().await;
        *stdin_guard = None;
        old
    };
    if let Some(old_pid) = old_login_pid {
        crate::deps::kill_pid_async(old_pid, true).await;
    }

    let (bin, mut cmd, initial_stdin_payload) = match target {
        AgentProvider::Antigravity => {
            let agy_bin = resolve_agy_bin();
            let mut c = Command::new(&agy_bin);
            c.arg("login");
            if no_browser.unwrap_or(false) {
                c.arg("--no-browser");
            }
            (agy_bin, c, None)
        }
        AgentProvider::Codex => {
            let codex_bin = resolve_codex_bin();
            let mut c = Command::new(&codex_bin);
            c.arg("login");
            let mode = codex_mode
                .as_deref()
                .unwrap_or(if no_browser.unwrap_or(false) {
                    "device"
                } else {
                    "chatgpt"
                });
            let payload = match mode {
                "apiKey" => {
                    let key = api_key
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or("Vui lòng nhập OpenAI API Key")?
                        .to_string();
                    c.arg("--with-api-key");
                    Some(format!("{}\n", key))
                }
                "device" => {
                    c.arg("--device-auth");
                    None
                }
                _ => None,
            };
            (codex_bin, c, payload)
        }
        AgentProvider::Claude => {
            let claude_bin = resolve_claude_bin();
            let mut c = Command::new(&claude_bin);
            c.args(["auth", "login"]);
            if codex_mode.as_deref() == Some("console") {
                c.arg("--console");
            }
            (claude_bin, c, None)
        }
    };

    crate::deps::configure_tokio_command(&mut cmd);
    let mut child = cmd
        .env("PATH", build_enriched_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("Failed launching '{} login': {}", bin, e))?;

    let my_pid = child.id();
    if let Some(pid) = my_pid {
        crate::deps::register_managed_pid(pid);
        let mut pid_guard = state.login_pid.lock().await;
        *pid_guard = Some(pid);
    }
    if let Some(mut stdin) = child.stdin.take() {
        if let Some(payload) = initial_stdin_payload {
            let _ = stdin.write_all(payload.as_bytes()).await;
            let _ = stdin.flush().await;
            drop(stdin);
        } else {
            let mut stdin_guard = state.login_stdin.lock().await;
            *stdin_guard = Some(Arc::new(Mutex::new(stdin)));
        }
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let app_out = app.clone();
    let out_task = tokio::spawn(async move {
        let mut collected = Vec::new();
        if let Some(out) = stdout {
            let mut reader = BufReader::new(out);
            let mut buf = Vec::with_capacity(512);
            while let Ok(Some(line)) =
                crate::deps::read_bounded_line(&mut reader, &mut buf, MAX_ACP_LOG_LINE_BYTES).await
            {
                if !line.trim().is_empty() {
                    let _ = app_out.emit("acp-auth-log", &line);
                    collected.push(line);
                    if collected.len() > 200 {
                        collected.remove(0);
                    }
                }
            }
        }
        collected.join("\n")
    });

    let app_err = app.clone();
    let err_task = tokio::spawn(async move {
        let mut collected = Vec::new();
        if let Some(err) = stderr {
            let mut reader = BufReader::new(err);
            let mut buf = Vec::with_capacity(512);
            while let Ok(Some(line)) =
                crate::deps::read_bounded_line(&mut reader, &mut buf, MAX_ACP_LOG_LINE_BYTES).await
            {
                if !line.trim().is_empty() {
                    let _ = app_err.emit("acp-auth-log", &line);
                    collected.push(line);
                    if collected.len() > 200 {
                        collected.remove(0);
                    }
                }
            }
        }
        collected.join("\n")
    });

    let status = child
        .wait()
        .await
        .map_err(|e| format!("Failed waiting for login: {}", e))?;

    if let Some(pid) = my_pid {
        crate::deps::unregister_managed_pid(pid);
    }
    {
        let mut pid_guard = state.login_pid.lock().await;
        if *pid_guard == my_pid {
            *pid_guard = None;
            let mut stdin_guard = state.login_stdin.lock().await;
            *stdin_guard = None;
        }
    }

    let out_str = tokio::time::timeout(Duration::from_secs(2), out_task)
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or_default();
    let err_str = tokio::time::timeout(Duration::from_secs(2), err_task)
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or_default();

    if status.success() {
        Ok(if out_str.is_empty() {
            "Signed in successfully.".to_string()
        } else {
            out_str
        })
    } else {
        Err(if !err_str.is_empty() {
            err_str
        } else if !out_str.is_empty() {
            out_str
        } else {
            "Sign-in was cancelled or failed.".to_string()
        })
    }
}

#[tauri::command]
pub async fn acp_submit_login_code(
    state: State<'_, AcpState>,
    code: String,
) -> Result<(), String> {
    let stdin = {
        let guard = state.login_stdin.lock().await;
        guard
            .as_ref()
            .cloned()
            .ok_or("No active login session waiting for code")?
    };

    let mut payload = code.trim().to_string();
    payload.push('\n');
    let mut guard = stdin.lock().await;
    guard
        .write_all(payload.as_bytes())
        .await
        .map_err(|e| format!("Failed sending code: {}", e))?;
    guard
        .flush()
        .await
        .map_err(|e| format!("Failed flushing code: {}", e))?;
    Ok(())
}

#[tauri::command]
pub async fn acp_cancel_login(state: State<'_, AcpState>) -> Result<(), String> {
    let pid_to_kill = {
        let mut pid_guard = state.login_pid.lock().await;
        let pid = pid_guard.take();
        let mut stdin_guard = state.login_stdin.lock().await;
        *stdin_guard = None;
        pid
    };
    if let Some(pid) = pid_to_kill {
        crate::deps::kill_pid_async(pid, true).await;
    }
    Ok(())
}

pub fn build_codex_quota_group(name: String, snap: &Value) -> Option<QuotaGroup> {
    let mut buckets = Vec::new();
    for (slot, key) in [("primary", "primary"), ("secondary", "secondary")] {
        let w = &snap[key];
        if w.is_null() || !w.is_object() {
            continue;
        }
        let used = w["usedPercent"].as_f64();
        let remaining_percent = used.map(|u| (100.0 - u).round().clamp(0.0, 100.0) as u32);
        let mins = w["windowDurationMins"].as_i64().unwrap_or(0);
        let window = if mins >= 6_000 {
            "weekly".to_string()
        } else if mins > 0 && mins <= 600 {
            "5h".to_string()
        } else if slot == "primary" {
            "5h".to_string()
        } else {
            "weekly".to_string()
        };
        let reset_time = w["resetsAt"]
            .as_i64()
            .filter(|&t| t > 0)
            .map(unix_secs_to_iso8601);

        buckets.push(QuotaBucket {
            id: format!("{}-{}", name, slot),
            name: if window == "5h" {
                "5-Hour Limit".to_string()
            } else {
                "Weekly Limit".to_string()
            },
            window,
            remaining_percent,
            reset_time,
            description: None,
        });
    }

    if buckets.is_empty() {
        return None;
    }

    Some(QuotaGroup {
        name,
        description: String::new(),
        buckets,
    })
}

#[tauri::command]
pub async fn acp_fetch_quota(
    state: State<'_, AcpState>,
    provider: Option<String>,
) -> Result<AccountQuotaResponse, String> {
    let target = match provider {
        Some(p) => AgentProvider::parse(Some(p)),
        None => *state.active_provider.lock().await,
    };

    if target == AgentProvider::Claude {
        let claude_bin = resolve_claude_bin();
        let mut status_cmd = Command::new(&claude_bin);
        crate::deps::configure_tokio_command(&mut status_cmd);
        status_cmd
            .args(["auth", "status"])
            .env("PATH", build_enriched_path())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let output = run_cmd_output_timeout(
            &mut status_cmd,
            CLI_ONESHOT_TIMEOUT_SECS,
            "claude auth status",
        )
        .await;

        let desc = match output {
            Ok(o) => {
                let out_s = String::from_utf8_lossy(&o.stdout).to_string();
                let err_s = String::from_utf8_lossy(&o.stderr).to_string();
                let (ok, plan, email, _) = parse_claude_auth_status(&out_s, &err_s, o.status.success());
                if ok {
                    if email.is_empty() {
                        format!("{} (Claude CLI chưa cung cấp API quota %)", plan)
                    } else {
                        format!("{} • {} (Claude CLI chưa cung cấp API quota %)", plan, email)
                    }
                } else {
                    "Claude chưa đăng nhập".to_string()
                }
            }
            Err(_) => "Claude CLI chưa được cài đặt".to_string(),
        };

        return Ok(AccountQuotaResponse {
            description: desc,
            groups: vec![],
        });
    }

    if target == AgentProvider::Codex {
        let live_rpc = {
            let map = state.contexts.lock().await;
            map.values()
                .find(|p| p.provider == AgentProvider::Codex)
                .and_then(|p| {
                    Some((
                        p.stdin.clone()?,
                        Arc::clone(&p.pending),
                        p.next_id.fetch_add(1, Ordering::SeqCst),
                    ))
                })
        };

        let Some((stdin, pending, id)) = live_rpc else {
            return Ok(AccountQuotaResponse {
                description: "Codex chưa kết nối".to_string(),
                groups: vec![],
            });
        };

        let res = send_request(&stdin, &pending, id, "account/rateLimits/read", json!({})).await?;
        let mut groups = Vec::new();

        if let Some(map) = res["rateLimitsByLimitId"].as_object() {
            for (k, v) in map {
                let label = v["limitName"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(k.as_str())
                    .to_string();
                if let Some(grp) = build_codex_quota_group(label, v) {
                    groups.push(grp);
                }
            }
        }
        if groups.is_empty() && res["rateLimits"].is_object() {
            let label = res["rateLimits"]["limitName"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("Codex")
                .to_string();
            if let Some(grp) = build_codex_quota_group(label, &res["rateLimits"]) {
                groups.push(grp);
            }
        }

        return Ok(AccountQuotaResponse {
            description: "Codex Rate Limits".to_string(),
            groups,
        });
    }

    let agy_bin = resolve_agy_bin();
    let mut usage_cmd = Command::new(&agy_bin);
    crate::deps::configure_tokio_command(&mut usage_cmd);
    usage_cmd
        .args(["usage", "--json"])
        .env("PATH", build_enriched_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let output = run_cmd_output_timeout(&mut usage_cmd, CLI_ONESHOT_TIMEOUT_SECS, "agy usage --json")
        .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "Failed to fetch quota".to_string()
        } else {
            stderr
        });
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: Value = serde_json::from_str(stdout.trim())
        .map_err(|e| format!("Invalid quota JSON: {}", e))?;

    let data = &parsed["command"]["data"];
    let description = data["description"].as_str().unwrap_or("").to_string();
    let groups = data["groups"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|g| {
                    let buckets = g["buckets"]
                        .as_array()
                        .map(|barr| {
                            barr.iter()
                                .map(|b| {
                                    let remaining_percent = b["remaining_fraction"]
                                        .as_f64()
                                        .map(|f| (f * 100.0).round().clamp(0.0, 100.0) as u32);
                                    QuotaBucket {
                                        id: b["id"].as_str().unwrap_or("").to_string(),
                                        name: b["name"].as_str().unwrap_or("").to_string(),
                                        window: b["window"].as_str().unwrap_or("").to_string(),
                                        remaining_percent,
                                        reset_time: b["reset_time"]
                                            .as_str()
                                            .filter(|s| !s.is_empty())
                                            .map(|s| s.to_string()),
                                        description: b["description"]
                                            .as_str()
                                            .filter(|s| !s.is_empty())
                                            .map(|s| s.to_string()),
                                    }
                                })
                                .collect()
                        })
                        .unwrap_or_default();

                    QuotaGroup {
                        name: g["name"].as_str().unwrap_or("").to_string(),
                        description: g["description"].as_str().unwrap_or("").to_string(),
                        buckets,
                    }
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(AccountQuotaResponse {
        description,
        groups,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[test]
    fn coalescer_merges_same_session_and_kind_and_flushes_on_switch() {
        let mut c = DeltaCoalescerCore::new();
        assert!(c.flush_deadline().is_none());

        assert!(c.push("s1", "agent_message_chunk", "Hello ").is_empty());
        assert!(c.flush_deadline().is_some());
        assert!(c.push("s1", "agent_message_chunk", "world").is_empty());

        // Switching kind flushes previous chunk in order
        let out = c.push("s1", "agent_thought_chunk", "thinking...");
        assert_eq!(
            out,
            vec![CoalescedDelta {
                session_id: "s1".into(),
                kind: "agent_message_chunk",
                text: "Hello world".into(),
            }]
        );

        // Switching session flushes previous chunk in order
        let out2 = c.push("s2", "agent_message_chunk", "other");
        assert_eq!(
            out2,
            vec![CoalescedDelta {
                session_id: "s1".into(),
                kind: "agent_thought_chunk",
                text: "thinking...".into(),
            }]
        );

        assert_eq!(
            c.take_flush(),
            Some(CoalescedDelta {
                session_id: "s2".into(),
                kind: "agent_message_chunk",
                text: "other".into(),
            })
        );
        assert!(c.flush_deadline().is_none());
        assert!(c.take_flush().is_none());
    }

    #[test]
    fn coalescer_flushes_immediately_at_byte_cap() {
        let mut c = DeltaCoalescerCore::new();
        let big = "a".repeat(STREAM_COALESCE_MAX_BYTES);
        let out = c.push("s1", "agent_message_chunk", &big);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].text.len(), STREAM_COALESCE_MAX_BYTES);
        assert!(c.flush_deadline().is_none());
    }

    #[test]
    fn extract_coalesceable_delta_preserves_non_standard_events() {
        let std_msg = json!({
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "hi" }
            }
        });
        assert_eq!(
            extract_coalesceable_acp_delta(&std_msg),
            Some(("s1", "agent_message_chunk", "hi"))
        );

        // Extra metadata must NOT be coalesced (forwarded verbatim)
        let extra = json!({
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "hi", "annotations": [] }
            }
        });
        assert_eq!(extract_coalesceable_acp_delta(&extra), None);

        // Tool call must NOT be coalesced
        let tool = json!({
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "t1",
                "title": "Read file"
            }
        });
        assert_eq!(extract_coalesceable_acp_delta(&tool), None);
    }

    #[tokio::test]
    async fn read_bounded_line_resumable_survives_cancellation_and_shrinks() {
        let (mut tx, rx) = tokio::io::duplex(64);
        let writer = tokio::spawn(async move {
            // Send first half of a large line, pause so select timer fires, then finish line
            let part1 = "x".repeat(40_000);
            let part2 = "y".repeat(40_000);
            tx.write_all(part1.as_bytes()).await.unwrap();
            tokio::time::sleep(Duration::from_millis(40)).await;
            tx.write_all(part2.as_bytes()).await.unwrap();
            tx.write_all(b"\nsecond\r\n").await.unwrap();
            tx.shutdown().await.unwrap();
        });

        let mut reader = BufReader::new(rx);
        let mut buf = Vec::with_capacity(4096);
        let mut total_read = 0usize;
        let mut timer_fired = false;

        let line1 = loop {
            let deadline = tokio::time::Instant::now() + Duration::from_millis(10);
            tokio::select! {
                biased;
                res = crate::deps::read_bounded_line_resumable(
                    &mut reader,
                    &mut buf,
                    &mut total_read,
                    MAX_ACP_LINE_BYTES,
                ) => {
                    break res.unwrap().unwrap();
                }
                _ = tokio::time::sleep_until(deadline) => {
                    timer_fired = true;
                }
            }
        };

        assert!(timer_fired, "select timer should have interrupted mid-line");
        assert_eq!(line1.len(), 80_000);
        assert!(line1.starts_with("xxxx"));
        assert!(line1.ends_with("yyyy"));
        // Buffer must have shrunk from >64KB back down to <= 4KB
        assert!(buf.capacity() <= 8192, "capacity stayed high: {}", buf.capacity());

        let line2 = crate::deps::read_bounded_line_resumable(
            &mut reader,
            &mut buf,
            &mut total_read,
            MAX_ACP_LINE_BYTES,
        )
        .await
        .unwrap();
        assert_eq!(line2.as_deref(), Some("second"));

        let eof = crate::deps::read_bounded_line_resumable(
            &mut reader,
            &mut buf,
            &mut total_read,
            MAX_ACP_LINE_BYTES,
        )
        .await
        .unwrap();
        assert_eq!(eof, None);
        writer.await.unwrap();
    }

    #[test]
    fn sanitize_session_title_strips_focus_and_context_metadata() {
        assert_eq!(
            sanitize_session_title(
                "[Focus project: C:\\Users\\admin\\Documents\\IDE | Open workspace folders: C:\\a, C:\\b]\nfix git gutter bug"
            ),
            "fix git gutter bug"
        );
        assert_eq!(
            sanitize_session_title(
                "[Focus project: C:\\Users\\admin\\Documents\\IDE | Open workspa..."
            ),
            ""
        );
        assert_eq!(
            sanitize_session_title(
                "Check parallel thread crash\n\n[MatchBox Context]\n[Focus project: /repo]\n[Mode: Ask / Read-Only]"
            ),
            "Check parallel thread crash"
        );
        assert_eq!(
            sanitize_session_title("@[src/App.tsx:L10-L20] refactor git status"),
            "refactor git status"
        );
        assert_eq!(
            sanitize_session_title(
                "Attached image file(s) (please use the Read tool to view them):\n- /tmp/a.png\nexplain this UI bug"
            ),
            "explain this UI bug"
        );
    }

    #[test]
    fn session_matches_workspace_rejects_home_umbrella_for_unrelated_repos() {
        let home = crate::deps::home_dir();
        if home.is_empty() {
            return;
        }
        let proj_a = Path::new(&home).join("Documents").join("IDE").to_string_lossy().to_string();
        let proj_b = Path::new(&home).join("Desktop").join("OtherApp").to_string_lossy().to_string();
        let unrelated = Path::new(&home).join("Projects").join("Secret").to_string_lossy().to_string();
        let open = vec![proj_a.clone(), proj_b];

        assert!(session_matches_workspace(&proj_a, Some(&home), &open));
        assert!(!session_matches_workspace(&unrelated, Some(&home), &open));
        assert!(!session_matches_workspace(&home, Some(&home), &open));
    }
}
