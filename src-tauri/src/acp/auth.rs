use super::*;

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
            *state.agy_quota_cache.lock().await = None;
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

    if target == AgentProvider::Antigravity {
        *state.agy_quota_cache.lock().await = None;
    }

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


#[tauri::command]
pub async fn acp_fetch_quota(
    state: State<'_, AcpState>,
    provider: Option<String>,
    force: Option<bool>,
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

    let _quota_guard = state.agy_quota_fetch_lock.lock().await;
    let force_refresh = force.unwrap_or(false);
    if !force_refresh {
        let any_agy_busy = {
            let ctxs = state.contexts.lock().await;
            let mut busy = false;
            for proc in ctxs.values() {
                if proc.provider != AgentProvider::Antigravity {
                    continue;
                }
                let wmap = proc.agy_workers.lock().await;
                if wmap
                    .values()
                    .any(|w| !w.closed.load(Ordering::SeqCst) && w.in_flight.load(Ordering::SeqCst) > 0)
                {
                    busy = true;
                    break;
                }
            }
            busy
        };
        let cache = state.agy_quota_cache.lock().await;
        if let Some((cached_at, ref resp)) = *cache {
            if cached_at.elapsed() < Duration::from_secs(AGY_QUOTA_CACHE_TTL_SECS) || any_agy_busy {
                return Ok(resp.clone());
            }
        }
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

    let result = AccountQuotaResponse {
        description,
        groups,
    };
    {
        let mut cache = state.agy_quota_cache.lock().await;
        *cache = Some((std::time::Instant::now(), result.clone()));
    }
    Ok(result)
}

