mod acp;
mod deps;
mod fs_ops;
mod git_ops;
mod lsp;
mod mcp_config;
mod packages;
mod terminal;

use acp::AcpState;
use deps::DepsState;
use fs_ops::SearchState;
use lsp::LspState;
use tauri::Manager;
use terminal::TerminalState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            #[cfg(target_os = "windows")]
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_decorations(false);
            }
            let _ = app;
            Ok(())
        })
        .manage(AcpState::default())
        .manage(DepsState::default())
        .manage(LspState::default())
        .manage(SearchState::default())
        .manage(TerminalState::default())
        .invoke_handler(tauri::generate_handler![
            deps::deps_check,
            deps::deps_install,
            fs_ops::list_dir,
            fs_ops::list_workspace_files,
            fs_ops::read_file_text,
            fs_ops::read_file_image,
            fs_ops::get_file_meta,
            fs_ops::read_file_binary_base64,
            fs_ops::open_with_default_app,
            fs_ops::write_file_text,
            fs_ops::get_file_mtime,
            fs_ops::create_file,
            fs_ops::create_dir,
            fs_ops::rename_path,
            fs_ops::delete_path,
            fs_ops::reveal_in_finder,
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
            packages::packages_list,
            packages::packages_import_theme,
            packages::packages_import_icon_pack,
            packages::packages_create_sample_theme,
            packages::packages_create_sample_icon_pack,
            packages::packages_delete,
            packages::packages_open_dir,
        ])
        .build(tauri::generate_context!())
        .expect("error while building MatchBoxIDE")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                app_handle.state::<AcpState>().kill_all_sync();
                app_handle.state::<LspState>().kill_all_sync();
                app_handle.state::<TerminalState>().kill_all_sync();
                deps::kill_all_managed_pids_sync();
            }
        });
}
