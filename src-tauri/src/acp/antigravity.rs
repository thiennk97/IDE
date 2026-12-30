use super::*;

pub(super) struct AgyWorker {
    pub(super) pid: Option<u32>,
    pub(super) child: Mutex<Option<Child>>,
    pub(super) stdin: Arc<Mutex<ChildStdin>>,
    pub(super) pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    pub(super) next_id: AtomicU64,
    pub(super) in_flight: AtomicUsize,
    pub(super) last_used_ms: AtomicU64,
    pub(super) closed: Arc<AtomicBool>,
    pub(super) suppress_updates: Arc<AtomicBool>,
    pub(super) session_tag: Arc<Mutex<Option<String>>>,
    pub(super) stderr_tail: Arc<Mutex<std::collections::VecDeque<String>>>,
}


impl AgyWorker {
    pub(super) async fn spawn(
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
        let stderr_tail: Arc<Mutex<std::collections::VecDeque<String>>> =
            Arc::new(Mutex::new(std::collections::VecDeque::with_capacity(
                MAX_STDERR_TAIL_LINES,
            )));

        // Spawn stdout JSON-RPC reader
        let reader_pending = Arc::clone(&pending);
        let reader_stdin = Arc::clone(&stdin);
        let reader_closed = Arc::clone(&closed);
        let reader_suppress = Arc::clone(&suppress_updates);
        let reader_tag = Arc::clone(&session_tag);
        let reader_stderr = Arc::clone(&stderr_tail);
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
                    let detail = {
                        let tail = reader_stderr.lock().await;
                        tail.iter()
                            .rev()
                            .find(|l| is_actionable_stderr_line(l))
                            .or_else(|| tail.back())
                            .cloned()
                    };
                    let mut payload = json!({ "provider": "antigravity", "sessionId": s });
                    if let Some(d) = detail {
                        payload["detail"] = json!(d);
                    }
                    let _ = reader_app.emit("acp-disconnected", payload);
                }
            }
        });

        // Drain stderr continuously into a bounded ring buffer and emit actionable errors (throttled)
        if let Some(stderr) = stderr {
            let err_tail = Arc::clone(&stderr_tail);
            let err_tag = Arc::clone(&session_tag);
            let err_app = app.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut buf = Vec::with_capacity(1024);
                let mut last_emit_ms = 0u64;
                while let Ok(Some(line)) =
                    crate::deps::read_bounded_line(&mut reader, &mut buf, MAX_ACP_LOG_LINE_BYTES)
                        .await
                {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let short = truncate_chars(trimmed, 400);
                    {
                        let mut tail = err_tail.lock().await;
                        if tail.len() >= MAX_STDERR_TAIL_LINES {
                            tail.pop_front();
                        }
                        tail.push_back(short.clone());
                    }
                    if is_actionable_stderr_line(trimmed) {
                        let now = now_epoch_ms();
                        if now.saturating_sub(last_emit_ms) >= STDERR_EMIT_THROTTLE_MS {
                            last_emit_ms = now;
                            let sid = err_tag.lock().await.clone();
                            let _ = err_app.emit(
                                "acp-stderr",
                                json!({
                                    "provider": "antigravity",
                                    "sessionId": sid,
                                    "line": short,
                                }),
                            );
                        }
                    }
                }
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
            last_used_ms: AtomicU64::new(now_epoch_ms()),
            closed,
            suppress_updates,
            session_tag,
            stderr_tail,
        });

        Ok((worker, agent_name, agent_version))
    }

    pub(super) async fn last_stderr_hint(&self) -> Option<String> {
        let tail = self.stderr_tail.lock().await;
        tail.iter()
            .rev()
            .find(|l| is_actionable_stderr_line(l))
            .or_else(|| tail.back())
            .cloned()
    }

    pub(super) async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let _guard = CounterGuard::new(&self.in_flight);
        self.last_used_ms.store(now_epoch_ms(), Ordering::Relaxed);
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let timeout = if method == "session/prompt" {
            None
        } else {
            Some(Duration::from_secs(RPC_CONTROL_TIMEOUT_SECS))
        };
        let res = send_request_with_timeout(&self.stdin, &self.pending, id, method, params, timeout).await;
        self.last_used_ms.store(now_epoch_ms(), Ordering::Relaxed);
        match res {
            Err(e) if e == "Agent server closed before responding" => {
                if let Some(hint) = self.last_stderr_hint().await {
                    Err(format!("{} ({})", e, hint))
                } else {
                    Err(e)
                }
            }
            other => other,
        }
    }

    pub(super) async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let notif = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        send_raw(&self.stdin, &notif).await
    }

    pub(super) async fn set_session_tag(&self, sid: String) {
        let mut guard = self.session_tag.lock().await;
        *guard = Some(sid);
    }

    pub(super) async fn clear_for_spare(&self) {
        {
            let mut guard = self.session_tag.lock().await;
            *guard = None;
        }
        {
            let mut tail = self.stderr_tail.lock().await;
            tail.clear();
        }
        self.last_used_ms.store(now_epoch_ms(), Ordering::Relaxed);
    }

    pub(super) fn is_idle(&self) -> bool {
        !self.closed.load(Ordering::SeqCst) && self.in_flight.load(Ordering::SeqCst) == 0
    }

    pub(super) fn kill_sync(&self) {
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

    pub(super) async fn kill_async(&self) {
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

pub(super) async fn insert_agy_worker_capped(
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
        // Evict least-recently-used idle workers when exceeding total or idle pool cap
        loop {
            let idle_other_count = map
                .iter()
                .filter(|(k, w)| **k != session_id && w.is_idle())
                .count();
            if map.len() <= MAX_AGY_WORKERS && idle_other_count <= MAX_IDLE_AGY_WORKERS {
                break;
            }
            let candidate = map
                .iter()
                .filter(|(k, w)| **k != session_id && w.is_idle())
                .min_by_key(|(_, w)| w.last_used_ms.load(Ordering::Relaxed))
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


pub(super) async fn apply_agy_worker_model(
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


pub(super) fn prewarm_agy_control_worker(
    app: AppHandle,
    workspace_dir: String,
    auto_approve: bool,
    agy_workers: Arc<Mutex<HashMap<String, Arc<AgyWorker>>>>,
    agy_control_worker: Arc<Mutex<Option<Arc<AgyWorker>>>>,
) {
    tokio::spawn(async move {
        let has_live_spare = {
            let guard = agy_control_worker.lock().await;
            guard
                .as_ref()
                .map(|w| !w.closed.load(Ordering::SeqCst))
                .unwrap_or(false)
        };
        if has_live_spare {
            return;
        }
        let live_workers = {
            let map = agy_workers.lock().await;
            map.values()
                .filter(|w| !w.closed.load(Ordering::SeqCst))
                .count()
        };
        if live_workers >= MAX_AGY_WORKERS {
            return;
        }
        if let Ok((w, _, _)) = AgyWorker::spawn(app, &workspace_dir, auto_approve, None).await {
            let still_under_cap = {
                let map = agy_workers.lock().await;
                map.values()
                    .filter(|existing| !existing.closed.load(Ordering::SeqCst))
                    .count()
                    < MAX_AGY_WORKERS
            };
            let mut guard = agy_control_worker.lock().await;
            let occupied = guard
                .as_ref()
                .map(|existing| !existing.closed.load(Ordering::SeqCst))
                .unwrap_or(false);
            if !still_under_cap || occupied {
                drop(guard);
                w.kill_async().await;
            } else {
                *guard = Some(w);
            }
        }
    });
}

pub(super) async fn start_antigravity_acp(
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
        prewarm_agy_control_worker(
            app,
            workspace_dir.clone(),
            auto_approve,
            Arc::clone(&agy_workers),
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

pub(super) async fn fetch_agy_login_status() -> Option<(bool, String, String)> {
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

