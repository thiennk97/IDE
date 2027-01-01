mod support;

use matchbox_ide_lib::fs_ops::{
    byte_offset_to_utf16, copy_paths_to_dir_sync, create_dir, create_file, delete_path,
    find_symbol_definitions, get_file_meta, get_file_mtime, list_dir, list_workspace_files,
    passes_strict_whole_word, read_file_binary_base64, read_file_image, read_file_text,
    rename_path, save_pasted_image_bytes_in_dir, search_workspace_with_state,
    validate_external_url, write_file_text, SearchState,
};
use support::TempWorkspace;

mod describe_file_crud_and_metadata {
    use super::*;

    #[tokio::test]
    async fn it_performs_full_crud_lifecycle_and_tracks_mtime() {
        let ws = TempWorkspace::new();

        create_dir(ws.path_str("src/nested")).unwrap();
        let file_path = ws.path_str("src/nested/demo.ts");
        create_file(file_path.clone()).unwrap();
        assert!(ws.exists("src/nested/demo.ts"));

        let mtime1 = write_file_text(file_path.clone(), "hello matchbox\n".into())
            .await
            .unwrap();
        assert!(mtime1 > 0);
        assert_eq!(get_file_mtime(file_path.clone()).unwrap(), mtime1);

        let content = read_file_text(file_path.clone()).await.unwrap();
        assert_eq!(content.content, "hello matchbox\n");
        assert_eq!(content.mtime, mtime1);

        let renamed = ws.path_str("src/nested/renamed.ts");
        rename_path(file_path, renamed.clone()).unwrap();
        assert!(!ws.exists("src/nested/demo.ts"));
        assert!(ws.exists("src/nested/renamed.ts"));

        let meta = get_file_meta(renamed.clone()).await.unwrap();
        assert_eq!(meta.kind, "binary");
        assert!(meta.size_bytes > 0);

        delete_path(renamed).await.unwrap();
        assert!(!ws.exists("src/nested/renamed.ts"));
    }

    #[tokio::test]
    async fn it_reads_binary_and_image_files_as_base64_data_urls() {
        let ws = TempWorkspace::new();
        // Minimal valid 1x1 PNG header bytes
        let png_bytes: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        ws.write_bytes("assets/logo.png", png_bytes);

        let img = read_file_image(ws.path_str("assets/logo.png")).await.unwrap();
        assert_eq!(img.mime_type, "image/png");
        assert!(img.data_url.starts_with("data:image/png;base64,"));

        ws.write_bytes("assets/doc.pdf", b"%PDF-1.4\n");
        let bin = read_file_binary_base64(ws.path_str("assets/doc.pdf"))
            .await
            .unwrap();
        assert_eq!(bin.mime_type, "application/pdf");
        assert!(!bin.data_base64.is_empty());
    }

    #[tokio::test]
    async fn it_lists_directories_and_workspace_files_including_gitignored_but_skipping_node_modules() {
        let ws = TempWorkspace::new();
        ws.write(".gitignore", "ignored_env.local\n");
        ws.write("ignored_env.local", "SECRET=1\n");
        ws.write("src/index.ts", "export const ok = true;\n");
        ws.write("node_modules/pkg/index.js", "module.exports = {};\n");
        ws.write(".git/HEAD", "ref: refs/heads/main\n");

        let dir_entries = list_dir(ws.root_str()).await.unwrap();
        assert!(dir_entries.iter().any(|e| e.name == "src" && e.is_dir));

        let files = list_workspace_files(ws.root_str(), Some(500)).await.unwrap();
        let rels: Vec<String> = files.iter().map(|f| f.replace('\\', "/")).collect();
        assert!(rels.iter().any(|r| r.ends_with("src/index.ts")));
        assert!(
            rels.iter().any(|r| r.ends_with("ignored_env.local")),
            "QuickOpen should include gitignored files: {:?}",
            rels
        );
        assert!(
            !rels.iter().any(|r| r.contains("node_modules")),
            "node_modules must be skipped: {:?}",
            rels
        );
    }
}

