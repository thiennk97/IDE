use matchbox_ide_lib::acp::{
    build_codex_quota_group, decode_base64, describe_claude_tool, describe_codex_item,
    encode_base64, encode_claude_project_slug, extract_claude_message_text,
    extract_claude_todo_entries, extract_codex_user_message_parts, image_mime_for_path,
    parse_agy_login_status,
    parse_claude_auth_status, parse_codex_account, parse_session_info, resolve_attachment_path,
    sanitize_session_title, session_matches_workspace, unix_secs_to_iso8601,
};
use serde_json::json;

mod describe_thread_title_and_workspace_filtering {
    use super::*;

    #[test]
    fn it_sanitizes_focus_project_context_and_file_pills_from_session_titles() {
        let legacy = "[Focus project: C:\\Users\\admin\\Documents\\IDE | Open workspace folders: C:\\Users\\admin\\Desktop\\HerbalVideoTool, C:\\Users\\admin\\Documents\\IDE]\n@[src/App.tsx:L10-L20]\nSửa lỗi git gutter giúp anh";
        assert_eq!(sanitize_session_title(legacy), "Sửa lỗi git gutter giúp anh");

        let modern = "Điều tra bug multi-thread\n\n[MatchBox Context]\nFocus project: C:\\Users\\admin\\Documents\\IDE";
        assert_eq!(sanitize_session_title(modern), "Điều tra bug multi-thread");

        let pure_context = "[Focus project: C:\\Users\\admin\\Documents\\IDE]";
        assert_eq!(sanitize_session_title(pure_context), "");
    }

    #[test]
    fn it_matches_open_projects_and_rejects_home_umbrella_leakage() {
        let home = matchbox_ide_lib::deps::home_dir();
        let home_path = std::path::Path::new(&home);
        let proj_herbal = home_path.join("Desktop").join("HerbalVideoTool");
        let proj_ide = home_path.join("Documents").join("IDE");
        let projects = vec![
            proj_herbal.to_string_lossy().to_string(),
            proj_ide.to_string_lossy().to_string(),
        ];

        assert!(session_matches_workspace(
            &proj_ide.to_string_lossy(),
            Some(&home),
            &projects
        ));
        assert!(session_matches_workspace(
            &proj_herbal.join("sub").to_string_lossy(),
            Some(&home),
            &projects
        ));
        assert!(!session_matches_workspace(
            &home_path.join("Downloads").join("UnrelatedRepo").to_string_lossy(),
            Some(&home),
            &projects
        ));
    }

    #[test]
    fn it_encodes_claude_project_slugs_deterministically() {
        let slug = encode_claude_project_slug(r"C:\Users\admin\Documents\IDE");
        assert!(!slug.is_empty());
        assert!(!slug.contains('\\'));
        assert!(!slug.contains(':'));
    }
}

mod describe_provider_parsers_and_protocol_helpers {
    use super::*;

    #[test]
    fn it_parses_acp_session_info_and_models() {
        let raw = json!({
            "sessionId": "sess-123",
            "models": {
                "currentModelId": "gemini-2.5-pro",
                "availableModels": [
                    { "modelId": "gemini-2.5-pro", "name": "Gemini 2.5 Pro", "description": "Pro" },
                    { "modelId": "gemini-2.5-flash", "name": "Gemini 2.5 Flash" }
                ]
            }
        });
        let info = parse_session_info(&raw, "Antigravity", "1.0.0");
        assert_eq!(info.session_id, "sess-123");
        assert_eq!(info.agent_name, "Antigravity");
        assert_eq!(info.current_model_id, "gemini-2.5-pro");
        assert_eq!(info.models.len(), 2);
    }

