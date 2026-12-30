use ignore::{WalkBuilder, WalkState};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::State;
use tokio::io::BufReader;
use tokio::process::Command as AsyncCommand;
use tokio::sync::Mutex;

const MAX_TEXT_FILE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_IMAGE_FILE_BYTES: u64 = 25 * 1024 * 1024;
const MAX_PASTED_IMAGE_BYTES: usize = 15 * 1024 * 1024;
const MAX_BINARY_FILE_BYTES: u64 = 60 * 1024 * 1024;
const MAX_RG_LINE_BYTES: usize = 512 * 1024;

static PASTED_IMAGE_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn pasted_images_dir() -> PathBuf {
    let home = crate::deps::home_dir();
    if !home.trim().is_empty() {
        PathBuf::from(home)
            .join(".matchbox-ide")
            .join("pasted-images")
    } else {
        std::env::temp_dir().join("matchbox-ide-pasted-images")
    }
}

fn ext_for_image_mime(mime: &str) -> &'static str {
    let m = mime.trim().to_ascii_lowercase();
    if m.contains("jpeg") || m.contains("jpg") {
        "jpg"
    } else if m.contains("webp") {
        "webp"
    } else if m.contains("gif") {
        "gif"
    } else if m.contains("bmp") {
        "bmp"
    } else if m.contains("avif") {
        "avif"
    } else if m.contains("svg") {
        "svg"
    } else if m.contains("heic") {
        "heic"
    } else if m.contains("tiff") {
        "tiff"
    } else {
        "png"
    }
}