mod describe_search_and_symbol_definitions {
    use super::*;

    #[test]
    fn it_enforces_strict_whole_word_and_utf16_offsets() {
        let line = "const foo = foo_bar + foo();";
        assert!(passes_strict_whole_word(line, 6, 9)); // `foo`
        assert!(!passes_strict_whole_word(line, 12, 15)); // `foo` inside `foo_bar`
        assert!(passes_strict_whole_word(line, 22, 25)); // `foo` before `()`

        // Surrogate pair emoji takes 2 UTF-16 code units while 4 UTF-8 bytes
        let utf = "a🚀b";
        assert_eq!(byte_offset_to_utf16(utf, 0), 0);
        assert_eq!(byte_offset_to_utf16(utf, 1), 1);
        assert_eq!(byte_offset_to_utf16(utf, 5), 3);
    }

    #[tokio::test]
    async fn it_searches_workspace_with_whole_word_case_regex_and_subfolder_glob() {
        let ws = TempWorkspace::new();
        ws.write(
            "src/alpha.ts",
            "export function renderTab() {}\nconst renderTabBar = 1;\nconst RENDERTAB = 2;\n",
        );
        ws.write("docs/readme.md", "renderTab documentation\n");

        let state = SearchState::default();

        // Whole-word case-sensitive should match ONLY `renderTab` in src/alpha.ts and docs/readme.md
        let resp = search_workspace_with_state(
            &state,
            ws.root_str(),
            "renderTab".into(),
            true,
            Some(false),
            Some(true),
            None,
            Some(0),
            Some(50),
        )
        .await
        .unwrap();
        assert_eq!(resp.total_matches, 2);

        // Glob filter restricts to src/**
        let scoped = search_workspace_with_state(
            &state,
            ws.root_str(),
            "renderTab".into(),
            true,
            Some(false),
            Some(true),
            Some("src/**".into()),
            Some(0),
            Some(50),
        )
        .await
        .unwrap();
        assert_eq!(scoped.total_files, 1);
        assert_eq!(scoped.groups[0].rel_path.replace('\\', "/"), "src/alpha.ts");
    }

    #[tokio::test]
    async fn it_ranks_real_source_definitions_above_dts_and_test_files() {
        let ws = TempWorkspace::new();
        ws.write("types/widget.d.ts", "export declare function buildWidget(): void;\n");
        ws.write("src/widget.test.ts", "function buildWidget() { return 'mock'; }\n");
        ws.write("src/widget.ts", "export function buildWidget() { return 42; }\n");

        let defs = find_symbol_definitions(ws.root_str(), "buildWidget".into())
            .await
            .unwrap();

        assert!(!defs.is_empty());
        assert!(
            defs[0].rel_path.replace('\\', "/").ends_with("src/widget.ts"),
            "Expected real source file first, got: {:?}",
            defs
        );
    }

