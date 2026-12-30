use super::*;

pub(super) fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn is_actionable_stderr_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    // Ignore known benign Antigravity CLI startup noise on Windows
    if lower.contains("failed to resolve geminidir")
        || lower.contains("terminal sandbox unavailable")
        || lower.contains("not reloading plugin mcp servers")
        || lower.contains("failed to load cli settings")
        || lower.contains("failed to get cs path")
    {
        return false;
    }
    let bytes = trimmed.as_bytes();
    let starts_with_glog_err = bytes.len() >= 5
        && bytes[0] == b'E'
        && bytes[1].is_ascii_digit()
        && bytes[2].is_ascii_digit()
        && bytes[3].is_ascii_digit()
        && bytes[4].is_ascii_digit();
    starts_with_glog_err
        || lower.contains("panic")
        || lower.contains("fatal")
        || lower.contains("error:")
        || lower.contains("timeout")
        || lower.contains("timed out")
        || lower.contains("rate limit")
        || lower.contains("quota")
        || lower.contains("429")
        || lower.contains("503")
}


pub(super) struct CounterGuard<'a>(pub(super) &'a AtomicUsize);

impl<'a> CounterGuard<'a> {
    pub(super) fn new(counter: &'a AtomicUsize) -> Self {
        counter.fetch_add(1, Ordering::SeqCst);
        Self(counter)
    }
}

impl Drop for CounterGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

pub(super) struct BoolResetGuard(pub(super) Arc<AtomicBool>);

impl Drop for BoolResetGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}


pub(super) fn resolve_agy_bin() -> String {
    crate::deps::resolve_agy_bin()
}

pub(super) fn resolve_codex_bin() -> String {
    crate::deps::resolve_codex_bin()
}

pub(super) fn resolve_claude_bin() -> String {
    crate::deps::resolve_claude_bin()
}

pub(super) static UUID_COUNTER: AtomicU64 = AtomicU64::new(1);

pub(super) fn splitmix64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9e3779b97f4a7c15);
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d049bb133111eb);
    x ^ (x >> 31)
}

pub(super) fn generate_uuid_v4() -> String {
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

pub(super) fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", head)
    } else {
        head
    }
}


pub(super) fn read_bounded_line_sync<R: std::io::BufRead>(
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

pub(super) const STREAM_COALESCE_WINDOW: Duration = Duration::from_millis(8);
pub(super) const STREAM_COALESCE_MAX_BYTES: usize = 4096;

#[derive(Debug, PartialEq, Eq)]
pub(super) struct CoalescedDelta {
    pub(super) session_id: String,
    pub(super) kind: &'static str,
    pub(super) text: String,
}

pub(super) struct DeltaCoalescerCore {
    pub(super) session_id: String,
    pub(super) kind: &'static str,
    pub(super) buf: String,
    pub(super) first_buffered_at: Option<tokio::time::Instant>,
}

impl DeltaCoalescerCore {
    pub(super) fn new() -> Self {
        Self {
            session_id: String::new(),
            kind: "",
            buf: String::new(),
            first_buffered_at: None,
        }
    }

    pub(super) fn flush_deadline(&self) -> Option<tokio::time::Instant> {
        self.first_buffered_at.map(|t| t + STREAM_COALESCE_WINDOW)
    }

    pub(super) fn push(&mut self, session_id: &str, kind: &'static str, text: &str) -> Vec<CoalescedDelta> {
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

    pub(super) fn take_flush(&mut self) -> Option<CoalescedDelta> {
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
pub(super) fn extract_coalesceable_acp_delta(params: &Value) -> Option<(&str, &'static str, &str)> {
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

pub(super) struct StreamDeltaCoalescer {
    pub(super) app: AppHandle,
    pub(super) core: DeltaCoalescerCore,
}

impl StreamDeltaCoalescer {
    pub(super) fn new(app: AppHandle) -> Self {
        Self {
            app,
            core: DeltaCoalescerCore::new(),
        }
    }

    pub(super) fn flush_deadline(&self) -> Option<tokio::time::Instant> {
        self.core.flush_deadline()
    }

    pub(super) fn emit_delta(&self, d: CoalescedDelta) {
        emit_acp_chunk(
            &self.app,
            &d.session_id,
            json!({
                "sessionUpdate": d.kind,
                "content": { "type": "text", "text": d.text }
            }),
        );
    }

    pub(super) fn push(&mut self, session_id: &str, kind: &'static str, text: &str) {
        for d in self.core.push(session_id, kind, text) {
            self.emit_delta(d);
        }
    }

    pub(super) fn flush(&mut self) {
        if let Some(d) = self.core.take_flush() {
            self.emit_delta(d);
        }
    }
}

pub(super) async fn run_cmd_output_timeout(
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

pub(super) fn normalize_path_for_scope(p: &str) -> String {
    let trimmed = p.trim().replace('\\', "/");
    let stripped = trimmed.trim_end_matches('/');
    if cfg!(windows) {
        stripped.to_lowercase()
    } else {
        stripped.to_string()
    }
}

pub(super) fn is_non_root_path(norm: &str) -> bool {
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

pub(super) fn is_home_umbrella(norm_ws: &str, open_projects: &[String]) -> bool {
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


pub(super) fn build_enriched_path() -> String {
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

pub(super) async fn send_raw(stdin: &Arc<Mutex<ChildStdin>>, payload: &Value) -> Result<(), String> {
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

pub(super) struct PendingRequestGuard {
    pub(super) pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    pub(super) id: u64,
    pub(super) active: bool,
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

pub(super) async fn send_request_with_timeout(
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

pub(super) async fn send_request(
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


pub(super) fn is_model_available(models: &[AcpModel], model_id: &str) -> bool {
    let trimmed = model_id.trim();
    if trimmed.is_empty() {
        return false;
    }
    models.is_empty() || models.iter().any(|m| m.model_id == trimmed)
}


pub(super) fn emit_acp_chunk(app: &AppHandle, session_id: &str, update: Value) {
    let _ = app.emit(
        "acp-update",
        json!({
            "sessionId": session_id,
            "update": update
        }),
    );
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