fn sanitize_pasted_stem(preferred_name: Option<&str>) -> String {
    let raw = match preferred_name {
        Some(n) if !n.trim().is_empty() => n.trim(),
        _ => return "paste".to_string(),
    };
    let file_part = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
    let stem = match file_part.rfind('.') {
        Some(idx) if idx > 0 => &file_part[..idx],
        _ => file_part,
    };
    let cleaned: String = stem
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(40)
        .collect();
    let trimmed = cleaned.trim_matches(['_', '-']);
    if trimmed.is_empty() {
        "paste".to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn save_pasted_image_bytes_in_dir(
    dir: &Path,
    bytes: &[u8],
    mime_type: &str,
    preferred_name: Option<&str>,
) -> Result<PathBuf, String> {
    if bytes.is_empty() {
        return Err("Pasted image is empty".to_string());
    }
    if bytes.len() > MAX_PASTED_IMAGE_BYTES {
        return Err("Pasted image exceeds 15 MB limit".to_string());
    }
    fs::create_dir_all(dir)
        .map_err(|e| format!("Cannot create pasted images dir {}: {}", dir.display(), e))?;

    let stem = sanitize_pasted_stem(preferred_name);
    let ext = ext_for_image_mime(mime_type);
    let unix_ms = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = PASTED_IMAGE_SEQ.fetch_add(1, Ordering::Relaxed);
    let dest = dir.join(format!("{}-{}-{}.{}", stem, unix_ms, seq, ext));
    fs::write(&dest, bytes)
        .map_err(|e| format!("Cannot save pasted image {}: {}", dest.display(), e))?;
    Ok(dest)
}

pub fn save_pasted_image_bytes(
    bytes: &[u8],
    mime_type: &str,
    preferred_name: Option<&str>,
) -> Result<PathBuf, String> {
    save_pasted_image_bytes_in_dir(&pasted_images_dir(), bytes, mime_type, preferred_name)
}

#[tauri::command]
pub async fn save_pasted_image(
    data_base64: String,
    mime_type: String,
    name: Option<String>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let bytes = crate::acp::decode_base64(&data_base64)
            .ok_or_else(|| "Invalid base64 image data".to_string())?;
        let path = save_pasted_image_bytes(&bytes, &mime_type, name.as_deref())?;
        Ok(path.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Save pasted image failed: {}", e))?
}

fn read_file_capped(path: &Path, max_bytes: u64, err_too_large: &str) -> Result<Vec<u8>, String> {
    let file = fs::File::open(path)
        .map_err(|e| format!("Cannot read {}: {}", path.display(), e))?;
    let mut buf = Vec::new();
    let mut limited = file.take(max_bytes.saturating_add(1));
    limited
        .read_to_end(&mut buf)
        .map_err(|e| format!("Cannot read {}: {}", path.display(), e))?;
    if buf.len() as u64 > max_bytes {
        return Err(err_too_large.to_string());
    }
    Ok(buf)
}

fn spawn_and_reap(mut cmd: Command, err_prefix: &str) -> Result<(), String> {
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("{}: {}", err_prefix, e))?;
    #[cfg(unix)]
    {
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
    #[cfg(not(unix))]
    {
        let _ = &mut child;
    }
    Ok(())
}

#[derive(Default)]
pub struct SearchState {
    generation: AtomicU64,
    active_pid: Mutex<Option<u32>>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub path: String,
    pub content: String,
    pub mtime: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageFileContent {
    pub path: String,
    pub mime_type: String,
    pub data_url: String,
    pub size_bytes: u64,
    pub mtime: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMetaInfo {
    pub path: String,
    pub mime_type: String,
    pub kind: String, // "pdf" | "video" | "audio" | "font" | "binary"
    pub size_bytes: u64,
    pub mtime: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryFileContent {
    pub path: String,
    pub mime_type: String,
    pub data_base64: String,
    pub size_bytes: u64,
    pub mtime: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResultLine {
    pub line: usize,
    pub text: String,
    pub is_match: bool,
    pub ranges: Vec<(usize, usize)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFileGroup {
    pub path: String,
    pub rel_path: String,
    pub match_count: usize,
    pub lines: Vec<SearchResultLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub query: String,
    pub total_matches: usize,
    pub total_files: usize,
    pub elapsed_ms: u64,
    pub truncated: bool,
    pub cancelled: bool,
    pub groups: Vec<SearchFileGroup>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusSummary {
    pub branch: String,
    pub changed_count: usize,
}

fn file_mtime_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[tauri::command]
pub fn default_workspace_dir() -> String {
    let home = crate::deps::home_dir();
    if !home.is_empty() {
        let docs = std::path::PathBuf::from(&home).join("Documents");
        if docs.is_dir() {
            return docs.to_string_lossy().to_string();
        }
        return home;
    }
    if cfg!(windows) {
        r"C:\".to_string()
    } else {
        "/".to_string()
    }
}

#[tauri::command]
pub async fn list_dir(path: String) -> Result<Vec<FileEntry>, String> {
    tokio::task::spawn_blocking(move || {
        let dir_path = Path::new(&path);
        let read_dir = fs::read_dir(dir_path).map_err(|e| format!("Failed to read dir: {}", e))?;

        let mut entries: Vec<FileEntry> = Vec::new();
        for entry in read_dir.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name == ".git" || name == ".DS_Store" {
                continue;
            }
            let full_path = entry.path();
            let is_dir = match entry.file_type() {
                Ok(ft) if ft.is_symlink() => full_path.is_dir(),
                Ok(ft) => ft.is_dir(),
                Err(_) => full_path.is_dir(),
            };
            entries.push(FileEntry {
                name,
                path: full_path.to_string_lossy().to_string(),
                is_dir,
            });
        }

        entries.sort_by_cached_key(|e| (!e.is_dir, e.name.to_lowercase()));
        Ok(entries)
    })
    .await
    .map_err(|e| format!("List dir failed: {}", e))?
}

pub(crate) fn is_ignored_dir_name(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | "node_modules"
            | "target"
            | "vendor"
            | "tmp"
            | "log"
            | "dist"
            | "build"
            | "out"
            | ".next"
            | ".nuxt"
            | ".output"
            | ".cache"
            | ".parcel-cache"
            | ".turbo"
            | ".svelte-kit"
            | ".angular"
            | ".expo"
            | "coverage"
            | "__pycache__"
            | ".pytest_cache"
            | ".mypy_cache"
            | ".ruff_cache"
            | ".tox"
            | ".eggs"
            | ".venv"
            | "venv"
            | ".bundle"
            | ".ruby-lsp"
            | ".idea"
            | "storage"
            | "bower_components"
            | "Pods"
            | ".gradle"
            | ".dart_tool"
    )
}

pub(crate) fn is_ignored_dir_path(path: &Path, name: &str) -> bool {
    if matches!(name, "assets" | "packs")
        && path
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
            == Some("public")
    {
        return true;
    }
    is_ignored_dir_name(name)
}

pub(crate) fn is_ignored_file_name(name: &str) -> bool {
    matches!(name, ".DS_Store" | "Thumbs.db")
}

struct ParallelFileCollector {
    root: PathBuf,
    local: Vec<String>,
    shared: Arc<StdMutex<Vec<String>>>,
    count: Arc<AtomicUsize>,
    limit: usize,
}

impl Drop for ParallelFileCollector {
    fn drop(&mut self) {
        if self.local.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.shared.lock() {
            guard.append(&mut self.local);
        }
    }
}

#[tauri::command]
pub async fn list_workspace_files(
    root: String,
    max_files: Option<usize>,
) -> Result<Vec<String>, String> {
    let limit = max_files.unwrap_or(80000);
    tokio::task::spawn_blocking(move || {
        let root_path = PathBuf::from(&root);
        let shared_files: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
        let total_count = Arc::new(AtomicUsize::new(0));
        let threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(2, 8))
            .unwrap_or(4);

        // Cmd+P Quick Open intentionally does NOT filter by .gitignore (like VS Code / Antigravity),
        // so important ignored config files (.env, .env.local, config/master.key, secrets.json, ...)
        // are always searchable while heavy build/dependency directories are hard-skipped below.
        let walker = WalkBuilder::new(&root_path)
            .hidden(false)
            .git_ignore(false)
            .git_global(false)
            .git_exclude(false)
            .ignore(false)
            .threads(threads)
            .filter_entry(|e| {
                if e.depth() == 0 {
                    return true;
                }
                let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
                let name = e.file_name().to_string_lossy();
                if is_dir {
                    return !is_ignored_dir_path(e.path(), name.as_ref());
                }
                !is_ignored_file_name(name.as_ref())
            })
            .build_parallel();

        walker.run(|| {
            let mut collector = ParallelFileCollector {
                root: root_path.clone(),
                local: Vec::with_capacity(256),
                shared: Arc::clone(&shared_files),
                count: Arc::clone(&total_count),
                limit,
            };

            Box::new(move |result| {
                if collector.count.load(Ordering::Relaxed) >= collector.limit {
                    return WalkState::Quit;
                }
                if let Ok(entry) = result {
                    if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                        if let Ok(rel) = entry.path().strip_prefix(&collector.root) {
                            let prev = collector.count.fetch_add(1, Ordering::Relaxed);
                            if prev >= collector.limit {
                                return WalkState::Quit;
                            }
                            collector.local.push(rel.to_string_lossy().to_string());
                        }
                    }
                }
                WalkState::Continue
            })
        });

        let mut files = match Arc::try_unwrap(shared_files) {
            Ok(mutex) => mutex.into_inner().unwrap_or_default(),
            Err(arc) => arc.lock().map(|g| g.clone()).unwrap_or_default(),
        };
        if files.len() > limit {
            files.truncate(limit);
        }
        files
    })
    .await
    .map_err(|e| format!("Workspace scan failed: {}", e))
}

#[tauri::command]
pub async fn read_file_text(path: String) -> Result<FileContent, String> {
    tokio::task::spawn_blocking(move || {
        let p = Path::new(&path);
        let metadata = fs::metadata(p).map_err(|e| format!("Cannot stat {}: {}", path, e))?;
        if metadata.len() > MAX_TEXT_FILE_BYTES {
            return Err("File is larger than 10MB".to_string());
        }
        let bytes = read_file_capped(p, MAX_TEXT_FILE_BYTES, "File is larger than 10MB")?;
        let content = String::from_utf8(bytes)
            .map_err(|_| "Binary or non-UTF8 file cannot be opened as text".to_string())?;
        let mtime = file_mtime_ms(p);

        Ok(FileContent {
            path,
            content,
            mtime,
        })
    })
    .await
    .map_err(|e| format!("Read file failed: {}", e))?
}

fn encode_base64_bytes(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((bytes.len() + 2) / 3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn guess_image_mime(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "tif" | "tiff" => "image/tiff",
        "heic" => "image/heic",
        _ => "application/octet-stream",
    }
}

#[tauri::command]
pub async fn read_file_image(path: String) -> Result<ImageFileContent, String> {
    tokio::task::spawn_blocking(move || {
        let p = Path::new(&path);
        let metadata = fs::metadata(p).map_err(|e| format!("Cannot stat {}: {}", path, e))?;
        let size_bytes = metadata.len();
        if size_bytes > MAX_IMAGE_FILE_BYTES {
            return Err("Image file is larger than 25MB".to_string());
        }
        let bytes = read_file_capped(p, MAX_IMAGE_FILE_BYTES, "Image file is larger than 25MB")?;
        let mime_type = guess_image_mime(p).to_string();
        let b64 = encode_base64_bytes(&bytes);
        drop(bytes);
        let mut data_url = String::with_capacity(mime_type.len() + b64.len() + 16);
        data_url.push_str("data:");
        data_url.push_str(&mime_type);
        data_url.push_str(";base64,");
        data_url.push_str(&b64);
        drop(b64);
        let mtime = file_mtime_ms(p);

        Ok(ImageFileContent {
            path,
            mime_type,
            data_url,
            size_bytes,
            mtime,
        })
    })
    .await
    .map_err(|e| format!("Read image failed: {}", e))?
}

fn guess_media_mime_and_kind(path: &Path) -> (&'static str, &'static str) {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "pdf" => ("application/pdf", "pdf"),
        "mp4" | "m4v" => ("video/mp4", "video"),
        "webm" => ("video/webm", "video"),
        "mov" => ("video/quicktime", "video"),
        "ogv" => ("video/ogg", "video"),
        "mkv" => ("video/x-matroska", "video"),
        "avi" => ("video/x-msvideo", "video"),
        "mp3" => ("audio/mpeg", "audio"),
        "wav" => ("audio/wav", "audio"),
        "ogg" | "opus" => ("audio/ogg", "audio"),
        "m4a" => ("audio/mp4", "audio"),
        "aac" => ("audio/aac", "audio"),
        "flac" => ("audio/flac", "audio"),
        "ttf" => ("font/ttf", "font"),
        "otf" => ("font/otf", "font"),
        "woff" => ("font/woff", "font"),
        "woff2" => ("font/woff2", "font"),
        "doc" => ("application/msword", "binary"),
        "docx" => ("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "binary"),
        "xls" => ("application/vnd.ms-excel", "binary"),
        "xlsx" => ("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "binary"),
        "ppt" => ("application/vnd.ms-powerpoint", "binary"),
        "pptx" => ("application/vnd.openxmlformats-officedocument.presentationml.presentation", "binary"),
        "zip" => ("application/zip", "binary"),
        "rar" => ("application/vnd.rar", "binary"),
        "7z" => ("application/x-7z-compressed", "binary"),
        "gz" | "tar" => ("application/gzip", "binary"),
        "exe" | "msi" => ("application/x-msdownload", "binary"),
        "dmg" => ("application/x-apple-diskimage", "binary"),
        _ => ("application/octet-stream", "binary"),
    }
}

#[tauri::command]
pub async fn get_file_meta(path: String) -> Result<FileMetaInfo, String> {
    tokio::task::spawn_blocking(move || {
        let p = Path::new(&path);
        let metadata = fs::metadata(p).map_err(|e| format!("Cannot stat {}: {}", path, e))?;
        let (mime, kind) = guess_media_mime_and_kind(p);
        let mtime = file_mtime_ms(p);
        Ok(FileMetaInfo {
            path,
            mime_type: mime.to_string(),
            kind: kind.to_string(),
            size_bytes: metadata.len(),
            mtime,
        })
    })
    .await
    .map_err(|e| format!("Get file meta failed: {}", e))?
}

#[tauri::command]
pub async fn read_file_binary_base64(path: String) -> Result<BinaryFileContent, String> {
    tokio::task::spawn_blocking(move || {
        let p = Path::new(&path);
        let metadata = fs::metadata(p).map_err(|e| format!("Cannot stat {}: {}", path, e))?;
        let size_bytes = metadata.len();
        if size_bytes > MAX_BINARY_FILE_BYTES {
            return Err("File is larger than 60MB for embedded preview".to_string());
        }
        let bytes = read_file_capped(
            p,
            MAX_BINARY_FILE_BYTES,
            "File is larger than 60MB for embedded preview",
        )?;
        let (mime, _) = guess_media_mime_and_kind(p);
        let data_base64 = encode_base64_bytes(&bytes);
        drop(bytes);
        let mtime = file_mtime_ms(p);
        Ok(BinaryFileContent {
            path,
            mime_type: mime.to_string(),
            data_base64,
            size_bytes,
            mtime,
        })
    })
    .await
    .map_err(|e| format!("Read binary file failed: {}", e))?
}

pub fn validate_external_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        return Err("Invalid URL".to_string());
    }
    if trimmed.starts_with('-') || trimmed.chars().any(|c| c.is_control()) {
        return Err("Invalid URL characters".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    let valid_prefix = if lower.starts_with("https://") {
        Some("https://".len())
    } else if lower.starts_with("http://") {
        Some("http://".len())
    } else if lower.starts_with("mailto:") {
        Some("mailto:".len())
    } else {
        None
    };
    match valid_prefix {
        Some(len) if trimmed.len() > len => Ok(trimmed.to_string()),
        _ => Err("Unsupported URL scheme".to_string()),
    }
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let safe_url = validate_external_url(&url)?;
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        cmd.arg(&safe_url);
        spawn_and_reap(cmd, "Failed opening URL")
    }
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("rundll32.exe");
        crate::deps::configure_std_command(&mut cmd);
        cmd.args(["url.dll,FileProtocolHandler", &safe_url]);
        spawn_and_reap(cmd, "Failed opening URL")
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let mut cmd = Command::new("xdg-open");
        cmd.arg(&safe_url);
        spawn_and_reap(cmd, "Failed opening URL")
    }
}

#[tauri::command]
pub fn open_with_default_app(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        cmd.arg(&path);
        spawn_and_reap(cmd, "Failed opening file")
    }
    #[cfg(target_os = "windows")]
    {
        let win_path = path.replace('/', "\\");
        let mut cmd = Command::new("explorer.exe");
        cmd.arg(&win_path);
        spawn_and_reap(cmd, "Failed opening file")
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let mut cmd = Command::new("xdg-open");
        cmd.arg(&path);
        spawn_and_reap(cmd, "Failed opening file")
    }
}

#[tauri::command]
pub async fn write_file_text(path: String, content: String) -> Result<u64, String> {
    tokio::task::spawn_blocking(move || {
        let p = Path::new(&path);
        // Preserve existing CRLF line endings by sampling only the first 16KB (never read full file)
        let final_content = if !content.contains("\r\n") && p.is_file() {
            let uses_crlf = fs::File::open(p)
                .ok()
                .and_then(|mut f| {
                    let mut sample = [0u8; 16 * 1024];
                    let n = f.read(&mut sample).ok()?;
                    Some(sample[..n].windows(2).any(|w| w == b"\r\n"))
                })
                .unwrap_or(false);
            if uses_crlf {
                content.replace('\n', "\r\n")
            } else {
                content
            }
        } else {
            content
        };
        fs::write(p, final_content).map_err(|e| format!("Cannot write {}: {}", path, e))?;
        Ok(file_mtime_ms(p))
    })
    .await
    .map_err(|e| format!("Write file failed: {}", e))?
}

#[tauri::command]
pub fn get_file_mtime(path: String) -> Result<u64, String> {
    Ok(file_mtime_ms(Path::new(&path)))
}

#[tauri::command]
pub fn create_file(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if p.exists() {
        return Err(format!("Already exists: {}", path));
    }
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Cannot create parent dirs: {}", e))?;
    }
    fs::write(p, "").map_err(|e| format!("Cannot create file: {}", e))
}

#[tauri::command]
pub fn create_dir(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if p.exists() {
        return Err(format!("Already exists: {}", path));
    }
    fs::create_dir_all(p).map_err(|e| format!("Cannot create folder: {}", e))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyPathsResult {
    pub copied: Vec<String>,
    pub skipped: Vec<String>,
}

fn unique_dest_path(target_dir: &Path, raw_name: &std::ffi::OsStr, is_dir: bool) -> PathBuf {
    let direct = target_dir.join(raw_name);
    if !direct.exists() {
        return direct;
    }

    let name_str = raw_name.to_string_lossy();
    let (stem, ext) = if is_dir {
        (name_str.as_ref(), "")
    } else if let Some(dot) = name_str.rfind('.') {
        if dot > 0 {
            (&name_str[..dot], &name_str[dot..])
        } else {
            (name_str.as_ref(), "")
        }
    } else {
        (name_str.as_ref(), "")
    };

    for n in 1..10_000usize {
        let candidate = target_dir.join(format!("{}-{}{}", stem, n, ext));
        if !candidate.exists() {
            return candidate;
        }
    }
    direct
}

fn copy_dir_recursive(src: &Path, dest: &Path) -> Result<(), String> {
    fs::create_dir_all(dest)
        .map_err(|e| format!("Cannot create folder {}: {}", dest.display(), e))?;
    let entries =
        fs::read_dir(src).map_err(|e| format!("Cannot read folder {}: {}", src.display(), e))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("Cannot read dir entry: {}", e))?;
        let child_src = entry.path();
        let meta = match fs::symlink_metadata(&child_src) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let child_dest = dest.join(entry.file_name());
        if meta.is_dir() {
            copy_dir_recursive(&child_src, &child_dest)?;
        } else if meta.is_file() {
            fs::copy(&child_src, &child_dest).map_err(|e| {
                format!(
                    "Cannot copy {} to {}: {}",
                    child_src.display(),
                    child_dest.display(),
                    e
                )
            })?;
        }
    }
    Ok(())
}

pub fn copy_paths_to_dir_sync(
    source_paths: &[String],
    target_dir: &Path,
) -> Result<CopyPathsResult, String> {
    if !target_dir.exists() || !target_dir.is_dir() {
        return Err(format!("Target folder does not exist: {}", target_dir.display()));
    }
    let target_canon = target_dir
        .canonicalize()
        .map_err(|e| format!("Cannot resolve target folder {}: {}", target_dir.display(), e))?;

    let mut copied = Vec::new();
    let mut skipped = Vec::new();

    for raw_src in source_paths {
        let src = Path::new(raw_src);
        let Some(file_name) = src.file_name() else {
            skipped.push(raw_src.clone());
            continue;
        };
        let meta = match fs::symlink_metadata(src) {
            Ok(m) if !m.file_type().is_symlink() => m,
            _ => {
                if !src.exists() {
                    skipped.push(raw_src.clone());
                    continue;
                }
                match fs::metadata(src) {
                    Ok(m) => m,
                    Err(_) => {
                        skipped.push(raw_src.clone());
                        continue;
                    }
                }
            }
        };
        let Ok(src_canon) = src.canonicalize() else {
            skipped.push(raw_src.clone());
            continue;
        };
        let is_dir = meta.is_dir();
        if is_dir && target_canon.starts_with(&src_canon) {
            skipped.push(raw_src.clone());
            continue;
        }
        if let Some(parent) = src.parent() {
            if parent.canonicalize().ok().as_ref() == Some(&target_canon) {
                skipped.push(raw_src.clone());
                continue;
            }
        }

        let dest = unique_dest_path(&target_canon, file_name, is_dir);
        if is_dir {
            copy_dir_recursive(&src_canon, &dest)?;
        } else {
            fs::copy(&src_canon, &dest).map_err(|e| {
                format!("Cannot copy {} to {}: {}", src.display(), dest.display(), e)
            })?;
        }
        copied.push(dest.to_string_lossy().to_string());
    }

    Ok(CopyPathsResult { copied, skipped })
}

#[tauri::command]
pub async fn copy_paths_to_dir(
    source_paths: Vec<String>,
    target_dir: String,
) -> Result<CopyPathsResult, String> {
    tokio::task::spawn_blocking(move || copy_paths_to_dir_sync(&source_paths, Path::new(&target_dir)))
        .await
        .map_err(|e| format!("Copy failed: {}", e))?
}

#[tauri::command]
pub fn rename_path(old_path: String, new_path: String) -> Result<(), String> {
    let old_p = Path::new(&old_path);
    let new_p = Path::new(&new_path);
    if !old_p.exists() {
        return Err(format!("Path does not exist: {}", old_path));
    }
    if new_p.exists() {
        return Err(format!("Target already exists: {}", new_path));
    }
    fs::rename(old_p, new_p).map_err(|e| format!("Cannot rename: {}", e))
}

#[tauri::command]
pub async fn delete_path(path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let p = Path::new(&path);
        if !p.exists() {
            return Ok(());
        }
        if p.is_dir() {
            fs::remove_dir_all(p).map_err(|e| format!("Cannot delete folder: {}", e))
        } else {
            fs::remove_file(p).map_err(|e| format!("Cannot delete file: {}", e))
        }
    })
    .await
    .map_err(|e| format!("Delete path failed: {}", e))?
}

