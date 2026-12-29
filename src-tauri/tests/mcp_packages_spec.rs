mod support;

use matchbox_ide_lib::mcp_config::{
    read_mcp_from_codex_toml, read_mcp_from_json_file, read_mcp_from_packages_dir,
    sanitize_server_id, scan_plugins_dir, strip_codex_managed_block, sync_codex_toml_file,
    sync_json_mcp_file, McpTargets, UnifiedMcpServer,
};
use matchbox_ide_lib::packages::{
    import_package_file, read_package_dir, sanitize_slug, settings_load_from_dir,
    settings_save_to_dir, strip_jsonc,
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
}