    #[test]
    fn it_validates_external_url_schemes_and_rejects_unsafe_inputs() {
        assert_eq!(
            validate_external_url("https://github.com/thiennk97/IDE?a=1&b=2#readme").unwrap(),
            "https://github.com/thiennk97/IDE?a=1&b=2#readme"
        );
        assert_eq!(
            validate_external_url("  http://localhost:1420/docs  ").unwrap(),
            "http://localhost:1420/docs"
        );
        assert_eq!(
            validate_external_url("mailto:dev@example.com").unwrap(),
            "mailto:dev@example.com"
        );
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("-a Calculator").is_err());
        assert!(validate_external_url("https://example.com/\nfoo").is_err());
        assert!(validate_external_url("https://").is_err());
        assert!(validate_external_url("").is_err());
    }

    #[test]
    fn it_copies_external_files_and_dirs_with_collision_renaming_and_guards() {
        let external = TempWorkspace::new();
        let target = TempWorkspace::new();
        create_dir(target.path_str("assets/sub")).unwrap();

        let src_img = external.root.join("shot.png");
        let img_bytes: Vec<u8> = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 42];
        std::fs::write(&src_img, &img_bytes).unwrap();

        let src_dir = external.root.join("pack");
        std::fs::create_dir_all(src_dir.join("nested")).unwrap();
        std::fs::write(src_dir.join("nested/note.txt"), "hello nested").unwrap();

        let target_assets = target.root.join("assets");
        let first = copy_paths_to_dir_sync(
            &[
                src_img.to_string_lossy().to_string(),
                src_dir.to_string_lossy().to_string(),
            ],
            &target_assets,
        )
        .unwrap();
        assert_eq!(first.copied.len(), 2);
        assert!(first.skipped.is_empty());
        assert_eq!(std::fs::read(target_assets.join("shot.png")).unwrap(), img_bytes);
        assert_eq!(
            std::fs::read_to_string(target_assets.join("pack/nested/note.txt")).unwrap(),
            "hello nested"
        );

        // Collision auto-renames without overwriting existing files
        let second = copy_paths_to_dir_sync(&[src_img.to_string_lossy().to_string()], &target_assets)
            .unwrap();
        assert_eq!(second.copied.len(), 1);
        assert!(second.copied[0].ends_with("shot-1.png"));
        let third = copy_paths_to_dir_sync(&[src_img.to_string_lossy().to_string()], &target_assets)
            .unwrap();
        assert!(third.copied[0].ends_with("shot-2.png"));

        // Dropping a file into its own parent folder or copying a folder into itself/descendant is skipped
        let self_drop = copy_paths_to_dir_sync(
            &[
                target_assets.join("shot.png").to_string_lossy().to_string(),
                target_assets.to_string_lossy().to_string(),
            ],
            &target_assets.join("sub"),
        )
        .unwrap();
        assert_eq!(self_drop.copied.len(), 1); // shot.png copied into assets/sub
        assert_eq!(self_drop.skipped.len(), 1); // assets skipped when copied into assets/sub

        let same_parent = copy_paths_to_dir_sync(
            &[target_assets.join("shot.png").to_string_lossy().to_string()],
            &target_assets,
        )
        .unwrap();
        assert!(same_parent.copied.is_empty());
        assert_eq!(same_parent.skipped.len(), 1);
    }

    #[test]
    fn it_saves_pasted_images_safely_with_unique_names_and_size_guards() {
        let dir = TempWorkspace::new();
        let png = vec![0x89, 0x50, 0x4E, 0x47, 1, 2, 3];
        let p1 = save_pasted_image_bytes_in_dir(
            &dir.root,
            &png,
            "image/png",
            Some("../../evil shot!.png"),
        )
        .unwrap();
        let p2 = save_pasted_image_bytes_in_dir(
            &dir.root,
            &png,
            "image/jpeg",
            Some("../../evil shot!.jpg"),
        )
        .unwrap();

        assert_ne!(p1, p2);
        assert_eq!(p1.parent(), Some(dir.root.as_path()));
        assert_eq!(p2.parent(), Some(dir.root.as_path()));
        assert_eq!(p1.extension().and_then(|e| e.to_str()), Some("png"));
        assert_eq!(p2.extension().and_then(|e| e.to_str()), Some("jpg"));
        assert!(p1
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap()
            .starts_with("evilshot-"));
        assert_eq!(std::fs::read(&p1).unwrap(), png);

        assert!(save_pasted_image_bytes_in_dir(&dir.root, &[], "image/png", None).is_err());
        let oversized = vec![0u8; 15 * 1024 * 1024 + 1];
        assert!(save_pasted_image_bytes_in_dir(&dir.root, &oversized, "image/png", None).is_err());
    }
}

mod describe_quick_open_index {
    use matchbox_ide_lib::quick_open::{
        quick_open_query_with_state, quick_open_sync_roots_with_state, QuickOpenIndexState,
    };
    use super::support::TempWorkspace;

