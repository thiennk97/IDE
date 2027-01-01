use super::*;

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


pub fn extract_codex_user_message_parts(content: &[Value]) -> Vec<String> {
    let mut image_refs = Vec::new();
    let mut text_parts = Vec::new();
    for part in content {
        if let Some(t) = part["text"].as_str() {
            if !t.is_empty() {
                text_parts.push(t.to_string());
            }
        } else if part["type"].as_str() == Some("localImage") {
            if let Some(p) = part["path"].as_str() {
                if !p.is_empty() {
                    image_refs.push(format!("@[{}]", p));
                }
            }
        }
    }
    let mut out = Vec::new();
    if !image_refs.is_empty() {
        out.push(image_refs.join(" "));
    }
    out.extend(text_parts);
    out
}

pub(super) fn replay_codex_turns(app: &AppHandle, session_id: &str, turns: &[Value]) {
    for turn in turns {
        let Some(items) = turn["items"].as_array() else {
            continue;
        };
        for item in items {
            match item["type"].as_str().unwrap_or("") {
                "userMessage" => {
                    if let Some(content) = item["content"].as_array() {
                        let parts = extract_codex_user_message_parts(content);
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
                        let (raw_in, raw_out) = extract_codex_item_payloads(item);
                        let mut payload = json!({
                            "sessionUpdate": "tool_call",
                            "toolCallId": id,
                            "title": title,
                            "status": final_status,
                            "kind": kind
                        });
                        if let Some(v) = raw_in {
                            payload["rawInput"] = v;
                        }
                        if let Some(v) = raw_out {
                            payload["rawOutput"] = v;
                        }
                        emit_acp_chunk(app, session_id, payload);
                    }
                }
            }
        }
    }
}


fn get_non_null<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.get(key).filter(|val| !val.is_null())
}

pub fn extract_codex_approval_session_id(params: &Value) -> String {
    params["threadId"]
        .as_str()
        .or_else(|| params["sessionId"].as_str())
        .or_else(|| params["conversationId"].as_str())
        .or_else(|| params["item"]["threadId"].as_str())
        .or_else(|| params["params"]["threadId"].as_str())
        .unwrap_or("")
        .to_string()
}

pub fn format_codex_approval_command(params: &Value) -> String {
    if let Some(cmd) = params["command"].as_str() {
        return cmd.to_string();
    }
    if let Some(arr) = params["command"].as_array() {
        let parts: Vec<&str> = arr.iter().filter_map(|v| v.as_str()).collect();
        if !parts.is_empty() {
            return parts.join(" ");
        }
    }
    "Run shell command".to_string()
}

pub fn extract_codex_item_payloads(item: &Value) -> (Option<Value>, Option<Value>) {
    let raw_in = match item["type"].as_str().unwrap_or("") {
        "commandExecution" => {
            let mut obj = serde_json::Map::new();
            if let Some(c) = get_non_null(item, "command") {
                obj.insert("command".to_string(), c.clone());
            }
            if let Some(cwd) = get_non_null(item, "cwd") {
                obj.insert("cwd".to_string(), cwd.clone());
            }
            if obj.is_empty() {
                None
            } else {
                Some(truncate_tool_value(&Value::Object(obj), 16_000))
            }
        }
        "fileChange" => get_non_null(item, "changes")
            .map(|c| truncate_tool_value(c, 16_000)),
        "mcpToolCall" | "dynamicToolCall" | "collabAgentToolCall" => get_non_null(item, "arguments")
            .or_else(|| get_non_null(item, "input"))
            .map(|v| truncate_tool_value(v, 16_000)),
        "webSearch" => get_non_null(item, "query")
            .map(|q| json!({ "query": truncate_tool_value(q, 2_000) })),
        _ => None,
    };

    let raw_out = match item["type"].as_str().unwrap_or("") {
        "commandExecution" => {
            let mut obj = serde_json::Map::new();
            if let Some(exit) = get_non_null(item, "exitCode") {
                obj.insert("exitCode".to_string(), exit.clone());
            }
            if let Some(out) = get_non_null(item, "aggregatedOutput")
                .or_else(|| get_non_null(item, "output"))
                .or_else(|| get_non_null(item, "stdout"))
            {
                obj.insert("output".to_string(), out.clone());
            }
            if let Some(err) = get_non_null(item, "stderr") {
                obj.insert("stderr".to_string(), err.clone());
            }
            if obj.is_empty() {
                None
            } else {
                Some(truncate_tool_value(&Value::Object(obj), 16_000))
            }
        }
        "mcpToolCall" | "dynamicToolCall" | "collabAgentToolCall" => get_non_null(item, "result")
            .or_else(|| get_non_null(item, "error"))
            .map(|v| truncate_tool_value(v, 16_000)),
        _ => None,
    };

    (raw_in, raw_out)
}

