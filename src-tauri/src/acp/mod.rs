use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};

mod antigravity;
mod auth;
mod claude;
mod codex;
mod commands;
mod prompt;
mod rpc;
mod types;

pub use antigravity::*;
pub use auth::*;
pub use claude::*;
pub use codex::*;
pub use commands::*;
pub use prompt::*;
pub use rpc::*;
pub use types::*;

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[test]
    fn coalescer_merges_same_session_and_kind_and_flushes_on_switch() {
        let mut c = DeltaCoalescerCore::new();
        assert!(c.flush_deadline().is_none());

        assert!(c.push("s1", "agent_message_chunk", "Hello ").is_empty());
        assert!(c.flush_deadline().is_some());
        assert!(c.push("s1", "agent_message_chunk", "world").is_empty());

        // Switching kind flushes previous chunk in order
        let out = c.push("s1", "agent_thought_chunk", "thinking...");
        assert_eq!(
            out,
            vec![CoalescedDelta {
                session_id: "s1".into(),
                kind: "agent_message_chunk",
                text: "Hello world".into(),
            }]
        );

        // Switching session flushes previous chunk in order
        let out2 = c.push("s2", "agent_message_chunk", "other");
        assert_eq!(
            out2,
            vec![CoalescedDelta {
                session_id: "s1".into(),
                kind: "agent_thought_chunk",
                text: "thinking...".into(),
            }]
        );

        assert_eq!(
            c.take_flush(),
            Some(CoalescedDelta {
                session_id: "s2".into(),
                kind: "agent_message_chunk",
                text: "other".into(),
            })
        );
        assert!(c.flush_deadline().is_none());
        assert!(c.take_flush().is_none());
    }

    #[test]
    fn coalescer_flushes_immediately_at_byte_cap() {
        let mut c = DeltaCoalescerCore::new();
        let big = "a".repeat(STREAM_COALESCE_MAX_BYTES);
        let out = c.push("s1", "agent_message_chunk", &big);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].text.len(), STREAM_COALESCE_MAX_BYTES);
        assert!(c.flush_deadline().is_none());
    }

    #[test]
    fn extract_coalesceable_delta_preserves_non_standard_events() {
        let std_msg = json!({
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "hi" }
            }
        });
        assert_eq!(
            extract_coalesceable_acp_delta(&std_msg),
            Some(("s1", "agent_message_chunk", "hi"))
        );

        // Extra metadata must NOT be coalesced (forwarded verbatim)
        let extra = json!({
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "hi", "annotations": [] }
            }
        });
        assert_eq!(extract_coalesceable_acp_delta(&extra), None);

        // Tool call must NOT be coalesced
        let tool = json!({
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "t1",
                "title": "Read file"
            }
        });
        assert_eq!(extract_coalesceable_acp_delta(&tool), None);
    }

    #[tokio::test]
    async fn read_bounded_line_resumable_survives_cancellation_and_shrinks() {
        let (mut tx, rx) = tokio::io::duplex(64);
        let writer = tokio::spawn(async move {
            // Send first half of a large line, pause so select timer fires, then finish line
            let part1 = "x".repeat(40_000);
            let part2 = "y".repeat(40_000);
            tx.write_all(part1.as_bytes()).await.unwrap();
            tokio::time::sleep(Duration::from_millis(40)).await;
            tx.write_all(part2.as_bytes()).await.unwrap();
            tx.write_all(b"\nsecond\r\n").await.unwrap();
            tx.shutdown().await.unwrap();
        });

        let mut reader = BufReader::new(rx);
        let mut buf = Vec::with_capacity(4096);
        let mut total_read = 0usize;
        let mut timer_fired = false;

        let line1 = loop {
            let deadline = tokio::time::Instant::now() + Duration::from_millis(10);
            tokio::select! {
                biased;
                res = crate::deps::read_bounded_line_resumable(
                    &mut reader,
                    &mut buf,
                    &mut total_read,
                    MAX_ACP_LINE_BYTES,
                ) => {
                    break res.unwrap().unwrap();
                }
                _ = tokio::time::sleep_until(deadline) => {
                    timer_fired = true;
                }
            }
        };

        assert!(timer_fired, "select timer should have interrupted mid-line");
        assert_eq!(line1.len(), 80_000);
        assert!(line1.starts_with("xxxx"));
        assert!(line1.ends_with("yyyy"));
        // Buffer must have shrunk from >64KB back down to <= 4KB
        assert!(buf.capacity() <= 8192, "capacity stayed high: {}", buf.capacity());

        let line2 = crate::deps::read_bounded_line_resumable(
            &mut reader,
            &mut buf,
            &mut total_read,
            MAX_ACP_LINE_BYTES,
        )
        .await
        .unwrap();
        assert_eq!(line2.as_deref(), Some("second"));

        let eof = crate::deps::read_bounded_line_resumable(
            &mut reader,
            &mut buf,
            &mut total_read,
            MAX_ACP_LINE_BYTES,
        )
        .await
        .unwrap();
        assert_eq!(eof, None);
        writer.await.unwrap();
    }

    #[test]
    fn sanitize_session_title_strips_focus_and_context_metadata() {
        assert_eq!(
            sanitize_session_title(
                "[Focus project: C:\\Users\\admin\\Documents\\IDE | Open workspace folders: C:\\a, C:\\b]\nfix git gutter bug"
            ),
            "fix git gutter bug"
        );
        assert_eq!(
            sanitize_session_title(
                "[Focus project: C:\\Users\\admin\\Documents\\IDE | Open workspa..."
            ),
            ""
        );
        assert_eq!(
            sanitize_session_title(
                "Check parallel thread crash\n\n[MatchBox Context]\n[Focus project: /repo]\n[Mode: Ask / Read-Only]"
            ),
            "Check parallel thread crash"
        );
        assert_eq!(
            sanitize_session_title("@[src/App.tsx:L10-L20] refactor git status"),
            "refactor git status"
        );
        assert_eq!(
            sanitize_session_title(
                "Attached image file(s) (please use the Read tool to view them):\n- /tmp/a.png\nexplain this UI bug"
            ),
            "explain this UI bug"
        );
    }

    #[test]
    fn session_matches_workspace_rejects_home_umbrella_for_unrelated_repos() {
        let home = crate::deps::home_dir();
        if home.is_empty() {
            return;
        }
        let proj_a = Path::new(&home).join("Documents").join("IDE").to_string_lossy().to_string();
        let proj_b = Path::new(&home).join("Desktop").join("OtherApp").to_string_lossy().to_string();
        let unrelated = Path::new(&home).join("Projects").join("Secret").to_string_lossy().to_string();
        let open = vec![proj_a.clone(), proj_b];

        assert!(session_matches_workspace(&proj_a, Some(&home), &open));
        assert!(!session_matches_workspace(&unrelated, Some(&home), &open));
        assert!(!session_matches_workspace(&home, Some(&home), &open));
    }

    #[test]
    fn actionable_stderr_line_filters_benign_startup_noise() {
        assert!(!is_actionable_stderr_line(""));
        assert!(!is_actionable_stderr_line(
            "E1230 22:18:36.080738 1 launchsteps.go:182] Failed to resolve GeminiDir \".gemini\""
        ));
        assert!(!is_actionable_stderr_line(
            "W1230 22:18:38.521784 199 store.go:36] Terminal sandbox unavailable"
        ));
        assert!(!is_actionable_stderr_line(
            "W1230 22:18:36.080738 111 rpcs_plugin_auth.go:133] Not reloading plugin MCP servers"
        ));
        assert!(is_actionable_stderr_line(
            "E1230 22:20:01.000000 42 server.go:100] stream error: connection reset"
        ));
        assert!(is_actionable_stderr_line("HTTP 429 rate limit exceeded"));
        assert!(is_actionable_stderr_line("panic: runtime error: invalid memory address"));
        assert!(is_actionable_stderr_line("request timed out waiting for backend"));
    }
}