    #[test]
    fn it_parses_claude_codex_and_agy_auth_statuses() {
        let (ok, plan, email, _detail) = parse_claude_auth_status(
            r#"{"loggedIn":true,"email":"dev@matchbox.io","subscriptionType":"max"}"#,
            "",
            true,
        );
        assert!(ok);
        assert_eq!(plan, "Claude Max");
        assert_eq!(email, "dev@matchbox.io");

        let (codex_ok, codex_plan, codex_email) = parse_codex_account(&json!({
            "account": { "type": "chatgpt", "email": "codex@matchbox.io", "planType": "plus" }
        }));
        assert!(codex_ok);
        assert_eq!(codex_plan, "ChatGPT Plus");
        assert_eq!(codex_email, "codex@matchbox.io");

        let (agy_ok, agy_email, _agy_detail) =
            parse_agy_login_status("Logged in as dev@matchbox.io\n", "", true);
        assert!(agy_ok);
        assert_eq!(agy_email, "dev@matchbox.io");
    }

    #[test]
    fn it_extracts_claude_messages_todos_and_tool_descriptions() {
        let content = json!([
            { "type": "text", "text": "Hello " },
            { "type": "text", "text": "world" }
        ]);
        assert_eq!(extract_claude_message_text(&content), "Hello \nworld");

        let todos = extract_claude_todo_entries(&json!({
            "todos": [
                { "content": "Write specs", "status": "in_progress" },
                { "content": "Run cargo test", "status": "completed" }
            ]
        }))
        .expect("should parse todos");
        assert_eq!(todos.len(), 2);
        assert_eq!(todos[0]["status"], "in_progress");
        assert_eq!(todos[1]["status"], "completed");

        let (title, kind) = describe_claude_tool("Edit", &json!({ "file_path": "src/App.tsx" }));
        assert!(title.contains("App.tsx"));
        assert_eq!(kind, "file_change");
    }

    #[test]
    fn it_describes_codex_items_and_quota_buckets() {
        let desc = describe_codex_item(&json!({
            "type": "commandExecution",
            "id": "cmd-1",
            "command": "cargo test"
        }))
        .expect("should describe commandExecution");
        assert_eq!(desc.0, "cmd-1");
        assert!(desc.1.contains("cargo test"));

        let quota = build_codex_quota_group(
            "Codex".into(),
            &json!({
                "primary": { "usedPercent": 25.0, "windowDurationMins": 300, "resetsAt": 1735500000 },
                "secondary": { "usedPercent": 40.0, "windowDurationMins": 10080, "resetsAt": 1736000000 }
            }),
        )
        .expect("should build quota group");
        assert_eq!(quota.buckets.len(), 2);
        assert_eq!(quota.buckets[0].remaining_percent, Some(75));
        assert_eq!(quota.buckets[0].window, "5h");
        assert_eq!(quota.buckets[1].remaining_percent, Some(60));
        assert_eq!(quota.buckets[1].window, "weekly");
    }

    #[test]
    fn it_handles_base64_attachments_and_iso8601_timestamps() {
        let sample = b"MatchBoxIDE-UTF8-\xE2\x9C\x85";
        let encoded = encode_base64(sample);
        let decoded = decode_base64(&encoded).expect("valid base64");
        assert_eq!(decoded, sample);

        assert_eq!(image_mime_for_path("shot.png"), Some("image/png"));
        assert_eq!(image_mime_for_path("photo.WEBP"), Some("image/webp"));
        assert_eq!(image_mime_for_path("notes.txt"), None);

        let resolved = resolve_attachment_path("/repo", "src/main.rs");
        assert!(resolved.ends_with("src/main.rs") || resolved.ends_with(r"src\main.rs"));

        assert_eq!(unix_secs_to_iso8601(0), "");
        assert_eq!(unix_secs_to_iso8601(1735689600), "2025-01-01T00:00:00Z");
    }

    #[test]
    fn it_extracts_codex_user_message_text_and_local_image_refs() {
        let content = vec![
            json!({ "type": "text", "text": "Fix alignment" }),
            json!({ "type": "text", "text": "" }),
            json!({ "type": "localImage", "path": "/Users/me/shot 1.png" }),
            json!({ "type": "localImage", "path": "" }),
            json!({ "type": "localImage", "path": "/Users/me/shot 2.webp" }),
        ];
        assert_eq!(
            extract_codex_user_message_parts(&content),
            vec!["@[/Users/me/shot 1.png] @[/Users/me/shot 2.webp]", "Fix alignment"]
        );
    }
}

