mod support;

use matchbox_ide_lib::lsp::parse_custom_lsp_json;
use matchbox_ide_lib::mcp_config::{
    collect_skills_from_roots, parse_skill_markdown, push_enabled_plugin_skill_roots,
    read_mcp_from_codex_toml, read_mcp_from_json_file, read_mcp_from_packages_dir,
    sanitize_server_id, scan_plugins_dir, strip_codex_managed_block, sync_codex_toml_file,
    sync_json_mcp_file, McpTargets, UnifiedMcpServer,
};
use matchbox_ide_lib::packages::{
    create_sample_lsp_in_dir, delete_package_in_root, import_package_file, load_bundle_from_root,
    read_package_dir, sanitize_slug, settings_load_from_dir, settings_save_to_dir, strip_jsonc,
};
use serde_json::json;
use std::collections::{BTreeMap, HashSet};
use support::TempWorkspace;

fn sample_server(id: &str, enabled: bool) -> UnifiedMcpServer {
    UnifiedMcpServer {
        id: id.to_string(),
        transport: "stdio".to_string(),
        command: Some("npx".to_string()),
        args: vec!["-y".to_string(), "@modelcontextprotocol/server-memory".to_string()],
        url: None,
        env: BTreeMap::from([("NODE_ENV".to_string(), "test".to_string())]),
        headers: BTreeMap::new(),
        enabled,
        targets: McpTargets::default(),
        description: None,
    }
}

mod describe_mcp_config_sync_and_plugins {
    use super::*;

    #[test]
    fn it_syncs_json_mcp_file_while_preserving_unrelated_keys() {
        let ws = TempWorkspace::new();
        let cfg = ws.write(
            "claude.json",
            r#"{ "theme": "dark", "customFlag": 42, "mcpServers": {} }"#,
        );

        let servers = vec![sample_server("memory", true), sample_server("disabled_one", false)];
        let owned = HashSet::new();
        sync_json_mcp_file(&cfg, &servers, &owned, true, |s| s.targets.claude).unwrap();

        let raw = ws.read("claude.json");
        let parsed: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["theme"], "dark");
        assert_eq!(parsed["customFlag"], 42);

