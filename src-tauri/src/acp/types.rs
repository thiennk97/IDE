use super::*;

pub(super) const MAX_ACP_LINE_BYTES: usize = 16 * 1024 * 1024;
pub(super) const MAX_ACP_LOG_LINE_BYTES: usize = 64 * 1024;
pub(super) const MAX_JSONL_LINE_BYTES: usize = 8 * 1024 * 1024;
pub(super) const MAX_JSONL_REPLAY_LINES: usize = 4_000;
pub(super) const MAX_AGY_WORKERS: usize = 5;
pub(super) const MAX_IDLE_AGY_WORKERS: usize = 4;
pub(super) const AGY_QUOTA_CACHE_TTL_SECS: u64 = 120;
pub(super) const MAX_STDERR_TAIL_LINES: usize = 20;
pub(super) const STDERR_EMIT_THROTTLE_MS: u64 = 2000;
pub(super) const MAX_INLINE_IMAGES: usize = 10;
pub(super) const MAX_INLINE_IMAGE_B64_LEN: usize = 28 * 1024 * 1024; // ~20MB raw
pub(super) const RPC_CONTROL_TIMEOUT_SECS: u64 = 45;
pub(super) const CLI_ONESHOT_TIMEOUT_SECS: u64 = 25;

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
    pub(super) fn parse(raw: Option<String>) -> Self {
        match raw.as_deref().map(|s| s.trim().to_ascii_lowercase()) {
            Some(ref s) if s == "codex" => Self::Codex,
            Some(ref s) if s == "claude" => Self::Claude,
            _ => Self::Antigravity,
        }
    }

    pub(super) fn as_str(&self) -> &'static str {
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


pub(super) struct ActiveCodexTurn {
    pub(super) turn_id: Option<String>,
    pub(super) cancel_requested: bool,
    pub(super) done_tx: Option<oneshot::Sender<Result<Value, String>>>,
}


pub(super) struct AcpProcess {
    pub(super) provider: AgentProvider,
    pub(super) child_pid: Option<u32>,
    pub(super) child: Option<Child>,
    pub(super) stdin: Option<Arc<Mutex<ChildStdin>>>,
    pub(super) pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    pub(super) next_id: AtomicU64,
    pub(super) session_id: String,
    pub(super) workspace_dir: String,
    pub(super) claude_bin: String,
    pub(super) agent_name: String,
    pub(super) agent_version: String,
    pub(super) auto_approve: bool,
    pub(super) models: Vec<AcpModel>,
    pub(super) default_model_id: String,
    pub(super) tier_name: String,
    pub(super) authenticated: bool,
    pub(super) account_email: String,
    pub(super) thread_models: Arc<Mutex<HashMap<String, String>>>,
    pub(super) active_turns: Arc<Mutex<HashMap<String, ActiveCodexTurn>>>,
    pub(super) claude_started_sessions: Arc<Mutex<HashSet<String>>>,
    pub(super) claude_active_pids: Arc<Mutex<HashMap<String, u32>>>,
    pub(super) agy_workers: Arc<Mutex<HashMap<String, Arc<AgyWorker>>>>,
    pub(super) agy_control_worker: Arc<Mutex<Option<Arc<AgyWorker>>>>,
}

impl AcpProcess {
    pub(super) fn kill_agy_workers_sync(&self) {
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

    pub(super) async fn kill_agy_workers_async(&self) {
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

pub(super) fn make_context_key(provider: AgentProvider, workspace_dir: &str) -> String {
    let norm = workspace_dir
        .trim()
        .trim_end_matches(&['/', '\\'][..])
        .replace('\\', "/");
    #[cfg(windows)]
    let norm = norm.to_ascii_lowercase();
    format!("{}::{}", provider.as_str(), norm)
}

impl AcpProcess {
    pub(super) fn to_session_info(&self) -> AcpSessionInfo {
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

    pub(super) async fn shutdown_async(mut self) {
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

    pub(super) fn shutdown_sync(mut self) {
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
    pub(super) active_provider: Mutex<AgentProvider>,
    pub(super) active_key: Mutex<Option<String>>,
    pub(super) contexts: Mutex<HashMap<String, AcpProcess>>,
    pub(super) session_owners: Mutex<HashMap<String, String>>,
    pub(super) login_stdin: Mutex<Option<Arc<Mutex<ChildStdin>>>>,
    pub(super) login_pid: Mutex<Option<u32>>,
    pub(super) keep_awake: Arc<crate::keep_awake::KeepAwakeManager>,
    pub(super) agy_quota_cache: Mutex<Option<(std::time::Instant, AccountQuotaResponse)>>,
    pub(super) agy_quota_fetch_lock: Mutex<()>,
}

impl AcpState {
    pub(super) async fn resolve_key(&self, session_id: Option<&str>) -> Option<String> {
        if let Some(sid) = session_id.filter(|s| !s.trim().is_empty()) {
            let owners = self.session_owners.lock().await;
            if let Some(k) = owners.get(sid) {
                return Some(k.clone());
            }
        }
        self.active_key.lock().await.clone()
    }

    pub(super) async fn register_session(&self, session_id: &str, key: &str) {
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
        self.keep_awake.release_all_sync();
    }
}


#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineImageAttachment {
    pub mime_type: String,
    pub data_base64: String,
}