pub(super) async fn start_codex_app_server(
    app: AppHandle,
    workspace_dir: String,
    auto_approve: bool,
    perm_gate: PermissionGateHandles,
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
    let closed = Arc::new(AtomicBool::new(false));
    let active_turns: Arc<Mutex<HashMap<String, ActiveCodexTurn>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let stderr_tail: Arc<Mutex<std::collections::VecDeque<String>>> =
        Arc::new(Mutex::new(std::collections::VecDeque::with_capacity(
            MAX_STDERR_TAIL_LINES,
        )));

    // Spawn Codex JSON-RPC reader & event translator
    let reader_pending = Arc::clone(&pending);
    let reader_closed = Arc::clone(&closed);
    let reader_stdin = Arc::clone(&stdin);
    let reader_turns = Arc::clone(&active_turns);
    let reader_stderr = Arc::clone(&stderr_tail);
    let reader_perm = perm_gate;
    let reader_app = app.clone();
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut line_buf = Vec::with_capacity(4096);
        let mut line_total_read = 0usize;
        let mut coalescer = StreamDeltaCoalescer::new(reader_app.clone());
        let codex_perm_ids: Arc<std::sync::Mutex<std::collections::HashSet<String>>> =
            Arc::new(std::sync::Mutex::new(std::collections::HashSet::new()));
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
                    let params = msg["params"].clone();
                    let sid = extract_codex_approval_session_id(&params);
                    let is_approval = matches!(
                        m,
                        "item/commandExecution/requestApproval"
                            | "item/fileChange/requestApproval"
                            | "item/mcpToolCall/requestApproval"
                            | "execCommandApproval"
                            | "applyPatchApproval"
                            | "item/permissions/requestApproval"
                    );
                    let already_approved = !is_approval
                        || auto_approve
                        || (!sid.is_empty() && reader_perm.is_session_approved(&sid).await);

                    if already_approved {
                        let result = match m {
                            "item/commandExecution/requestApproval"
                            | "item/fileChange/requestApproval"
                            | "item/mcpToolCall/requestApproval" => {
                                json!({ "decision": "acceptForSession" })
                            }
                            "execCommandApproval" | "applyPatchApproval" => {
                                json!({ "decision": "approved_for_session" })
                            }
                            "item/permissions/requestApproval" => {
                                let perms = params["permissions"].clone();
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
                    } else {
                        let title = match m {
                            "item/commandExecution/requestApproval" | "execCommandApproval" => {
                                let cmd = format_codex_approval_command(&params);
                                format!("Run command: {}", truncate_chars(&cmd, 80))
                            }
                            "item/fileChange/requestApproval" | "applyPatchApproval" => {
                                "Approve file changes".to_string()
                            }
                            "item/mcpToolCall/requestApproval" => {
                                let tool = params["tool"].as_str().unwrap_or("MCP tool");
                                format!("Approve MCP tool: {}", tool)
                            }
                            "item/permissions/requestApproval" => {
                                "Approve additional permissions".to_string()
                            }
                            _ => format!("Approve: {}", m),
                        };
                        let detail = params["reason"]
                            .as_str()
                            .or_else(|| params["cwd"].as_str())
                            .unwrap_or("")
                            .to_string();
                        let Some((perm_id, rx)) =
                            reader_perm.register_if_not_approved(&sid).await
                        else {
                            let result = match m {
                                "item/commandExecution/requestApproval"
                                | "item/fileChange/requestApproval"
                                | "item/mcpToolCall/requestApproval" => {
                                    json!({ "decision": "acceptForSession" })
                                }
                                "execCommandApproval" | "applyPatchApproval" => {
                                    json!({ "decision": "approved_for_session" })
                                }
                                "item/permissions/requestApproval" => {
                                    let perms = params["permissions"].clone();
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
                            continue;
                        };
                        if let Ok(mut set) = codex_perm_ids.lock() {
                            set.insert(perm_id.clone());
                        }
                        let perm_ids_for_reply = Arc::clone(&codex_perm_ids);
                        let perm_id_for_cleanup = perm_id.clone();
                        let payload = PendingPermissionPayload {
                            request_id: perm_id,
                            provider: "codex".to_string(),
                            session_id: sid.clone(),
                            method: m.to_string(),
                            title,
                            detail,
                            raw_input: Some(truncate_tool_value(&params, 16_000)),
                            options: vec![
                                PermissionOption {
                                    option_id: "allow_once".to_string(),
                                    label: "Allow once".to_string(),
                                    kind: "allow_once".to_string(),
                                },
                                PermissionOption {
                                    option_id: "allow_session".to_string(),
                                    label: "Always allow (thread)".to_string(),
                                    kind: "allow_session".to_string(),
                                },
                                PermissionOption {
                                    option_id: "deny".to_string(),
                                    label: "Deny".to_string(),
                                    kind: "deny".to_string(),
                                },
                            ],
                        };
                        let _ = reader_app.emit("acp-permission-request", &payload);

                        let method_owned = m.to_string();
                        let req_id_owned = req_id.clone();
                        let stdin_for_reply = Arc::clone(&reader_stdin);
                        tokio::spawn(async move {
                            let decision = rx.await.unwrap_or(PermissionDecision {
                                decision: "cancel".to_string(),
                                option_id: None,
                            });
                            if let Ok(mut set) = perm_ids_for_reply.lock() {
                                set.remove(&perm_id_for_cleanup);
                            }
                            let result = match method_owned.as_str() {
                                "item/commandExecution/requestApproval"
                                | "item/fileChange/requestApproval"
                                | "item/mcpToolCall/requestApproval" => {
                                    let d = match decision.decision.as_str() {
                                        "allow_session" => "acceptForSession",
                                        "allow_once" => "accept",
                                        "cancel" => "cancel",
                                        _ => "decline",
                                    };
                                    json!({ "decision": d })
                                }
                                "execCommandApproval" | "applyPatchApproval" => {
                                    let d = match decision.decision.as_str() {
                                        "allow_session" => "approved_for_session",
                                        "allow_once" => "approved",
                                        "cancel" => "abort",
                                        _ => "denied",
                                    };
                                    json!({ "decision": d })
                                }
                                "item/permissions/requestApproval" => {
                                    if decision.decision == "deny" || decision.decision == "cancel" {
                                        json!({ "permissions": {} })
                                    } else {
                                        let scope = if decision.decision == "allow_session" {
                                            "session"
                                        } else {
                                            "turn"
                                        };
                                        json!({ "permissions": params["permissions"].clone(), "scope": scope })
                                    }
                                }
                                _ => json!({}),
                            };
                            let resp = json!({
                                "jsonrpc": "2.0",
                                "id": req_id_owned,
                                "result": result
                            });
                            let _ = send_raw(&stdin_for_reply, &resp).await;
                        });
                    }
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
                                    let (raw_in, raw_out) = extract_codex_item_payloads(&params["item"]);
                                    let mut payload = json!({
                                        "sessionUpdate": "tool_call",
                                        "toolCallId": id,
                                        "title": title,
                                        "status": "in_progress",
                                        "kind": kind
                                    });
                                    if let Some(v) = raw_in {
                                        payload["rawInput"] = v;
                                    }
                                    if let Some(v) = raw_out {
                                        payload["rawOutput"] = v;
                                    }
                                    emit_acp_chunk(&reader_app, tid, payload);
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
                                    let (raw_in, raw_out) = extract_codex_item_payloads(&params["item"]);
                                    let mut payload = json!({
                                        "sessionUpdate": "tool_call_update",
                                        "toolCallId": id,
                                        "title": title,
                                        "status": final_status,
                                        "kind": kind
                                    });
                                    if let Some(v) = raw_in {
                                        payload["rawInput"] = v;
                                    }
                                    if let Some(v) = raw_out {
                                        payload["rawOutput"] = v;
                                    }
                                    emit_acp_chunk(&reader_app, tid, payload);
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
        let remaining_perm_ids: Vec<String> = codex_perm_ids
            .lock()
            .map(|mut s| s.drain().collect())
            .unwrap_or_default();
        reader_perm.cancel_by_request_ids(&remaining_perm_ids).await;
        let was_closed = reader_closed.swap(true, Ordering::SeqCst);
        if !was_closed {
            let detail = {
                let tail = reader_stderr.lock().await;
                tail.iter()
                    .rev()
                    .find(|l| is_actionable_stderr_line(l))
                    .or_else(|| tail.back())
                    .cloned()
            };
            let mut payload = json!({ "provider": "codex" });
            if let Some(d) = detail {
                payload["detail"] = json!(d);
            }
            let _ = reader_app.emit("acp-disconnected", payload);
        }
    });

    // Drain stderr continuously into a bounded ring buffer and emit actionable errors (throttled)
    if let Some(stderr) = stderr {
        let err_tail = Arc::clone(&stderr_tail);
        let err_app = app.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            let mut buf = Vec::with_capacity(1024);
            let mut last_emit_ms = 0u64;
            while let Ok(Some(line)) =
                crate::deps::read_bounded_line(&mut reader, &mut buf, MAX_ACP_LOG_LINE_BYTES).await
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
                        let _ = err_app.emit(
                            "acp-stderr",
                            json!({
                                "provider": "codex",
                                "sessionId": Value::Null,
                                "line": short,
                            }),
                        );
                    }
                }
            }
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
        closed,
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

