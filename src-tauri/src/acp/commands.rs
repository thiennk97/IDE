use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExistingContextReuse {
    ReuseSession,
    CreateNewSession,
    RestartContext,
}

/// Decides how `acp_start` should handle an already-registered context for `(provider, workspace)`:
/// - Live context with a non-empty `session_id` -> return it as-is.
/// - Live context whose `session_id` was cleared (e.g. `acp_close_session` during project switch) ->
///   keep the live process/spare worker and allocate a fresh session via `acp_new_session` instead of
///   ever returning `session_id: ""` to the frontend.
/// - Dead context or `auto_approve` mismatch -> restart the context.
pub fn decide_existing_context_reuse(
    child_alive: bool,
    auto_approve_matches: bool,
    session_id: &str,
) -> ExistingContextReuse {
    if !child_alive || !auto_approve_matches {
        return ExistingContextReuse::RestartContext;
    }
    if session_id.trim().is_empty() {
        return ExistingContextReuse::CreateNewSession;
    }
    ExistingContextReuse::ReuseSession
}

/// Decides the context's next "primary" `session_id` after `closing_sid` is closed.
/// - `None` -> the closed session was not the primary; leave `proc.session_id` untouched.
/// - `Some(sid)` -> hand the primary over to another live session still owned by the same context
///   (deterministic: smallest id), or `Some("")` when none remain.
///
/// Without this hand-over, closing the primary tab while sibling tabs are still open makes the next
/// `acp_start` (provider/project switch back) allocate an orphan session whose id is not in the cached
/// view, which the frontend misreads as a backend respawn and wipes every open thread tab.
pub fn next_primary_session_after_close(
    current_primary: &str,
    closing_sid: &str,
    live_owned_sids: &[String],
) -> Option<String> {
    if current_primary != closing_sid {
        return None;
    }
    let mut candidates: Vec<&String> = live_owned_sids
        .iter()
        .filter(|s| s.as_str() != closing_sid && !s.trim().is_empty())
        .collect();
    candidates.sort();
    Some(candidates.first().map(|s| (*s).clone()).unwrap_or_default())
}

