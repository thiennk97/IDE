use super::*;

pub(super) fn format_claude_plan(sub: &str, method: &str) -> String {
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

pub(super) fn claude_default_models() -> Vec<AcpModel> {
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

pub(super) fn claude_projects_root() -> Option<PathBuf> {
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

pub(super) fn find_claude_project_dirs(workspace_dir: Option<&str>) -> Vec<PathBuf> {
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
                let name_trim = name.trim_start_matches('-');
                let matched = if cfg!(windows) {
                    name_trim.eq_ignore_ascii_case(slug_trim)
                } else {
                    name_trim == slug_trim
                };
                if matched {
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

pub(super) fn normalize_plan_status(raw: &str) -> &'static str {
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


pub(super) fn find_claude_project_dirs_for_scope(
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
                let s = encode_claude_project_slug(t.trim_end_matches(&['/', '\\'][..]))
                    .trim_start_matches('-')
                    .to_string();
                if cfg!(windows) {
                    s.to_ascii_lowercase()
                } else {
                    s
                }
            })
            .filter(|s| !s.is_empty())
            .collect();
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_dir() || seen.contains(&p) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let raw_trimmed = name.trim_start_matches('-');
            let trimmed_owned;
            let trimmed: &str = if cfg!(windows) {
                trimmed_owned = raw_trimmed.to_ascii_lowercase();
                &trimmed_owned
            } else {
                raw_trimmed
            };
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

pub(super) fn list_claude_sessions(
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

pub(super) fn find_claude_session_file(workspace_dir: &str, session_id: &str) -> Option<PathBuf> {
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

pub(super) fn replay_claude_session_file(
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
                                        "kind": tool_kind,
                                        "rawInput": truncate_tool_value(&block["input"], 16_000)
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


pub(super) async fn start_claude_session(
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
        closed: Arc::new(AtomicBool::new(false)),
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