#[tauri::command]
pub fn reveal_in_finder(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        cmd.args(["-R", &path]);
        spawn_and_reap(cmd, "Failed opening Finder")
    }
    #[cfg(target_os = "windows")]
    {
        let win_path = path.replace('/', "\\");
        let p = Path::new(&win_path);
        let mut cmd = Command::new("explorer.exe");
        if p.is_dir() {
            cmd.arg(&win_path);
        } else {
            cmd.arg(format!("/select,{}", win_path));
        }
        spawn_and_reap(cmd, "Failed opening Explorer")
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let target = Path::new(&path)
            .parent()
            .unwrap_or_else(|| Path::new(&path))
            .to_string_lossy()
            .to_string();
        let mut cmd = Command::new("xdg-open");
        cmd.arg(target);
        spawn_and_reap(cmd, "Failed opening file manager")
    }
}

#[tauri::command]
pub async fn read_clipboard_text() -> Result<String, String> {
    tokio::task::spawn_blocking(|| {
        #[cfg(target_os = "macos")]
        {
            let output = Command::new("/usr/bin/pbpaste")
                .env("LANG", "en_US.UTF-8")
                .env("LC_ALL", "en_US.UTF-8")
                .output()
                .map_err(|e| format!("Failed reading clipboard: {}", e))?;
            if !output.status.success() {
                return Err(format!("pbpaste exited with status {}", output.status));
            }
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let output = Command::new("powershell.exe")
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $c = Get-Clipboard -Raw; if ($null -ne $c) { [Console]::Out.Write($c) }",
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .map_err(|e| format!("Failed reading clipboard: {}", e))?;
            if !output.status.success() {
                return Err(format!("Get-Clipboard exited with status {}", output.status));
            }
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            for (bin, args) in [
                ("wl-paste", &["--no-newline"][..]),
                ("xclip", &["-o", "-selection", "clipboard"][..]),
                ("xsel", &["--clipboard", "--output"][..]),
            ] {
                if let Ok(output) = Command::new(bin).args(args).output() {
                    if output.status.success() {
                        return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
                    }
                }
            }
            Err("No clipboard utility found (wl-paste/xclip/xsel)".to_string())
        }
    })
    .await
    .map_err(|e| format!("Clipboard task failed: {}", e))?
}

