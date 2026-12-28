use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex as StdMutex, OnceLock, RwLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, BufReader};
use tokio::process::Command;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn strip_host_ide_env_vars_std(cmd: &mut std::process::Command) {
    for (k, _) in std::env::vars_os() {
        if let Some(s) = k.to_str() {
            if s.starts_with("ANTIGRAVITY_")
                || matches!(
                    s,
                    "AGY_ENABLE_HUB"
                        | "AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP"
                        | "CLAUDECODE"
                        | "VSCODE_IPC_HOOK"
                        | "VSCODE_CRASH_REPORTER_PROCESS_TYPE"
                        | "VSCODE_CODE_CACHE_PATH"
                        | "VSCODE_NLS_CONFIG"
                )
            {
                cmd.env_remove(&k);
            }
        }
    }
}

fn strip_host_ide_env_vars_tokio(cmd: &mut Command) {
    for (k, _) in std::env::vars_os() {
        if let Some(s) = k.to_str() {
            if s.starts_with("ANTIGRAVITY_")
                || matches!(
                    s,
                    "AGY_ENABLE_HUB"
                        | "AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP"
                        | "CLAUDECODE"
                        | "VSCODE_IPC_HOOK"
                        | "VSCODE_CRASH_REPORTER_PROCESS_TYPE"
                        | "VSCODE_CODE_CACHE_PATH"
                        | "VSCODE_NLS_CONFIG"
                )
            {
                cmd.env_remove(&k);
            }
        }
    }
}

pub fn configure_std_command(cmd: &mut std::process::Command) -> &mut std::process::Command {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    strip_host_ide_env_vars_std(cmd);
    cmd
}

pub fn configure_tokio_command(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    strip_host_ide_env_vars_tokio(cmd);
    cmd
}

#[cfg(windows)]
mod win_job {
    use std::ffi::c_void;
    use std::sync::OnceLock;

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const PROCESS_SET_QUOTA: u32 = 0x0100;
    const PROCESS_TERMINATE: u32 = 0x0001;

    #[repr(C)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(attrs: *mut c_void, name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            job: *mut c_void,
            info_class: u32,
            info: *const c_void,
            info_len: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    struct JobHandle(usize);

    static GLOBAL_JOB: OnceLock<Option<JobHandle>> = OnceLock::new();

    fn job_handle() -> Option<*mut c_void> {
        GLOBAL_JOB
            .get_or_init(|| unsafe {
                let h = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if h.is_null() {
                    return None;
                }
                let mut info: JobObjectExtendedLimitInformation = std::mem::zeroed();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    h,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    &info as *const _ as *const c_void,
                    std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok == 0 {
                    let _ = CloseHandle(h);
                    return None;
                }
                Some(JobHandle(h as usize))
            })
            .as_ref()
            .map(|h| h.0 as *mut c_void)
    }

    pub fn assign_pid(pid: u32) {
        let Some(job) = job_handle() else {
            return;
        };
        unsafe {
            let proc = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if !proc.is_null() {
                let _ = AssignProcessToJobObject(job, proc);
                let _ = CloseHandle(proc);
            }
        }
    }
}

static MANAGED_PIDS: OnceLock<StdMutex<HashSet<u32>>> = OnceLock::new();

fn managed_pids() -> &'static StdMutex<HashSet<u32>> {
    MANAGED_PIDS.get_or_init(|| StdMutex::new(HashSet::new()))
}

pub fn register_managed_pid(pid: u32) {
    #[cfg(windows)]
    win_job::assign_pid(pid);
    if let Ok(mut set) = managed_pids().lock() {
        set.insert(pid);
    }
}

pub fn unregister_managed_pid(pid: u32) {
    if let Ok(mut set) = managed_pids().lock() {
        set.remove(&pid);
    }
}

pub fn kill_all_managed_pids_sync() {
    let pids: Vec<u32> = managed_pids()
        .lock()
        .map(|mut set| set.drain().collect())
        .unwrap_or_default();
    for pid in pids {
        kill_pid(pid, true);
    }
}

pub fn kill_pid(pid: u32, force: bool) {
    unregister_managed_pid(pid);
    #[cfg(windows)]
    {
        let _ = force;
        let mut cmd = std::process::Command::new("taskkill");
        configure_std_command(&mut cmd);
        let _ = cmd
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .output();
    }
    #[cfg(not(windows))]
    {
        let sig = if force { "-9" } else { "-TERM" };
        let _ = std::process::Command::new("kill")
            .args([sig, &pid.to_string()])
            .output();
    }
}

pub async fn kill_pid_async(pid: u32, force: bool) {
    unregister_managed_pid(pid);
    #[cfg(windows)]
    {
        let _ = force;
        let mut cmd = Command::new("taskkill");
        configure_tokio_command(&mut cmd);
        let _ = cmd
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .output()
            .await;
    }
    #[cfg(not(windows))]
    {
        let sig = if force { "-9" } else { "-TERM" };
        let _ = Command::new("kill")
            .args([sig, &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .output()
            .await;
    }
}

/// Reads a single newline-delimited line safely into `buf` up to `max_bytes`.
/// - Never fails on invalid UTF-8 (uses `String::from_utf8_lossy`).
/// - If a line exceeds `max_bytes`, discards remaining bytes until `\n` to prevent OOM
///   while keeping the pipe drained.
pub async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<Option<String>> {
    buf.clear();
    let mut total_read = 0usize;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if total_read == 0 {
                return Ok(None);
            }
            break;
        }
        if let Some(nl_pos) = available.iter().position(|&b| b == b'\n') {
            let chunk = &available[..nl_pos];
            if buf.len() < max_bytes {
                let take = (max_bytes - buf.len()).min(chunk.len());
                buf.extend_from_slice(&chunk[..take]);
            }
            reader.consume(nl_pos + 1);
            break;
        } else {
            if buf.len() < max_bytes {
                let take = (max_bytes - buf.len()).min(available.len());
                buf.extend_from_slice(&available[..take]);
            }
            let len = available.len();
            total_read += len;
            reader.consume(len);
        }
    }
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    Ok(Some(String::from_utf8_lossy(buf).into_owned()))
}

