use crate::fs_ops::{is_ignored_dir_name, is_ignored_file_name};
use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

const DEBOUNCE_WINDOW: Duration = Duration::from_millis(300);
const MAX_COALESCE_WINDOW: Duration = Duration::from_millis(1200);
const MAX_EMITTED_PATHS: usize = 32;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFsChangedPayload {
    pub structural: bool,
    pub content: bool,
    pub git_changed: bool,
    pub paths: Vec<String>,
}

#[derive(Default)]
struct PendingBatch {
    structural: bool,
    content: bool,
    git_changed: bool,
    paths: Vec<String>,
    seen_paths: HashSet<String>,
}

impl PendingBatch {
    fn is_empty(&self) -> bool {
        !self.structural && !self.content && !self.git_changed
    }

    fn merge(&mut self, other: PendingBatch) {
        self.structural |= other.structural;
        self.content |= other.content;
        self.git_changed |= other.git_changed;
        for p in other.paths {
            if self.paths.len() >= MAX_EMITTED_PATHS {
                break;
            }
            if self.seen_paths.insert(p.clone()) {
                self.paths.push(p);
            }
        }
    }

    fn into_payload(self) -> WorkspaceFsChangedPayload {
        WorkspaceFsChangedPayload {
            structural: self.structural,
            content: self.content,
            git_changed: self.git_changed,
            paths: self.paths,
        }
    }
}

enum WatcherMsg {
    Batch(PendingBatch),
    Stop,
}

struct ActiveWatcher {
    roots: Vec<PathBuf>,
    _watcher: RecommendedWatcher,
    stop_tx: Sender<WatcherMsg>,
}

impl Drop for ActiveWatcher {
    fn drop(&mut self) {
        let _ = self.stop_tx.send(WatcherMsg::Stop);
    }
}

#[derive(Default)]
pub struct WorkspaceWatcherState {
    inner: Mutex<Option<ActiveWatcher>>,
}

impl WorkspaceWatcherState {
    pub fn stop_sync(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.take();
        }
    }
}

enum PathDisposition {
    Workspace,
    GitState,
    Ignore,
}

fn classify_path(path: &Path, roots: &[PathBuf]) -> PathDisposition {
    let rel = roots
        .iter()
        .find_map(|r| path.strip_prefix(r).ok())
        .unwrap_or(path);

    let mut comps: Vec<&str> = Vec::new();
    for c in rel.components() {
        if let Component::Normal(os) = c {
            if let Some(s) = os.to_str() {
                comps.push(s);
            }
        }
    }

    if comps.is_empty() {
        return PathDisposition::Ignore;
    }

    // Check .git directory: only care about branch/index/refs updates, ignore objects/logs/locks
    if let Some(git_idx) = comps.iter().position(|&c| c == ".git") {
        let after = &comps[git_idx + 1..];
        if after.is_empty() {
            return PathDisposition::Ignore;
        }
        let first = after[0];
        if matches!(
            first,
            "HEAD" | "index" | "MERGE_HEAD" | "REBASE_HEAD" | "CHERRY_PICK_HEAD" | "FETCH_HEAD"
        ) {
            return PathDisposition::GitState;
        }
        if first == "refs" && !after.last().map(|s| s.ends_with(".lock")).unwrap_or(false) {
            return PathDisposition::GitState;
        }
        return PathDisposition::Ignore;
    }

    // Check ignored directories along the relative path
    for (idx, comp) in comps.iter().enumerate() {
        if is_ignored_dir_name(comp) {
            return PathDisposition::Ignore;
        }
        if idx > 0 && comps[idx - 1] == "public" && matches!(*comp, "assets" | "packs") {
            return PathDisposition::Ignore;
        }
    }

    if let Some(last) = comps.last() {
        if is_ignored_file_name(last)
            || last.ends_with(".swp")
            || last.ends_with(".swo")
            || last.ends_with(".tmp")
            || last.ends_with('~')
        {
            return PathDisposition::Ignore;
        }
    }

    PathDisposition::Workspace
}