fn resolve_rg() -> String {
    crate::deps::resolve_rg()
}

pub fn byte_offset_to_utf16(text: &str, byte_offset: usize) -> usize {
    let clamped = byte_offset.min(text.len());
    let mut idx = clamped;
    while idx > 0 && !text.is_char_boundary(idx) {
        idx -= 1;
    }
    text[..idx].encode_utf16().count()
}

fn is_strict_word_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_' || ch == '-'
}

/// Strict whole-word boundary check on a UTF-8 byte slice `[start_b..end_b]` inside `text`.
/// Unlike ripgrep's `-w` (which treats `-` as a word boundary so `foo` matches `foo-bar`
/// and `user-id` matches `data-user-id` / `user-id-2`), this rejects hyphen/underscore/alnum
/// neighbours on whichever side of the match starts/ends with an identifier character.
pub fn passes_strict_whole_word(text: &str, start_b: usize, end_b: usize) -> bool {
    if start_b > end_b || end_b > text.len()
        || !text.is_char_boundary(start_b)
        || !text.is_char_boundary(end_b)
    {
        return false;
    }
    let matched = &text[start_b..end_b];
    if matched.is_empty() {
        return false;
    }
    if let Some(first_ch) = matched.chars().next() {
        if is_strict_word_char(first_ch) {
            if let Some(prev_ch) = text[..start_b].chars().next_back() {
                if is_strict_word_char(prev_ch) {
                    return false;
                }
            }
        }
    }
    if let Some(last_ch) = matched.chars().next_back() {
        if is_strict_word_char(last_ch) {
            if let Some(next_ch) = text[end_b..].chars().next() {
                if is_strict_word_char(next_ch) {
                    return false;
                }
            }
        }
    }
    true
}