/// Cancel-safe variant of `read_bounded_line` safe for use inside `tokio::select!`.
///
/// `buf` and `total_read` preserve partially consumed bytes across cancellation so a
/// timer branch firing mid-line never truncates or drops bytes. Once a full line
/// (or EOF) completes, `buf` is reset (shrinking oversized buffers > 64 KB back to
/// 4 KB to avoid sticky high-water-mark RAM retention) and `*total_read` is zeroed.
pub async fn read_bounded_line_resumable<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    total_read: &mut usize,
    max_bytes: usize,
) -> std::io::Result<Option<String>> {
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if *total_read == 0 && buf.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(nl_pos) = available.iter().position(|&b| b == b'\n') {
            let chunk = &available[..nl_pos];
            if buf.len() < max_bytes {
                let take = (max_bytes - buf.len()).min(chunk.len());
                buf.extend_from_slice(&chunk[..take]);
            }
            *total_read += nl_pos + 1;
            reader.consume(nl_pos + 1);
            break;
        } else {
            if buf.len() < max_bytes {
                let take = (max_bytes - buf.len()).min(available.len());
                buf.extend_from_slice(&available[..take]);
            }
            let len = available.len();
            *total_read += len;
            reader.consume(len);
        }
    }
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    let line = String::from_utf8_lossy(buf).into_owned();
    buf.clear();
    if buf.capacity() > 64 * 1024 {
        buf.shrink_to(4096);
    }
    *total_read = 0;
    Ok(Some(line))
}

#[derive(Default)]
pub struct DepsState {
    pub installing: AtomicBool,
}

struct InstallFlagGuard<'a>(&'a AtomicBool);
impl Drop for InstallFlagGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DepStatus {
    pub id: String,
    pub name: String,
    pub description: String,
    pub required: bool,
    pub installed: bool,
    pub resolved_path: Option<String>,
    pub can_auto_install: bool,
    pub install_hint: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DepInstallLogPayload {
    id: String,
    line: String,
    stage: String, // "start" | "log" | "done" | "error"
}

pub fn home_dir() -> String {
    if let Ok(home) = std::env::var("HOME") {
        if !home.trim().is_empty() {
            return home;
        }
    }
    #[cfg(windows)]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            if !profile.trim().is_empty() {
                return profile;
            }
        }
        if let (Ok(drive), Ok(path)) = (std::env::var("HOMEDRIVE"), std::env::var("HOMEPATH")) {
            let combined = format!("{}{}", drive, path);
            if !combined.trim().is_empty() {
                return combined;
            }
        }
    }
    String::new()
}

pub fn matchbox_bin_dir() -> PathBuf {
    PathBuf::from(home_dir()).join(".matchbox-ide").join("bin")
}

pub fn matchbox_npm_bin_dir() -> PathBuf {
    #[cfg(windows)]
    {
        PathBuf::from(home_dir()).join(".matchbox-ide").join("npm")
    }
    #[cfg(not(windows))]
    {
        PathBuf::from(home_dir())
            .join(".matchbox-ide")
            .join("npm")
            .join("bin")
    }
}

fn is_executable(path: &Path) -> bool {
    if let Ok(meta) = fs::metadata(path) {
        if meta.is_file() {
            #[cfg(unix)]
            {
                return meta.permissions().mode() & 0o111 != 0;
            }
            #[cfg(not(unix))]
            {
                return true;
            }
        }
    }
    false
}

fn find_in_dir(dir: &Path, name: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let has_ext = Path::new(name).extension().is_some();
        if has_ext {
            let exact = dir.join(name);
            if is_executable(&exact) {
                return Some(exact);
            }
        }
        for ext in [".exe", ".cmd", ".bat", ".com"] {
            let candidate = dir.join(format!("{}{}", name, ext));
            if is_executable(&candidate) {
                return Some(candidate);
            }
        }
        if !has_ext {
            let exact = dir.join(name);
            if is_executable(&exact) {
                return Some(exact);
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        let candidate = dir.join(name);
        if is_executable(&candidate) {
            Some(candidate)
        } else {
            None
        }
    }
}

fn collect_versioned_bins(parent: &Path, sub: &str) -> Vec<String> {
    let mut dirs: Vec<PathBuf> = fs::read_dir(parent)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok().map(|entry| entry.path()))
        .filter(|p| p.is_dir())
        .collect();
    // Reverse lexical sort so newer versions (e.g. v22 > v20, 3.3.0 > 3.2.0) come first
    dirs.sort();
    dirs.reverse();
    dirs.into_iter()
        .map(|d| if sub.is_empty() { d } else { d.join(sub) })
        .filter(|p| p.is_dir())
        .map(|p| p.to_string_lossy().to_string())
        .collect()
}

static PATH_CACHE: OnceLock<RwLock<Option<(Instant, String)>>> = OnceLock::new();
const PATH_CACHE_TTL: Duration = Duration::from_secs(45);

fn path_cache() -> &'static RwLock<Option<(Instant, String)>> {
    PATH_CACHE.get_or_init(|| RwLock::new(None))
}

pub fn invalidate_path_cache() {
    if let Ok(mut guard) = path_cache().write() {
        *guard = None;
    }
}