fn classify_event(event: &Event, roots: &[PathBuf]) -> Option<PendingBatch> {
    let (is_structural, is_content) = match &event.kind {
        EventKind::Access(_) | EventKind::Other => return None,
        EventKind::Modify(ModifyKind::Metadata(_)) => return None,
        EventKind::Create(_)
        | EventKind::Remove(_)
        | EventKind::Modify(ModifyKind::Name(_))
        | EventKind::Any => (true, false),
        EventKind::Modify(ModifyKind::Data(_))
        | EventKind::Modify(ModifyKind::Any)
        | EventKind::Modify(ModifyKind::Other) => (false, true),
    };

    let mut batch = PendingBatch::default();

    for path in &event.paths {
        match classify_path(path, roots) {
            PathDisposition::Ignore => {}
            PathDisposition::GitState => {
                batch.git_changed = true;
            }
            PathDisposition::Workspace => {
                if is_structural {
                    batch.structural = true;
                }
                if is_content {
                    batch.content = true;
                }
                if batch.paths.len() < MAX_EMITTED_PATHS {
                    let s = path.to_string_lossy().to_string();
                    if batch.seen_paths.insert(s.clone()) {
                        batch.paths.push(s);
                    }
                }
            }
        }
    }

    if batch.is_empty() {
        None
    } else {
        Some(batch)
    }
}

fn normalize_roots(roots: Vec<String>) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in roots {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let p = PathBuf::from(trimmed);
        if !p.is_dir() {
            continue;
        }
        let canonical = std::fs::canonicalize(&p).unwrap_or(p);
        if seen.insert(canonical.clone()) {
            out.push(canonical);
        }
    }
    out.sort();
    out
}

#[tauri::command]
pub async fn watch_workspace_dirs(
    app: AppHandle,
    state: State<'_, WorkspaceWatcherState>,
    roots: Vec<String>,
) -> Result<usize, String> {
    let normalized = normalize_roots(roots);

    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "Workspace watcher state lock poisoned".to_string())?;

    if let Some(existing) = guard.as_ref() {
        if existing.roots == normalized {
            return Ok(existing.roots.len());
        }
    }

    // Stop previous watcher before creating the new one
    guard.take();

    if normalized.is_empty() {
        return Ok(0);
    }

    let (tx, rx) = mpsc::channel::<WatcherMsg>();
    let cb_tx = tx.clone();
    let cb_roots = normalized.clone();

    let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
        if let Ok(event) = res {
            if let Some(batch) = classify_event(&event, &cb_roots) {
                let _ = cb_tx.send(WatcherMsg::Batch(batch));
            }
        }
    })
    .map_err(|e| format!("Failed to initialize file watcher: {}", e))?;

    let mut watched_count = 0usize;
    for root in &normalized {
        match watcher.watch(root, RecursiveMode::Recursive) {
            Ok(()) => {
                watched_count += 1;
            }
            Err(err) => {
                eprintln!(
                    "[watcher] Failed to watch {}: {}",
                    root.display(),
                    err
                );
            }
        }
    }

    if watched_count == 0 {
        return Err("Could not watch any workspace directory".to_string());
    }

    let app_handle = app.clone();
    std::thread::Builder::new()
        .name("matchbox-fs-watcher".to_string())
        .spawn(move || {
            loop {
                let first = match rx.recv() {
                    Ok(WatcherMsg::Batch(b)) => b,
                    Ok(WatcherMsg::Stop) | Err(_) => break,
                };

                let mut pending = first;
                let batch_start = Instant::now();

                loop {
                    let elapsed = batch_start.elapsed();
                    if elapsed >= MAX_COALESCE_WINDOW {
                        break;
                    }
                    let wait = DEBOUNCE_WINDOW.min(MAX_COALESCE_WINDOW - elapsed);
                    match rx.recv_timeout(wait) {
                        Ok(WatcherMsg::Batch(more)) => pending.merge(more),
                        Ok(WatcherMsg::Stop) | Err(RecvTimeoutError::Disconnected) => return,
                        Err(RecvTimeoutError::Timeout) => break,
                    }
                }

                if !pending.is_empty() {
                    let _ = app_handle.emit("workspace-fs-changed", pending.into_payload());
                }
            }
        })
        .map_err(|e| format!("Failed to spawn watcher debounce thread: {}", e))?;

    *guard = Some(ActiveWatcher {
        roots: normalized,
        _watcher: watcher,
        stop_tx: tx,
    });

    Ok(watched_count)
}