#[tauri::command]
pub async fn search_workspace(
    state: State<'_, SearchState>,
    root: String,
    query: String,
    case_sensitive: bool,
    use_regex: Option<bool>,
    whole_word: Option<bool>,
    include_glob: Option<String>,
    context_lines: Option<usize>,
    max_matches: Option<usize>,
) -> Result<SearchResponse, String> {
    search_workspace_with_state(
        &state,
        root,
        query,
        case_sensitive,
        use_regex,
        whole_word,
        include_glob,
        context_lines,
        max_matches,
    )
    .await
}

pub async fn search_workspace_with_state(
    state: &SearchState,
    root: String,
    query: String,
    case_sensitive: bool,
    use_regex: Option<bool>,
    whole_word: Option<bool>,
    include_glob: Option<String>,
    context_lines: Option<usize>,
    max_matches: Option<usize>,
) -> Result<SearchResponse, String> {
    let started = Instant::now();
    if query.trim().is_empty() || root.trim().is_empty() {
        return Ok(SearchResponse {
            query,
            total_matches: 0,
            total_files: 0,
            elapsed_ms: 0,
            truncated: false,
            cancelled: false,
            groups: Vec::new(),
        });
    }

    // Cancel any in-flight search immediately so rapid typing stays 60fps
    let my_gen = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
    let old_pid = {
        let mut pid_guard = state.active_pid.lock().await;
        pid_guard.take()
    };
    if let Some(pid) = old_pid {
        crate::deps::kill_pid_async(pid, true).await;
    }

    let limit = max_matches.unwrap_or(200);
    let ctx = context_lines.unwrap_or(0).min(3);
    let per_file_limit = if ctx > 0 { 40 } else { 12 };
    let is_regex = use_regex.unwrap_or(false);
    let is_whole_word = whole_word.unwrap_or(false);
    let rg_max_count = if is_whole_word && !is_regex {
        per_file_limit * 6
    } else {
        per_file_limit
    };

    let root_path = Path::new(&root);
    let mut cmd = AsyncCommand::new(resolve_rg());
    crate::deps::configure_tokio_command(&mut cmd);
    cmd.env("PATH", crate::deps::build_enriched_path())
        .current_dir(root_path);
    cmd.arg("--no-config")
        .arg("--json")
        .arg("--mmap")
        .arg("--max-columns")
        .arg("280")
        .arg("--max-columns-preview")
        .arg("--max-count")
        .arg(rg_max_count.to_string())
        .arg("--max-filesize")
        .arg("1M")
        .arg("--glob")
        .arg("!.git/*")
        .arg("--glob")
        .arg("!node_modules/*")
        .arg("--glob")
        .arg("!target/*")
        .arg("--glob")
        .arg("!vendor/*")
        .arg("--glob")
        .arg("!log/*")
        .arg("--glob")
        .arg("!tmp/*")
        .arg("--glob")
        .arg("!public/assets/*")
        .arg("--glob")
        .arg("!coverage/*")
        .arg("--glob")
        .arg("!*.min.js")
        .arg("--glob")
        .arg("!*.map");

    if !is_regex {
        cmd.arg("--fixed-strings");
    }
    if !case_sensitive {
        cmd.arg("--ignore-case");
    }
    if is_whole_word {
        cmd.arg("--word-regexp");
    }
    if ctx > 0 {
        cmd.arg("-C").arg(ctx.to_string());
    }

    // Parse Where/include_glob tokens:
    // - Supports folder globs ("src/components/**"), plain folder paths ("src/components"),
    //   file globs ("*.rb"), and exclusions ("!spec/**").
    // - Running rg with current_dir(&root) + relative search paths makes --glob match accurately
    //   on macOS/Windows even when app CWD is "/".
    let mut direct_search_dirs: Vec<String> = Vec::new();
    let mut has_non_dir_positive_glob = false;
    let mut extra_globs: Vec<String> = Vec::new();

    if let Some(globs) = include_glob {
        for raw_glob in globs.split(',') {
            let trimmed = raw_glob.trim().replace('\\', "/");
            if trimmed.is_empty() {
                continue;
            }
            if trimmed.starts_with('!') {
                let neg_body = trimmed[1..].trim_start_matches("./");
                if !neg_body.is_empty() {
                    extra_globs.push(format!("!{}", neg_body));
                }
                continue;
            }
            let normalized = trimmed.trim_start_matches("./");
            if normalized.is_empty() {
                continue;
            }

            // Detect folder-only pattern like "src/components/**" or plain folder "src/components"
            let dir_candidate = normalized
                .strip_suffix("/**")
                .or_else(|| normalized.strip_suffix("/*"))
                .unwrap_or(normalized)
                .trim_end_matches('/');

            let is_plain_dir_pattern = !dir_candidate.is_empty()
                && !dir_candidate.contains('*')
                && !dir_candidate.contains('?')
                && !dir_candidate.contains('[')
                && !dir_candidate.contains('{')
                && !normalized.ends_with("/*")
                && root_path.join(dir_candidate).is_dir();

            if is_plain_dir_pattern {
                direct_search_dirs.push(dir_candidate.to_string());
                extra_globs.push(format!("{}/**", dir_candidate));
            } else {
                has_non_dir_positive_glob = true;
                extra_globs.push(normalized.to_string());
            }
        }
    }

    let use_direct_dirs = !direct_search_dirs.is_empty() && !has_non_dir_positive_glob;
    if use_direct_dirs {
        // Only pass negative globs; pass target folders directly to rg so it skips sibling folders
        for g in &extra_globs {
            if g.starts_with('!') {
                cmd.arg("--glob").arg(g);
            }
        }
        cmd.arg("--").arg(&query);
        for d in &direct_search_dirs {
            cmd.arg(d);
        }
    } else {
        for g in &extra_globs {
            cmd.arg("--glob").arg(g);
        }
        cmd.arg("--").arg(&query).arg(".");
    }

    cmd.stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to execute ripgrep: {}", e))?;

    let child_pid = child.id();
    if let Some(pid) = child_pid {
        crate::deps::register_managed_pid(pid);
        let stale = {
            let mut pid_guard = state.active_pid.lock().await;
            if state.generation.load(Ordering::SeqCst) != my_gen {
                true
            } else {
                *pid_guard = Some(pid);
                false
            }
        };
        if stale {
            crate::deps::kill_pid_async(pid, true).await;
            let _ = child.kill().await;
            return Ok(SearchResponse {
                query,
                total_matches: 0,
                total_files: 0,
                elapsed_ms: started.elapsed().as_millis() as u64,
                truncated: false,
                cancelled: true,
                groups: Vec::new(),
            });
        }
    }

    let stdout = child.stdout.take().ok_or("Failed to read ripgrep stdout")?;
    let mut reader = BufReader::new(stdout);
    let mut line_buf = Vec::with_capacity(4096);

    let mut groups: Vec<SearchFileGroup> = Vec::new();
    let mut group_index: HashMap<String, usize> = HashMap::new();
    let mut total_matches: usize = 0;
    let mut truncated = false;
    let mut cancelled = false;

    while let Ok(Some(line)) =
        crate::deps::read_bounded_line(&mut reader, &mut line_buf, MAX_RG_LINE_BYTES).await
    {
        if state.generation.load(Ordering::SeqCst) != my_gen {
            cancelled = true;
            let _ = child.kill().await;
            break;
        }

        let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        let kind = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if kind != "match" && kind != "context" {
            continue;
        }

        let data = &val["data"];
        let raw_path = data["path"]["text"].as_str().unwrap_or("");
        if raw_path.is_empty() {
            continue;
        }
        let cleaned_raw = raw_path
            .strip_prefix("./")
            .or_else(|| raw_path.strip_prefix(".\\"))
            .unwrap_or(raw_path);
        let (abs_path, rel_path_resolved) = if Path::new(cleaned_raw).is_absolute() {
            let rel = Path::new(cleaned_raw)
                .strip_prefix(root_path)
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|_| cleaned_raw.to_string());
            (cleaned_raw.to_string(), rel)
        } else {
            (
                root_path.join(cleaned_raw).to_string_lossy().to_string(),
                cleaned_raw.to_string(),
            )
        };
        let line_num = data["line_number"].as_u64().unwrap_or(1) as usize;
        let raw_text = data["lines"]["text"]
            .as_str()
            .unwrap_or("")
            .trim_end_matches(&['\r', '\n'][..])
            .to_string();

        let is_match = kind == "match";
        let ranges: Vec<(usize, usize)> = if is_match {
            data["submatches"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .take(40)
                        .filter_map(|s| {
                            let start_b = s["start"].as_u64()? as usize;
                            let end_b = s["end"].as_u64()? as usize;
                            if is_whole_word
                                && !is_regex
                                && !passes_strict_whole_word(&raw_text, start_b, end_b)
                            {
                                return None;
                            }
                            Some((
                                byte_offset_to_utf16(&raw_text, start_b),
                                byte_offset_to_utf16(&raw_text, end_b),
                            ))
                        })
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        // When strict whole-word filter rejects every submatch on this line, drop the line
        if is_match && is_whole_word && !is_regex && ranges.is_empty() {
            continue;
        }

        let idx = if let Some(&existing_idx) = group_index.get(&abs_path) {
            existing_idx
        } else {
            let new_idx = groups.len();
            groups.push(SearchFileGroup {
                path: abs_path.clone(),
                rel_path: rel_path_resolved,
                match_count: 0,
                lines: Vec::new(),
            });
            group_index.insert(abs_path, new_idx);
            new_idx
        };

        let group = &mut groups[idx];
        if is_match && group.match_count >= per_file_limit {
            continue;
        }
        // Avoid duplicate line entries if context overlaps adjacent matches
        if let Some(last) = group.lines.last_mut() {
            if last.line == line_num {
                if is_match {
                    last.is_match = true;
                    last.ranges = ranges;
                    group.match_count += 1;
                    total_matches += 1;
                    if total_matches >= limit {
                        truncated = true;
                        let _ = child.kill().await;
                        break;
                    }
                }
                continue;
            }
        }

        group.lines.push(SearchResultLine {
            line: line_num,
            text: raw_text,
            is_match,
            ranges,
        });

        if is_match {
            group.match_count += 1;
            total_matches += 1;
            if total_matches >= limit {
                truncated = true;
                let _ = child.kill().await;
                break;
            }
        }
    }

    let _ = child.wait().await;
    if let Some(pid) = child_pid {
        crate::deps::unregister_managed_pid(pid);
    }
    {
        let mut pid_guard = state.active_pid.lock().await;
        if state.generation.load(Ordering::SeqCst) == my_gen {
            *pid_guard = None;
        }
    }

    // Drop any file groups that ended up with 0 matches (e.g. only context lines after strict filtering)
    groups.retain(|g| g.match_count > 0);
    let total_files = groups.len();
    Ok(SearchResponse {
        query,
        total_matches,
        total_files,
        elapsed_ms: started.elapsed().as_millis() as u64,
        truncated,
        cancelled,
        groups,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolDefinition {
    pub path: String,
    pub rel_path: String,
    pub line: usize,
    pub text: String,
}

fn escape_regex_literal(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 2);
    for ch in s.chars() {
        if matches!(
            ch,
            '\\' | '.' | '+' | '*' | '?' | '(' | ')' | '|' | '[' | ']' | '{' | '}' | '^' | '$'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

#[tauri::command]
pub async fn find_symbol_definitions(
    root: String,
    symbol: String,
) -> Result<Vec<SymbolDefinition>, String> {
    let sym = symbol.trim();
    if sym.len() < 2 || root.trim().is_empty() {
        return Ok(Vec::new());
    }

    let esc = escape_regex_literal(sym);
    // Matches definitions across Ruby/Rails, JS/TS/Vue/React, Python, Rust
    // Avoids `==` / `===` / `=>` false positives by requiring `=([^=>]|$)`.
    let pattern = format!(
        r"(^\s*(def\s+(self\.)?{esc}([\s(\n]|$)|class\s+([\w:]*::)?{esc}\b|module\s+([\w:]*::)?{esc}\b|scope\s+:{esc}\b|(has_many|has_one|belongs_to|delegate)\s+.*:{esc}\b|{esc}\s*=([^=>]|$)|((export\s+(default\s+)?)?(declare\s+)?(async\s+)?(function\*?|class|interface|type|enum|const|let|var|namespace)\s+{esc}\b)|(export\s+)?(const|let|var)\s+(\[[^\]]*\b{esc}\b[^\]]*\]|\{{[^}}]*\b{esc}\b[^}}]*\}})\s*=|((public|private|protected|static|readonly|override|abstract|async|get|set)\s+)+(\*\s*)?{esc}\s*(<[^>{{}};]*>)?\s*\(|(\*\s*)?{esc}\s*(<[^>{{}};]*>)?\s*\(([^()]|\([^()]*\))*\)\s*(:\s*[^{{;]+)?\{{|(pub\s+)?(async\s+)?(fn|struct|enum|trait|type)\s+{esc}\b)|\b{esc}\s*:\s*(async\s+)?(function\*?\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)|\b(exports|module\.exports|this|[\w$]+\.prototype)\.{esc}\s*=([^=>]|$))",
        esc = esc
    );

    let mut cmd = AsyncCommand::new(resolve_rg());
    crate::deps::configure_tokio_command(&mut cmd);
    cmd.env("PATH", crate::deps::build_enriched_path())
        .arg("--json")
        .arg("--mmap")
        .arg("--max-count")
        .arg("10")
        .arg("--max-columns")
        .arg("240")
        .arg("--max-filesize")
        .arg("1M")
        .arg("--glob")
        .arg("!.git/*")
        .arg("--glob")
        .arg("!node_modules/*")
        .arg("--glob")
        .arg("!target/*")
        .arg("--glob")
        .arg("!vendor/*")
        .arg("--glob")
        .arg("!log/*")
        .arg("--glob")
        .arg("!tmp/*")
        .arg("--glob")
        .arg("!public/assets/*")
        .arg("--glob")
        .arg("!spec/*")
        .arg("--")
        .arg(&pattern)
        .arg(&root)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Definition search failed: {}", e))?;
    let child_pid = child.id();
    if let Some(pid) = child_pid {
        crate::deps::register_managed_pid(pid);
    }

    let stdout = child
        .stdout
        .take()
        .ok_or("Failed to read ripgrep stdout")?;
    let mut reader = BufReader::new(stdout);
    let mut line_buf = Vec::with_capacity(4096);
    let root_path = Path::new(&root);
    let mut defs = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);

    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            let _ = child.kill().await;
            break;
        }
        let line_res = tokio::time::timeout(
            remaining,
            crate::deps::read_bounded_line(&mut reader, &mut line_buf, MAX_RG_LINE_BYTES),
        )
        .await;
        let Ok(Ok(Some(line))) = line_res else {
            break;
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        if val.get("type").and_then(|v| v.as_str()) != Some("match") {
            continue;
        }
        let data = &val["data"];
        let abs_path = data["path"]["text"].as_str().unwrap_or("").to_string();
        let rel_path = Path::new(&abs_path)
            .strip_prefix(root_path)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| abs_path.clone());
        let line_num = data["line_number"].as_u64().unwrap_or(1) as usize;
        let text = data["lines"]["text"]
            .as_str()
            .unwrap_or("")
            .trim()
            .to_string();

        defs.push(SymbolDefinition {
            path: abs_path,
            rel_path,
            line: line_num,
            text,
        });
        if defs.len() >= 30 {
            let _ = child.kill().await;
            break;
        }
    }

    let _ = child.wait().await;
    if let Some(pid) = child_pid {
        crate::deps::unregister_managed_pid(pid);
    }

    // Prefer source implementations over `.d.ts` declarations and test/spec files
    defs.sort_by_key(|d| {
        let lower = d.rel_path.to_ascii_lowercase();
        let is_dts = lower.ends_with(".d.ts") || lower.ends_with(".d.mts") || lower.ends_with(".d.cts");
        let is_test = lower.contains(".test.")
            || lower.contains(".spec.")
            || lower.contains("__tests__");
        (is_dts, is_test)
    });

    Ok(defs)
}

#[tauri::command]
pub async fn get_git_status(root: String) -> Result<GitStatusSummary, String> {
    tokio::task::spawn_blocking(move || {
        if crate::git_ops::find_worktree_toplevel(&root).is_none() {
            return Ok(GitStatusSummary {
                branch: String::new(),
                changed_count: 0,
            });
        }
        let mut cmd = Command::new("git");
        crate::deps::configure_std_command(&mut cmd);
        let output = cmd
            .env("PATH", crate::deps::build_enriched_path())
            .args([
                "-c",
                "core.quotePath=false",
                "status",
                "--short",
                "--branch",
                "-uall",
                "--",
                ".",
            ])
            .current_dir(&root)
            .output()
            .map_err(|e| format!("git status failed: {}", e))?;

        if !output.status.success() {
            return Ok(GitStatusSummary {
                branch: String::new(),
                changed_count: 0,
            });
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut lines = stdout.lines();
        let header = lines.next().unwrap_or("");
        let branch = header
            .strip_prefix("## ")
            .unwrap_or("")
            .split("...")
            .next()
            .unwrap_or("")
            .to_string();
        let changed_count = lines.filter(|l| !l.trim().is_empty()).count();

        Ok(GitStatusSummary {
            branch,
            changed_count,
        })
    })
    .await
    .map_err(|e| format!("git status task failed: {}", e))?
}
