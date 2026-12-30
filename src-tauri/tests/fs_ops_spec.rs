mod support;

use matchbox_ide_lib::fs_ops::{
    byte_offset_to_utf16, create_dir, create_file, delete_path, find_symbol_definitions,
    get_file_meta, get_file_mtime, list_dir, list_workspace_files, passes_strict_whole_word,
    read_file_binary_base64, read_file_image, read_file_text, rename_path,
    search_workspace_with_state, validate_external_url, write_file_text, SearchState,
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
}
