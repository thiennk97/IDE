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
    pub(super) closed: Arc<AtomicBool>,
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
        self.closed.store(true, Ordering::SeqCst);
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
        self.closed.store(true, Ordering::SeqCst);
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub option_id: String,
    pub label: String,
    pub kind: String, // "allow_once" | "allow_session" | "deny"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPermissionPayload {
    pub request_id: String,
    pub provider: String,
    pub session_id: String,
    pub method: String,
    pub title: String,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_input: Option<Value>,
    pub options: Vec<PermissionOption>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionDecision {
    pub decision: String, // "allow_once" | "allow_session" | "deny"
    pub option_id: Option<String>,
}

pub(super) struct PendingPermissionEntry {
    pub(super) session_id: String,
    pub(super) tx: oneshot::Sender<PermissionDecision>,
}

#[derive(Default)]
pub(super) struct PermissionGateInner {
    pub(super) pending: HashMap<String, PendingPermissionEntry>,
    pub(super) session_auto_approve: HashSet<String>,
}

#[derive(Clone, Default)]
pub(super) struct PermissionGateHandles {
    pub(super) inner: Arc<Mutex<PermissionGateInner>>,
    pub(super) next_seq: Arc<AtomicU64>,
}

impl PermissionGateHandles {
    pub(super) async fn is_session_approved(&self, session_id: &str) -> bool {
        if session_id.trim().is_empty() {
            return false;
        }
        let guard = self.inner.lock().await;
        guard.session_auto_approve.contains(session_id)
    }

    pub(super) async fn clear_session_approval(&self, session_id: &str) {
        if session_id.trim().is_empty() {
            return;
        }
        let mut guard = self.inner.lock().await;
        guard.session_auto_approve.remove(session_id);
    }

    pub(super) async fn clear_all_approvals(&self) {
        let mut guard = self.inner.lock().await;
        guard.session_auto_approve.clear();
    }

    pub(super) async fn register(&self, session_id: &str) -> (String, oneshot::Receiver<PermissionDecision>) {
        let seq = self.next_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let request_id = format!("perm-{}", seq);
        let (tx, rx) = oneshot::channel();
        let mut guard = self.inner.lock().await;
        guard.pending.insert(
            request_id.clone(),
            PendingPermissionEntry {
                session_id: session_id.to_string(),
                tx,
            },
        );
        (request_id, rx)
    }

    pub(super) async fn register_if_not_approved(
        &self,
        session_id: &str,
    ) -> Option<(String, oneshot::Receiver<PermissionDecision>)> {
        let mut guard = self.inner.lock().await;
        if !session_id.trim().is_empty() && guard.session_auto_approve.contains(session_id) {
            return None;
        }
        let seq = self.next_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let request_id = format!("perm-{}", seq);
        let (tx, rx) = oneshot::channel();
        guard.pending.insert(
            request_id.clone(),
            PendingPermissionEntry {
                session_id: session_id.to_string(),
                tx,
            },
        );
        Some((request_id, rx))
    }

    pub(super) async fn respond(
        &self,
        request_id: &str,
        decision: String,
        option_id: Option<String>,
    ) -> bool {
        let (entry, siblings) = {
            let mut guard = self.inner.lock().await;
            let Some(primary) = guard.pending.remove(request_id) else {
                return false;
            };
            let siblings = if decision == "allow_session" {
                let is_real_sid = !primary.session_id.trim().is_empty();
                if is_real_sid {
                    guard.session_auto_approve.insert(primary.session_id.clone());
                }
                let sibling_keys: Vec<String> = guard
                    .pending
                    .iter()
                    .filter(|(_, v)| v.session_id == primary.session_id)
                    .map(|(k, _)| k.clone())
                    .collect();
                sibling_keys
                    .into_iter()
                    .filter_map(|k| guard.pending.remove(&k))
                    .collect::<Vec<_>>()
            } else {
                Vec::new()
            };
            (primary, siblings)
        };
        let _ = entry.tx.send(PermissionDecision { decision, option_id });
        for sibling in siblings {
            let _ = sibling.tx.send(PermissionDecision {
                decision: "allow_session".to_string(),
                option_id: None,
            });
        }
        true
    }