    #[tokio::test]
    async fn it_indexes_ranks_parses_line_numbers_and_updates_incrementally() {
        let ws_a = TempWorkspace::new();
        ws_a.write("app/models/audit_log_tracker.rb", "class AuditLogTracker; end\n");
        ws_a.write("app/controllers/users_controller.rb", "class UsersController; end\n");
        ws_a.write("config/schema.rb", "# schema\n");
        ws_a.write("node_modules/pkg/schema.rb", "# ignore\n");

        let ws_b = TempWorkspace::new();
        ws_b.write("src/schema.rb", "# b schema\n");

        let state = QuickOpenIndexState::default();
        let root_a = ws_a.root.to_string_lossy().to_string();
        let root_b = ws_b.root.to_string_lossy().to_string();
        let stats = quick_open_sync_roots_with_state(&state, vec![root_a.clone(), root_b.clone()], None)
            .await
            .unwrap();
        assert_eq!(stats.root_count, 2);
        assert_eq!(stats.total_files, 4);

        // CamelCase + stripped separator match & :line parsing
        let res = quick_open_query_with_state(
            &state,
            "AuditLogTracker:42".to_string(),
            None,
            None,
            None,
            None,
            Some(20),
        )
        .await
        .unwrap();
        assert_eq!(res.target_line, Some(42));
        assert!(!res.items.is_empty());
        assert_eq!(res.items[0].base, "audit_log_tracker.rb");
        assert!(!res.items[0].base_hits.is_empty());

        // Scoped query restricts to one root
        let scoped = quick_open_query_with_state(
            &state,
            "schema.rb".to_string(),
            Some(root_a.clone()),
            None,
            None,
            None,
            Some(20),
        )
        .await
        .unwrap();
        assert_eq!(scoped.distinct_projects, 1);
        assert_eq!(scoped.items.len(), 1);
        assert!(scoped.items[0].abs_path.starts_with(&root_a));

        // Open/recent boost bubbles users_controller ahead when query is empty
        let recent = quick_open_query_with_state(
            &state,
            "".to_string(),
            Some(root_a.clone()),
            Some(vec![ws_a.path_str("app/controllers/users_controller.rb")]),
            Some(vec![ws_a.path_str("config/schema.rb")]),
            None,
            Some(10),
        )
        .await
        .unwrap();
        assert_eq!(recent.items[0].base, "schema.rb");
        assert_eq!(recent.items[0].recent_rank, 0);
        assert_eq!(recent.items[1].base, "users_controller.rb");
        assert!(recent.items[1].is_open);

        // Incremental upsert + recursive delete
        ws_a.write("app/services/mailer.rb", "class Mailer; end\n");
        let new_file = ws_a.path_str("app/services/mailer.rb");
        state.apply_fs_changes(&[new_file], &[], &[]);
        let after_add = quick_open_query_with_state(
            &state,
            "mailer".to_string(),
            Some(root_a.clone()),
            None,
            None,
            None,
            Some(10),
        )
        .await
        .unwrap();
        assert!(!after_add.items.is_empty());
        assert_eq!(after_add.items[0].base, "mailer.rb");

        // Remove whole directory `app`
        let app_dir = ws_a.path_str("app");
        state.apply_fs_changes(&[], &[app_dir], &[]);
        let after_del = quick_open_query_with_state(
            &state,
            "mailer".to_string(),
            Some(root_a),
            None,
            None,
            None,
            Some(10),
        )
        .await
        .unwrap();
        assert!(after_del.items.is_empty());
    }

    #[test]
    fn it_parses_all_quick_open_line_formats_and_checks_ignored_dirs_accurately() {
        use matchbox_ide_lib::quick_open::{parse_quick_open_input, path_is_inside_ignored_dir};

        assert_eq!(
            parse_quick_open_input("app/models/foo.rb:45:12"),
            ("app/models/foo.rb".to_string(), Some(45))
        );
        assert_eq!(
            parse_quick_open_input("src/App.tsx#L12-L30"),
            ("src/App.tsx".to_string(), Some(12))
        );
        assert_eq!(
            parse_quick_open_input("src/lib.rs(88,4)"),
            ("src/lib.rs".to_string(), Some(88))
        );
        assert_eq!(
            parse_quick_open_input("file:///repo/main.rs:9"),
            ("/repo/main.rs".to_string(), Some(9))
        );

        // public/assets is ignored, app/assets/public/index.ts is NOT ignored
        assert!(path_is_inside_ignored_dir("public/assets/app.js"));
        assert!(!path_is_inside_ignored_dir("app/assets/public/index.ts"));
        assert!(path_is_inside_ignored_dir("node_modules/pkg/index.js"));
    }