        let loaded = read_mcp_from_json_file(&cfg, "claude");
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].id, "memory");
        assert_eq!(loaded[0].command.as_deref(), Some("npx"));
    }

    #[test]
    fn it_syncs_codex_toml_managed_block_without_clobbering_user_config() {
        let ws = TempWorkspace::new();
        let cfg = ws.write(
            "config.toml",
            "model = \"gpt-5\"\napproval_policy = \"on-request\"\n",
        );

        let servers = vec![sample_server("memory", true)];
        let mut warnings = Vec::new();
        sync_codex_toml_file(&cfg, &servers, &mut warnings).unwrap();

        let after = ws.read("config.toml");
        assert!(after.contains("model = \"gpt-5\""));
        assert!(after.contains("approval_policy = \"on-request\""));

        let parsed = read_mcp_from_codex_toml(&cfg);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].id, "memory");

        let stripped = strip_codex_managed_block(&after);
        assert!(stripped.contains("model = \"gpt-5\""));
        assert!(!stripped.contains("memory"));
    }

    #[test]
    fn it_reads_mcp_drop_ins_and_scans_plugins_directory() {
        let ws = TempWorkspace::new();
        ws.write(
            "packages/mcp/local.json",
            r#"{ "mcpServers": { "my_tool": { "command": "node", "args": ["tool.js"] } } }"#,
        );
        let drop_ins = read_mcp_from_packages_dir(&ws.path("packages/mcp"));
        assert_eq!(drop_ins.len(), 1);
        assert_eq!(drop_ins[0].id, "my_tool");

        ws.write(
            "packages/plugins/demo-plugin/plugin.json",
            r#"{ "name": "Demo Plugin", "version": "1.2.3", "description": "Test plugin" }"#,
        );
        let overrides = BTreeMap::from([("demo-plugin".to_string(), false)]);
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        scan_plugins_dir(
            &ws.path("packages/plugins"),
            "matchbox",
            &overrides,
            &mut out,
            &mut seen,
        );
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].name, "Demo Plugin");
        assert!(!out[0].enabled);

        assert_eq!(sanitize_server_id("My Server! 01"), "My-Server-01");
    }

    #[test]
    fn it_parses_skill_markdown_frontmatter_and_discovers_skills_by_priority() {
        let folded = "---\nname: matchbox-be-tests\ndescription: >-\n  Mandatory local regression test workflow.\n  Always run npm run test:be.\n---\n# Heading\nBody line";
        let (name, desc) = parse_skill_markdown(folded, "fallback");
        assert_eq!(name, "matchbox-be-tests");
        assert_eq!(
            desc,
            "Mandatory local regression test workflow. Always run npm run test:be."
        );

        let inline = "---\nname: \"Quick Fix\"\ndescription: 'Fix lint issues'\n---\nBody";
        let (name2, desc2) = parse_skill_markdown(inline, "fallback2");
        assert_eq!(name2, "Quick Fix");
        assert_eq!(desc2, "Fix lint issues");

        let plain = "# Title\nFirst useful description line.\nSecond line.";
        let (name3, desc3) = parse_skill_markdown(plain, "plain-skill");
        assert_eq!(name3, "plain-skill");
        assert_eq!(desc3, "First useful description line.");

        let ws = TempWorkspace::new();
        ws.write(
            "ws/.agents/skills/review/SKILL.md",
            "---\nname: review\ndescription: Workspace review skill\n---\n",
        );
        ws.write(
            "global/.gemini/skills/review/SKILL.md",
            "---\nname: review\ndescription: Global review skill\n---\n",
        );
        ws.write(
            "ws/.claude/commands/deploy.md",
            "Deploy staging service safely.\nMore details.",
        );
        ws.write("ws/.claude/commands/README.md", "Should be skipped");

        let skills = collect_skills_from_roots(&[
            (
                ws.path("ws/.agents/skills"),
                "workspace".to_string(),
                "Workspace".to_string(),
                false,
            ),
            (
                ws.path("ws/.claude/commands"),
                "workspace".to_string(),
                "Claude Cmd".to_string(),
                true,
            ),
            (
                ws.path("global/.gemini/skills"),
                "global".to_string(),
                "Global".to_string(),
                false,
            ),
        ]);
        assert_eq!(skills.len(), 2);
        assert_eq!(skills[0].id, "review");
        assert_eq!(skills[0].scope, "workspace");
        assert_eq!(skills[0].description, "Workspace review skill");
        assert_eq!(skills[1].id, "deploy");
        assert_eq!(skills[1].description, "Deploy staging service safely.");
    }

    #[test]
    fn it_handles_skill_edge_cases_utf8_truncation_crlf_disabled_plugins_and_oversized_files() {
        // CRLF + literal block scalar with blank line inside
        let crlf_literal = "---\r\nname: literal-skill\r\ndescription: |\r\n  Dòng một\r\n\r\n  Dòng hai\r\n---\r\nBody";
        let (n1, d1) = parse_skill_markdown(crlf_literal, "fb");
        assert_eq!(n1, "literal-skill");
        assert_eq!(d1, "Dòng một Dòng hai");

        // Multi-byte Vietnamese description > 180 chars truncates cleanly without panicking
        let long_vi = "Kiểm tra hồi quy tự động bằng tiếng Việt có dấu rất dài ".repeat(6);
        let long_md = format!("---\nname: vi-skill\ndescription: {}\n---\n", long_vi);
        let (_, d2) = parse_skill_markdown(&long_md, "fb");
        assert!(d2.ends_with("..."));
        assert_eq!(d2.chars().count(), 180);

        // Unclosed frontmatter falls back safely
        let unclosed = "---\nname: broken\nJust a body line";
        let (n3, d3) = parse_skill_markdown(unclosed, "unclosed-fb");
        assert_eq!(n3, "unclosed-fb");
        assert_eq!(d3, "name: broken");

        // Case-insensitive deduplication + oversized (>256 KB) SKILL.md + disabled plugin filtering
        let ws = TempWorkspace::new();
        ws.write(
            "root1/Review/SKILL.md",
            "---\nname: Upper Review\ndescription: First wins\n---\n",
        );
        ws.write(
            "root2/review/SKILL.md",
            "---\nname: Lower Review\ndescription: Should be ignored\n---\n",
        );
        let big_body = "x".repeat(300 * 1024);
        ws.write(
            "root1/big-skill/SKILL.md",
            &format!("---\nname: Big Skill\ndescription: Oversized still loads\n---\n{}", big_body),
        );
        ws.write(
            "plugins/active-plug/skills/plug-skill/SKILL.md",
            "---\nname: plug-skill\ndescription: From enabled plugin\n---\n",
        );
        ws.write(
            "plugins/off-plug/skills/hidden-skill/SKILL.md",
            "---\nname: hidden-skill\ndescription: Must be skipped\n---\n",
        );

        let mut roots = vec![
            (
                ws.path("root1"),
                "workspace".to_string(),
                "Workspace".to_string(),
                false,
            ),
            (
                ws.path("root2"),
                "global".to_string(),
                "Global".to_string(),
                false,
            ),
        ];
        let overrides = BTreeMap::from([
            ("active-plug".to_string(), true),
            ("off-plug".to_string(), false),
        ]);
        push_enabled_plugin_skill_roots(&ws.path("plugins"), &overrides, &mut roots);

        let found = collect_skills_from_roots(&roots);
        assert_eq!(found.len(), 3);
        let rev = found.iter().find(|s| s.id.eq_ignore_ascii_case("review")).unwrap();
        assert_eq!(rev.name, "Upper Review");
        assert_eq!(rev.description, "First wins");
        assert!(found.iter().any(|s| s.id == "big-skill" && s.description == "Oversized still loads"));
        let plug = found.iter().find(|s| s.id == "plug-skill").unwrap();
        assert_eq!(plug.scope, "plugin");
        assert_eq!(plug.source_label, "active-plug");
        assert!(!found.iter().any(|s| s.id == "hidden-skill"));
    }
}

