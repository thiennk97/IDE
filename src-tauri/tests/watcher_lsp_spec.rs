mod support;

use matchbox_ide_lib::deps::{configure_std_command, read_bounded_line, read_bounded_line_resumable};
use matchbox_ide_lib::lsp::{
    build_did_change_content_changes, collect_enabled_plugin_lsp_files, completion_kind_name,
    load_custom_lsp_configs_from_dirs, lsp_completion_with_state, lsp_definition_with_state,
    lsp_did_change_with_state, lsp_did_open_with_state, lsp_did_save_with_state,
    lsp_hover_with_state, lsp_start_with_configs, lsp_stop_all_with_state, parse_custom_lsp_json,
    parse_diagnostics, parse_lsp_location, parse_text_document_sync_kind, path_to_uri,
    resolve_custom_lsp_binary, uri_to_path, CustomLspConfig, LspContentChange,
    LspDiagnosticsPayload, LspRange, LspRangePos, LspState,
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

    #[test]
    fn it_parses_custom_lsp_json_variants_dedupes_by_priority_and_resolves_local_bins() {
        let single_jsonc = r#"{
            // comment allowed
            "id": "typos-lsp",
            "name": "Typos Spellcheck",
            "command": "typos-lsp",
            "extensions": ["*"],
            "excludeExtensions": ["map", ".lock"],
            "enabled": true,
        }"#;
        let single = parse_custom_lsp_json(single_jsonc, "fallback", "/tmp/typos.json");
        assert_eq!(single.len(), 1);
        assert_eq!(single[0].id, "typos-lsp");
        assert_eq!(single[0].extensions, vec!["*"]);
        assert_eq!(single[0].exclude_extensions, vec![".map", ".lock"]);
        assert!(single[0].enabled);

        let map_json = r#"{
            "lspServers": {
                "pyright": {
                    "command": "pyright-langserver",
                    "args": ["--stdio"],
                    "extensions": ["py"],
                    "env": { "PYTHONUTF8": "1" }
                },
                "disabled-lsp": {
                    "command": "fake-lsp",
                    "enabled": false
                }
            }
        }"#;
        let mapped = parse_custom_lsp_json(map_json, "multi", "/tmp/multi.json");
        assert_eq!(mapped.len(), 2);
        let py = mapped.iter().find(|c| c.id == "pyright").unwrap();
        assert_eq!(py.extensions, vec![".py"]);
        assert_eq!(py.env.get("PYTHONUTF8").map(String::as_str), Some("1"));
        let dis = mapped.iter().find(|c| c.id == "disabled-lsp").unwrap();
        assert!(!dis.enabled);

        let array_json = r#"[
            { "id": "gopls", "command": "gopls", "extensions": [".go"] }
        ]"#;
        let arr = parse_custom_lsp_json(array_json, "arr", "/tmp/arr.json");
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0].id, "gopls");

        let ws = TempWorkspace::new();
        ws.write(
            "ws-lsp/typos.json",
            r#"{ "id": "typos-lsp", "name": "Workspace Typos", "command": "typos-lsp" }"#,
        );
        ws.write(
            "global-lsp/typos.json",
            r#"{ "id": "typos-lsp", "name": "Global Typos", "command": "typos-lsp" }"#,
        );
        ws.write(
            "plugin/lsp.json",
            r#"{ "id": "cspell", "name": "CSpell", "command": "cspell-lsp", "enabled": false }"#,
        );
        let loaded = load_custom_lsp_configs_from_dirs(
            &[ws.path("ws-lsp"), ws.path("global-lsp")],
            &[ws.path("plugin/lsp.json")],
        );
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].name, "Workspace Typos");
        assert_eq!(loaded[1].id, "cspell");
        assert!(!loaded[1].enabled);

        #[cfg(windows)]
        let fake_bin = ws.write("project/node_modules/.bin/my-lsp.cmd", "@echo off\r\n");
        #[cfg(not(windows))]
        let fake_bin = {
            use std::os::unix::fs::PermissionsExt;
            let p = ws.write("project/node_modules/.bin/my-lsp", "#!/bin/sh\n");
            let mut perms = std::fs::metadata(&p).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&p, perms).unwrap();
            p
        };
        let resolved = resolve_custom_lsp_binary("my-lsp", &ws.path_str("project"));
        assert_eq!(resolved, Some(fake_bin.to_string_lossy().to_string()));
    }

    #[test]
    fn it_handles_custom_lsp_filenames_snake_case_disabled_plugins_and_ruby_vendor_bins() {
        // `filenames` without `extensions` must NOT inject wildcard "*"
        let dockerfile_cfg = parse_custom_lsp_json(
            r#"{ "id": "docker-lsp", "command": "docker-langserver", "filenames": ["Dockerfile"] }"#,
            "docker",
            "/tmp/docker.json",
        );
        assert_eq!(dockerfile_cfg.len(), 1);
        assert!(dockerfile_cfg[0].extensions.is_empty());
        assert_eq!(dockerfile_cfg[0].filenames, vec!["dockerfile"]);

        // `servers` alias + snake_case fields + empty command filtered out + invalid JSON safe
        let servers_alias = parse_custom_lsp_json(
            r#"{
                "servers": {
                    "custom-py": {
                        "command": "pylsp",
                        "extensions": ["py"],
                        "exclude_extensions": ["pyi"],
                        "language_id": "python",
                        "initialization_options": { "strict": true },
                        "settings": { "pylsp": { "plugins": { "pyflakes": { "enabled": true } } } }
                    },
                    "no-cmd": { "command": "   " }
                }
            }"#,
            "alias",
            "/tmp/alias.json",
        );
        assert_eq!(servers_alias.len(), 1);
        assert_eq!(servers_alias[0].id, "custom-py");
        assert_eq!(servers_alias[0].exclude_extensions, vec![".pyi"]);
        assert_eq!(servers_alias[0].language_id.as_deref(), Some("python"));
        assert_eq!(
            servers_alias[0].initialization_options,
            Some(json!({ "strict": true }))
        );
        assert!(servers_alias[0].settings.is_some());
        assert!(parse_custom_lsp_json("{ invalid json", "bad", "/tmp/bad.json").is_empty());

        // Disabled plugins must not contribute lsp.json
        let ws = TempWorkspace::new();
        ws.write(
            "plugins/enabled-plug/lsp.json",
            r#"{ "id": "enabled-lsp", "command": "enabled-lsp" }"#,
        );
        ws.write(
            "plugins/disabled-plug/lsp.json",
            r#"{ "id": "disabled-lsp", "command": "disabled-lsp" }"#,
        );
        let overrides = std::collections::BTreeMap::from([
            ("enabled-plug".to_string(), true),
            ("disabled-plug".to_string(), false),
        ]);
        let mut plugin_files = Vec::new();
        collect_enabled_plugin_lsp_files(&ws.path("plugins"), &overrides, &mut plugin_files);
        assert_eq!(plugin_files.len(), 1);
        assert!(plugin_files[0].to_string_lossy().contains("enabled-plug"));

        // Relative binary resolution + highest Ruby vendor version + missing returns None
        #[cfg(windows)]
        let (rel_bin, ruby_old, ruby_new) = (
            ws.write("project/scripts/my-lsp.cmd", "@echo off\r\n"),
            ws.write("project/vendor/bundle/ruby/3.1.0/bin/rubocop.cmd", "@echo off\r\n"),
            ws.write("project/vendor/bundle/ruby/3.3.0/bin/rubocop.cmd", "@echo off\r\n"),
        );
        #[cfg(not(windows))]
        let (rel_bin, ruby_old, ruby_new) = {
            use std::os::unix::fs::PermissionsExt;
            let make_exec = |rel: &str| {
                let p = ws.write(rel, "#!/bin/sh\n");
                let mut perms = std::fs::metadata(&p).unwrap().permissions();
                perms.set_mode(0o755);
                std::fs::set_permissions(&p, perms).unwrap();
                p
            };
            (
                make_exec("project/scripts/my-lsp"),
                make_exec("project/vendor/bundle/ruby/3.1.0/bin/rubocop"),
                make_exec("project/vendor/bundle/ruby/3.3.0/bin/rubocop"),
            )
        };
        let _ = ruby_old;
        let rel_resolved = resolve_custom_lsp_binary("./scripts/my-lsp", &ws.path_str("project"))
            .expect("relative binary should resolve");
        assert_eq!(
            std::fs::canonicalize(&rel_resolved).unwrap(),
            std::fs::canonicalize(&rel_bin).unwrap()
        );
        assert_eq!(
            resolve_custom_lsp_binary("rubocop", &ws.path_str("project")),
            Some(ruby_new.to_string_lossy().to_string())
        );
        assert_eq!(
            resolve_custom_lsp_binary("definitely-nonexistent-lsp-xyz", &ws.path_str("project")),
            None
        );
    }

    #[tokio::test]
    async fn it_runs_multiple_custom_lsp_servers_concurrently_over_stdio() {
        let Some(node_bin) = matchbox_ide_lib::deps::find_executable("node") else {
            return;
        };
        let ws = TempWorkspace::new();
        let target_file = ws.write("src/demo.ts", "const value = 1;\n");
        let target_str = target_file.to_string_lossy().to_string();
        let real_def_uri = path_to_uri(&ws.path_str("src/real.ts"));
        let dts_def_uri = path_to_uri(&ws.path_str("node_modules/pkg/index.d.ts"));

        let mock_script = ws.write(
            "mock_lsp.mjs",
            r#"
const mode = process.argv[2] || "primary";
const realUri = process.argv[3] || "file:///src/real.ts";
const dtsUri = process.argv[4] || "file:///node_modules/pkg/index.d.ts";
let initOpts = null;
let serverConfig = null;
let buf = Buffer.alloc(0);

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function publish(uri, message, source) {
  const diag = {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
    severity: mode === "typos" ? 2 : 1,
    message,
  };
  if (source) diag.source = source;
  send({
    jsonrpc: "2.0",
    method: "textDocument/publishDiagnostics",
    params: { uri, diagnostics: [diag] },
  });
}

function handle(msg) {
  if (msg.id === 9001 && msg.result) {
    serverConfig = msg.result[0];
    return;
  }
  if (msg.method === "initialize") {
    initOpts = msg.params?.initializationOptions ?? null;
    send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
    return;
  }
  if (msg.method === "initialized") {
    send({
      jsonrpc: "2.0",
      id: 9001,
      method: "workspace/configuration",
      params: { items: [{ section: mode }] },
    });
    return;
  }
  if (msg.method === "textDocument/didOpen") {
    const uri = msg.params.textDocument.uri;
    publish(
      uri,
      mode === "typos" ? "typo on open" : `open:${Boolean(initOpts?.flag)}`,
      mode === "typos" ? null : "explicit-ts"
    );
    return;
  }
  if (msg.method === "textDocument/didChange") {
    const uri = msg.params.textDocument.uri;
    const text = msg.params.contentChanges?.[0]?.text || "";
    publish(
      uri,
      `changed:${text.trim()}:${serverConfig?.customRule || "none"}`,
      mode === "typos" ? null : "explicit-ts"
    );
    return;
  }
  if (msg.method === "textDocument/didSave") {
    publish(msg.params.textDocument.uri, "saved", mode === "typos" ? null : "explicit-ts");
    return;
  }
  if (msg.method === "textDocument/hover") {
    if (mode === "typos") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
    } else {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { contents: { kind: "markdown", value: `hover:${initOpts?.flag}` } },
      });
    }
    return;
  }
  if (msg.method === "textDocument/definition") {
    if (mode === "typos") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
    } else {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: [
          {
            uri: dtsUri,
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
          },
          {
            targetUri: realUri,
            targetSelectionRange: { start: { line: 4, character: 2 }, end: { line: 4, character: 8 } },
          },
        ],
      });
    }
    return;
  }
  if (msg.method === "textDocument/completion") {
    if (mode === "typos") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
    } else {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { items: [{ label: "helloWorld", kind: 3, detail: "fn()" }] },
      });
    }
  }
}

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const headerEnd = buf.indexOf("\r\n\r\n");
    if (headerEnd < 0) break;
    const header = buf.slice(0, headerEnd).toString("utf8");
    const m = /Content-Length:\s*(\d+)/i.exec(header);
    if (!m) break;
    const len = parseInt(m[1], 10);
    if (buf.length < headerEnd + 4 + len) break;
    const body = buf.slice(headerEnd + 4, headerEnd + 4 + len).toString("utf8");
    buf = buf.slice(headerEnd + 4 + len);
    try {
      handle(JSON.parse(body));
    } catch {}
  }
});
"#,
        );
        let mock_str = mock_script.to_string_lossy().to_string();

        let configs = vec![
            CustomLspConfig {
                id: "mock-ts".to_string(),
                name: "Mock TS".to_string(),
                command: node_bin.clone(),
                args: vec![mock_str.clone(), "primary".to_string(), real_def_uri, dts_def_uri],
                env: std::collections::BTreeMap::new(),
                extensions: vec![".ts".to_string()],
                exclude_extensions: Vec::new(),
                filenames: Vec::new(),
                language_id: Some("typescript".to_string()),
                initialization_options: Some(json!({ "flag": true })),
                settings: Some(json!({ "customRule": "strict" })),
                enabled: true,
                source_path: String::new(),
            },
            CustomLspConfig {
                id: "mock-typos".to_string(),
                name: "Mock Typos".to_string(),
                command: node_bin,
                args: vec![mock_str, "typos".to_string()],
                env: std::collections::BTreeMap::new(),
                extensions: vec!["*".to_string()],
                exclude_extensions: Vec::new(),
                filenames: Vec::new(),
                language_id: None,
                initialization_options: None,
                settings: None,
                enabled: true,
                source_path: String::new(),
            },
        ];

        let state = LspState::default();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<LspDiagnosticsPayload>();
        let sink: matchbox_ide_lib::lsp::LspDiagSink = std::sync::Arc::new(move |payload| {
            let _ = tx.send(payload);
        });

        let st1 = lsp_start_with_configs(
            &state,
            ws.root_str(),
            "mock-ts".to_string(),
            Some(configs.clone()),
            Some(sink.clone()),
            None,
        )
        .await
        .unwrap();
        assert!(st1.running);

        let st2 = lsp_start_with_configs(
            &state,
            ws.root_str(),
            "mock-typos".to_string(),
            Some(configs),
            Some(sink),
            None,
        )
        .await
        .unwrap();
        assert!(st2.running);

        // Give the server's workspace/configuration round-trip a moment to complete
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;

        lsp_did_open_with_state(
            &state,
            "mock-ts".to_string(),
            target_str.clone(),
            "typescript".to_string(),
            "const value = 1;\n".to_string(),
            1,
        )
        .await
        .unwrap();
        lsp_did_open_with_state(
            &state,
            "mock-typos".to_string(),
            target_str.clone(),
            "typescript".to_string(),
            "const value = 1;\n".to_string(),
            1,
        )
        .await
        .unwrap();

        let mut open_diags = std::collections::HashMap::new();
        for _ in 0..2 {
            let p = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            open_diags.insert(p.server_key.clone(), p);
        }
        assert_eq!(open_diags["mock-ts"].diagnostics[0].message, "open:true");
        assert_eq!(
            open_diags["mock-ts"].diagnostics[0].source.as_deref(),
            Some("explicit-ts")
        );
        assert_eq!(open_diags["mock-typos"].diagnostics[0].message, "typo on open");
        assert_eq!(
            open_diags["mock-typos"].diagnostics[0].source.as_deref(),
            Some("Mock Typos")
        );

        lsp_did_change_with_state(
            &state,
            "mock-ts".to_string(),
            target_str.clone(),
            Some("const value = 2;\n".to_string()),
            2,
            None,
        )
        .await
        .unwrap();
        let changed_diag = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(changed_diag.server_key, "mock-ts");
        assert_eq!(
            changed_diag.diagnostics[0].message,
            "changed:const value = 2;:strict"
        );

        lsp_did_save_with_state(&state, "mock-ts".to_string(), target_str.clone())
            .await
            .unwrap();
        let saved_diag = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved_diag.diagnostics[0].message, "saved");

        let hover = lsp_hover_with_state(&state, "mock-ts".to_string(), target_str.clone(), 0, 0)
            .await
            .unwrap();
        assert_eq!(hover.as_deref(), Some("hover:true"));

        let defs =
            lsp_definition_with_state(&state, "mock-ts".to_string(), target_str.clone(), 0, 0)
                .await
                .unwrap();
        assert_eq!(defs.len(), 2);
        // Real source file must sort ahead of node_modules/*.d.ts
        assert!(defs[0].path.ends_with("real.ts"));
        assert_eq!(defs[0].line, 5);
        assert_eq!(defs[0].col, 3);
        assert!(defs[1].path.ends_with("index.d.ts"));

        let comps =
            lsp_completion_with_state(&state, "mock-ts".to_string(), target_str.clone(), 0, 0)
                .await
                .unwrap();
        assert_eq!(comps.len(), 1);
        assert_eq!(comps[0].label, "helloWorld");
        assert_eq!(comps[0].kind.as_deref(), Some("function"));

        // Secondary spellcheck LSP returning -32601 yields clean Err without affecting primary LSP
        let typos_hover = lsp_hover_with_state(&state, "mock-typos".to_string(), target_str, 0, 0).await;
        assert!(typos_hover.is_err());

        lsp_stop_all_with_state(&state).await.unwrap();
    }

    #[test]
    fn it_parses_text_document_sync_kind_and_builds_incremental_changes() {
        assert_eq!(parse_text_document_sync_kind(&json!({})), 1);
        assert_eq!(
            parse_text_document_sync_kind(&json!({ "capabilities": { "textDocumentSync": 0 } })),
            0
        );
        assert_eq!(
            parse_text_document_sync_kind(&json!({ "result": { "capabilities": { "textDocumentSync": 2 } } })),
            2
        );
        assert_eq!(
            parse_text_document_sync_kind(&json!({
                "result": { "capabilities": { "textDocumentSync": { "openClose": true, "change": 2 } } }
            })),
            2
        );

        let delta = LspContentChange {
            range: Some(LspRange {
                start: LspRangePos { line: 1, character: 4 },
                end: LspRangePos { line: 1, character: 9 },
            }),
            text: "world".to_string(),
        };

        assert_eq!(
            build_did_change_content_changes(0, Some("full".into()), Some(vec![delta.clone()])),
            None
        );
        assert_eq!(
            build_did_change_content_changes(1, Some("full".into()), Some(vec![delta.clone()])),
            Some(json!([{ "text": "full" }]))
        );
        assert_eq!(
            build_did_change_content_changes(2, Some("full".into()), Some(vec![delta])),
            Some(json!([{
                "range": { "start": { "line": 1, "character": 4 }, "end": { "line": 1, "character": 9 } },
                "text": "world"
            }]))
        );
        assert_eq!(
            build_did_change_content_changes(2, Some("fallback".into()), None),
            Some(json!([{ "text": "fallback" }]))
        );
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

    #[test]
    fn it_parses_lsp_sync_kind_without_clamping_unknown_values_to_incremental() {
        use matchbox_ide_lib::lsp::parse_text_document_sync_kind;
        use serde_json::json;

        assert_eq!(parse_text_document_sync_kind(&json!({ "capabilities": { "textDocumentSync": 0 } })), 0);
        assert_eq!(parse_text_document_sync_kind(&json!({ "capabilities": { "textDocumentSync": 1 } })), 1);
        assert_eq!(parse_text_document_sync_kind(&json!({ "capabilities": { "textDocumentSync": 2 } })), 2);
        assert_eq!(parse_text_document_sync_kind(&json!({ "capabilities": { "textDocumentSync": 3 } })), 1);
        assert_eq!(parse_text_document_sync_kind(&json!({ "capabilities": { "textDocumentSync": { "change": 9 } } })), 1);
    }
}
