mod support;

use matchbox_ide_lib::deps::{configure_std_command, read_bounded_line, read_bounded_line_resumable};
use matchbox_ide_lib::lsp::{
    completion_kind_name, parse_diagnostics, parse_lsp_location, path_to_uri, uri_to_path,
};
use matchbox_ide_lib::terminal::decode_utf8_streaming;
use matchbox_ide_lib::watcher::{
    build_watched_roots, classify_event, classify_git_dir_rel, classify_rel_path, PathDisposition,
    PendingBatch,
};
use notify::event::{CreateKind, DataChange, ModifyKind};
use notify::{Event, EventKind};
use serde_json::json;
use std::path::Path;
use support::{TempGitRepo, TempWorkspace};

mod describe_workspace_watcher {
    use super::*;

    #[test]
    fn it_classifies_workspace_files_git_state_packed_refs_and_ignored_dirs() {
        assert_eq!(classify_rel_path(Path::new("src/App.tsx")), PathDisposition::Workspace);
        assert_eq!(classify_rel_path(Path::new(".gitignore")), PathDisposition::GitignoreFile);
        assert_eq!(classify_rel_path(Path::new(".git/HEAD")), PathDisposition::GitHeadChange);
        assert_eq!(classify_rel_path(Path::new(".git/index")), PathDisposition::GitState);
        assert_eq!(classify_rel_path(Path::new(".git/packed-refs")), PathDisposition::GitState);
        assert_eq!(
            classify_rel_path(Path::new(".git/refs/heads/main")),
            PathDisposition::GitState
        );
        assert_eq!(
            classify_rel_path(Path::new(".git/refs/heads/main.lock")),
            PathDisposition::Ignore
        );
        assert_eq!(classify_rel_path(Path::new("node_modules/react/index.js")), PathDisposition::Ignore);
        assert_eq!(classify_git_dir_rel(&["packed-refs"]), PathDisposition::GitState);
    }

    #[test]
    fn it_sets_content_overflow_when_more_than_64_files_modify_in_one_batch() {
        let ws = TempWorkspace::new();
        let roots = build_watched_roots(vec![ws.root_str()]);
        let mut batch = PendingBatch::default();

        for i in 0..70 {
            let p = ws.write(&format!("f{}.ts", i), "x");
            batch.push_content(0, p);
        }

        let payload = batch.finalize(&roots);
        assert!(payload.content_overflow, "overflow flag must be true when >64 files modify");
        assert_eq!(payload.content_paths.len(), 64);
    }

    #[test]
    fn it_detects_external_git_dir_for_monorepo_subfolders_and_classifies_git_events() {
        let repo = TempGitRepo::new();
        repo.commit_file("packages/ui/btn.tsx", "export const Btn = 1;\n", "init");

        let sub = repo.path_str("packages/ui");
        let roots = build_watched_roots(vec![sub]);
        assert_eq!(roots.len(), 1);
        let ext_git = roots[0]
            .external_git_dir
            .clone()
            .expect("monorepo subfolder must resolve external_git_dir");

        // Simulate a write to <toplevel>/.git/index
        let ev = Event {
            kind: EventKind::Modify(ModifyKind::Data(DataChange::Content)),
            paths: vec![ext_git.join("index")],
            attrs: Default::default(),
        };
        let batch = classify_event(&ev, &roots).expect("external .git/index should produce batch");
        let payload = batch.finalize(&roots);
        assert!(payload.git_changed);

        // Simulate a newly created file inside packages/ui
        let created = repo.write("packages/ui/card.tsx", "export const Card = 1;\n");
        let ev2 = Event {
            kind: EventKind::Create(CreateKind::File),
            paths: vec![std::fs::canonicalize(&created).unwrap_or(created)],
            attrs: Default::default(),
        };
        let batch2 = classify_event(&ev2, &roots).expect("new file should produce batch");
        let payload2 = batch2.finalize(&roots);
        assert_eq!(payload2.upsert_files.len(), 1);
    }
}

mod describe_lsp_helpers {
    use super::*;

    #[test]
    fn it_roundtrips_file_uris_with_spaces_and_unicode() {
        #[cfg(windows)]
        let path = r"C:\Users\admin\My Project\ghi chú.ts";
        #[cfg(not(windows))]
        let path = "/Users/admin/My Project/ghi chú.ts";

        let uri = path_to_uri(path);
        assert!(uri.starts_with("file:///"));
        assert!(uri.contains("%20"));
        assert_eq!(uri_to_path(&uri), path);
    }

    #[test]
    fn it_parses_diagnostics_locations_and_completion_kinds() {
        let diag_payload = parse_diagnostics(&json!({
            "uri": "file:///tmp/demo.ts",
            "diagnostics": [
                {
                    "range": {
                        "start": { "line": 4, "character": 2 },
                        "end": { "line": 4, "character": 10 }
                    },
                    "severity": 1,
                    "message": "Cannot find name 'foo'",
                    "source": "ts"
                }
            ]
        }))
        .expect("should parse diagnostics");
        assert_eq!(diag_payload.diagnostics.len(), 1);
        assert_eq!(diag_payload.diagnostics[0].severity, "error");
        assert_eq!(diag_payload.diagnostics[0].from_line, 4);

        let loc = parse_lsp_location(&json!({
            "uri": "file:///tmp/target.ts",
            "range": { "start": { "line": 9, "character": 3 } }
        }))
        .expect("should parse Location");
        assert_eq!(loc.line, 10); // 1-based line
        assert_eq!(loc.col, 4); // 1-based col

        assert_eq!(completion_kind_name(3), "function");
        assert_eq!(completion_kind_name(7), "class");
    }
}

mod describe_terminal_and_deps {
    use super::*;

    #[test]
    fn it_decodes_split_multibyte_utf8_sequences_across_pty_chunks() {
        // "Việt" split right in the middle of the 3-byte UTF-8 sequence for 'ệ' (E1 BB 87)
        let full = "Việt".as_bytes();
        let mut carry = full[..4].to_vec(); // "Vi" + first 2 bytes of 'ệ'
        let chunk1 = decode_utf8_streaming(&mut carry);
        assert_eq!(chunk1, "Vi");
        assert_eq!(carry.len(), 2);

        carry.extend_from_slice(&full[4..]);
        let chunk2 = decode_utf8_streaming(&mut carry);
        assert_eq!(chunk2, "ệt");
        assert!(carry.is_empty());
    }

    #[tokio::test]
    async fn it_reads_bounded_lines_and_truncates_oversized_frames_safely() {
        let data = b"short line\n0123456789ABCDEF\nafter\n";
        let mut reader = tokio::io::BufReader::new(&data[..]);

        let mut buf = Vec::new();
        assert_eq!(
            read_bounded_line(&mut reader, &mut buf, 12).await.unwrap(),
            Some("short line".to_string())
        );

        // Second line exceeds 12 bytes -> truncated to 12 bytes, next line still aligned!
        assert_eq!(
            read_bounded_line(&mut reader, &mut buf, 12).await.unwrap(),
            Some("0123456789AB".to_string())
        );

        let mut scratch = Vec::new();
        let mut total_read = 0usize;
        assert_eq!(
            read_bounded_line_resumable(&mut reader, &mut scratch, &mut total_read, 12)
                .await
                .unwrap(),
            Some("after".to_string())
        );
    }

    #[test]
    fn it_configures_std_commands_without_panicking() {
        let mut cmd = std::process::Command::new("git");
        configure_std_command(&mut cmd);
        assert_eq!(cmd.get_program(), "git");
    }
}