pub fn build_enriched_path() -> String {
    if let Ok(guard) = path_cache().read() {
        if let Some((ts, ref cached)) = *guard {
            if ts.elapsed() < PATH_CACHE_TTL {
                return cached.clone();
            }
        }
    }
    let fresh = build_enriched_path_uncached();
    if let Ok(mut guard) = path_cache().write() {
        *guard = Some((Instant::now(), fresh.clone()));
    }
    fresh
}

fn build_enriched_path_uncached() -> String {
    let home = home_dir();
    let mut parts: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut push_dir = |dir: PathBuf| {
        let raw = dir.to_string_lossy().trim().to_string();
        if raw.is_empty() {
            return;
        }
        #[cfg(windows)]
        let key = raw.to_ascii_lowercase();
        #[cfg(not(windows))]
        let key = raw;
        if seen.insert(key) {
            parts.push(dir);
        }
    };

    #[cfg(windows)]
    {
        if !home.is_empty() {
            let home_p = PathBuf::from(&home);
            push_dir(home_p.join(".matchbox-ide").join("bin"));
            push_dir(home_p.join(".matchbox-ide").join("npm"));
            push_dir(home_p.join(".matchbox-ide").join("npm").join("node_modules").join(".bin"));
            push_dir(home_p.join(".matchbox-ide").join("node"));
            push_dir(home_p.join(".local").join("bin"));
            push_dir(home_p.join(".claude").join("local"));
            push_dir(home_p.join(".volta").join("bin"));
            push_dir(home_p.join(".bun").join("bin"));
            push_dir(home_p.join(".cargo").join("bin"));
            push_dir(home_p.join("scoop").join("shims"));
            for d in collect_versioned_bins(&home_p.join(".gem").join("ruby"), "bin") {
                push_dir(PathBuf::from(d));
            }
        }

        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let la = PathBuf::from(&local_app);
            push_dir(la.join("agy").join("bin"));
            push_dir(la.join("antigravity").join("bin"));
            push_dir(la.join("Programs").join("Antigravity IDE").join("bin"));
            push_dir(la.join("Microsoft").join("WinGet").join("Links"));
            push_dir(la.join("Programs").join("nodejs"));
            push_dir(la.join("fnm_multishells"));
        }

        if let Ok(roaming) = std::env::var("APPDATA") {
            let ro = PathBuf::from(&roaming);
            push_dir(ro.join("npm"));
            for d in collect_versioned_bins(&ro.join("nvm"), "") {
                push_dir(PathBuf::from(d));
            }
        }

        if let Ok(pf) = std::env::var("ProgramFiles") {
            let pf_p = PathBuf::from(&pf);
            push_dir(pf_p.join("nodejs"));
            push_dir(pf_p.join("Git").join("cmd"));
            push_dir(pf_p.join("Git").join("usr").join("bin"));
        }

        // Common RubyInstaller locations on Windows (e.g. C:\Ruby33-x64\bin)
        if let Ok(entries) = fs::read_dir(Path::new(r"C:\")) {
            let mut ruby_dirs: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.is_dir()
                        && p.file_name()
                            .and_then(|n| n.to_str())
                            .map(|s| s.to_ascii_lowercase().starts_with("ruby"))
                            .unwrap_or(false)
                })
                .collect();
            ruby_dirs.sort();
            ruby_dirs.reverse();
            for rd in ruby_dirs {
                let bin = rd.join("bin");
                if bin.is_dir() {
                    push_dir(bin);
                }
            }
        }
    }

    #[cfg(not(windows))]
    {
        if !home.is_empty() {
            let home_p = PathBuf::from(&home);
            push_dir(home_p.join(".matchbox-ide/bin"));
            push_dir(home_p.join(".matchbox-ide/npm/bin"));
            push_dir(home_p.join(".matchbox-ide/node/bin"));
            push_dir(home_p.join(".claude/local"));
            push_dir(home_p.join(".local/bin"));
            push_dir(home_p.join(".rbenv/shims"));
            push_dir(home_p.join(".rbenv/bin"));
            push_dir(home_p.join(".asdf/shims"));
            push_dir(home_p.join(".local/share/mise/shims"));
            push_dir(home_p.join(".volta/bin"));
            push_dir(home_p.join(".npm-global/bin"));
            push_dir(home_p.join(".bun/bin"));

            for d in collect_versioned_bins(&home_p.join(".nvm/versions/node"), "bin") {
                push_dir(PathBuf::from(d));
            }
            for d in collect_versioned_bins(&home_p.join(".gem/ruby"), "bin") {
                push_dir(PathBuf::from(d));
            }
            for d in collect_versioned_bins(&home_p.join(".rvm/rubies"), "bin") {
                push_dir(PathBuf::from(d));
            }
            push_dir(home_p.join(".rvm/bin"));
        }

        for sys_dir in [
            "/opt/homebrew/bin",
            "/opt/homebrew/sbin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        ] {
            push_dir(PathBuf::from(sys_dir));
        }
    }

    if let Some(base) = std::env::var_os("PATH") {
        for seg in std::env::split_paths(&base) {
            push_dir(seg);
        }
    }

    std::env::join_paths(parts)
        .map(|os| os.to_string_lossy().to_string())
        .unwrap_or_else(|_| std::env::var("PATH").unwrap_or_default())
}

fn find_executable_in_path(enriched: &str, name: &str) -> Option<String> {
    for dir in std::env::split_paths(enriched) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        if let Some(found) = find_in_dir(&dir, name) {
            return Some(found.to_string_lossy().to_string());
        }
    }
    None
}

