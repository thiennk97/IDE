pub mod acp;
pub mod deps;
pub mod fs_ops;
pub mod git_ops;
pub mod keep_awake;
pub mod lsp;
pub mod mcp_config;
pub mod packages;
pub mod quick_open;
pub mod terminal;
pub mod watcher;

use acp::AcpState;
use deps::DepsState;
use fs_ops::SearchState;
use git_ops::GitGutterCacheState;
use lsp::LspState;
use tauri::{Emitter, Manager};
use terminal::TerminalState;
use watcher::WorkspaceWatcherState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};

                let app_menu = SubmenuBuilder::new(app, "MatchBoxIDE")
                    .about(None)
                    .separator()
                    .services()
                    .separator()
                    .hide()
                    .hide_others()
                    .show_all()
                    .separator()
                    .quit()
                    .build()?;

                let new_file_item = MenuItemBuilder::with_id("menu-new-file", "New File")
                    .accelerator("CmdOrCtrl+N")
                    .build(app)?;
                let save_item = MenuItemBuilder::with_id("menu-save", "Save")
                    .accelerator("CmdOrCtrl+S")
                    .build(app)?;
                let close_tab_item = MenuItemBuilder::with_id("menu-close-tab", "Close Tab")
                    .accelerator("CmdOrCtrl+W")
                    .build(app)?;
                let close_win_item = MenuItemBuilder::with_id("menu-close-window", "Close Window")
                    .accelerator("CmdOrCtrl+Shift+W")
                    .build(app)?;

                let file_menu = SubmenuBuilder::new(app, "File")
                    .item(&new_file_item)
                    .item(&save_item)
                    .item(&close_tab_item)
                    .separator()
                    .item(&close_win_item)
                    .build()?;

                // Custom Undo/Redo items prevent macOS PredefinedMenuItem::undo/redo from
                // swallowing Cmd+Z / Cmd+Shift+Z before CodeMirror receives them.
                let undo_item = MenuItemBuilder::with_id("menu-undo", "Undo")
                    .accelerator("CmdOrCtrl+Z")
                    .build(app)?;
                let redo_item = MenuItemBuilder::with_id("menu-redo", "Redo")
                    .accelerator("CmdOrCtrl+Shift+Z")
                    .build(app)?;

                let edit_menu = SubmenuBuilder::new(app, "Edit")
                    .item(&undo_item)
                    .item(&redo_item)
                    .separator()
                    .item(&PredefinedMenuItem::cut(app, None)?)
                    .item(&PredefinedMenuItem::copy(app, None)?)
                    .item(&PredefinedMenuItem::paste(app, None)?)
                    .item(&PredefinedMenuItem::select_all(app, None)?)
                    .build()?;

                let view_menu = SubmenuBuilder::new(app, "View")
                    .fullscreen()
                    .build()?;

                let window_menu = SubmenuBuilder::new(app, "Window")
                    .minimize()
                    .maximize()
                    .build()?;

                let menu = MenuBuilder::new(app)
                    .item(&app_menu)
                    .item(&file_menu)
                    .item(&edit_menu)
                    .item(&view_menu)
                    .item(&window_menu)
                    .build()?;

                app.set_menu(menu)?;
                app.on_menu_event(|app_handle, event| {
                    match event.id().as_ref() {
                        "menu-undo" => {
                            let _ = app_handle.emit("menu-action", "undo");
                        }
                        "menu-redo" => {
                            let _ = app_handle.emit("menu-action", "redo");
                        }
                        "menu-new-file" => {
                            let _ = app_handle.emit("menu-action", "new-file");
                        }
                        "menu-save" => {
                            let _ = app_handle.emit("menu-action", "save");
                        }
                        "menu-close-tab" => {
                            let _ = app_handle.emit("menu-action", "close-tab");
                        }
                        "menu-close-window" => {
                            if let Some(win) = app_handle.get_webview_window("main") {
                                let _ = win.close();
                            }
                        }
                        _ => {}
                    }
                });
            }

            #[cfg(target_os = "windows")]
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_decorations(false);
            }
            let _ = app;
            Ok(())
        })
        .manage(AcpState::default())
        .manage(DepsState::default())
        .manage(GitGutterCacheState::default())
        .manage(LspState::default())
        .manage(quick_open::QuickOpenIndexState::default())
        .manage(SearchState::default())
        .manage(TerminalState::default())
        .manage(WorkspaceWatcherState::default())
        .invoke_handler(tauri::generate_handler![
            deps::deps_check,
            deps::deps_install,
            fs_ops::list_dir,
            fs_ops::list_workspace_files,
            quick_open::quick_open_sync_roots,
            quick_open::quick_open_rescan_roots,
            quick_open::quick_open_query,
            fs_ops::read_file_text,
            fs_ops::read_file_image,
            fs_ops::get_file_meta,
            fs_ops::read_file_binary_base64,
            fs_ops::open_external_url,
            fs_ops::open_with_default_app,
            fs_ops::write_file_text,
            fs_ops::get_file_mtime,
            fs_ops::create_file,
            fs_ops::create_dir,
            fs_ops::copy_paths_to_dir,
            fs_ops::save_pasted_image,
            fs_ops::rename_path,
            fs_ops::delete_path,
            fs_ops::reveal_in_finder,
            fs_ops::read_clipboard_text,
            fs_ops::search_workspace,
            fs_ops::find_symbol_definitions,
            fs_ops::get_git_status,
            fs_ops::default_workspace_dir,
            git_ops::git_changed_files,
            git_ops::git_file_diff,
            git_ops::git_stage_file,
            git_ops::git_unstage_file,
            git_ops::git_stage_all,
            git_ops::git_discard_file,
            git_ops::git_commit,
            git_ops::git_file_gutter,
            git_ops::git_line_blame,
            git_ops::git_show_commit_diff,
            git_ops::git_create_checkpoints,
            git_ops::git_checkpoint_diff,
            git_ops::git_restore_checkpoints,
            lsp::lsp_list_configs,
            lsp::lsp_start,
            lsp::lsp_did_open,
            lsp::lsp_did_change,
            lsp::lsp_did_save,
            lsp::lsp_hover,
            lsp::lsp_definition,
            lsp::lsp_completion,
            lsp::lsp_stop_all,
            acp::acp_start,
            acp::acp_new_session,
            acp::acp_list_sessions,
            acp::acp_load_session,
            acp::acp_prompt,
            acp::acp_cancel,
            acp::acp_respond_permission,
            acp::acp_set_model,
            acp::acp_close_session,
            acp::acp_stop,
            acp::acp_logout,
            acp::acp_login,
            acp::acp_auth_status,
            acp::acp_submit_login_code,
            acp::acp_cancel_login,
            acp::acp_fetch_quota,
            terminal::term_spawn,
            terminal::term_write,
            terminal::term_resize,
            terminal::term_kill,
            mcp_config::mcp_list_servers,
            mcp_config::mcp_save_and_sync,
            mcp_config::plugins_list,
            mcp_config::plugin_set_enabled,
            mcp_config::plugin_install,
            mcp_config::skills_list,
            packages::packages_list,
            packages::packages_import_theme,
            packages::packages_import_icon_pack,
            packages::packages_import_lsp,
            packages::packages_create_sample_theme,
            packages::packages_create_sample_icon_pack,
            packages::packages_create_sample_lsp,
            packages::packages_delete,
            packages::packages_open_dir,
            packages::settings_load,
            packages::settings_save,
            watcher::watch_workspace_dirs,
        ])
        .build(tauri::generate_context!())
        .expect("error while building MatchBoxIDE")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                app_handle.state::<AcpState>().kill_all_sync();
                app_handle.state::<LspState>().kill_all_sync();
                app_handle.state::<TerminalState>().kill_all_sync();
                app_handle.state::<WorkspaceWatcherState>().stop_sync();
                deps::kill_all_managed_pids_sync();
            }
        });
}