mod describe_keep_awake {
    use matchbox_ide_lib::keep_awake::{KeepAwakeManager, WakeLockBackend};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::thread;

    #[derive(Clone, Default)]
    struct MockWakeLock {
        acquire_calls: Arc<AtomicUsize>,
        release_calls: Arc<AtomicUsize>,
        fail_next_acquire: Arc<AtomicBool>,
    }

    impl WakeLockBackend for MockWakeLock {
        fn acquire(&self) -> Result<(), String> {
            self.acquire_calls.fetch_add(1, Ordering::SeqCst);
            if self.fail_next_acquire.swap(false, Ordering::SeqCst) {
                return Err("mock acquire failure".to_string());
            }
            Ok(())
        }

        fn release(&self) {
            self.release_calls.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn it_acquires_and_releases_on_single_guard_lifecycle() {
        let mock = MockWakeLock::default();
        let manager = Arc::new(KeepAwakeManager::with_backend(Box::new(mock.clone())));

        assert_eq!(manager.active_count(), 0);
        assert!(!manager.is_awake());

        {
            let _guard = manager.acquire();
            assert_eq!(manager.active_count(), 1);
            assert!(manager.is_awake());
            assert_eq!(mock.acquire_calls.load(Ordering::SeqCst), 1);
            assert_eq!(mock.release_calls.load(Ordering::SeqCst), 0);
        }

        assert_eq!(manager.active_count(), 0);
        assert!(!manager.is_awake());
        assert_eq!(mock.acquire_calls.load(Ordering::SeqCst), 1);
        assert_eq!(mock.release_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn it_refcounts_concurrent_guards_and_reacquires_after_zero() {
        let mock = MockWakeLock::default();
        let manager = Arc::new(KeepAwakeManager::with_backend(Box::new(mock.clone())));

        let g1 = manager.acquire();
        let g2 = manager.acquire();
        let g3 = manager.acquire();
        assert_eq!(manager.active_count(), 3);
        assert!(manager.is_awake());
        assert_eq!(mock.acquire_calls.load(Ordering::SeqCst), 1);
        assert_eq!(mock.release_calls.load(Ordering::SeqCst), 0);

        drop(g2);
        assert_eq!(manager.active_count(), 2);
        assert!(manager.is_awake());
        assert_eq!(mock.release_calls.load(Ordering::SeqCst), 0);

        drop(g1);
        assert_eq!(manager.active_count(), 1);
        assert!(manager.is_awake());
        assert_eq!(mock.release_calls.load(Ordering::SeqCst), 0);

        drop(g3);
        assert_eq!(manager.active_count(), 0);
        assert!(!manager.is_awake());
        assert_eq!(mock.release_calls.load(Ordering::SeqCst), 1);

        {
            let _g4 = manager.acquire();
            assert_eq!(manager.active_count(), 1);
            assert!(manager.is_awake());
            assert_eq!(mock.acquire_calls.load(Ordering::SeqCst), 2);
        }
        assert_eq!(manager.active_count(), 0);
        assert!(!manager.is_awake());
        assert_eq!(mock.release_calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn it_handles_backend_acquire_failure_and_recovers() {
        let mock = MockWakeLock::default();
        mock.fail_next_acquire.store(true, Ordering::SeqCst);
        let manager = Arc::new(KeepAwakeManager::with_backend(Box::new(mock.clone())));

        {
            let _g1 = manager.acquire();
            assert_eq!(manager.active_count(), 1);
            assert!(!manager.is_awake());
            assert_eq!(mock.acquire_calls.load(Ordering::SeqCst), 1);
        }

        assert_eq!(manager.active_count(), 0);
        assert!(!manager.is_awake());
        assert_eq!(mock.release_calls.load(Ordering::SeqCst), 0);

        {
            let _g2 = manager.acquire();
            assert_eq!(manager.active_count(), 1);
            assert!(manager.is_awake());
            assert_eq!(mock.acquire_calls.load(Ordering::SeqCst), 2);
        }
        assert_eq!(manager.active_count(), 0);
        assert!(!manager.is_awake());
        assert_eq!(mock.release_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn it_isolates_epochs_on_release_all_sync() {
        let mock = MockWakeLock::default();
        let manager = Arc::new(KeepAwakeManager::with_backend(Box::new(mock.clone())));

        let stale_guard = manager.acquire();
        assert_eq!(manager.active_count(), 1);
        assert!(manager.is_awake());

        manager.release_all_sync();
        assert_eq!(manager.active_count(), 0);
        assert!(!manager.is_awake());
        assert_eq!(mock.release_calls.load(Ordering::SeqCst), 1);

        let new_guard = manager.acquire();
        assert_eq!(manager.active_count(), 1);
        assert!(manager.is_awake());
        assert_eq!(mock.acquire_calls.load(Ordering::SeqCst), 2);

        drop(stale_guard);
        assert_eq!(manager.active_count(), 1);
        assert!(manager.is_awake());
        assert_eq!(mock.release_calls.load(Ordering::SeqCst), 1);

        drop(new_guard);
        assert_eq!(manager.active_count(), 0);
        assert!(!manager.is_awake());
        assert_eq!(mock.release_calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn it_stays_balanced_under_multithreaded_stress() {
        let mock = MockWakeLock::default();
        let manager = Arc::new(KeepAwakeManager::with_backend(Box::new(mock.clone())));
        let mut handles = Vec::new();

        for _ in 0..16 {
            let mgr = Arc::clone(&manager);
            handles.push(thread::spawn(move || {
                for _ in 0..20 {
                    let _g = mgr.acquire();
                    thread::yield_now();
                }
            }));
        }

        for h in handles {
            h.join().expect("worker thread panicked");
        }

        assert_eq!(manager.active_count(), 0);
        assert!(!manager.is_awake());
        let acq = mock.acquire_calls.load(Ordering::SeqCst);
        let rel = mock.release_calls.load(Ordering::SeqCst);
        assert!(acq >= 1);
        assert_eq!(acq, rel);
    }

    #[test]
    fn it_acquires_and_releases_system_wake_lock_cleanly() {
        let manager = Arc::new(KeepAwakeManager::new());
        {
            let _guard = manager.acquire();
            assert_eq!(manager.active_count(), 1);
            if cfg!(any(target_os = "macos", target_os = "windows")) {
                assert!(manager.is_awake());
            }
        }
        assert_eq!(manager.active_count(), 0);
        assert!(!manager.is_awake());
    }
}

mod describe_permission_gate {
    use matchbox_ide_lib::acp::{
        acp_respond_permission_with_state, extract_codex_approval_session_id,
        extract_codex_item_payloads, format_codex_approval_command, truncate_tool_value, AcpState,
    };
    use serde_json::json;

    #[tokio::test]
    async fn it_routes_allow_once_allow_session_deny_and_cancels_cleanly() {
        let state = AcpState::default();

        // Unknown request_id returns Ok(false)
        assert!(!acp_respond_permission_with_state(
            &state,
            "perm-missing".to_string(),
            "allow_once".to_string(),
            None
        )
        .await
        .unwrap());

        // allow_once does NOT mark session as auto-approved
        let (id1, rx1) = state.register_pending_permission_for_test("s1").await;
        assert!(acp_respond_permission_with_state(
            &state,
            id1,
            "allow_once".to_string(),
            Some("opt_once".to_string())
        )
        .await
        .unwrap());
        let d1 = rx1.await.unwrap();
        assert_eq!(d1.decision, "allow_once");
        assert_eq!(d1.option_id.as_deref(), Some("opt_once"));
        assert!(!state.is_session_auto_approved("s1").await);

        // allow_session marks that session auto-approved without affecting others
        let (id2, rx2) = state.register_pending_permission_for_test("s2").await;
        assert!(acp_respond_permission_with_state(
            &state,
            id2,
            "allow_session".to_string(),
            None
        )
        .await
        .unwrap());
        assert_eq!(rx2.await.unwrap().decision, "allow_session");
        assert!(state.is_session_auto_approved("s2").await);
        assert!(!state.is_session_auto_approved("s1").await);

        // cancel_pending_permissions_for_session unblocks waiters with cancel
        let (_id3, rx3) = state.register_pending_permission_for_test("s3").await;
        let (_id4, rx4) = state.register_pending_permission_for_test("s4").await;
        state.cancel_pending_permissions_for_session("s3").await;
        assert_eq!(rx3.await.unwrap().decision, "cancel");
        // s4 stays untouched until explicitly responded
        assert!(acp_respond_permission_with_state(
            &state,
            _id4,
            "deny".to_string(),
            None
        )
        .await
        .unwrap());
        assert_eq!(rx4.await.unwrap().decision, "deny");

        // Concurrent requests in same session are ALL resolved on allow_session
        let (c1, crx1) = state.register_pending_permission_for_test("s5").await;
        let (_c2, crx2) = state.register_pending_permission_for_test("s5").await;
        let (_other, other_rx) = state.register_pending_permission_for_test("s6").await;
        assert!(acp_respond_permission_with_state(
            &state,
            c1,
            "allow_session".to_string(),
            Some("opt_always".to_string())
        )
        .await
        .unwrap());
        let cd1 = crx1.await.unwrap();
        assert_eq!(cd1.decision, "allow_session");
        assert_eq!(cd1.option_id.as_deref(), Some("opt_always"));
        let cd2 = crx2.await.unwrap();
        assert_eq!(cd2.decision, "allow_session");
        assert_eq!(cd2.option_id, None);
        assert!(state.is_session_auto_approved("s5").await);

        // clear_session_auto_approval resets session approval without affecting other sessions
        state.clear_session_auto_approval("s5").await;
        assert!(!state.is_session_auto_approved("s5").await);
        assert!(state.is_session_auto_approved("s2").await);

        // s6 remains untouched until cancelled
        state.cancel_pending_permissions_for_session("s6").await;
        assert_eq!(other_rx.await.unwrap().decision, "cancel");
    }

    #[test]
    fn it_handles_codex_null_fields_and_legacy_v1_approval_params() {
        // Explicit JSON null result must NOT shadow error payload
        let failed_mcp = json!({
            "type": "mcpToolCall",
            "arguments": null,
            "input": { "q": "test" },
            "result": null,
            "error": { "message": "boom" }
        });
        let (raw_in, raw_out) = extract_codex_item_payloads(&failed_mcp);
        assert_eq!(raw_in.unwrap()["q"], "test");
        assert_eq!(raw_out.unwrap()["message"], "boom");

        // item/started with null exitCode / aggregatedOutput emits None rawOutput
        let started_cmd = json!({
            "type": "commandExecution",
            "command": "echo hi",
            "exitCode": null,
            "aggregatedOutput": null,
            "stderr": null
        });
        let (cmd_in, cmd_out) = extract_codex_item_payloads(&started_cmd);
        assert_eq!(cmd_in.unwrap()["command"], "echo hi");
        assert!(cmd_out.is_none());

        // Legacy v1 approval conversationId + string[] command
        let legacy = json!({
            "conversationId": "conv-123",
            "command": ["git", "status", "--short"]
        });
        assert_eq!(extract_codex_approval_session_id(&legacy), "conv-123");
        assert_eq!(format_codex_approval_command(&legacy), "git status --short");
    }

    #[test]
    fn it_truncates_large_tool_payloads_preserving_json_structure() {
        let big = "x".repeat(500);
        let val = json!({
            "command": "echo hi",
            "stdout": big,
            "nested": { "items": [1, 2, 3] }
        });
        let capped = truncate_tool_value(&val, 120);
        assert_eq!(capped["command"], "echo hi");
        let stdout = capped["stdout"].as_str().unwrap();
        assert!(stdout.contains("truncated"));
        assert!(stdout.len() < 200);
    }

    #[tokio::test]
    async fn it_atomically_blocks_registration_after_allow_session_and_handles_empty_sid_and_cancel() {
        let state = AcpState::default();

        // Atomic register_if_not_approved returns Some before allow_session, None after
        let (p1, rx1) = state
            .register_permission_if_not_approved_for_test("sess-atomic")
            .await
            .expect("should register before allow_session");
        assert!(acp_respond_permission_with_state(
            &state,
            p1,
            "allow_session".to_string(),
            None
        )
        .await
        .unwrap());
        assert_eq!(rx1.await.unwrap().decision, "allow_session");
        assert!(state
            .register_permission_if_not_approved_for_test("sess-atomic")
            .await
            .is_none());

        // Explicit "cancel" decision resolves a specific request_id (including empty session_id)
        let (ec, erx) = state.register_pending_permission_for_test("").await;
        assert!(acp_respond_permission_with_state(
            &state,
            ec,
            "cancel".to_string(),
            None
        )
        .await
        .unwrap());
        assert_eq!(erx.await.unwrap().decision, "cancel");

        // Empty session_id siblings are resolved together on allow_session without marking "" approved
        let (e1, erx1) = state.register_pending_permission_for_test("").await;
        let (_e2, erx2) = state.register_pending_permission_for_test("").await;
        assert!(acp_respond_permission_with_state(
            &state,
            e1,
            "allow_session".to_string(),
            None
        )
        .await
        .unwrap());
        assert_eq!(erx1.await.unwrap().decision, "allow_session");
        assert_eq!(erx2.await.unwrap().decision, "allow_session");
        assert!(!state.is_session_auto_approved("").await);

        // Nested Codex v2 approval threadId extraction
        let nested = json!({ "item": { "threadId": "thr-nested" } });
        assert_eq!(extract_codex_approval_session_id(&nested), "thr-nested");
    }

    #[test]
    fn it_never_reuses_empty_session_id_on_live_context_after_project_switch() {
        use matchbox_ide_lib::acp::{decide_existing_context_reuse, ExistingContextReuse};

        // Live context with active session -> reuse as-is
        assert_eq!(
            decide_existing_context_reuse(true, true, "sess-proj-a"),
            ExistingContextReuse::ReuseSession
        );
        // Live context whose session_id was cleared by acp_close_session during project switch ->
        // must allocate a fresh session instead of returning ""
        assert_eq!(
            decide_existing_context_reuse(true, true, ""),
            ExistingContextReuse::CreateNewSession
        );
        assert_eq!(
            decide_existing_context_reuse(true, true, "   "),
            ExistingContextReuse::CreateNewSession
        );
        // Dead context or auto_approve mismatch -> restart context
        assert_eq!(
            decide_existing_context_reuse(false, true, "sess-proj-a"),
            ExistingContextReuse::RestartContext
        );
        assert_eq!(
            decide_existing_context_reuse(true, false, "sess-proj-a"),
            ExistingContextReuse::RestartContext
        );
    }

    #[test]
    fn it_hands_primary_session_to_a_live_sibling_when_primary_tab_closes() {
        use matchbox_ide_lib::acp::next_primary_session_after_close;

        let siblings = vec!["sess-c".to_string(), "sess-b".to_string()];
        // Closing a non-primary tab never touches the primary
        assert_eq!(next_primary_session_after_close("sess-a", "sess-b", &siblings), None);
        // Closing the primary hands over deterministically to a live sibling (never "")
        assert_eq!(
            next_primary_session_after_close("sess-a", "sess-a", &siblings),
            Some("sess-b".to_string())
        );
        // The closing session and blank ids are never picked
        let noisy = vec!["sess-a".to_string(), "  ".to_string(), "sess-z".to_string()];
        assert_eq!(
            next_primary_session_after_close("sess-a", "sess-a", &noisy),
            Some("sess-z".to_string())
        );
        // No sibling left -> cleared so acp_start allocates a fresh session
        assert_eq!(
            next_primary_session_after_close("sess-a", "sess-a", &[]),
            Some(String::new())
        );
    }

    #[test]
    fn it_rejects_empty_or_whitespace_session_ids() {
        use matchbox_ide_lib::acp::validate_non_empty_session_id;

        assert!(validate_non_empty_session_id("").is_err());
        assert!(validate_non_empty_session_id("   ").is_err());
        assert!(validate_non_empty_session_id("\t\n").is_err());
        assert!(validate_non_empty_session_id("sess-123").is_ok());
    }

    #[test]
    fn it_routes_new_session_to_live_matching_context_or_starts_fresh() {
        use matchbox_ide_lib::acp::{
            decide_new_session_route, should_restart_after_session_alloc_failure, NewSessionRoute,
        };

        assert_eq!(
            decide_new_session_route(Some(true), true),
            NewSessionRoute::UseLiveContext
        );
        assert_eq!(
            decide_new_session_route(Some(true), false),
            NewSessionRoute::StartContext
        );
        assert_eq!(
            decide_new_session_route(Some(false), true),
            NewSessionRoute::StartContext
        );
        assert_eq!(
            decide_new_session_route(None, true),
            NewSessionRoute::StartContext
        );

        // Live context failure surfaces the real error instead of killing background threads
        assert!(!should_restart_after_session_alloc_failure(Some(true)));
        assert!(should_restart_after_session_alloc_failure(Some(false)));
        assert!(should_restart_after_session_alloc_failure(None));
    }

    #[test]
    fn it_marks_replaced_session_for_full_close_regardless_of_context() {
        use matchbox_ide_lib::acp::replaced_session_to_close;

        assert_eq!(
            replaced_session_to_close(Some("sess-old"), "sess-new"),
            Some("sess-old".to_string())
        );
        assert_eq!(replaced_session_to_close(Some("sess-same"), "sess-same"), None);
        assert_eq!(replaced_session_to_close(Some("   "), "sess-new"), None);
        assert_eq!(replaced_session_to_close(None, "sess-new"), None);
    }

    #[test]
    fn it_scopes_context_lookup_to_explicit_provider_without_cross_provider_fallback() {
        use matchbox_ide_lib::acp::{pick_scoped_context_key, AgentProvider};

        let contexts = vec![
            ("antigravity::/proj-a".to_string(), AgentProvider::Antigravity),
            ("codex::/proj-a".to_string(), AgentProvider::Codex),
            ("codex::/proj-b".to_string(), AgentProvider::Codex),
        ];

        // Even when global active_provider/active_key points to Codex, explicit Antigravity selects Antigravity
        assert_eq!(
            pick_scoped_context_key(
                Some(AgentProvider::Antigravity),
                AgentProvider::Codex,
                Some("/proj-a"),
                Some("codex::/proj-a"),
                &contexts
            ),
            Some("antigravity::/proj-a".to_string())
        );

        // Explicit provider with no context for that provider returns None (never falls back to Codex)
        assert_eq!(
            pick_scoped_context_key(
                Some(AgentProvider::Claude),
                AgentProvider::Codex,
                Some("/proj-a"),
                Some("codex::/proj-a"),
                &contexts
            ),
            None
        );

        // Explicit Codex without workspace prefers active_key if same provider, else deterministic key
        assert_eq!(
            pick_scoped_context_key(
                Some(AgentProvider::Codex),
                AgentProvider::Antigravity,
                None,
                Some("antigravity::/proj-a"),
                &contexts
            ),
            Some("codex::/proj-a".to_string())
        );

        // Unspecified provider preserves legacy active_provider/active_key lookup
        assert_eq!(
            pick_scoped_context_key(
                None,
                AgentProvider::Codex,
                Some("/proj-missing"),
                Some("codex::/proj-b"),
                &contexts
            ),
            Some("codex::/proj-b".to_string())
        );
    }
}