pub fn find_executable(name: &str) -> Option<String> {
    let enriched = build_enriched_path();
    find_executable_in_path(&enriched, name)
}

pub fn resolve_rg() -> String {
    find_executable("rg").unwrap_or_else(|| "rg".to_string())
}

pub fn resolve_agy_bin() -> String {
    find_executable("agy").unwrap_or_else(|| "agy".to_string())
}

pub fn resolve_codex_bin() -> String {
    find_executable("codex").unwrap_or_else(|| "codex".to_string())
}

pub fn resolve_claude_bin() -> String {
    find_executable("claude").unwrap_or_else(|| "claude".to_string())
}

pub fn resolve_ruby_lsp(workspace_dir: Option<&str>) -> Option<String> {
    if let Some(ws) = workspace_dir.filter(|s| !s.trim().is_empty()) {
        let vendor_ruby = Path::new(ws).join("vendor").join("bundle").join("ruby");
        for bin_dir in collect_versioned_bins(&vendor_ruby, "bin") {
            if let Some(found) = find_in_dir(Path::new(&bin_dir), "ruby-lsp") {
                return Some(found.to_string_lossy().to_string());
            }
        }
    }
    find_executable("ruby-lsp")
}

pub fn resolve_ts_lsp(workspace_dir: Option<&str>) -> Option<String> {
    if let Some(ws) = workspace_dir.filter(|s| !s.trim().is_empty()) {
        for rel_dir in [
            Path::new("node_modules").join(".bin"),
            Path::new("frontend").join("node_modules").join(".bin"),
        ] {
            let dir = Path::new(ws).join(rel_dir);
            if let Some(found) = find_in_dir(&dir, "typescript-language-server") {
                return Some(found.to_string_lossy().to_string());
            }
        }
    }
    find_executable("typescript-language-server")
}

fn check_one_with_ctx(
    id: &str,
    workspace_dir: Option<&str>,
    enriched_path: &str,
    has_npm: bool,
    has_gem: bool,
) -> DepStatus {
    match id {
        "rg" => {
            let found = find_executable_in_path(enriched_path, "rg");
            DepStatus {
                id: "rg".to_string(),
                name: "Ripgrep (rg)".to_string(),
                description: if cfg!(windows) {
                    "Tìm kiếm nhanh toàn project (Ctrl+Shift+F) & Find Symbol Definitions"
                        .to_string()
                } else {
                    "Tìm kiếm nhanh toàn project (Cmd+Shift+F) & Find Symbol Definitions"
                        .to_string()
                },
                required: true,
                installed: found.is_some(),
                resolved_path: found,
                can_auto_install: true,
                install_hint: if cfg!(windows) {
                    "Tự động tải binary chính thức về %USERPROFILE%\\.matchbox-ide\\bin\\rg.exe"
                        .to_string()
                } else {
                    "Tự động cài qua Homebrew hoặc tải binary chính thức về ~/.matchbox-ide/bin/rg"
                        .to_string()
                },
                error: None,
            }
        }
        "agy" => {
            let found = find_executable_in_path(enriched_path, "agy");
            DepStatus {
                id: "agy".to_string(),
                name: "Antigravity CLI (agy)".to_string(),
                description: "AI Agent Antigravity, xem Quota & đăng nhập Google".to_string(),
                required: true,
                installed: found.is_some(),
                resolved_path: found,
                can_auto_install: true,
                install_hint: if cfg!(windows) {
                    "irm https://antigravity.google/cli/install.ps1 | iex".to_string()
                } else {
                    "curl -fsSL https://antigravity.google/cli/install.sh | bash".to_string()
                },
                error: None,
            }
        }
        "codex" => {
            let found = find_executable_in_path(enriched_path, "codex");
            DepStatus {
                id: "codex".to_string(),
                name: "OpenAI Codex CLI (codex)".to_string(),
                description: "AI Agent OpenAI Codex (tuỳ chọn nếu dùng tab Codex)".to_string(),
                required: false,
                installed: found.is_some(),
                resolved_path: found,
                can_auto_install: true,
                install_hint: if has_npm {
                    "npm install -g @openai/codex@latest".to_string()
                } else {
                    "Tự động tải Node.js vào ~/.matchbox-ide/node rồi cài @openai/codex@latest"
                        .to_string()
                },
                error: None,
            }
        }
        "claude" => {
            let found = find_executable_in_path(enriched_path, "claude");
            DepStatus {
                id: "claude".to_string(),
                name: "Claude Code CLI (claude)".to_string(),
                description: "AI Agent Anthropic Claude Code (tuỳ chọn nếu dùng tab Claude)"
                    .to_string(),
                required: false,
                installed: found.is_some(),
                resolved_path: found,
                can_auto_install: true,
                install_hint: if cfg!(windows) {
                    "irm https://claude.ai/install.ps1 | iex".to_string()
                } else {
                    "curl -fsSL https://claude.ai/install.sh | bash".to_string()
                },
                error: None,
            }
        }
        "ts_lsp" => {
            let found = resolve_ts_lsp(workspace_dir);
            DepStatus {
                id: "ts_lsp".to_string(),
                name: "TypeScript / JS LSP".to_string(),
                description: "Go to Definition, Hover & Autocomplete cho JS/TS/Vue".to_string(),
                required: false,
                installed: found.is_some(),
                resolved_path: found,
                can_auto_install: true,
                install_hint: if has_npm {
                    "npm install -g typescript-language-server typescript".to_string()
                } else {
                    "Tự động tải Node.js vào ~/.matchbox-ide/node rồi cài TypeScript LSP"
                        .to_string()
                },
                error: None,
            }
        }
        "ruby_lsp" => {
            let found = resolve_ruby_lsp(workspace_dir);
            DepStatus {
                id: "ruby_lsp".to_string(),
                name: "Ruby LSP (ruby-lsp)".to_string(),
                description: "Go to Definition, Hover & Diagnostics cho Ruby / Rails".to_string(),
                required: false,
                installed: found.is_some(),
                resolved_path: found,
                can_auto_install: has_gem,
                install_hint: if has_gem {
                    if cfg!(windows) {
                        "gem install ruby-lsp --no-document".to_string()
                    } else {
                        "gem install ruby-lsp --no-document (tự hỏi quyền macOS nếu cần)"
                            .to_string()
                    }
                } else if cfg!(windows) {
                    "Cần cài Ruby (RubyInstaller) trước".to_string()
                } else {
                    "Cần cài Ruby (rbenv/mise/asdf) trước".to_string()
                },
                error: None,
            }
        }
        _ => DepStatus {
            id: id.to_string(),
            name: id.to_string(),
            description: String::new(),
            required: false,
            installed: false,
            resolved_path: None,
            can_auto_install: false,
            install_hint: String::new(),
            error: Some(format!("Unknown dependency '{}'", id)),
        },
    }
}