    #[tokio::test]
    async fn it_dedups_nested_monorepo_roots_includes_open_tabs_and_survives_unicode_fs_changes() {
        use matchbox_ide_lib::quick_open::quick_open_rescan_roots_with_state;

        let mono = TempWorkspace::new();
        mono.write("packages/web/src/index.ts", "export const web = 1;\n");
        mono.write("controllers/users_controller.rb", "class UsersController; end\n");
        mono.write("a_b_audit_log.rb", "class AuditLog; end\n");
        let uni_ws = mono.root.join("İ_unicode_root");
        std::fs::create_dir_all(&uni_ws).unwrap();
        let uni_file = uni_ws.join("hello.ts");
        std::fs::write(&uni_file, "export const u = 1;\n").unwrap();

        let state = QuickOpenIndexState::default();
        let root_mono = mono.root.to_string_lossy().to_string();
        let root_web = mono.root.join("packages/web").to_string_lossy().to_string();
        let root_uni = uni_ws.to_string_lossy().to_string();

        let stats = quick_open_sync_roots_with_state(
            &state,
            vec![root_mono.clone(), root_web.clone(), root_uni.clone()],
            None,
        )
        .await
        .unwrap();
        // packages/web/src/index.ts & hello.ts must not be double counted
        assert_eq!(stats.total_files, 4);

        // Unindexed open tab (e.g. .env) still shows up
        let env_path = mono.write(".env", "SECRET=1\n");
        let env_str = env_path.to_string_lossy().to_string();
        let q_open = quick_open_query_with_state(
            &state,
            ".env".to_string(),
            Some(root_mono.clone()),
            Some(vec![env_str.clone()]),
            None,
            None,
            Some(10),
        )
        .await
        .unwrap();
        assert_eq!(q_open.items.len(), 1);
        assert_eq!(q_open.items[0].abs_path, env_str);

        // Stripped-separator highlight points to "audit" at offset 4..9, NOT leading "a"
        let q_hl = quick_open_query_with_state(
            &state,
            "audit".to_string(),
            Some(root_mono.clone()),
            None,
            None,
            None,
            Some(10),
        )
        .await
        .unwrap();
        assert_eq!(q_hl.items[0].base, "a_b_audit_log.rb");
        assert_eq!(q_hl.items[0].base_hits, vec![4, 5, 6, 7, 8]);

        // Unicode root incremental update must never panic
        let uni_added = uni_ws.join("added_later.ts");
        std::fs::write(&uni_added, "export const a = 2;\n").unwrap();
        state.apply_fs_changes(&[uni_added.to_string_lossy().to_string()], &[], &[]);
        let q_uni = quick_open_query_with_state(
            &state,
            "added_later".to_string(),
            Some(root_uni.clone()),
            None,
            None,
            None,
            Some(10),
        )
        .await
        .unwrap();
        assert_eq!(q_uni.items.len(), 1);
        assert_eq!(q_uni.items[0].base, "added_later.ts");

        // Full-path fuzzy query spans dir + filename cleanly
        let q_fuzzy = quick_open_query_with_state(
            &state,
            "ctluser".to_string(),
            Some(root_mono.clone()),
            None,
            None,
            None,
            Some(10),
        )
        .await
        .unwrap();
        assert!(!q_fuzzy.items.is_empty());
        assert_eq!(q_fuzzy.items[0].base, "users_controller.rb");

        // rescan_roots picks up new files even with trailing slash
        mono.write("rescanned_file.rs", "fn main() {}\n");
        let _ = quick_open_rescan_roots_with_state(&state, vec![format!("{}/", root_mono)], None)
            .await
            .unwrap();
        let q_rescan = quick_open_query_with_state(
            &state,
            "rescanned_file".to_string(),
            Some(root_mono.clone()),
            None,
            None,
            None,
            Some(10),
        )
        .await
        .unwrap();
        assert_eq!(q_rescan.items.len(), 1);

        // Nested monorepo incremental creation must appear in BOTH parent and child scoped buckets
        let nested_new = mono.write("packages/web/src/new_comp.tsx", "export const C = 1;\n");
        state.apply_fs_changes(&[nested_new.to_string_lossy().to_string()], &[], &[]);
        let q_parent = quick_open_query_with_state(
            &state,
            "new_comp.tsx".to_string(),
            Some(root_mono.clone()),
            None,
            None,
            None,
            Some(10),
        )
        .await
        .unwrap();
        assert_eq!(q_parent.items.len(), 1);
        let q_child = quick_open_query_with_state(
            &state,
            "new_comp.tsx".to_string(),
            Some(root_web),
            None,
            None,
            None,
            Some(10),
        )
        .await
        .unwrap();
        assert_eq!(q_child.items.len(), 1);
    }

