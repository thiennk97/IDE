use super::*;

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
    let removed_sids: Vec<String> = {
        let mut owners = state.session_owners.lock().await;
        let sids: Vec<String> = owners
            .iter()
            .filter(|(_, v)| *v == &key)
            .map(|(k, _)| k.clone())
            .collect();
        owners.retain(|_, v| v != &key);
        sids
    };
    for sid in removed_sids {
        state.perm_gate.cancel_for_session(&sid).await;
        state.perm_gate.clear_session_approval(&sid).await;
    }

    let (mut proc, mut info) = match target_provider {
        AgentProvider::Antigravity => {
            start_antigravity_acp(app, workspace_dir, approve, state.perm_gate.clone()).await?
        }
        AgentProvider::Codex => {
            start_codex_app_server(app, workspace_dir, approve, state.perm_gate.clone()).await?
        }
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
                if map
                    .get(old_sid)
                    .map(|w| w.is_idle() && w.matches_workspace(&workspace_dir))
                    .unwrap_or(false)
                {
                    map.remove(old_sid)
                } else {
                    if let Some(mismatched) = map.get(old_sid).filter(|w| w.is_idle()).cloned() {
                        map.remove(old_sid);
                        tokio::spawn(async move {
                            mismatched.kill_async().await;
                        });
                    }
                    None
                }
            } else {
                let mut ctrl = agy_control_worker.lock().await;
                if ctrl
                    .as_ref()
                    .map(|w| w.is_idle() && w.matches_workspace(&workspace_dir))
                    .unwrap_or(false)
                {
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
                        let (fresh, wn, wv) = AgyWorker::spawn(
                            app.clone(),
                            &workspace_dir,
                            auto_approve,
                            None,
                            state.perm_gate.clone(),
                        )
                        .await?;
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
                let (fresh, wn, wv) = AgyWorker::spawn(
                    app.clone(),
                    &workspace_dir,
                    auto_approve,
                    None,
                    state.perm_gate.clone(),
                )
                .await?;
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
            if took_spare {
                prewarm_agy_control_worker(
                    app.clone(),
                    workspace_dir.clone(),
                    auto_approve,
                    Arc::clone(&agy_workers),
                    Arc::clone(&agy_control_worker),
                    state.perm_gate.clone(),
                );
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

    if let Some(ref old_sid) = reuse_sid {
        if old_sid != &info.session_id {
            state.perm_gate.cancel_for_session(old_sid).await;
            state.perm_gate.clear_session_approval(old_sid).await;
            let mut map = thread_models.lock().await;
            map.remove(old_sid);
            if provider == AgentProvider::Claude {
                let contexts_map = state.contexts.lock().await;
                if let Some(proc) = contexts_map.get(&ctx_key) {
                    let mut started = proc.claude_started_sessions.lock().await;
                    started.remove(old_sid);
                }
            }
            let mut owners = state.session_owners.lock().await;
            owners.remove(old_sid);
        }
    }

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
                    let (w, _, _) = AgyWorker::spawn(
                        app,
                        ws,
                        auto_approve,
                        None,
                        state.perm_gate.clone(),
                    )
                    .await?;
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
                let mut map = agy_workers.lock().await;
                match map.get(&session_id) {
                    Some(w) if !w.closed.load(Ordering::SeqCst) && w.matches_workspace(&workspace_dir) => {
                        Some(Arc::clone(w))
                    }
                    Some(_) => {
                        if let Some(old_w) = map.remove(&session_id) {
                            tokio::spawn(async move {
                                *old_w.session_tag.lock().await = None;
                                old_w.kill_async().await;
                            });
                        }
                        None
                    }
                    None => None,
                }
            };
            let worker = if let Some(w) = existing {
                w
            } else {
                let (w, _, _) = AgyWorker::spawn(
                    app.clone(),
                    &workspace_dir,
                    auto_approve,
                    Some(session_id.clone()),
                    state.perm_gate.clone(),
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

    state
        .perm_gate
        .cancel_for_session(&target_session_id)
        .await;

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
    app: AppHandle,
    state: State<'_, AcpState>,
    session_id: String,
) -> Result<(), String> {
    state.perm_gate.cancel_for_session(&session_id).await;
    state.perm_gate.clear_session_approval(&session_id).await;
    let (
        provider,
        workspace_dir,
        auto_approve,
        agy_workers,
        agy_control_worker,
        thread_models,
        claude_active_pids,
        claude_started_sessions,
    ) = {
        let Some(key) = state.resolve_key(Some(&session_id)).await else {
            return Ok(());
        };
        let mut map = state.contexts.lock().await;
        let Some(proc) = map.get_mut(&key) else {
            return Ok(());
        };
        if proc.session_id == session_id {
            proc.session_id.clear();
        }
        (
            proc.provider,
            proc.workspace_dir.clone(),
            proc.auto_approve,
            Arc::clone(&proc.agy_workers),
            Arc::clone(&proc.agy_control_worker),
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
        let mut recycled = false;
        if provider == AgentProvider::Antigravity && w.is_idle() {
            let under_cap = {
                let map = agy_workers.lock().await;
                map.values()
                    .filter(|existing| !existing.closed.load(Ordering::SeqCst))
                    .count()
                    < MAX_AGY_WORKERS
            };
            if under_cap {
                let should_take = {
                    let guard = agy_control_worker.lock().await;
                    !guard
                        .as_ref()
                        .map(|existing| !existing.closed.load(Ordering::SeqCst))
                        .unwrap_or(false)
                };
                if should_take {
                    w.clear_for_spare().await;
                    let mut guard = agy_control_worker.lock().await;
                    let still_empty = !guard
                        .as_ref()
                        .map(|existing| !existing.closed.load(Ordering::SeqCst))
                        .unwrap_or(false);
                    if still_empty {
                        *guard = Some(Arc::clone(&w));
                        recycled = true;
                    }
                }
            }
        }
        if !recycled {
            w.kill_async().await;
            if provider == AgentProvider::Antigravity {
                prewarm_agy_control_worker(
                    app,
                    workspace_dir,
                    auto_approve,
                    agy_workers,
                    agy_control_worker,
                    state.perm_gate.clone(),
                );
            }
        }
    }
    state.perm_gate.cancel_for_session(&session_id).await;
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
    state.perm_gate.cancel_all().await;
    state.perm_gate.clear_all_approvals().await;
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
    state.keep_awake.release_all_sync();
    Ok(())
}

pub async fn acp_respond_permission_with_state(
    state: &AcpState,
    request_id: String,
    decision: String,
    option_id: Option<String>,
) -> Result<bool, String> {
    Ok(state.perm_gate.respond(&request_id, decision, option_id).await)
}

#[tauri::command]
pub async fn acp_respond_permission(
    state: State<'_, AcpState>,
    request_id: String,
    decision: String,
    option_id: Option<String>,
) -> Result<bool, String> {
    acp_respond_permission_with_state(&state, request_id, decision, option_id).await
}

