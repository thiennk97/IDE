use crate::fs_ops::{is_ignored_dir_name, is_ignored_file_name};
use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

const DEBOUNCE_WINDOW: Duration = Duration::from_millis(300);
const MAX_COALESCE_WINDOW: Duration = Duration::from_millis(1200);
const MAX_INCREMENTAL_PATHS: usize = 64;
const MAX_CONTENT_PATHS: usize = 64;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFsChangedPayload {
    pub upsert_files: Vec<String>,
    pub removed_paths: Vec<String>,
    pub rescan_roots: Vec<String>,
    pub content_paths: Vec<String>,
    pub content_overflow: bool,
    pub tree_changed: bool,
    pub git_changed: bool,
}

impl WorkspaceFsChangedPayload {
    fn is_empty(&self) -> bool {
        self.upsert_files.is_empty()
            && self.removed_paths.is_empty()
            && self.rescan_roots.is_empty()
            && self.content_paths.is_empty()
            && !self.content_overflow
            && !self.tree_changed
            && !self.git_changed
    }
}

pub struct WatchedRoot {
    pub original: PathBuf,
    pub canonical: PathBuf,
    pub external_git_dir: Option<PathBuf>,
}

impl WatchedRoot {
    fn remap_to_original(&self, path: &Path) -> String {
        if let Ok(rel) = path.strip_prefix(&self.canonical) {
            return self.original.join(rel).to_string_lossy().to_string();
        }
        path.to_string_lossy().to_string()
    }
}

#[derive(Default)]
pub struct PendingBatch {
    structural_by_root: HashMap<usize, Vec<PathBuf>>,
    structural_seen: HashSet<PathBuf>,
    content_by_root: HashMap<usize, Vec<PathBuf>>,
    content_seen: HashSet<PathBuf>,
    content_overflow: bool,
    rescan_roots: HashSet<usize>,
    tree_changed: bool,
    git_changed: bool,
}

impl PendingBatch {
    pub fn is_empty(&self) -> bool {
        self.structural_by_root.is_empty()
            && self.content_by_root.is_empty()
            && !self.content_overflow
            && self.rescan_roots.is_empty()
            && !self.tree_changed
            && !self.git_changed
    }

    pub fn push_structural(&mut self, root_idx: usize, path: PathBuf) {
        if self.rescan_roots.contains(&root_idx) {
            return;
        }
        let bucket = self.structural_by_root.entry(root_idx).or_default();
        if bucket.len() >= MAX_INCREMENTAL_PATHS {
            // Bulk structural storm (e.g., git checkout / rm -rf) -> switch ONLY this root to scoped rescan
            self.rescan_roots.insert(root_idx);
            self.tree_changed = true;
            bucket.clear();
            return;
        }
        if self.structural_seen.insert(path.clone()) {
            bucket.push(path);
        }
    }

    pub fn push_content(&mut self, root_idx: usize, path: PathBuf) {
        if self.content_seen.len() >= MAX_CONTENT_PATHS {
            self.content_overflow = true;
            return;
        }
        if self.content_seen.insert(path.clone()) {
            self.content_by_root.entry(root_idx).or_default().push(path);
        }
    }

    pub fn merge(&mut self, other: PendingBatch) {
        self.tree_changed |= other.tree_changed;
        self.git_changed |= other.git_changed;
        self.content_overflow |= other.content_overflow;
        for root_idx in other.rescan_roots {
            self.rescan_roots.insert(root_idx);
            self.structural_by_root.remove(&root_idx);
        }
        for (root_idx, paths) in other.structural_by_root {
            for p in paths {
                self.push_structural(root_idx, p);
            }
        }
        for (root_idx, paths) in other.content_by_root {
            for p in paths {
                self.push_content(root_idx, p);
            }
        }
    }