    #[tokio::test]
    async fn it_fixes_single_project_scoping_abs_paths_backslashes_lookahead_and_cross_slash_hl() {
        use matchbox_ide_lib::quick_open::parse_quick_open_input;

        let ws = TempWorkspace::new();
        let proj = ws.root.join("UniqueRepoNameXYZ");
        std::fs::create_dir_all(proj.join("app/controllers")).unwrap();
        std::fs::create_dir_all(proj.join("src/components")).unwrap();
        let users_path = proj.join("app/controllers/users_controller.rb");
        std::fs::write(&users_path, "class UsersController; end\n").unwrap();
        let cmd_path = proj.join("src/components/CommandPaletteModal.tsx");
        std::fs::write(&cmd_path, "export const CommandPaletteModal = () => null;\n").unwrap();
        std::fs::write(proj.join("README.md"), "# readme\n").unwrap();

        let state = QuickOpenIndexState::default();
        let root_str = proj.to_string_lossy().to_string();
        let _ = quick_open_sync_roots_with_state(&state, vec![root_str.clone()], None)
            .await
            .unwrap();

        // 1. Single-project mode hides project_name and does NOT match project folder name
        let q_proj = quick_open_query_with_state(
            &state,
            "uniquereponamexyz".to_string(),
            Some(root_str.clone()),
            None,
            None,
            None,
            Some(20),
        )
        .await
        .unwrap();
        assert_eq!(q_proj.distinct_projects, 1);
        assert!(q_proj.items.is_empty());

        let q_empty = quick_open_query_with_state(
            &state,
            "".to_string(),
            Some(root_str.clone()),
            None,
            None,
            None,
            Some(20),
        )
        .await
        .unwrap();
        assert!(q_empty.items.iter().all(|it| it.project_name == "UniqueRepoNameXYZ"));

        // 2. Pasted absolute path, file:// URI with %20, Windows backslash, ./, git a/, quoted, trailing :
        let abs_with_line = format!("{}:12", users_path.to_string_lossy());
        let q_abs = quick_open_query_with_state(
            &state,
            abs_with_line,
            Some(root_str.clone()),
            None,
            None,
            None,
            Some(10),
        )
        .await
        .unwrap();
        assert_eq!(q_abs.target_line, Some(12));
        assert!(!q_abs.items.is_empty());
        assert_eq!(q_abs.items[0].base, "users_controller.rb");

        assert_eq!(
            parse_quick_open_input("file:///my%20repo/src/App.tsx:42"),
            ("/my repo/src/App.tsx".to_string(), Some(42))
        );
        assert_eq!(
            parse_quick_open_input("users_controller.rb:"),
            ("users_controller.rb".to_string(), None)
        );
        assert_eq!(
            parse_quick_open_input("users_controller.rb#L"),
            ("users_controller.rb".to_string(), None)
        );
        assert_eq!(
            parse_quick_open_input("`users_controller.rb:9`"),
            ("users_controller.rb".to_string(), Some(9))
        );
        // UTF-8 multi-byte safety at fixed byte offsets 7 and 9
        assert_eq!(
            parse_quick_open_input("cái_bàn.rs"),
            ("cái_bàn.rs".to_string(), None)
        );
        assert_eq!(
            parse_quick_open_input("file://abcde_dự_x"),
            ("abcde_dự_x".to_string(), None)
        );

        for raw_q in [
            "app\\controllers\\users",
            "./app/controllers/users_controller.rb",
            "a/app/controllers/users_controller.rb",
            "\"app/controllers/users_controller.rb\"",
            "users_controller.rb:",
        ] {
            let res = quick_open_query_with_state(
                &state,
                raw_q.to_string(),
                Some(root_str.clone()),
                None,
                None,
                None,
                Some(10),
            )
            .await
            .unwrap();
            assert!(!res.items.is_empty(), "expected match for query {:?}", raw_q);
            assert_eq!(
                res.items[0].base, "users_controller.rb",
                "unexpected top hit for query {:?}",
                raw_q
            );
        }

        // 3. Fuzzy lookahead: "mpt" matches CommandPaletteModal.tsx with non-empty base_hits
        let q_mpt = quick_open_query_with_state(
            &state,
            "mpt".to_string(),
            Some(root_str.clone()),
            None,
            None,
            None,
            Some(10),
        )
        .await
        .unwrap();
        let cmd_hit = q_mpt
            .items
            .iter()
            .find(|it| it.base == "CommandPaletteModal.tsx")
            .expect("CommandPaletteModal.tsx should match 'mpt'");
        assert_eq!(cmd_hit.base_hits.len(), 3);

        // 4. Cross-slash highlight spans dir_hits AND base_hits
        let q_cross = quick_open_query_with_state(
            &state,
            "controllers/users".to_string(),
            Some(root_str),
            None,
            None,
            None,
            Some(10),
        )
        .await
        .unwrap();
        assert_eq!(q_cross.items[0].base, "users_controller.rb");
        assert!(!q_cross.items[0].dir_hits.is_empty());
        assert!(!q_cross.items[0].base_hits.is_empty());
    }