    pub(super) async fn cancel_by_request_ids(&self, ids: &[String]) {
        if ids.is_empty() {
            return;
        }
        let drained: Vec<PendingPermissionEntry> = {
            let mut guard = self.inner.lock().await;
            ids.iter().filter_map(|id| guard.pending.remove(id)).collect()
        };
        for entry in drained {
            let _ = entry.tx.send(PermissionDecision {
                decision: "cancel".to_string(),
                option_id: None,
            });
        }
    }

    pub(super) async fn cancel_for_session(&self, session_id: &str) {
        if session_id.trim().is_empty() {
            return;
        }
        let drained: Vec<PendingPermissionEntry> = {
            let mut guard = self.inner.lock().await;
            let keys: Vec<String> = guard
                .pending
                .iter()
                .filter(|(_, v)| v.session_id == session_id)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| guard.pending.remove(&k)).collect()
        };
        for entry in drained {
            let _ = entry.tx.send(PermissionDecision {
                decision: "cancel".to_string(),
                option_id: None,
            });
        }
    }

    pub(super) async fn cancel_all(&self) {
        let drained: Vec<PendingPermissionEntry> = {
            let mut guard = self.inner.lock().await;
            guard.pending.drain().map(|(_, v)| v).collect()
        };
        for entry in drained {
            let _ = entry.tx.send(PermissionDecision {
                decision: "cancel".to_string(),
                option_id: None,
            });
        }
    }

    pub(super) fn cancel_all_sync(&self) {
        if let Ok(mut guard) = self.inner.try_lock() {
            for (_, entry) in guard.pending.drain() {
                let _ = entry.tx.send(PermissionDecision {
                    decision: "cancel".to_string(),
                    option_id: None,
                });
            }
        }
    }
}

pub fn truncate_tool_value(val: &Value, max_chars: usize) -> Value {
    let mut remaining = max_chars.max(64);
    truncate_tool_value_inner(val, &mut remaining, 0)
}

fn truncate_tool_value_inner(val: &Value, remaining: &mut usize, depth: usize) -> Value {
    if depth > 6 {
        return Value::String("…".to_string());
    }
    match val {
        Value::String(s) => {
            if *remaining == 0 {
                return Value::String("…".to_string());
            }
            let char_count = s.chars().count();
            if char_count <= *remaining {
                *remaining = remaining.saturating_sub(char_count);
                Value::String(s.clone())
            } else {
                let keep = (*remaining).min(char_count);
                *remaining = 0;
                let cut: String = s.chars().take(keep).collect();
                Value::String(format!("{}… [truncated {} chars]", cut, char_count - keep))
            }
        }
        Value::Array(arr) => {
            let mut out = Vec::with_capacity(arr.len().min(64));
            for (idx, item) in arr.iter().enumerate() {
                if idx >= 64 || *remaining == 0 {
                    out.push(Value::String(format!("… [{} more items]", arr.len() - idx)));
                    break;
                }
                out.push(truncate_tool_value_inner(item, remaining, depth + 1));
            }
            Value::Array(out)
        }
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (idx, (k, v)) in map.iter().enumerate() {
                if idx >= 48 || *remaining == 0 {
                    out.insert(
                        "_truncated".to_string(),
                        Value::String(format!("{} more keys", map.len() - idx)),
                    );
                    break;
                }
                out.insert(k.clone(), truncate_tool_value_inner(v, remaining, depth + 1));
            }
            Value::Object(out)
        }
        other => other.clone(),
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
    pub(super) perm_gate: PermissionGateHandles,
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

    pub async fn register_pending_permission_for_test(
        &self,
        session_id: &str,
    ) -> (String, oneshot::Receiver<PermissionDecision>) {
        self.perm_gate.register(session_id).await
    }

    pub async fn register_permission_if_not_approved_for_test(
        &self,
        session_id: &str,
    ) -> Option<(String, oneshot::Receiver<PermissionDecision>)> {
        self.perm_gate.register_if_not_approved(session_id).await
    }

    pub async fn is_session_auto_approved(&self, session_id: &str) -> bool {
        self.perm_gate.is_session_approved(session_id).await
    }

    pub async fn clear_session_auto_approval(&self, session_id: &str) {
        self.perm_gate.clear_session_approval(session_id).await;
    }

    pub async fn cancel_pending_permissions_for_session(&self, session_id: &str) {
        self.perm_gate.cancel_for_session(session_id).await;
    }

    pub fn kill_all_sync(&self) {
        self.perm_gate.cancel_all_sync();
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