fn check_one(id: &str, workspace_dir: Option<&str>) -> DepStatus {
    let enriched = build_enriched_path();
    let has_npm = find_executable_in_path(&enriched, "npm").is_some();
    let has_gem = find_executable_in_path(&enriched, "gem").is_some();
    check_one_with_ctx(id, workspace_dir, &enriched, has_npm, has_gem)
}

const ALL_DEP_IDS: [&str; 6] = ["rg", "agy", "codex", "claude", "ts_lsp", "ruby_lsp"];

pub fn check_all(workspace_dir: Option<&str>) -> Vec<DepStatus> {
    let enriched = build_enriched_path();
    let has_npm = find_executable_in_path(&enriched, "npm").is_some();
    let has_gem = find_executable_in_path(&enriched, "gem").is_some();
    ALL_DEP_IDS
        .iter()
        .map(|id| check_one_with_ctx(id, workspace_dir, &enriched, has_npm, has_gem))
        .collect()
}

fn emit_log(app: &AppHandle, id: &str, stage: &str, line: impl Into<String>) {
    let _ = app.emit(
        "deps-install-log",
        DepInstallLogPayload {
            id: id.to_string(),
            line: line.into(),
            stage: stage.to_string(),
        },
    );
}

async fn run_install_script(app: &AppHandle, id: &str, script: &str) -> Result<(), String> {
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("powershell.exe");
        configure_tokio_command(&mut c);
        c.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ])
        .env("PATH", build_enriched_path())
        .env("NONINTERACTIVE", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
        c
    };

    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("/bin/bash");
        c.args(["-c", script])
            .env("PATH", build_enriched_path())
            .env("HOME", home_dir())
            .env("NONINTERACTIVE", "1")
            .env("HOMEBREW_NO_AUTO_UPDATE", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        c
    };

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Không thể chạy trình cài đặt: {}", e))?;

    let child_pid = child.id();
    if let Some(pid) = child_pid {
        register_managed_pid(pid);
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    const MAX_LOG_LINE_BYTES: usize = 8 * 1024;

    let app_out = app.clone();
    let id_out = id.to_string();
    let out_task = tokio::spawn(async move {
        if let Some(out) = stdout {
            let mut reader = BufReader::new(out);
            let mut buf = Vec::with_capacity(512);
            while let Ok(Some(line)) = read_bounded_line(&mut reader, &mut buf, MAX_LOG_LINE_BYTES).await {
                if !line.trim().is_empty() {
                    emit_log(&app_out, &id_out, "log", line);
                }
            }
        }
    });

    let app_err = app.clone();
    let id_err = id.to_string();
    let err_task = tokio::spawn(async move {
        let mut last_lines: Vec<String> = Vec::new();
        if let Some(err) = stderr {
            let mut reader = BufReader::new(err);
            let mut buf = Vec::with_capacity(512);
            while let Ok(Some(line)) = read_bounded_line(&mut reader, &mut buf, MAX_LOG_LINE_BYTES).await {
                if !line.trim().is_empty() {
                    emit_log(&app_err, &id_err, "log", line.clone());
                    last_lines.push(line);
                    if last_lines.len() > 8 {
                        last_lines.remove(0);
                    }
                }
            }
        }
        last_lines
    });

    let wait_res = tokio::time::timeout(Duration::from_secs(300), child.wait()).await;
    let status = match wait_res {
        Ok(Ok(s)) => {
            if let Some(pid) = child_pid {
                unregister_managed_pid(pid);
            }
            s
        }
        Ok(Err(e)) => {
            if let Some(pid) = child_pid {
                kill_pid_async(pid, true).await;
            }
            out_task.abort();
            err_task.abort();
            return Err(format!("Lỗi tiến trình cài đặt: {}", e));
        }
        Err(_) => {
            if let Some(pid) = child_pid {
                kill_pid_async(pid, true).await;
            }
            let _ = child.kill().await;
            out_task.abort();
            err_task.abort();
            return Err("Quá thời gian cài đặt (5 phút)".to_string());
        }
    };

    let _ = tokio::time::timeout(Duration::from_secs(2), out_task).await;
    let err_tail = tokio::time::timeout(Duration::from_secs(2), err_task)
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or_default();

    if status.success() {
        Ok(())
    } else {
        let detail = err_tail
            .into_iter()
            .rev()
            .find(|l| !l.trim().is_empty())
            .unwrap_or_else(|| format!("Thoát với mã lỗi {:?}", status.code()));
        Err(detail)
    }
}