    #[tokio::test]
    async fn it_reports_whether_apply_fs_changes_mutated_the_index() {
        let ws = TempWorkspace::new();
        let proj = ws.root.join("repo");
        std::fs::create_dir_all(proj.join("src")).unwrap();
        let existing = proj.join("src/existing.ts");
        std::fs::write(&existing, "export const e = 1;\n").unwrap();

        let state = QuickOpenIndexState::default();
        let root_str = proj.to_string_lossy().to_string();
        let _ = quick_open_sync_roots_with_state(&state, vec![root_str.clone()], None)
            .await
            .unwrap();

        // Empty batch returns false
        assert!(!state.apply_fs_changes(&[], &[], &[]));

        // Brand-new file arriving via content_paths (macOS FSEvents coalesced Modify(Data)) returns true
        let coalesced_new = proj.join("src/coalesced_new.ts");
        std::fs::write(&coalesced_new, "export const n = 2;\n").unwrap();
        let coalesced_str = coalesced_new.to_string_lossy().to_string();
        assert!(state.apply_fs_changes(&[], &[], &[coalesced_str.clone()]));

        let q_new = quick_open_query_with_state(
            &state,
            "coalesced_new".to_string(),
            Some(root_str),
            None,
            None,
            None,
            Some(10),
        )
        .await
        .unwrap();
        assert_eq!(q_new.items.len(), 1);
        assert_eq!(q_new.items[0].base, "coalesced_new.ts");

        // Re-passing already-indexed files via upsert_files or content_paths returns false
        let existing_str = existing.to_string_lossy().to_string();
        assert!(!state.apply_fs_changes(&[existing_str.clone()], &[], &[]));
        assert!(!state.apply_fs_changes(&[], &[], &[coalesced_str]));

        // Removing an indexed file returns true; removing it again returns false
        assert!(state.apply_fs_changes(&[], &[existing_str.clone()], &[]));
        assert!(!state.apply_fs_changes(&[], &[existing_str], &[]));
    }
}
