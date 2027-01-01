use super::*;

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

    let _keep_awake_guard = state.keep_awake.acquire();

    let effective_ws = cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&workspace_dir)
        .to_string();

    match provider {
        AgentProvider::Antigravity => {
            let existing = {
                let mut map = agy_workers.lock().await;
                match map.get(&target_session_id) {
                    Some(w) if !w.closed.load(Ordering::SeqCst) && w.matches_workspace(&effective_ws) => {
                        Some(Arc::clone(w))
                    }
                    Some(_) => {
                        if let Some(old_w) = map.remove(&target_session_id) {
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
                // Recover seamlessly by spawning a dedicated worker and silently loading the session
                // (suppress historical replay chunks so old chat never bleeds into the new answer bubble)
                let (w, _, _) = AgyWorker::spawn(
                    app.clone(),
                    &effective_ws,
                    auto_approve,
                    Some(target_session_id.clone()),
                    state.perm_gate.clone(),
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
                        let b64_for_save = img.data_base64.clone();
                        let mime_for_save = img.mime_type.clone();
                        if let Ok(Ok(saved_path)) = tokio::task::spawn_blocking(move || {
                            let bytes = decode_base64(&b64_for_save)
                                .ok_or_else(|| "Invalid base64".to_string())?;
                            crate::fs_ops::save_pasted_image_bytes(&bytes, &mime_for_save, None)
                        })
                        .await
                        {
                            path_refs.push(format!("@[{}]", saved_path.to_string_lossy()));
                        }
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
                for img in imgs.into_iter().take(MAX_INLINE_IMAGES) {
                    if img.data_base64.len() > MAX_INLINE_IMAGE_B64_LEN {
                        continue;
                    }
                    let b64 = img.data_base64;
                    let mime = img.mime_type;
                    if let Ok(Ok(saved_path)) = tokio::task::spawn_blocking(move || {
                        let bytes =
                            decode_base64(&b64).ok_or_else(|| "Invalid base64".to_string())?;
                        crate::fs_ops::save_pasted_image_bytes(&bytes, &mime, None)
                    })
                    .await
                    {
                        input_items.push(json!({
                            "type": "localImage",
                            "path": saved_path.to_string_lossy().to_string()
                        }));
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
                "input": input_items,
                "cwd": effective_ws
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
            result
        }
        AgentProvider::Claude => {
            let mut path_refs: Vec<String> = Vec::new();
            let mut image_paths: Vec<String> = Vec::new();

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
                for img in imgs.into_iter().take(MAX_INLINE_IMAGES) {
                    if img.data_base64.len() > MAX_INLINE_IMAGE_B64_LEN {
                        continue;
                    }
                    let b64 = img.data_base64;
                    let mime = img.mime_type;
                    if let Ok(Ok(saved_path)) = tokio::task::spawn_blocking(move || {
                        let bytes =
                            decode_base64(&b64).ok_or_else(|| "Invalid base64".to_string())?;
                        crate::fs_ops::save_pasted_image_bytes(&bytes, &mime, None)
                    })
                    .await
                    {
                        image_paths.push(saved_path.to_string_lossy().to_string());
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

            let should_resume = {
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

            let err_app = app.clone();
            let err_sid = target_session_id.clone();
            let err_task = tokio::spawn(async move {
                let mut tail: Vec<String> = Vec::new();
                let mut last_emit_ms = 0u64;
                if let Some(err) = stderr {
                    let mut reader = BufReader::new(err);
                    let mut buf = Vec::with_capacity(512);
                    while let Ok(Some(line)) =
                        crate::deps::read_bounded_line(&mut reader, &mut buf, MAX_ACP_LOG_LINE_BYTES)
                            .await
                    {
                        let trimmed = line.trim();
                        if !trimmed.is_empty() {
                            if is_actionable_stderr_line(trimmed) {
                                let now = now_epoch_ms();
                                if now.saturating_sub(last_emit_ms) >= STDERR_EMIT_THROTTLE_MS {
                                    last_emit_ms = now;
                                    let _ = err_app.emit(
                                        "acp-stderr",
                                        json!({
                                            "provider": "claude",
                                            "sessionId": err_sid,
                                            "line": truncate_chars(trimmed, 400),
                                        }),
                                    );
                                }
                            }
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
                                                    "kind": kind,
                                                    "rawInput": truncate_tool_value(&block["input"], 16_000)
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
                                                    "status": if is_err { "failed" } else { "completed" },
                                                    "rawOutput": truncate_tool_value(&block["content"], 16_000)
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
            let turn_ok = result_error.is_none() && matches!(&status, Ok(ref s) if s.success());
            if turn_ok {
                let mut started = claude_started_sessions.lock().await;
                started.insert(target_session_id.clone());
            } else if !should_resume {
                let ws_check = effective_ws.clone();
                let sid_check = target_session_id.clone();
                let session_exists = tokio::task::spawn_blocking(move || {
                    find_claude_session_file(&ws_check, &sid_check).is_some()
                })
                .await
                .unwrap_or(false);
                if !session_exists {
                    let mut started = claude_started_sessions.lock().await;
                    started.remove(&target_session_id);
                }
            }
            let err_str = tokio::time::timeout(Duration::from_secs(2), err_task)
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();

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