#[cfg(windows)]
fn install_script_for(id: &str) -> Result<String, String> {
    let ensure_npm_ps = r#"
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
function Ensure-Npm {
  $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if ($npmCmd) { return $npmCmd.Source }
  Write-Output "Chưa tìm thấy Node.js/npm — đang tự động tải Node.js v22 LTS về $env:USERPROFILE\.matchbox-ide\node..."
  $nodeVer = "v22.14.0"
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x64" }
  $url = "https://nodejs.org/dist/$nodeVer/node-$nodeVer-win-$arch.zip"
  $tmp = Join-Path $env:TEMP ("matchbox-node-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  try {
    $zip = Join-Path $tmp "node.zip"
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
    Expand-Archive -Path $zip -DestinationPath $tmp -Force
    $dest = Join-Path $env:USERPROFILE ".matchbox-ide\node"
    if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
    New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
    Move-Item -Path (Join-Path $tmp "node-$nodeVer-win-$arch") -Destination $dest
    $env:PATH = "$dest;$env:PATH"
    Write-Output "Đã cài Node.js vào $dest"
    return (Join-Path $dest "npm.cmd")
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
}
"#;

    match id {
        "rg" => Ok(r#"
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ver = "14.1.1"
$target = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "aarch64-pc-windows-msvc" } else { "x86_64-pc-windows-msvc" }
$url = "https://github.com/BurntSushi/ripgrep/releases/download/$ver/ripgrep-$ver-$target.zip"
$tmp = Join-Path $env:TEMP ("matchbox-rg-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
try {
  Write-Output "Đang tải ripgrep $ver ($target)..."
  $zip = Join-Path $tmp "rg.zip"
  Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
  Expand-Archive -Path $zip -DestinationPath $tmp -Force
  $binDir = Join-Path $env:USERPROFILE ".matchbox-ide\bin"
  New-Item -ItemType Directory -Force -Path $binDir | Out-Null
  $rgSrc = Get-ChildItem -Path $tmp -Filter "rg.exe" -Recurse | Select-Object -First 1
  if (-not $rgSrc) { throw "Không tìm thấy rg.exe trong gói tải về" }
  Copy-Item -Path $rgSrc.FullName -Destination (Join-Path $binDir "rg.exe") -Force
  Write-Output "Đã cài rg.exe vào $binDir\rg.exe"
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
"#
        .to_string()),

        "agy" => Ok(r#"
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Write-Output "Đang tải và cài đặt Antigravity CLI (agy)..."
irm https://antigravity.google/cli/install.ps1 | iex
"#
        .to_string()),

        "codex" => Ok(format!(
            r#"{ensure_npm}
$npm = Ensure-Npm
Write-Output "Đang cài @openai/codex@latest qua npm..."
& $npm install -g @openai/codex@latest
if ($LASTEXITCODE -eq 0) {{ exit 0 }}
Write-Output "Không ghi được global npm, chuyển sang cài cục bộ vào $env:USERPROFILE\.matchbox-ide\npm..."
$prefix = Join-Path $env:USERPROFILE ".matchbox-ide\npm"
New-Item -ItemType Directory -Force -Path $prefix | Out-Null
& $npm install --prefix $prefix @openai/codex@latest
exit $LASTEXITCODE
"#,
            ensure_npm = ensure_npm_ps
        )),

        "claude" => Ok(format!(
            r#"{ensure_npm}
Write-Output "Đang tải và cài đặt Claude Code CLI (claude)..."
try {{
  irm https://claude.ai/install.ps1 | iex
  if ($LASTEXITCODE -eq 0 -or $null -eq $LASTEXITCODE) {{ exit 0 }}
}} catch {{
  Write-Output "Trình cài đặt chính thức gặp lỗi, chuyển sang cài qua npm (@anthropic-ai/claude-code@latest)..."
}}
$npm = Ensure-Npm
& $npm install -g @anthropic-ai/claude-code@latest
if ($LASTEXITCODE -eq 0) {{ exit 0 }}
$prefix = Join-Path $env:USERPROFILE ".matchbox-ide\npm"
New-Item -ItemType Directory -Force -Path $prefix | Out-Null
& $npm install --prefix $prefix @anthropic-ai/claude-code@latest
exit $LASTEXITCODE
"#,
            ensure_npm = ensure_npm_ps
        )),

        "ts_lsp" => Ok(format!(
            r#"{ensure_npm}
$npm = Ensure-Npm
Write-Output "Đang cài typescript-language-server..."
& $npm install -g typescript-language-server typescript
if ($LASTEXITCODE -eq 0) {{ exit 0 }}
Write-Output "Không ghi được global npm, chuyển sang cài cục bộ vào $env:USERPROFILE\.matchbox-ide\npm..."
$prefix = Join-Path $env:USERPROFILE ".matchbox-ide\npm"
New-Item -ItemType Directory -Force -Path $prefix | Out-Null
& $npm install --prefix $prefix typescript-language-server typescript
exit $LASTEXITCODE
"#,
            ensure_npm = ensure_npm_ps
        )),

        "ruby_lsp" => Ok(r#"
$ErrorActionPreference = 'Stop'
$gem = Get-Command gem.cmd, gem.bat, gem -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $gem) {
  Write-Error "Không tìm thấy Ruby gem trên máy."
  exit 1
}
Write-Output "Đang cài ruby-lsp bằng $($gem.Source)..."
& $gem.Source install ruby-lsp --no-document
exit $LASTEXITCODE
"#
        .to_string()),

        _ => Err(format!("Không hỗ trợ tự động cài '{}'", id)),
    }
}

#[cfg(not(windows))]
fn install_script_for(id: &str) -> Result<String, String> {
    match id {
        "rg" => Ok(r#"set -e
if command -v brew >/dev/null 2>&1; then
  echo "Đang cài ripgrep qua Homebrew..."
  if brew install ripgrep; then
    exit 0
  fi
  echo "Homebrew gặp lỗi, chuyển sang tải binary chính thức..."
fi
ARCH="$(uname -m)"
if [ "$ARCH" = "arm64" ]; then
  TARGET="aarch64-apple-darwin"
else
  TARGET="x86_64-apple-darwin"
fi
VER="14.1.1"
URL="https://github.com/BurntSushi/ripgrep/releases/download/${VER}/ripgrep-${VER}-${TARGET}.tar.gz"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
echo "Đang tải ripgrep ${VER} (${TARGET})..."
curl -fsSL "$URL" -o "$TMP_DIR/rg.tar.gz"
tar -xzf "$TMP_DIR/rg.tar.gz" -C "$TMP_DIR"
mkdir -p "$HOME/.matchbox-ide/bin"
cp "$TMP_DIR/ripgrep-${VER}-${TARGET}/rg" "$HOME/.matchbox-ide/bin/rg"
chmod +x "$HOME/.matchbox-ide/bin/rg"
echo "Đã cài rg vào $HOME/.matchbox-ide/bin/rg"
"#
        .to_string()),

        "agy" => Ok(r#"set -e
echo "Đang tải và cài đặt Antigravity CLI (agy)..."
curl -fsSL https://antigravity.google/cli/install.sh | bash
"#
        .to_string()),

        "codex" => Ok(r#"set -e
ensure_npm() {
  if command -v npm >/dev/null 2>&1; then
    return 0
  fi
  echo "Chưa tìm thấy Node.js/npm — đang tự động tải Node.js v22 LTS về ~/.matchbox-ide/node..."
  ARCH="$(uname -m)"
  if [ "$ARCH" = "arm64" ]; then
    NODE_ARCH="arm64"
  else
    NODE_ARCH="x64"
  fi
  NODE_VER="v22.14.0"
  NODE_URL="https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-darwin-${NODE_ARCH}.tar.gz"
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT
  curl -fsSL "$NODE_URL" -o "$TMP_DIR/node.tar.gz"
  tar -xzf "$TMP_DIR/node.tar.gz" -C "$TMP_DIR"
  rm -rf "$HOME/.matchbox-ide/node"
  mkdir -p "$HOME/.matchbox-ide"
  mv "$TMP_DIR/node-${NODE_VER}-darwin-${NODE_ARCH}" "$HOME/.matchbox-ide/node"
  export PATH="$HOME/.matchbox-ide/node/bin:$PATH"
  echo "Đã cài Node.js $(node -v) vào ~/.matchbox-ide/node"
}
ensure_npm
echo "Đang cài @openai/codex@latest qua npm..."
if npm install -g @openai/codex@latest; then
  exit 0
fi
echo "Không ghi được global npm, chuyển sang cài cục bộ vào ~/.matchbox-ide/npm..."
mkdir -p "$HOME/.matchbox-ide/npm"
npm install --prefix "$HOME/.matchbox-ide/npm" @openai/codex@latest
"#
        .to_string()),

        "claude" => Ok(r#"set -e
echo "Đang tải và cài đặt Claude Code CLI (claude)..."
if curl -fsSL https://claude.ai/install.sh | bash; then
  exit 0
fi
echo "Trình cài đặt chính thức gặp lỗi, chuyển sang cài qua npm (@anthropic-ai/claude-code@latest)..."
ensure_npm() {
  if command -v npm >/dev/null 2>&1; then
    return 0
  fi
  ARCH="$(uname -m)"
  if [ "$ARCH" = "arm64" ]; then
    NODE_ARCH="arm64"
  else
    NODE_ARCH="x64"
  fi
  NODE_VER="v22.14.0"
  NODE_URL="https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-darwin-${NODE_ARCH}.tar.gz"
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT
  curl -fsSL "$NODE_URL" -o "$TMP_DIR/node.tar.gz"
  tar -xzf "$TMP_DIR/node.tar.gz" -C "$TMP_DIR"
  rm -rf "$HOME/.matchbox-ide/node"
  mkdir -p "$HOME/.matchbox-ide"
  mv "$TMP_DIR/node-${NODE_VER}-darwin-${NODE_ARCH}" "$HOME/.matchbox-ide/node"
  export PATH="$HOME/.matchbox-ide/node/bin:$PATH"
}
ensure_npm
if npm install -g @anthropic-ai/claude-code@latest; then
  exit 0
fi
mkdir -p "$HOME/.matchbox-ide/npm"
npm install --prefix "$HOME/.matchbox-ide/npm" @anthropic-ai/claude-code@latest
"#
        .to_string()),

        "ts_lsp" => Ok(r#"set -e
ensure_npm() {
  if command -v npm >/dev/null 2>&1; then
    return 0
  fi
  echo "Chưa tìm thấy Node.js/npm — đang tự động tải Node.js v22 LTS về ~/.matchbox-ide/node..."
  ARCH="$(uname -m)"
  if [ "$ARCH" = "arm64" ]; then
    NODE_ARCH="arm64"
  else
    NODE_ARCH="x64"
  fi
  NODE_VER="v22.14.0"
  NODE_URL="https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-darwin-${NODE_ARCH}.tar.gz"
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT
  curl -fsSL "$NODE_URL" -o "$TMP_DIR/node.tar.gz"
  tar -xzf "$TMP_DIR/node.tar.gz" -C "$TMP_DIR"
  rm -rf "$HOME/.matchbox-ide/node"
  mkdir -p "$HOME/.matchbox-ide"
  mv "$TMP_DIR/node-${NODE_VER}-darwin-${NODE_ARCH}" "$HOME/.matchbox-ide/node"
  export PATH="$HOME/.matchbox-ide/node/bin:$PATH"
  echo "Đã cài Node.js $(node -v) vào ~/.matchbox-ide/node"
}
ensure_npm
echo "Đang cài typescript-language-server..."
if npm install -g typescript-language-server typescript; then
  exit 0
fi
echo "Không ghi được global npm, chuyển sang cài cục bộ vào ~/.matchbox-ide/npm..."
mkdir -p "$HOME/.matchbox-ide/npm"
npm install --prefix "$HOME/.matchbox-ide/npm" typescript-language-server typescript
"#
        .to_string()),

        "ruby_lsp" => Ok(r#"set -e
GEM_BIN="$(command -v gem || true)"
if [ -z "$GEM_BIN" ]; then
  echo "Không tìm thấy Ruby gem trên máy." >&2
  exit 1
fi
echo "Đang cài ruby-lsp bằng $GEM_BIN..."
if [ "$GEM_BIN" = "/usr/bin/gem" ]; then
  if ! "$GEM_BIN" install ruby-lsp --user-install --no-document; then
    echo "Cần quyền Administrator macOS để cài ruby-lsp..."
    /usr/bin/osascript -e "do shell script \"/usr/bin/gem install ruby-lsp --no-document\" with administrator privileges"
  fi
else
  if ! "$GEM_BIN" install ruby-lsp --no-document; then
    echo "Thử lại với --user-install..."
    if ! "$GEM_BIN" install ruby-lsp --user-install --no-document; then
      echo "Cần quyền Administrator macOS để cài ruby-lsp..."
      /usr/bin/osascript -e "do shell script \"'$GEM_BIN' install ruby-lsp --no-document\" with administrator privileges"
    fi
  fi
fi
if command -v rbenv >/dev/null 2>&1; then
  rbenv rehash || true
fi
if command -v asdf >/dev/null 2>&1; then
  asdf reshim ruby || true
fi
"#
        .to_string()),

        _ => Err(format!("Không hỗ trợ tự động cài '{}'", id)),
    }
}

#[tauri::command]
pub async fn deps_check(workspace_dir: Option<String>) -> Result<Vec<DepStatus>, String> {
    let ws = workspace_dir;
    tokio::task::spawn_blocking(move || check_all(ws.as_deref()))
        .await
        .map_err(|e| format!("Deps check failed: {}", e))
}

#[tauri::command]
pub async fn deps_install(
    app: AppHandle,
    state: State<'_, DepsState>,
    ids: Vec<String>,
    workspace_dir: Option<String>,
) -> Result<Vec<DepStatus>, String> {
    if state
        .installing
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("Đang có tiến trình cài đặt khác chạy, vui lòng đợi xong.".to_string());
    }
    let _guard = InstallFlagGuard(&state.installing);

    let _ = tokio::task::spawn_blocking(|| {
        let _ = fs::create_dir_all(matchbox_bin_dir());
        let _ = fs::create_dir_all(matchbox_npm_bin_dir());
    })
    .await;

    let mut errors: std::collections::HashMap<String, String> = std::collections::HashMap::new();

    for id in ids {
        let id_check = id.clone();
        let ws_check = workspace_dir.clone();
        let current = tokio::task::spawn_blocking(move || check_one(&id_check, ws_check.as_deref()))
            .await
            .map_err(|e| format!("Deps check failed: {}", e))?;
        if current.installed {
            emit_log(&app, &id, "done", format!("{} đã được cài sẵn.", current.name));
            continue;
        }
        if !current.can_auto_install {
            let msg = current.install_hint.clone();
            emit_log(&app, &id, "error", msg.clone());
            errors.insert(id.clone(), msg);
            continue;
        }

        emit_log(&app, &id, "start", format!("Bắt đầu cài {}...", current.name));
        match install_script_for(&id) {
            Ok(script) => match run_install_script(&app, &id, &script).await {
                Ok(()) => {
                    invalidate_path_cache();
                    let id_after = id.clone();
                    let ws_after = workspace_dir.clone();
                    let after = tokio::task::spawn_blocking(move || {
                        check_one(&id_after, ws_after.as_deref())
                    })
                    .await
                    .map_err(|e| format!("Deps check failed: {}", e))?;
                    if after.installed {
                        emit_log(
                            &app,
                            &id,
                            "done",
                            format!(
                                "Cài {} thành công ({})",
                                after.name,
                                after.resolved_path.as_deref().unwrap_or("OK")
                            ),
                        );
                    } else {
                        let msg = format!(
                            "Lệnh cài {} hoàn tất nhưng chưa tìm thấy binary trong PATH.",
                            after.name
                        );
                        emit_log(&app, &id, "error", msg.clone());
                        errors.insert(id.clone(), msg);
                    }
                }
                Err(err) => {
                    emit_log(&app, &id, "error", err.clone());
                    errors.insert(id.clone(), err);
                }
            },
            Err(err) => {
                emit_log(&app, &id, "error", err.clone());
                errors.insert(id.clone(), err);
            }
        }
    }

    invalidate_path_cache();
    let ws_final = workspace_dir.clone();
    let mut statuses = tokio::task::spawn_blocking(move || check_all(ws_final.as_deref()))
        .await
        .map_err(|e| format!("Deps check failed: {}", e))?;
    for st in &mut statuses {
        if let Some(err) = errors.get(&st.id) {
            if !st.installed {
                st.error = Some(err.clone());
            }
        }
    }
    Ok(statuses)
}