mod describe_settings_and_packages {
    use super::*;

    #[test]
    fn it_bootstraps_default_settings_and_persists_user_updates_in_isolated_dir() {
        let ws = TempWorkspace::new();
        let cfg_dir = ws.path("matchbox-home");

        let loaded = settings_load_from_dir(&cfg_dir).unwrap();
        assert_eq!(loaded.settings["themeName"], "mariana");
        assert_eq!(loaded.settings["uiStyle"], "modern");
        assert_eq!(loaded.settings["ensure_newline_at_eof_on_save"], true);
        assert_eq!(loaded.settings["ruler_column"], 120);

        let updated = json!({
            "themeName": "daylight",
            "wordWrap": true,
            "editorFontSize": 15,
            "ruler_enabled": true,
            "ruler_column": 100
        });
        settings_save_to_dir(&cfg_dir, updated).unwrap();

        let reloaded = settings_load_from_dir(&cfg_dir).unwrap();
        assert_eq!(reloaded.settings["themeName"], "daylight");
        assert_eq!(reloaded.settings["wordWrap"], true);
        assert_eq!(reloaded.settings["ruler_column"], 100);
    }

    #[test]
    fn it_strips_jsonc_comments_trailing_commas_and_imports_theme_packages() {
        let jsonc = r##"{
            // line comment
            "name": "Custom /* not a comment */",
            /* block comment */
            "colors": { "bg": "#111", },
        }"##;
        let clean = strip_jsonc(jsonc);
        let val: serde_json::Value = serde_json::from_str(&clean).expect("valid JSON after strip_jsonc");
        assert_eq!(val["name"], "Custom /* not a comment */");
        assert_eq!(val["colors"]["bg"], "#111");

        assert_eq!(sanitize_slug("My Cool Theme (v2)!"), "my-cool-theme-v2");

        let ws = TempWorkspace::new();
        let src = ws.write("incoming/Solar.json", r#"{ "name": "Solar" }"#);
        let target_dir = ws.path("themes");
        std::fs::create_dir_all(&target_dir).unwrap();

        import_package_file(&src.to_string_lossy(), &target_dir, "json").unwrap();
        let pkgs = read_package_dir(&target_dir, &["json"]);
        assert_eq!(pkgs.len(), 1);
        assert!(pkgs[0].file_name.to_lowercase().contains("solar"));
    }

    #[test]
    fn it_creates_idempotent_sample_lsp_parses_it_and_guards_package_deletion() {
        let ws = TempWorkspace::new();
        let pkg_root = ws.path("packages");
        let lsp_dir = pkg_root.join("lsp");

        // Create sample typos-lsp.json and verify parse_custom_lsp_json accepts it cleanly
        let created_path = create_sample_lsp_in_dir(&lsp_dir).unwrap();
        let sample_raw = std::fs::read_to_string(&created_path).unwrap();
        let parsed = parse_custom_lsp_json(&sample_raw, "typos-lsp", &created_path);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].id, "typos-lsp");
        assert_eq!(parsed[0].extensions, vec!["*"]);
        assert!(parsed[0].enabled);

        // Idempotent: must NOT clobber user edits
        let custom_content = r#"{ "id": "typos-lsp", "name": "My Edited Typos", "command": "typos-lsp" }"#;
        std::fs::write(&created_path, custom_content).unwrap();
        create_sample_lsp_in_dir(&lsp_dir).unwrap();
        assert_eq!(std::fs::read_to_string(&created_path).unwrap(), custom_content);

        let bundle = load_bundle_from_root(&pkg_root).unwrap();
        assert_eq!(bundle.lsp_configs.len(), 1);
        assert_eq!(bundle.lsp_configs[0].file_name, "typos-lsp.json");

        // Reject path traversal & invalid kind
        assert!(delete_package_in_root(&pkg_root, "lsp", "../escape.json").is_err());
        assert!(delete_package_in_root(&pkg_root, "lsp", "sub/file.json").is_err());
        assert!(delete_package_in_root(&pkg_root, "lsp", r"sub\file.json").is_err());
        assert!(delete_package_in_root(&pkg_root, "invalid", "typos-lsp.json").is_err());

        // Delete removes typos-lsp.json cleanly
        let after = delete_package_in_root(&pkg_root, "lsp", "typos-lsp.json").unwrap();
        assert!(after.lsp_configs.is_empty());
    }
}