    pub fn finalize(mut self, roots: &[WatchedRoot]) -> WorkspaceFsChangedPayload {
        let mut upsert_files = Vec::new();
        let mut upsert_seen = HashSet::new();
        let mut removed_paths = Vec::new();
        let mut removed_seen = HashSet::new();
        let mut content_paths = Vec::new();
        let mut content_seen = HashSet::new();
        let mut tree_changed = self.tree_changed;

        // Inspect structural candidates on disk AFTER debounce settles:
        // - Existing file -> upsert_files (frontend deduplicates in O(1), making atomic saves zero-rescan!)
        // - Missing path -> removed_paths (deleted file or deleted directory)
        // - Non-empty dir -> scoped rescan for ONLY that project root
        for (root_idx, paths) in self.structural_by_root {
            if self.rescan_roots.contains(&root_idx) {
                continue;
            }
            let Some(root) = roots.get(root_idx) else {
                continue;
            };
            for abs_path in paths {
                match std::fs::symlink_metadata(&abs_path) {
                    Ok(meta) => {
                        if meta.is_file() {
                            let mapped = root.remap_to_original(&abs_path);
                            if upsert_seen.insert(mapped.clone()) {
                                upsert_files.push(mapped);
                            }
                        } else if meta.is_dir() {
                            tree_changed = true;
                            let has_children = std::fs::read_dir(&abs_path)
                                .map(|mut it| it.next().is_some())
                                .unwrap_or(false);
                            if has_children {
                                self.rescan_roots.insert(root_idx);
                                break;
                            }
                        }
                    }
                    Err(_) => {
                        // Path no longer exists on disk (file or folder deleted / renamed away)
                        let mapped = root.remap_to_original(&abs_path);
                        if removed_seen.insert(mapped.clone()) {
                            removed_paths.push(mapped);
                        }
                        tree_changed = true;
                    }
                }
            }
        }

        for (root_idx, paths) in self.content_by_root {
            let Some(root) = roots.get(root_idx) else {
                continue;
            };
            for abs_path in paths {
                if let Ok(meta) = std::fs::symlink_metadata(&abs_path) {
                    if !meta.is_file() {
                        continue;
                    }
                    let mapped = root.remap_to_original(&abs_path);
                    if content_seen.insert(mapped.clone()) {
                        content_paths.push(mapped);
                    }
                }
            }
        }

        let mut rescan_roots: Vec<String> = self
            .rescan_roots
            .into_iter()
            .filter_map(|idx| roots.get(idx))
            .map(|r| r.original.to_string_lossy().to_string())
            .collect();
        rescan_roots.sort();
        if !rescan_roots.is_empty() {
            tree_changed = true;
        }

        WorkspaceFsChangedPayload {
            upsert_files,
            removed_paths,
            rescan_roots,
            content_paths,
            content_overflow: self.content_overflow,
            tree_changed,
            git_changed: self.git_changed,
        }
    }
}

enum WatcherMsg {
    Batch(PendingBatch),
    Stop,
}

struct ActiveWatcher {
    root_keys: Vec<(PathBuf, PathBuf)>,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathDisposition {
    Workspace,
    GitignoreFile,
    GitHeadChange,
    GitState,
    Ignore,
}

fn find_owning_root<'a>(path: &'a Path, roots: &[WatchedRoot]) -> Option<(usize, &'a Path)> {
    let mut best: Option<(usize, &Path, usize)> = None;
    for (idx, root) in roots.iter().enumerate() {
        if let Ok(rel) = path.strip_prefix(&root.canonical) {
            let depth = root.canonical.components().count();
            if best.map(|(_, _, d)| depth > d).unwrap_or(true) {
                best = Some((idx, rel, depth));
            }
        }
    }
    best.map(|(idx, rel, _)| (idx, rel))
}

pub fn classify_git_dir_rel(after: &[&str]) -> PathDisposition {
    if after.is_empty() {
        return PathDisposition::Ignore;
    }
    let first = after[0];
    if matches!(
        first,
        "HEAD" | "MERGE_HEAD" | "REBASE_HEAD" | "CHERRY_PICK_HEAD"
    ) {
        return PathDisposition::GitHeadChange;
    }
    if matches!(first, "index" | "FETCH_HEAD" | "packed-refs") {
        return PathDisposition::GitState;
    }
    if first == "refs" && !after.last().map(|s| s.ends_with(".lock")).unwrap_or(false) {
        return PathDisposition::GitState;
    }
    PathDisposition::Ignore
}

