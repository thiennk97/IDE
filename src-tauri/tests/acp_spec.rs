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