pub fn validate_non_empty_session_id(session_id: &str) -> Result<(), String> {
    if session_id.trim().is_empty() {
        return Err("Agent returned an empty session ID".to_string());
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NewSessionRoute {
    /// A live context exists for `(provider, workspace)`: allocate a session on it.
    UseLiveContext,
    /// Context missing or dead: (re)start it; its fresh primary session is the new session.
    StartContext,
}

/// `context_liveness`: `None` = no context registered, `Some(alive)` otherwise.
pub fn decide_new_session_route(
    context_liveness: Option<bool>,
    auto_approve_matches: bool,
) -> NewSessionRoute {
    if context_liveness == Some(true) && auto_approve_matches {
        NewSessionRoute::UseLiveContext
    } else {
        NewSessionRoute::StartContext
    }
}

/// After session allocation fails on a context, only restart it when its process is really gone.
/// A live context (auth error, rate limit, bad cwd...) must surface the error instead of being
/// killed together with every background thread and the pre-warmed spare worker.
pub fn should_restart_after_session_alloc_failure(context_liveness: Option<bool>) -> bool {
    context_liveness != Some(true)
}

/// The session replaced by a new one (Cmd+K clear, project re-bind) that must be fully closed once
/// the new session exists — regardless of which `(provider, workspace)` context owns it.
pub fn replaced_session_to_close(reuse_sid: Option<&str>, new_sid: &str) -> Option<String> {
    let old = reuse_sid?.trim();
    if old.is_empty() || old == new_sid {
        return None;
    }
    Some(old.to_string())
}

/// Picks the context for provider-scoped commands (list/load). With an explicit provider it never
/// falls back to another provider's context, so a stale `acp_start` that flipped the global active
/// provider cannot redirect the call.
pub fn pick_scoped_context_key(
    explicit_provider: Option<AgentProvider>,
    active_provider: AgentProvider,
    workspace_dir: Option<&str>,
    active_key: Option<&str>,
    contexts: &[(String, AgentProvider)],
) -> Option<String> {
    let prov = explicit_provider.unwrap_or(active_provider);
    let has = |k: &str| contexts.iter().any(|(ck, _)| ck == k);
    if let Some(ws) = workspace_dir.filter(|s| !s.trim().is_empty()) {
        let ws_key = make_context_key(prov, ws);
        if has(&ws_key) {
            return Some(ws_key);
        }
    }
    let Some(_) = explicit_provider else {
        return active_key.filter(|k| has(k)).map(|k| k.to_string());
    };
    if let Some(k) = active_key.filter(|k| contexts.iter().any(|(ck, p)| ck == k && *p == prov)) {
        return Some(k.to_string());
    }
    let mut keys: Vec<&String> = contexts
        .iter()
        .filter(|(_, p)| *p == prov)
        .map(|(k, _)| k)
        .collect();
    keys.sort();
    keys.first().map(|k| (*k).clone())
}

async fn resolve_scoped_context_key(
    state: &AcpState,
    explicit_provider: Option<AgentProvider>,
    workspace_dir: Option<&str>,
) -> Option<String> {
    let active_provider = *state.active_provider.lock().await;
    let active_key = state.active_key.lock().await.clone();
    let contexts: Vec<(String, AgentProvider)> = {
        let map = state.contexts.lock().await;
        map.iter().map(|(k, p)| (k.clone(), p.provider)).collect()
    };
    pick_scoped_context_key(
        explicit_provider,
        active_provider,
        workspace_dir,
        active_key.as_deref(),
        &contexts,
    )
}

fn parse_explicit_provider(provider: Option<String>) -> Option<AgentProvider> {
    provider
        .filter(|p| !p.trim().is_empty())
        .map(|p| AgentProvider::parse(Some(p)))
}

async fn proc_child_alive(existing: &mut AcpProcess) -> bool {
    match existing.provider {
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
    }
}

/// `None` = no context registered for `key`, `Some(alive)` otherwise.
async fn context_liveness(state: &AcpState, key: &str) -> Option<bool> {
    let mut map = state.contexts.lock().await;
    let proc = map.get_mut(key)?;
    Some(proc_child_alive(proc).await)
}

async fn context_liveness_and_approve(
    state: &AcpState,
    key: &str,
    requested_approve: Option<bool>,
) -> (Option<bool>, bool) {
    let mut map = state.contexts.lock().await;
    let Some(proc) = map.get_mut(key) else {
        return (None, true);
    };
    let approve_matches = requested_approve
        .map(|req| proc.auto_approve == req)
        .unwrap_or(true);
    let alive = proc_child_alive(proc).await;
    (Some(alive), approve_matches)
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
    let key = make_context_key(target_provider, &workspace_dir);
    {
        let mut prov_guard = state.active_provider.lock().await;
        *prov_guard = target_provider;
        let mut key_guard = state.active_key.lock().await;
        *key_guard = Some(key);
    }
    let (info, _) = start_context(
        app,
        &state,
        target_provider,
        workspace_dir,
        auto_approve.unwrap_or(true),
        force_restart.unwrap_or(false),
        preferred_model_id,
    )
    .await?;
    Ok(info)
}

/// Ensures a live context for `(provider, workspace)` WITHOUT touching the global active
/// provider/key. Returns `(info, reused_existing_primary)`: `true` means `info.session_id` is the
/// context's existing primary session (possibly already open in a tab), `false` means it is fresh.
async fn start_context(
    app: AppHandle,
    state: &AcpState,
    target_provider: AgentProvider,
    workspace_dir: String,
    approve: bool,
    force: bool,
    preferred_model_id: Option<String>,
) -> Result<(AcpSessionInfo, bool), String> {
    let key = make_context_key(target_provider, &workspace_dir);
    let normalized_pref = preferred_model_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    // Reuse existing live context for this (provider, workspace) so switching projects/providers
    // never interrupts background streaming threads in other contexts!
    if !force {
        let mut needs_new_session = false;
        let existing_info = {
            let mut map = state.contexts.lock().await;
            if let Some(existing) = map.get_mut(&key) {
                let child_alive = proc_child_alive(existing).await;
                match decide_existing_context_reuse(
                    child_alive,
                    existing.auto_approve == approve,
                    &existing.session_id,
                ) {
                    ExistingContextReuse::ReuseSession => {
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
                    }
                    ExistingContextReuse::CreateNewSession => {
                        if let Some(ref pref) = normalized_pref {
                            if is_model_available(&existing.models, pref) {
                                existing.default_model_id = pref.clone();
                            }
                        }
                        needs_new_session = true;
                        None
                    }
                    ExistingContextReuse::RestartContext => None,
                }
            } else {
                None
            }
        };
        if let Some(info) = existing_info {
            return Ok((info, true));
        }
        if needs_new_session {
            match acp_new_session_for_key(
                app.clone(),
                state,
                Some(key.clone()),
                workspace_dir.clone(),
                normalized_pref.clone(),
                None,
            )
            .await
            {
                Ok(info) => return Ok((info, false)),
                Err(e) => {
                    // Restart only when the process died between the liveness check and
                    // session/new; a live context surfaces the real error instead.
                    if !should_restart_after_session_alloc_failure(
                        context_liveness(state, &key).await,
                    ) {
                        return Err(e);
                    }
                }
            }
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

    Ok((info, false))
}

/// Allocates a new session. With an explicit `provider` (what the frontend always sends) the
/// `(provider, workspace)` context is targeted directly — started on demand, never resolved through
/// the global active provider — and `reuse_session_id` is fully closed once the new session exists,
/// even when it belongs to another project's context.
#[tauri::command]
pub async fn acp_new_session(
    app: AppHandle,
    state: State<'_, AcpState>,
    workspace_dir: String,
    model_id: Option<String>,
    reuse_session_id: Option<String>,
    provider: Option<String>,
    auto_approve: Option<bool>,
) -> Result<AcpSessionInfo, String> {
    match parse_explicit_provider(provider) {
        Some(prov) => {
            new_session_for_provider(
                app,
                &state,
                prov,
                workspace_dir,
                model_id,
                reuse_session_id,
                auto_approve,
            )
            .await
        }
        None => {
            acp_new_session_for_key(app, &state, None, workspace_dir, model_id, reuse_session_id)
                .await
        }
    }
}

async fn new_session_for_provider(
    app: AppHandle,
    state: &AcpState,
    provider: AgentProvider,
    workspace_dir: String,
    model_id: Option<String>,
    reuse_session_id: Option<String>,
    requested_approve: Option<bool>,
) -> Result<AcpSessionInfo, String> {
    let key = make_context_key(provider, &workspace_dir);
    let (liveness, approve_matches) =
        context_liveness_and_approve(state, &key, requested_approve).await;
    if decide_new_session_route(liveness, approve_matches) == NewSessionRoute::UseLiveContext {
        match acp_new_session_for_key(
            app.clone(),
            state,
            Some(key.clone()),
            workspace_dir.clone(),
            model_id.clone(),
            reuse_session_id.clone(),
        )
        .await
        {
            Ok(info) => return Ok(info),
            Err(e) => {
                if !should_restart_after_session_alloc_failure(context_liveness(state, &key).await)
                {
                    return Err(e);
                }
            }
        }
    }

    let (started, reused_primary) = start_context(
        app.clone(),
        state,
        provider,
        workspace_dir.clone(),
        requested_approve.unwrap_or(true),
        false,
        model_id.clone(),
    )
    .await?;
    if reused_primary {
        // Another call brought the context up concurrently: its primary may already be open in a
        // tab, so allocate a distinct session instead of handing the same one out twice.
        return acp_new_session_for_key(
            app,
            state,
            Some(key),
            workspace_dir,
            model_id,
            reuse_session_id,
        )
        .await;
    }
    validate_non_empty_session_id(&started.session_id)?;
    if let Some(old_sid) = replaced_session_to_close(reuse_session_id.as_deref(), &started.session_id)
    {
        let _ = close_session_inner(app, state, old_sid).await;
    }
    Ok(started)
}

async fn acp_new_session_for_key(
    app: AppHandle,
    state: &AcpState,
    target_key: Option<String>,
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
        let key = if let Some(explicit_key) = target_key {
            explicit_key
        } else {
            let active_prov = *state.active_provider.lock().await;
            let ws_key = make_context_key(active_prov, &workspace_dir);
            let fallback_key = state.resolve_key(None).await;
            let map = state.contexts.lock().await;
            if map.contains_key(&ws_key) {
                ws_key
            } else {
                fallback_key.ok_or("Agent not started")?
            }
        };
        let map = state.contexts.lock().await;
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
            let mut recycled_worker = if let Some(ref old_sid) = reuse_sid {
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
                None
            };
            // Old session not recyclable (streaming, other project/context, gone): fall back to the
            // pre-warmed spare instead of paying a cold spawn.
            if recycled_worker.is_none() {
                let mut ctrl = agy_control_worker.lock().await;
                if ctrl
                    .as_ref()
                    .map(|w| w.is_idle() && w.matches_workspace(&workspace_dir))
                    .unwrap_or(false)
                {
                    took_spare = true;
                    recycled_worker = ctrl.take();
                }
            }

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

    validate_non_empty_session_id(&info.session_id)?;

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

    // Fully close the replaced session (worker, perms, thread model, Claude pid, owner, primary
    // hand-over) in whichever context owns it — it must never linger as an orphan worker or as a
    // stale primary that a later acp_start would hand out as a "new" thread.
    if let Some(old_sid) = replaced_session_to_close(reuse_sid.as_deref(), &info.session_id) {
        let _ = close_session_inner(app, state, old_sid).await;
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
    provider: Option<String>,
) -> Result<Vec<AcpSessionSummary>, String> {
    let projects_list = open_projects.unwrap_or_default();
    let show_all = include_all.unwrap_or(false);
    let explicit_provider = parse_explicit_provider(provider);
    let scoped_key =
        resolve_scoped_context_key(&state, explicit_provider, workspace_dir.as_deref()).await;
    let (provider, stdin, pending, id, default_ws, auto_approve, agy_workers, agy_control_worker) = {
        let map = state.contexts.lock().await;
        let key = scoped_key.ok_or("Agent not started")?;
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
    provider: Option<String>,
) -> Result<AcpSessionInfo, String> {
    let explicit_provider = parse_explicit_provider(provider);
    let owner_key = {
        let owners = state.session_owners.lock().await;
        owners.get(&session_id).cloned()
    };
    let scoped_key =
        resolve_scoped_context_key(&state, explicit_provider, Some(workspace_dir.as_str())).await;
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
        let map = state.contexts.lock().await;
        let key = if let Some(k) = owner_key.filter(|k| map.contains_key(k)) {
            k
        } else if let Some(k) = scoped_key.filter(|k| map.contains_key(k)) {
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
    close_session_inner(app, &state, session_id).await
}

async fn close_session_inner(
    app: AppHandle,
    state: &AcpState,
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
        let owned_sids: Vec<String> = {
            let owners = state.session_owners.lock().await;
            owners
                .iter()
                .filter(|(sid, owner)| owner.as_str() == key && sid.as_str() != session_id)
                .map(|(sid, _)| sid.clone())
                .collect()
        };
        let mut map = state.contexts.lock().await;
        let Some(proc) = map.get_mut(&key) else {
            return Ok(());
        };
        if proc.session_id == session_id {
            let live_owned: Vec<String> = if proc.provider == AgentProvider::Antigravity {
                let wmap = proc.agy_workers.lock().await;
                owned_sids
                    .into_iter()
                    .filter(|sid| {
                        wmap.get(sid)
                            .map(|w| !w.closed.load(Ordering::SeqCst))
                            .unwrap_or(false)
                    })
                    .collect()
            } else {
                owned_sids
            };
            if let Some(next_primary) =
                next_primary_session_after_close(&proc.session_id, &session_id, &live_owned)
            {
                proc.session_id = next_primary;
            }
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