pub fn classify_rel_path(rel: &Path) -> PathDisposition {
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
        return classify_git_dir_rel(&comps[git_idx + 1..]);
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
        if *last == ".gitignore" {
            return PathDisposition::GitignoreFile;
        }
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

pub fn classify_event(event: &Event, roots: &[WatchedRoot]) -> Option<PendingBatch> {
    enum KindClass {
        Structural,
        Content,
        Rescan,
    }

    let kind_class = match &event.kind {
        EventKind::Access(_) | EventKind::Other => return None,
        EventKind::Modify(ModifyKind::Metadata(_)) => return None,
        EventKind::Any => KindClass::Rescan,
        EventKind::Create(_)
        | EventKind::Remove(_)
        | EventKind::Modify(ModifyKind::Name(_)) => KindClass::Structural,
        EventKind::Modify(ModifyKind::Data(_))
        | EventKind::Modify(ModifyKind::Any)
        | EventKind::Modify(ModifyKind::Other) => KindClass::Content,
    };

    let mut batch = PendingBatch::default();

    for path in &event.paths {
        let Some((root_idx, rel)) = find_owning_root(path, roots) else {
            // Check external `.git` directories (monorepo subfolders / linked git worktrees)
            for (idx, root) in roots.iter().enumerate() {
                let Some(ref ext_git) = root.external_git_dir else {
                    continue;
                };
                if let Ok(git_rel) = path.strip_prefix(ext_git) {
                    let comps: Vec<&str> = git_rel
                        .components()
                        .filter_map(|c| match c {
                            Component::Normal(os) => os.to_str(),
                            _ => None,
                        })
                        .collect();
                    match classify_git_dir_rel(&comps) {
                        PathDisposition::GitHeadChange => {
                            batch.git_changed = true;
                            batch.rescan_roots.insert(idx);
                            batch.tree_changed = true;
                        }
                        PathDisposition::GitState => {
                            batch.git_changed = true;
                        }
                        _ => {}
                    }
                }
            }
            continue;
        };
        match classify_rel_path(rel) {
            PathDisposition::Ignore => {}
            PathDisposition::GitHeadChange => {
                // Branch switch / checkout / merge / rebase -> rescan ONLY this repo so Cmd+P stays 100% synced
                batch.git_changed = true;
                batch.rescan_roots.insert(root_idx);
                batch.tree_changed = true;
            }
            PathDisposition::GitState => {
                batch.git_changed = true;
            }
            PathDisposition::GitignoreFile => {
                batch.git_changed = true;
                match kind_class {
                    KindClass::Rescan => {
                        batch.rescan_roots.insert(root_idx);
                        batch.tree_changed = true;
                    }
                    KindClass::Structural => {
                        batch.push_structural(root_idx, path.clone());
                    }
                    KindClass::Content => {
                        batch.push_content(root_idx, path.clone());
                    }
                }
            }
            PathDisposition::Workspace => match kind_class {
                KindClass::Rescan => {
                    batch.rescan_roots.insert(root_idx);
                    batch.tree_changed = true;
                }
                KindClass::Structural => {
                    batch.push_structural(root_idx, path.clone());
                }
                KindClass::Content => {
                    batch.push_content(root_idx, path.clone());
                }
            },
        }
    }

    if batch.is_empty() {
        None
    } else {
        Some(batch)
    }
}

pub fn build_watched_roots(roots: Vec<String>) -> Vec<WatchedRoot> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in roots {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let original = PathBuf::from(trimmed);
        if !original.is_dir() {
            continue;
        }
        let canonical = std::fs::canonicalize(&original).unwrap_or_else(|_| original.clone());
        if !seen.insert(canonical.clone()) {
            continue;
        }
        let external_git_dir = if canonical.join(".git").is_dir() {
            None
        } else {
            crate::git_ops::resolve_git_dir_uncached(&canonical)
                .map(|g| std::fs::canonicalize(&g).unwrap_or(g))
        };
        out.push(WatchedRoot {
            original,
            canonical,
            external_git_dir,
        });
    }
    out.sort_by(|a, b| a.canonical.cmp(&b.canonical));
    out
}

#[tauri::command]
pub async fn watch_workspace_dirs(
    app: AppHandle,
    state: State<'_, WorkspaceWatcherState>,
    roots: Vec<String>,
) -> Result<usize, String> {
    let watched_roots = build_watched_roots(roots);
    let root_keys: Vec<(PathBuf, PathBuf)> = watched_roots
        .iter()
        .map(|r| (r.original.clone(), r.canonical.clone()))
        .collect();

    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "Workspace watcher state lock poisoned".to_string())?;

    if let Some(existing) = guard.as_ref() {
        if existing.root_keys == root_keys {
            return Ok(existing.root_keys.len());
        }
    }

    // Stop previous watcher before creating the new one
    guard.take();

    if watched_roots.is_empty() {
        return Ok(0);
    }

    let shared_roots = Arc::new(watched_roots);
    let (tx, rx) = mpsc::channel::<WatcherMsg>();
    let cb_tx = tx.clone();
    let cb_roots = Arc::clone(&shared_roots);

    let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
        if let Ok(event) = res {
            if let Some(batch) = classify_event(&event, &cb_roots) {
                let _ = cb_tx.send(WatcherMsg::Batch(batch));
            }
        }
    })
    .map_err(|e| format!("Failed to initialize file watcher: {}", e))?;

    let mut watched_count = 0usize;
    let mut watched_ext_git = HashSet::new();
    for root in shared_roots.iter() {
        match watcher.watch(&root.canonical, RecursiveMode::Recursive) {
            Ok(()) => {
                watched_count += 1;
            }
            Err(err) => {
                eprintln!(
                    "[watcher] Failed to watch {}: {}",
                    root.canonical.display(),
                    err
                );
            }
        }
        if let Some(ref ext_git) = root.external_git_dir {
            if watched_ext_git.insert(ext_git.clone()) {
                let _ = watcher.watch(ext_git, RecursiveMode::NonRecursive);
                let refs_dir = ext_git.join("refs");
                if refs_dir.is_dir() {
                    let _ = watcher.watch(&refs_dir, RecursiveMode::Recursive);
                }
            }
        }
    }

    if watched_count == 0 {
        return Err("Could not watch any workspace directory".to_string());
    }

    let app_handle = app.clone();
    let thread_roots = Arc::clone(&shared_roots);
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

                let mut payload = pending.finalize(&thread_roots);
                if !payload.is_empty() {
                    let index_mutated = app_handle
                        .state::<crate::quick_open::QuickOpenIndexState>()
                        .apply_fs_changes(
                            &payload.upsert_files,
                            &payload.removed_paths,
                            &payload.content_paths,
                        );
                    if index_mutated {
                        payload.tree_changed = true;
                    }
                    let _ = app_handle.emit("workspace-fs-changed", payload);
                }
            }
        })
        .map_err(|e| format!("Failed to spawn watcher debounce thread: {}", e))?;

    *guard = Some(ActiveWatcher {
        root_keys,
        _watcher: watcher,
        stop_tx: tx,
    });

    Ok(watched_count)
}
