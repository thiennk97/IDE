use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;
use tauri::State;

const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;
const MAX_GUTTER_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_GUTTER_HUNKS: usize = 10_000;
const MAX_GUTTER_CACHE_ENTRIES: usize = 64;
const MAX_MYERS_EDITS: usize = 2048;

#[derive(Clone, Copy, PartialEq, Eq)]
struct GitRepoStamp {
    index_mtime_ms: u64,
    index_len: u64,
    head_mtime_ms: u64,
    head_len: u64,
    head_ref_mtime_ms: u64,
    head_ref_len: u64,
    head_oid_hash: u64,
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

struct CachedGitBase {
    stamp: GitRepoStamp,
    base_norm: Option<String>,
    last_used_seq: u64,
}

#[derive(Default)]
pub struct GitGutterCacheState {
    entries: Arc<Mutex<HashMap<(String, String), CachedGitBase>>>,
    git_dirs: Arc<Mutex<HashMap<String, PathBuf>>>,
    seq: AtomicU64,
}

fn path_stamp(p: &Path) -> (u64, u64) {
    match fs::metadata(p) {
        Ok(meta) => {
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            (mtime_ms, meta.len())
        }
        Err(_) => (0, 0),
    }
}

pub(crate) fn find_worktree_toplevel(root: &str) -> Option<PathBuf> {
    let p = Path::new(root);
    for dir in p.ancestors() {
        let dot_git = dir.join(".git");
        if dot_git.is_dir() || dot_git.is_file() {
            return Some(dir.to_path_buf());
        }
    }
    None
}

pub(crate) fn resolve_git_dir_uncached(start: &Path) -> Option<PathBuf> {
    for dir in start.ancestors() {
        let dot_git = dir.join(".git");
        if dot_git.is_dir() {
            return Some(dot_git);
        }
        if dot_git.is_file() {
            if let Some(resolved) = fs::read_to_string(&dot_git).ok().and_then(|content| {
                let line = content.lines().next()?.trim();
                let raw = line.strip_prefix("gitdir:")?.trim();
                let p = PathBuf::from(raw);
                if p.is_absolute() {
                    Some(p)
                } else {
                    Some(dir.join(p))
                }
            }) {
                return Some(resolved);
            }
        }
    }
    None
}

fn resolve_git_dir(root: &str, git_dirs: &Arc<Mutex<HashMap<String, PathBuf>>>) -> Option<PathBuf> {
    if let Ok(guard) = git_dirs.lock() {
        if let Some(cached) = guard.get(root) {
            if cached.exists() {
                return Some(cached.clone());
            }
        }
    }
    // Walk up ancestor directories so monorepo / subdirectory workspaces also resolve `.git`
    let resolved = resolve_git_dir_uncached(Path::new(root));
    // Only cache resolved git dirs (never cache `None` permanently so `git init` works immediately)
    if let Some(ref git_dir) = resolved {
        if let Ok(mut guard) = git_dirs.lock() {
            if guard.len() >= 64 {
                guard.clear();
            }
            guard.insert(root.to_string(), git_dir.clone());
        }
    }
    resolved
}

fn resolve_common_git_dir(git_dir: &Path) -> PathBuf {
    let commondir_path = git_dir.join("commondir");
    if let Ok(content) = fs::read_to_string(&commondir_path) {
        if let Some(line) = content.lines().next() {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                let p = PathBuf::from(trimmed);
                let resolved = if p.is_absolute() {
                    p
                } else {
                    git_dir.join(p)
                };
                if resolved.exists() {
                    return resolved;
                }
            }
        }
    }
    git_dir.to_path_buf()
}

fn git_repo_stamp(
    root: &str,
    git_dirs: &Arc<Mutex<HashMap<String, PathBuf>>>,
) -> Option<GitRepoStamp> {
    let git_dir = resolve_git_dir(root, git_dirs)?;
    let (index_mtime_ms, index_len) = path_stamp(&git_dir.join("index"));
    let head_path = git_dir.join("HEAD");
    let (head_mtime_ms, head_len) = path_stamp(&head_path);
    if index_mtime_ms == 0 && head_mtime_ms == 0 {
        return None;
    }
    let common_dir = resolve_common_git_dir(&git_dir);
    // Also stamp & hash the symbolic HEAD target ref (or packed-refs) so commits/resets invalidate cached HEAD baselines,
    // checking both git_dir and commondir so linked Git worktrees work accurately and same-length 41-byte OID updates never collide.
    let head_content = fs::read_to_string(&head_path).ok();
    let mut oid_hash_input = head_content
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let (head_ref_mtime_ms, head_ref_len) = head_content
        .as_deref()
        .and_then(|content| {
            let line = content.lines().next()?.trim();
            let rel_ref = line.strip_prefix("ref:")?.trim();
            let local_ref = git_dir.join(rel_ref);
            let loose_stamp = path_stamp(&local_ref);
            if loose_stamp.0 != 0 || loose_stamp.1 != 0 {
                if let Ok(oid) = fs::read_to_string(&local_ref) {
                    oid_hash_input.push('|');
                    oid_hash_input.push_str(oid.trim());
                }
                return Some(loose_stamp);
            }
            if common_dir != git_dir {
                let common_ref = common_dir.join(rel_ref);
                let common_loose = path_stamp(&common_ref);
                if common_loose.0 != 0 || common_loose.1 != 0 {
                    if let Ok(oid) = fs::read_to_string(&common_ref) {
                        oid_hash_input.push('|');
                        oid_hash_input.push_str(oid.trim());
                    }
                    return Some(common_loose);
                }
            }
            let packed_common = path_stamp(&common_dir.join("packed-refs"));
            if packed_common.0 != 0 || packed_common.1 != 0 {
                return Some(packed_common);
            }
            Some(path_stamp(&git_dir.join("packed-refs")))
        })
        .unwrap_or((0, 0));

    let head_oid_hash = fnv1a_64(oid_hash_input.as_bytes());

    Some(GitRepoStamp {
        index_mtime_ms,
        index_len,
        head_mtime_ms,
        head_len,
        head_ref_mtime_ms,
        head_ref_len,
        head_oid_hash,
    })
}

fn split_lines_for_diff(s: &str) -> Vec<&str> {
    if s.is_empty() {
        return Vec::new();
    }
    let trimmed = s.strip_suffix('\n').unwrap_or(s);
    trimmed.split('\n').collect()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DiffOp {
    Equal,
    Delete,
    Insert,
}

/// Fast O(ND) Myers line diff on interned line IDs with compact per-step trace slices.
/// Returns `None` if edit distance exceeds `MAX_MYERS_EDITS` so callers can degrade gracefully.
fn myers_diff_ids(a: &[u32], b: &[u32]) -> Option<Vec<DiffOp>> {
    let n = a.len();
    let m = b.len();
    if n == 0 {
        return Some(vec![DiffOp::Insert; m]);
    }
    if m == 0 {
        return Some(vec![DiffOp::Delete; n]);
    }
    if n > i32::MAX as usize || m > i32::MAX as usize {
        return None;
    }
    let max_d = (n + m).min(MAX_MYERS_EDITS);
    let offset = max_d as isize;
    let width = 2 * max_d + 1;
    let mut v = vec![0i32; width];
    // For each step d >= 1, store only the active diagonal slice [-(d-1)..=(d-1)] from step d-1
    let mut trace: Vec<Vec<i32>> = Vec::with_capacity(max_d.min(128));

    let mut found_d: Option<usize> = None;
    'outer: for d in 0..=max_d {
        if d > 0 {
            let prev_d = d - 1;
            let lo = (offset - prev_d as isize) as usize;
            let hi = (offset + prev_d as isize) as usize;
            trace.push(v[lo..=hi].to_vec());
        }
        let d_i = d as isize;
        let mut k = -d_i;
        while k <= d_i {
            let idx = (k + offset) as usize;
            let mut x = if k == -d_i || (k != d_i && v[idx - 1] < v[idx + 1]) {
                v[idx + 1]
            } else {
                v[idx - 1] + 1
            };
            let mut y = x as isize - k;
            while (x as usize) < n && (y as usize) < m && a[x as usize] == b[y as usize] {
                x += 1;
                y += 1;
            }
            v[idx] = x;
            if x as usize >= n && y as usize >= m {
                found_d = Some(d);
                break 'outer;
            }
            k += 2;
        }
    }

    let final_d = found_d?;
    let mut ops_rev: Vec<DiffOp> = Vec::with_capacity(n + m);
    let mut x = n as isize;
    let mut y = m as isize;

    for d in (1..=final_d).rev() {
        let v_prev = &trace[d - 1];
        let d_i = d as isize;
        let prev_offset = (d - 1) as isize;
        let k = x - y;
        let prev_k = if k == -d_i
            || (k != d_i
                && v_prev[(k - 1 + prev_offset) as usize] < v_prev[(k + 1 + prev_offset) as usize])
        {
            k + 1
        } else {
            k - 1
        };
        let prev_x = v_prev[(prev_k + prev_offset) as usize] as isize;
        let prev_y = prev_x - prev_k;

        while x > prev_x && y > prev_y {
            ops_rev.push(DiffOp::Equal);
            x -= 1;
            y -= 1;
        }
        if x == prev_x {
            ops_rev.push(DiffOp::Insert);
        } else {
            ops_rev.push(DiffOp::Delete);
        }
        x = prev_x;
        y = prev_y;
    }

    while x > 0 && y > 0 {
        ops_rev.push(DiffOp::Equal);
        x -= 1;
        y -= 1;
    }
    while x > 0 {
        ops_rev.push(DiffOp::Delete);
        x -= 1;
    }
    while y > 0 {
        ops_rev.push(DiffOp::Insert);
        y -= 1;
    }
    ops_rev.reverse();
    Some(ops_rev)
}

fn push_hunk_entries(
    hunks: &mut Vec<GitLineHunk>,
    old_start: usize,
    old_lines: Vec<String>,
    new_start: usize,
    new_lines: Vec<String>,
    base_has_nl: bool,
) {
    if hunks.len() >= MAX_GUTTER_HUNKS {
        return;
    }
    let old_count = old_lines.len();
    let new_count = new_lines.len();
    let mut old_preview = old_lines;
    old_preview.truncate(MAX_HUNK_PREVIEW_LINES);
    let mut new_preview = new_lines;
    new_preview.truncate(MAX_HUNK_PREVIEW_LINES);

    if new_count == 0 {
        let anchor = new_start.max(1);
        hunks.push(GitLineHunk {
            line: anchor,
            kind: "deleted".to_string(),
            hunk_start: anchor,
            hunk_end: anchor,
            old_start,
            old_count,
            new_start,
            new_count: 0,
            old_lines: Some(old_preview),
            new_lines: Some(new_preview),
            base_has_trailing_newline: Some(base_has_nl),
        });
    } else if old_count == 0 {
        let cap = new_count.min(MAX_GUTTER_HUNKS.saturating_sub(hunks.len()));
        let hunk_end = new_start.saturating_add(new_count.saturating_sub(1));
        let mut old_opt = Some(old_preview);
        let mut new_opt = Some(new_preview);
        let mut nl_opt = Some(base_has_nl);
        for offset in 0..cap {
            hunks.push(GitLineHunk {
                line: new_start.saturating_add(offset),
                kind: "added".to_string(),
                hunk_start: new_start,
                hunk_end,
                old_start,
                old_count: 0,
                new_start,
                new_count,
                old_lines: old_opt.take(),
                new_lines: new_opt.take(),
                base_has_trailing_newline: nl_opt.take(),
            });
        }
    } else {
        let cap = new_count.min(MAX_GUTTER_HUNKS.saturating_sub(hunks.len()));
        let hunk_end = new_start.saturating_add(new_count.saturating_sub(1));
        let mut old_opt = Some(old_preview);
        let mut new_opt = Some(new_preview);
        let mut nl_opt = Some(base_has_nl);
        for offset in 0..cap {
            let kind = if offset < old_count {
                "modified"
            } else {
                "added"
            };
            hunks.push(GitLineHunk {
                line: new_start.saturating_add(offset),
                kind: kind.to_string(),
                hunk_start: new_start,
                hunk_end,
                old_start,
                old_count,
                new_start,
                new_count,
                old_lines: old_opt.take(),
                new_lines: new_opt.take(),
                base_has_trailing_newline: nl_opt.take(),
            });
        }
    }
}

/// Computes git gutter hunks purely in-memory with zero disk I/O and zero subprocesses.
pub fn diff_text_to_hunks_in_memory(base_norm: &str, live_norm: &str) -> Vec<GitLineHunk> {
    if base_norm == live_norm {
        return Vec::new();
    }
    let base_has_nl = base_norm.ends_with('\n');
    let old_lines = split_lines_for_diff(base_norm);
    let new_lines = split_lines_for_diff(live_norm);

    // Trim identical prefix & suffix in O(N) before running Myers on the changed core
    let mut prefix = 0usize;
    let min_len = old_lines.len().min(new_lines.len());
    while prefix < min_len && old_lines[prefix] == new_lines[prefix] {
        prefix += 1;
    }

    let mut suffix = 0usize;
    let rem_old = old_lines.len() - prefix;
    let rem_new = new_lines.len() - prefix;
    let max_suffix = rem_old.min(rem_new);
    while suffix < max_suffix
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }

    let mid_old = &old_lines[prefix..old_lines.len() - suffix];
    let mid_new = &new_lines[prefix..new_lines.len() - suffix];

    if mid_old.is_empty() && mid_new.is_empty() {
        let mut hunks = Vec::new();
        if !old_lines.is_empty() && !new_lines.is_empty() {
            let last_idx = old_lines.len();
            push_hunk_entries(
                &mut hunks,
                last_idx,
                vec![old_lines[last_idx - 1].to_string()],
                new_lines.len(),
                vec![new_lines[new_lines.len() - 1].to_string()],
                base_has_nl,
            );
        }
        return hunks;
    }

    let mut interner: HashMap<&str, u32> = HashMap::with_capacity(mid_old.len() + mid_new.len());
    let mut next_id: u32 = 0;

    let mut old_ids = Vec::with_capacity(mid_old.len());
    for &l in mid_old {
        let id = *interner.entry(l).or_insert_with(|| {
            let v = next_id;
            next_id += 1;
            v
        });
        old_ids.push(id);
    }
    let mut new_ids = Vec::with_capacity(mid_new.len());
    for &l in mid_new {
        let id = *interner.entry(l).or_insert_with(|| {
            let v = next_id;
            next_id += 1;
            v
        });
        new_ids.push(id);
    }

    let mut hunks = Vec::new();
    let Some(ops) = myers_diff_ids(&old_ids, &new_ids) else {
        // Massive rewrite (> MAX_MYERS_EDITS): emit a single bounded replacement hunk
        let old_start = if mid_old.is_empty() { prefix } else { prefix + 1 };
        let new_start = if mid_new.is_empty() { prefix } else { prefix + 1 };
        push_hunk_entries(
            &mut hunks,
            old_start,
            mid_old.iter().map(|s| (*s).to_string()).collect(),
            new_start,
            mid_new.iter().map(|s| (*s).to_string()).collect(),
            base_has_nl,
        );
        return hunks;
    };

    let mut oi = 0usize;
    let mut ni = 0usize;
    let mut cur_old: Vec<String> = Vec::new();
    let mut cur_new: Vec<String> = Vec::new();
    let mut hunk_old_idx: Option<usize> = None;
    let mut hunk_new_idx: Option<usize> = None;

    for op in ops {
        match op {
            DiffOp::Equal => {
                if !cur_old.is_empty() || !cur_new.is_empty() {
                    let o0 = prefix + hunk_old_idx.unwrap_or(oi);
                    let n0 = prefix + hunk_new_idx.unwrap_or(ni);
                    let old_start = if cur_old.is_empty() { o0 } else { o0 + 1 };
                    let new_start = if cur_new.is_empty() { n0 } else { n0 + 1 };
                    push_hunk_entries(
                        &mut hunks,
                        old_start,
                        std::mem::take(&mut cur_old),
                        new_start,
                        std::mem::take(&mut cur_new),
                        base_has_nl,
                    );
                    hunk_old_idx = None;
                    hunk_new_idx = None;
                }
                oi += 1;
                ni += 1;
            }
            DiffOp::Delete => {
                if hunk_old_idx.is_none() {
                    hunk_old_idx = Some(oi);
                    hunk_new_idx = Some(ni);
                }
                cur_old.push(mid_old[oi].to_string());
                oi += 1;
            }
            DiffOp::Insert => {
                if hunk_old_idx.is_none() {
                    hunk_old_idx = Some(oi);
                    hunk_new_idx = Some(ni);
                }
                cur_new.push(mid_new[ni].to_string());
                ni += 1;
            }
        }
    }

    if !cur_old.is_empty() || !cur_new.is_empty() {
        let o0 = prefix + hunk_old_idx.unwrap_or(oi);
        let n0 = prefix + hunk_new_idx.unwrap_or(ni);
        let old_start = if cur_old.is_empty() { o0 } else { o0 + 1 };
        let new_start = if cur_new.is_empty() { n0 } else { n0 + 1 };
        push_hunk_entries(&mut hunks, old_start, cur_old, new_start, cur_new, base_has_nl);
    }

    hunks
}

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempFileGuard(Vec<PathBuf>);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        for p in self.0.drain(..) {
            let _ = fs::remove_file(p);
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChangedFile {
    pub path: String,
    pub abs_path: String,
    pub index_status: String,
    pub worktree_status: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLineHunk {
    pub line: usize,
    pub kind: String, // "added" | "modified" | "deleted"
    pub hunk_start: usize,
    pub hunk_end: usize,
    pub old_start: usize,
    pub old_count: usize,
    pub new_start: usize,
    pub new_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_lines: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_lines: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_has_trailing_newline: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBlameInfo {
    pub hash: String,
    pub full_hash: String,
    pub author: String,
    pub date: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCheckpoint {
    pub root: String,
    pub tree_sha: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCheckpointChange {
    pub root: String,
    pub rel_path: String,
    pub abs_path: String,
    pub status: String, // "A" (added since checkpoint) | "M" (modified) | "D" (deleted)
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRollbackResult {
    pub restored_count: usize,
    pub deleted_count: usize,
    pub files: Vec<String>,
    pub abs_files: Vec<String>,
}

fn new_git_command(root: &str) -> Command {
    let mut cmd = Command::new("git");
    crate::deps::configure_std_command(&mut cmd);
    cmd.env("PATH", crate::deps::build_enriched_path())
        .current_dir(root);
    cmd
}

fn run_git(root: &str, args: &[&str]) -> Result<String, String> {
    let output = new_git_command(root)
        .args(args)
        .output()
        .map_err(|e| format!("Failed to run git: {}", e))?;

    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(if stderr.is_empty() {
            format!("git {:?} exited with error", args)
        } else {
            stderr
        })
    }
}

/// Runs `git` capturing at most `max_bytes` of stdout so huge diffs/blobs cannot OOM RAM.
/// Returns `(stdout_string, was_truncated, success)`.
fn run_git_capped_stdout(
    root: &str,
    args: &[&str],
    max_bytes: usize,
) -> Result<(String, bool, bool), String> {
    let mut child = new_git_command(root)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to run git: {}", e))?;

    let mut buf = Vec::new();
    let mut truncated = false;
    if let Some(stdout) = child.stdout.take() {
        let mut limited = stdout.take((max_bytes + 1) as u64);
        let _ = limited.read_to_end(&mut buf);
        if buf.len() > max_bytes {
            buf.truncate(max_bytes);
            truncated = true;
            let _ = child.kill();
        }
    }
    let status = child
        .wait()
        .map_err(|e| format!("Failed waiting for git: {}", e))?;
    Ok((
        String::from_utf8_lossy(&buf).into_owned(),
        truncated,
        status.success(),
    ))
}

fn normalize_abs_key(p: &str) -> String {
    let norm = p.trim().replace('\\', "/");
    let stripped = norm.trim_end_matches('/');
    if cfg!(windows) {
        stripped.to_ascii_lowercase()
    } else {
        stripped.to_string()
    }
}

fn canonical_abs_key(p: &str) -> String {
    let trimmed = p.trim();
    #[cfg(unix)]
    let resolved = {
        let path_obj = Path::new(trimmed);
        if let Ok(canon) = fs::canonicalize(path_obj) {
            canon.to_string_lossy().into_owned()
        } else if let (Some(parent), Some(name)) = (path_obj.parent(), path_obj.file_name()) {
            if let Ok(canon_parent) = fs::canonicalize(parent) {
                canon_parent.join(name).to_string_lossy().into_owned()
            } else {
                trimmed.to_string()
            }
        } else {
            trimmed.to_string()
        }
    };
    #[cfg(not(unix))]
    let resolved = trimmed.to_string();

    normalize_abs_key(&resolved)
}

fn resolve_rel_to_toplevel(toplevel: &Path, root: &Path, rel_path: &str) -> String {
    let clean = rel_path.trim().replace('\\', "/");
    let clean_norm = clean.trim_start_matches("./");
    if normalize_abs_key(&toplevel.to_string_lossy()) == normalize_abs_key(&root.to_string_lossy()) {
        return clean_norm.to_string();
    }
    let sep_rel = clean_norm.replace('/', std::path::MAIN_SEPARATOR_STR);
    let from_top = toplevel.join(&sep_rel);
    let from_root = root.join(&sep_rel);
    if !from_top.exists() && from_root.exists() {
        if let Some(rel) = rel_path_for_git(&toplevel.to_string_lossy(), &from_root.to_string_lossy()) {
            return rel;
        }
    }
    clean_norm.to_string()
}

pub fn parse_porcelain_v1_z(stdout: &[u8], toplevel: &Path, filter_root: &Path) -> Vec<GitChangedFile> {
    let top_norm = normalize_abs_key(&toplevel.to_string_lossy());
    let root_norm = normalize_abs_key(&filter_root.to_string_lossy());
    let is_subdir = top_norm != root_norm;
    let root_prefix = format!("{}/", root_norm);

    let mut files = Vec::new();
    let mut parts = stdout.split(|&b| b == 0);
    while let Some(entry) = parts.next() {
        if entry.len() < 4 {
            continue;
        }
        let x = entry[0] as char;
        let y = entry[1] as char;
        let path_part = String::from_utf8_lossy(&entry[3..]).replace('\\', "/");
        if path_part.is_empty() {
            continue;
        }
        // In `git status --porcelain=v1 -z`, renames/copies emit `XY <dest>\0<orig>\0`.
        if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
            let _ = parts.next();
        }

        let untracked = x == '?' && y == '?';
        let staged = !untracked && x != ' ';
        let unstaged = !untracked && y != ' ';

        let abs_from_top = toplevel.join(path_part.replace('/', std::path::MAIN_SEPARATOR_STR));
        let abs_path = if is_subdir {
            let abs_norm = abs_from_top.to_string_lossy().replace('\\', "/");
            let cmp = if cfg!(windows) {
                abs_norm.to_ascii_lowercase()
            } else {
                abs_norm.clone()
            };
            if !cmp.starts_with(&root_prefix) {
                continue;
            }
            let suffix = &abs_norm[root_prefix.len()..];
            filter_root
                .join(suffix.replace('/', std::path::MAIN_SEPARATOR_STR))
                .to_string_lossy()
                .to_string()
        } else {
            abs_from_top.to_string_lossy().to_string()
        };

        files.push(GitChangedFile {
            path: path_part,
            abs_path,
            index_status: x.to_string(),
            worktree_status: y.to_string(),
            staged,
            unstaged,
            untracked,
        });
    }

    files
}

#[tauri::command]
pub async fn git_changed_files(root: String) -> Result<Vec<GitChangedFile>, String> {
    tokio::task::spawn_blocking(move || {
        let Some(toplevel) = find_worktree_toplevel(&root) else {
            return Ok(Vec::new());
        };
        let toplevel_str = toplevel.to_string_lossy().to_string();
        let output = new_git_command(&toplevel_str)
            .args([
                "-c",
                "core.quotePath=false",
                "status",
                "--porcelain=v1",
                "-z",
                "-uall",
            ])
            .output()
            .map_err(|e| format!("git status failed: {}", e))?;

        if !output.status.success() {
            return Ok(Vec::new());
        }

        Ok(parse_porcelain_v1_z(&output.stdout, &toplevel, Path::new(&root)))
    })
    .await
    .map_err(|e| format!("git_changed_files task failed: {}", e))?
}

#[tauri::command]
pub async fn git_file_diff(
    root: String,
    rel_path: String,
    staged: bool,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let root_path = Path::new(&root);
        let toplevel = find_worktree_toplevel(&root).unwrap_or_else(|| root_path.to_path_buf());
        let toplevel_str = toplevel.to_string_lossy().to_string();
        let resolved_rel = resolve_rel_to_toplevel(&toplevel, root_path, &rel_path);

        let args: Vec<&str> = if staged {
            vec!["diff", "--cached", "--", &resolved_rel]
        } else {
            vec!["diff", "--", &resolved_rel]
        };

        let (mut diff, truncated, _ok) =
            run_git_capped_stdout(&toplevel_str, &args, MAX_DIFF_BYTES)?;
        if !diff.trim().is_empty() {
            if truncated {
                diff.push_str("\n... [Diff truncated at 2.0 MB for performance] ...\n");
            }
            return Ok(diff);
        }

        // Fallback for untracked file: show full file as added lines (capped at 2MB)
        if !staged {
            let abs = toplevel.join(resolved_rel.replace('/', std::path::MAIN_SEPARATOR_STR));
            if abs.is_file() {
                if let Ok(meta) = fs::metadata(&abs) {
                    if meta.len() > MAX_DIFF_BYTES as u64 {
                        return Ok(format!(
                            "--- /dev/null\n+++ b/{}\n@@ -0,0 +1,1 @@\n+[File too large to preview diff ({:.1} MB)]\n",
                            resolved_rel,
                            meta.len() as f64 / (1024.0 * 1024.0)
                        ));
                    }
                }
                if let Ok(file) = fs::File::open(&abs) {
                    let mut bytes = Vec::new();
                    let _ = file.take((MAX_DIFF_BYTES + 1) as u64).read_to_end(&mut bytes);
                    if bytes.len() <= MAX_DIFF_BYTES {
                        if let Ok(content) = String::from_utf8(bytes) {
                            let mut out = format!(
                                "--- /dev/null\n+++ b/{}\n@@ -0,0 +1,{} @@\n",
                                resolved_rel,
                                content.lines().count()
                            );
                            for line in content.lines() {
                                out.push('+');
                                out.push_str(line);
                                out.push('\n');
                            }
                            return Ok(out);
                        }
                    }
                }
            }
        }

        Ok(String::new())
    })
    .await
    .map_err(|e| format!("git_file_diff task failed: {}", e))?
}

#[tauri::command]
pub async fn git_stage_file(root: String, rel_path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let root_path = Path::new(&root);
        let toplevel = find_worktree_toplevel(&root).unwrap_or_else(|| root_path.to_path_buf());
        let resolved_rel = resolve_rel_to_toplevel(&toplevel, root_path, &rel_path);
        run_git(&toplevel.to_string_lossy(), &["add", "--", &resolved_rel]).map(|_| ())
    })
    .await
    .map_err(|e| format!("git_stage_file task failed: {}", e))?
}

#[tauri::command]
pub async fn git_unstage_file(root: String, rel_path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let root_path = Path::new(&root);
        let toplevel = find_worktree_toplevel(&root).unwrap_or_else(|| root_path.to_path_buf());
        let resolved_rel = resolve_rel_to_toplevel(&toplevel, root_path, &rel_path);
        run_git(
            &toplevel.to_string_lossy(),
            &["reset", "HEAD", "--", &resolved_rel],
        )
        .map(|_| ())
    })
    .await
    .map_err(|e| format!("git_unstage_file task failed: {}", e))?
}

#[tauri::command]
pub async fn git_stage_all(root: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let root_path = Path::new(&root);
        let toplevel = find_worktree_toplevel(&root).unwrap_or_else(|| root_path.to_path_buf());
        let top_str = toplevel.to_string_lossy().to_string();
        if normalize_abs_key(&top_str) != normalize_abs_key(&root) {
            run_git(&top_str, &["add", "-A", "--", &root]).map(|_| ())
        } else {
            run_git(&top_str, &["add", "-A"]).map(|_| ())
        }
    })
    .await
    .map_err(|e| format!("git_stage_all task failed: {}", e))?
}

#[tauri::command]
pub async fn git_discard_file(
    root: String,
    rel_path: String,
    untracked: bool,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let root_path = Path::new(&root);
        let toplevel = find_worktree_toplevel(&root).unwrap_or_else(|| root_path.to_path_buf());
        let resolved_rel = resolve_rel_to_toplevel(&toplevel, root_path, &rel_path);
        if untracked {
            let abs = toplevel.join(resolved_rel.replace('/', std::path::MAIN_SEPARATOR_STR));
            if abs.exists() {
                fs::remove_file(&abs)
                    .map_err(|e| format!("Failed removing untracked file: {}", e))?;
            }
            Ok(())
        } else {
            run_git(
                &toplevel.to_string_lossy(),
                &["checkout", "--", &resolved_rel],
            )
            .map(|_| ())
        }
    })
    .await
    .map_err(|e| format!("git_discard_file task failed: {}", e))?
}

#[tauri::command]
pub async fn git_commit(root: String, message: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let trimmed = message.trim();
        if trimmed.is_empty() {
            return Err("Commit message cannot be empty".to_string());
        }
        let toplevel = find_worktree_toplevel(&root).unwrap_or_else(|| PathBuf::from(&root));
        run_git(&toplevel.to_string_lossy(), &["commit", "-m", trimmed])
    })
    .await
    .map_err(|e| format!("git_commit task failed: {}", e))?
}

fn parse_hunk_range(token: &str) -> (usize, usize) {
    let trimmed = token.trim_start_matches(&['-', '+'][..]);
    if let Some((start_s, count_s)) = trimmed.split_once(',') {
        let start = start_s.parse::<usize>().unwrap_or(0);
        let count = count_s.parse::<usize>().unwrap_or(0);
        (start, count)
    } else {
        let start = trimmed.parse::<usize>().unwrap_or(0);
        (start, 1)
    }
}

const MAX_HUNK_PREVIEW_LINES: usize = 120;

fn parse_diff_hunks(stdout: &str) -> Vec<GitLineHunk> {
    let mut hunks = Vec::new();
    let lines: Vec<&str> = stdout.lines().collect();
    let mut idx = 0;

    while idx < lines.len() {
        if hunks.len() >= MAX_GUTTER_HUNKS {
            break;
        }
        let line = lines[idx];
        idx += 1;
        if !line.starts_with("@@ ") {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 3 {
            continue;
        }
        let (old_start, old_count) = parse_hunk_range(parts[1]);
        let (new_start, new_count) = parse_hunk_range(parts[2]);

        let mut old_lines: Vec<String> = Vec::new();
        let mut new_lines: Vec<String> = Vec::new();
        let mut base_has_nl = true;
        let mut last_sign = ' ';
        while idx < lines.len() {
            let l = lines[idx];
            if l.starts_with("@@ ") || l.starts_with("diff --git ") {
                break;
            }
            if let Some(rest) = l.strip_prefix('-') {
                last_sign = '-';
                if old_lines.len() < MAX_HUNK_PREVIEW_LINES {
                    old_lines.push(rest.to_string());
                }
            } else if let Some(rest) = l.strip_prefix('+') {
                last_sign = '+';
                if new_lines.len() < MAX_HUNK_PREVIEW_LINES {
                    new_lines.push(rest.to_string());
                }
            } else if l.starts_with("\\ No newline at end of file") {
                if last_sign == '-' || last_sign == ' ' {
                    base_has_nl = false;
                }
            }
            idx += 1;
        }

        if new_count == 0 {
            let anchor = new_start.max(1);
            hunks.push(GitLineHunk {
                line: anchor,
                kind: "deleted".to_string(),
                hunk_start: anchor,
                hunk_end: anchor,
                old_start,
                old_count,
                new_start,
                new_count,
                old_lines: Some(old_lines),
                new_lines: Some(new_lines),
                base_has_trailing_newline: Some(base_has_nl),
            });
        } else if old_count == 0 {
            let cap = new_count.min(MAX_GUTTER_HUNKS.saturating_sub(hunks.len()));
            let hunk_end = new_start.saturating_add(new_count.saturating_sub(1));
            let mut old_opt = Some(old_lines);
            let mut new_opt = Some(new_lines);
            let mut nl_opt = Some(base_has_nl);
            for offset in 0..cap {
                hunks.push(GitLineHunk {
                    line: new_start.saturating_add(offset),
                    kind: "added".to_string(),
                    hunk_start: new_start,
                    hunk_end,
                    old_start,
                    old_count,
                    new_start,
                    new_count,
                    old_lines: old_opt.take(),
                    new_lines: new_opt.take(),
                    base_has_trailing_newline: nl_opt.take(),
                });
            }
        } else {
            let cap = new_count.min(MAX_GUTTER_HUNKS.saturating_sub(hunks.len()));
            let hunk_end = new_start.saturating_add(new_count.saturating_sub(1));
            let mut old_opt = Some(old_lines);
            let mut new_opt = Some(new_lines);
            let mut nl_opt = Some(base_has_nl);
            for offset in 0..cap {
                let kind = if offset < old_count {
                    "modified"
                } else {
                    "added"
                };
                hunks.push(GitLineHunk {
                    line: new_start.saturating_add(offset),
                    kind: kind.to_string(),
                    hunk_start: new_start,
                    hunk_end,
                    old_start,
                    old_count,
                    new_start,
                    new_count,
                    old_lines: old_opt.take(),
                    new_lines: new_opt.take(),
                    base_has_trailing_newline: nl_opt.take(),
                });
            }
        }
    }
    hunks
}

fn rel_path_for_git(root: &str, abs_path: &str) -> Option<String> {
    let root_norm = root
        .trim_end_matches(&['/', '\\'][..])
        .replace('\\', "/");
    let abs_norm = abs_path.replace('\\', "/");

    #[cfg(windows)]
    let matched = abs_norm
        .to_ascii_lowercase()
        .starts_with(&format!("{}/", root_norm.to_ascii_lowercase()));
    #[cfg(not(windows))]
    let matched = abs_norm.starts_with(&format!("{}/", root_norm));

    if matched && abs_norm.len() > root_norm.len() + 1 {
        Some(abs_norm[root_norm.len() + 1..].to_string())
    } else {
        Path::new(abs_path)
            .strip_prefix(Path::new(root))
            .ok()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
    }
}

#[tauri::command]
pub async fn git_file_gutter(
    state: State<'_, GitGutterCacheState>,
    root: String,
    abs_path: String,
    live_content: Option<String>,
) -> Result<Vec<GitLineHunk>, String> {
    git_file_gutter_with_cache(&state, root, abs_path, live_content).await
}

pub async fn git_file_gutter_with_cache(
    state: &GitGutterCacheState,
    root: String,
    abs_path: String,
    live_content: Option<String>,
) -> Result<Vec<GitLineHunk>, String> {
    let entries = Arc::clone(&state.entries);
    let git_dirs = Arc::clone(&state.git_dirs);
    let seq_num = state.seq.fetch_add(1, Ordering::Relaxed) + 1;

    tokio::task::spawn_blocking(move || {
        let toplevel = find_worktree_toplevel(&root).unwrap_or_else(|| PathBuf::from(&root));
        let toplevel_str = toplevel.to_string_lossy().to_string();

        if let Some(live) = live_content {
            if live.len() <= MAX_GUTTER_FILE_BYTES {
                if let Some(rel) = rel_path_for_git(&toplevel_str, &abs_path) {
                    let stamp = git_repo_stamp(&toplevel_str, &git_dirs);
                    let cache_key = (toplevel_str.clone(), rel.clone());

                    let cached_base: Option<Option<String>> = stamp.and_then(|cur_stamp| {
                        let mut guard = entries.lock().ok()?;
                        let entry = guard.get_mut(&cache_key)?;
                        if entry.stamp == cur_stamp {
                            entry.last_used_seq = seq_num;
                            Some(entry.base_norm.clone())
                        } else {
                            None
                        }
                    });

                    let mut fell_back_due_to_truncation = false;
                    let base_norm_opt = match cached_base {
                        Some(hit) => hit,
                        None => {
                            let fetch_for_rel = |r: &str, truncated_flag: &mut bool| -> Option<String> {
                                let index_spec = format!(":./{}", r);
                                let head_spec = format!("HEAD:./{}", r);
                                let idx_res = run_git_capped_stdout(
                                    &toplevel_str,
                                    &["show", &index_spec],
                                    MAX_GUTTER_FILE_BYTES,
                                )
                                .ok();

                                match idx_res {
                                    Some((s, false, true)) => Some(s.replace("\r\n", "\n")),
                                    Some((_, true, true)) => {
                                        *truncated_flag = true;
                                        None
                                    }
                                    _ => {
                                        let head_res = run_git_capped_stdout(
                                            &toplevel_str,
                                            &["show", &head_spec],
                                            MAX_GUTTER_FILE_BYTES,
                                        )
                                        .ok();
                                        match head_res {
                                            Some((s, false, true)) => Some(s.replace("\r\n", "\n")),
                                            Some((_, true, true)) => {
                                                *truncated_flag = true;
                                                None
                                            }
                                            _ => None,
                                        }
                                    }
                                }
                            };

                            let mut fetched = fetch_for_rel(&rel, &mut fell_back_due_to_truncation);

                            // Case-insensitive filesystems (Windows/macOS): recover exact tracked casing via ls-files
                            #[cfg(any(windows, target_os = "macos"))]
                            if fetched.is_none() && !fell_back_due_to_truncation && stamp.is_some() {
                                if let Ok(out) = run_git(
                                    &toplevel_str,
                                    &["ls-files", "--full-name", "--", &abs_path],
                                ) {
                                    if let Some(canon_rel) =
                                        out.lines().next().map(str::trim).filter(|s| !s.is_empty())
                                    {
                                        if canon_rel != rel {
                                            fetched = fetch_for_rel(
                                                canon_rel,
                                                &mut fell_back_due_to_truncation,
                                            );
                                        }
                                    }
                                }
                            }

                            if !fell_back_due_to_truncation {
                                if let Some(cur_stamp) = stamp {
                                    if let Ok(mut guard) = entries.lock() {
                                        if guard.len() >= MAX_GUTTER_CACHE_ENTRIES
                                            && !guard.contains_key(&cache_key)
                                        {
                                            if let Some(oldest_key) = guard
                                                .iter()
                                                .min_by_key(|(_, v)| v.last_used_seq)
                                                .map(|(k, _)| k.clone())
                                            {
                                                guard.remove(&oldest_key);
                                            }
                                        }
                                        guard.insert(
                                            cache_key,
                                            CachedGitBase {
                                                stamp: cur_stamp,
                                                base_norm: fetched.clone(),
                                                last_used_seq: seq_num,
                                            },
                                        );
                                    }
                                }
                            }
                            fetched
                        }
                    };

                    if let Some(base_norm) = base_norm_opt {
                        let live_norm = if live.contains('\r') {
                            live.replace("\r\n", "\n")
                        } else {
                            live
                        };
                        return Ok(diff_text_to_hunks_in_memory(&base_norm, &live_norm));
                    }
                    // If baseline wasn't truncated and we confirmed repo stamp, untracked/non-git file has no hunks.
                    // Otherwise fall through to `git diff` so huge baselines or unusual repo layouts still work.
                    if !fell_back_due_to_truncation && stamp.is_some() {
                        return Ok(Vec::new());
                    }
                }
            }
        }

        let (stdout, _, ok) = run_git_capped_stdout(
            &toplevel_str,
            &[
                "diff",
                "-U0",
                "--no-color",
                "--ignore-cr-at-eol",
                "--",
                &abs_path,
            ],
            MAX_DIFF_BYTES,
        )?;

        if !ok {
            return Ok(Vec::new());
        }

        Ok(parse_diff_hunks(&stdout))
    })
    .await
    .map_err(|e| format!("git_file_gutter task failed: {}", e))?
}

fn format_unix_date(ts: i64) -> String {
    if ts <= 0 {
        return String::new();
    }
    let days = ts.div_euclid(86_400);
    // Howard Hinnant's civil_from_days
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{:04}-{:02}-{:02}", year, m, d)
}

#[tauri::command]
pub async fn git_line_blame(
    root: String,
    abs_path: String,
    line: usize,
) -> Result<Option<GitBlameInfo>, String> {
    if line == 0 {
        return Ok(None);
    }
    tokio::task::spawn_blocking(move || {
        // Resolve the actual owning git repo from the file's directory so multi-project files work too
        let file_dir = Path::new(&abs_path)
            .parent()
            .and_then(|p| p.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&root);
        let repo_root = run_git(file_dir, &["rev-parse", "--show-toplevel"])
            .map(|s| s.trim().to_string())
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| root.clone());

        let range = format!("{},{}", line, line);
        let output = new_git_command(&repo_root)
            .args(["blame", "-L", &range, "--porcelain", "--", &abs_path])
            .output()
            .map_err(|e| format!("git blame failed: {}", e))?;

        if !output.status.success() {
            return Ok(None);
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut lines_iter = stdout.lines();
        let first = match lines_iter.next() {
            Some(l) => l,
            None => return Ok(None),
        };
        let hash_full = first.split_whitespace().next().unwrap_or("");
        if hash_full.starts_with("00000000") {
            return Ok(Some(GitBlameInfo {
                hash: "uncommitted".to_string(),
                full_hash: String::new(),
                author: "You".to_string(),
                date: "Not committed yet".to_string(),
                summary: String::new(),
            }));
        }

        let mut author = String::new();
        let mut author_time: i64 = 0;
        let mut summary = String::new();

        for l in lines_iter {
            if let Some(v) = l.strip_prefix("author ") {
                author = v.to_string();
            } else if let Some(v) = l.strip_prefix("author-time ") {
                author_time = v.parse().unwrap_or(0);
            } else if let Some(v) = l.strip_prefix("summary ") {
                summary = v.to_string();
            }
        }

        Ok(Some(GitBlameInfo {
            hash: hash_full.chars().take(7).collect(),
            full_hash: hash_full.to_string(),
            author,
            date: if author_time > 0 {
                format_unix_date(author_time)
            } else {
                String::new()
            },
            summary,
        }))
    })
    .await
    .map_err(|e| format!("git_line_blame task failed: {}", e))?
}

#[tauri::command]
pub async fn git_show_commit_diff(
    root: String,
    commit_hash: String,
    abs_path: Option<String>,
) -> Result<String, String> {
    let hash = commit_hash.trim().to_string();
    if hash.is_empty() || hash == "uncommitted" {
        return Err("Invalid commit hash".to_string());
    }
    tokio::task::spawn_blocking(move || {
        let probe_dir = abs_path
            .as_deref()
            .and_then(|p| Path::new(p).parent())
            .and_then(|p| p.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&root);
        let repo_root = run_git(probe_dir, &["rev-parse", "--show-toplevel"])
            .map(|s| s.trim().to_string())
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| root.clone());

        let mut args: Vec<String> = vec![
            "show".to_string(),
            "--no-color".to_string(),
            "--stat".to_string(),
            "--patch".to_string(),
            hash,
        ];
        if let Some(p) = abs_path.as_deref().filter(|s| !s.trim().is_empty()) {
            let rel = Path::new(p)
                .strip_prefix(&repo_root)
                .map(|r| r.to_string_lossy().to_string())
                .unwrap_or_else(|_| p.to_string());
            args.push("--".to_string());
            args.push(rel);
        }
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let (mut stdout, truncated, ok) =
            run_git_capped_stdout(&repo_root, &arg_refs, MAX_DIFF_BYTES)?;
        if !ok {
            return Err("Could not load commit diff from git".to_string());
        }
        if truncated {
            stdout.push_str("\n\n... [Diff truncated at 2 MB for performance] ...\n");
        }
        Ok(stdout)
    })
    .await
    .map_err(|e| format!("git_show_commit_diff task failed: {}", e))?
}

/// Captures a snapshot of the entire working tree (tracked + non-ignored untracked files)
/// as a Git tree object using a temporary index file, without touching the user's real index/stash.
fn snapshot_working_tree(repo_root: &str) -> Result<String, String> {
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_index = std::env::temp_dir().join(format!(
        "matchbox-cp-idx-{}-{}.idx",
        std::process::id(),
        seq
    ));
    let _guard = TempFileGuard(vec![tmp_index.clone()]);

    // Seed temp index from existing .git/index so git only hashes modified/untracked files
    // instead of re-hashing every tracked file in large repos (50ms vs 3-5s).
    if let Ok(index_rel) = run_git(repo_root, &["rev-parse", "--git-path", "index"]) {
        let index_rel = index_rel.trim();
        if !index_rel.is_empty() {
            let src_index = if Path::new(index_rel).is_absolute() {
                PathBuf::from(index_rel)
            } else {
                Path::new(repo_root).join(index_rel)
            };
            if src_index.is_file() {
                let _ = fs::copy(&src_index, &tmp_index);
            }
        }
    }

    // Stage all tracked & non-ignored untracked files into the temporary index
    // Use --ignore-errors so a single unreadable/socket file (e.g. Docker/Rails tmp/) never aborts the snapshot
    let add_out = new_git_command(repo_root)
        .env("GIT_INDEX_FILE", &tmp_index)
        .args(["add", "-A", "--ignore-errors"])
        .output()
        .map_err(|e| format!("git add -A failed: {}", e))?;
    if !add_out.status.success() && !tmp_index.is_file() {
        return Err(String::from_utf8_lossy(&add_out.stderr).trim().to_string());
    }

    let tree_out = new_git_command(repo_root)
        .env("GIT_INDEX_FILE", &tmp_index)
        .args(["write-tree"])
        .output()
        .map_err(|e| format!("git write-tree failed: {}", e))?;
    if !tree_out.status.success() {
        return Err(String::from_utf8_lossy(&tree_out.stderr).trim().to_string());
    }

    let sha = String::from_utf8_lossy(&tree_out.stdout).trim().to_string();
    if sha.len() < 7 {
        return Err("Invalid tree SHA from git write-tree".to_string());
    }
    Ok(sha)
}

/// Computes file changes from `checkpoint_tree` to the current working tree.
fn diff_tree_to_working_tree(
    repo_root: &str,
    checkpoint_tree: &str,
) -> Result<Vec<GitCheckpointChange>, String> {
    let current_tree = snapshot_working_tree(repo_root)?;
    if current_tree == checkpoint_tree {
        return Ok(Vec::new());
    }

    let out = new_git_command(repo_root)
        .args([
            "diff-tree",
            "-r",
            "--no-renames",
            "--name-status",
            "-z",
            checkpoint_tree,
            &current_tree,
        ])
        .output()
        .map_err(|e| format!("git diff-tree failed: {}", e))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }

    let mut changes = Vec::new();
    let mut parts = out.stdout.split(|&b| b == 0);
    while let Some(status_bytes) = parts.next() {
        if status_bytes.is_empty() {
            break;
        }
        let path_bytes = match parts.next() {
            Some(p) if !p.is_empty() => p,
            _ => break,
        };
        let status_raw = String::from_utf8_lossy(status_bytes);
        let status_ch = status_raw.chars().next().unwrap_or('M');
        let status = match status_ch {
            'A' => "A",
            'D' => "D",
            _ => "M",
        }
        .to_string();

        let rel_path = String::from_utf8_lossy(path_bytes).to_string();
        let abs_path = Path::new(repo_root)
            .join(&rel_path)
            .to_string_lossy()
            .to_string();
        changes.push(GitCheckpointChange {
            root: repo_root.to_string(),
            rel_path,
            abs_path,
            status,
        });
    }
    Ok(changes)
}

#[tauri::command]
pub async fn git_create_checkpoints(roots: Vec<String>) -> Result<Vec<GitCheckpoint>, String> {
    tokio::task::spawn_blocking(move || {
        let mut seen_repos = std::collections::HashSet::new();
        let mut checkpoints = Vec::new();

        for dir in roots {
            if dir.trim().is_empty() {
                continue;
            }
            let top = match run_git(&dir, &["rev-parse", "--show-toplevel"]) {
                Ok(s) => s.trim().to_string(),
                Err(_) => continue,
            };
            if top.is_empty() || !seen_repos.insert(top.clone()) {
                continue;
            }
            if let Ok(tree_sha) = snapshot_working_tree(&top) {
                checkpoints.push(GitCheckpoint {
                    root: top,
                    tree_sha,
                });
            }
        }
        Ok(checkpoints)
    })
    .await
    .map_err(|e| format!("git_create_checkpoints task failed: {}", e))?
}

#[tauri::command]
pub async fn git_checkpoint_diff(
    checkpoints: Vec<GitCheckpoint>,
) -> Result<Vec<GitCheckpointChange>, String> {
    tokio::task::spawn_blocking(move || {
        let mut all_changes = Vec::new();
        let mut succeeded = 0usize;
        let mut last_err: Option<String> = None;
        let total = checkpoints.len();
        for cp in checkpoints {
            match diff_tree_to_working_tree(&cp.root, &cp.tree_sha) {
                Ok(mut ch) => {
                    succeeded += 1;
                    all_changes.append(&mut ch);
                }
                Err(e) => {
                    last_err = Some(e);
                }
            }
        }
        if total > 0 && succeeded == 0 {
            return Err(last_err.unwrap_or_else(|| "Failed to diff checkpoints".to_string()));
        }
        Ok(all_changes)
    })
    .await
    .map_err(|e| format!("git_checkpoint_diff task failed: {}", e))?
}

#[tauri::command]
pub async fn git_restore_checkpoints(
    checkpoints: Vec<GitCheckpoint>,
    only_abs_paths: Option<Vec<String>>,
) -> Result<GitRollbackResult, String> {
    tokio::task::spawn_blocking(move || {
        use std::collections::HashSet;
        use std::io::Write;

        let filter_set: Option<HashSet<String>> = only_abs_paths
            .map(|list| {
                list.into_iter()
                    .map(|p| canonical_abs_key(&p))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .filter(|s: &HashSet<String>| !s.is_empty());

        let mut restored_count = 0usize;
        let mut deleted_count = 0usize;
        let mut touched_files = Vec::new();
        let mut touched_abs_files = Vec::new();

        for cp in checkpoints {
            let mut changes = diff_tree_to_working_tree(&cp.root, &cp.tree_sha)?;
            if let Some(ref allowed) = filter_set {
                changes.retain(|ch| allowed.contains(&canonical_abs_key(&ch.abs_path)));
            }
            if changes.is_empty() {
                continue;
            }

            let mut to_delete: Vec<&GitCheckpointChange> = Vec::new();
            let mut to_restore: Vec<&GitCheckpointChange> = Vec::new();
            for ch in &changes {
                if ch.status == "A" {
                    to_delete.push(ch);
                } else {
                    to_restore.push(ch);
                }
            }

            // 1) Delete files that were created after the checkpoint (and unstage if agent ran `git add`)
            let root_path = Path::new(&cp.root);
            if !to_delete.is_empty() {
                let mut rm_cmd = new_git_command(&cp.root);
                rm_cmd.args(["rm", "-f", "--cached", "--ignore-unmatch", "--"]);
                for ch in &to_delete {
                    rm_cmd.arg(&ch.rel_path);
                }
                let _ = rm_cmd.output();
            }
            for ch in to_delete {
                let target = root_path.join(&ch.rel_path);
                if target.exists() {
                    if target.is_dir() {
                        let _ = fs::remove_dir_all(&target);
                    } else {
                        let _ = fs::remove_file(&target);
                    }
                    // Clean up empty parent directories created since checkpoint
                    let mut parent = target.parent();
                    while let Some(p) = parent {
                        if p == root_path || !p.starts_with(root_path) {
                            break;
                        }
                        if fs::remove_dir(p).is_err() {
                            break;
                        }
                        parent = p.parent();
                    }
                }
                deleted_count += 1;
                touched_files.push(ch.rel_path.clone());
                touched_abs_files.push(ch.abs_path.clone());
            }

            // 2) Restore modified/deleted files from checkpoint tree using a temp index
            if !to_restore.is_empty() {
                let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
                let tmp_index = std::env::temp_dir().join(format!(
                    "matchbox-cp-restore-{}-{}.idx",
                    std::process::id(),
                    seq
                ));
                let _guard = TempFileGuard(vec![tmp_index.clone()]);

                let read_out = new_git_command(&cp.root)
                    .env("GIT_INDEX_FILE", &tmp_index)
                    .args(["read-tree", &cp.tree_sha])
                    .output()
                    .map_err(|e| format!("git read-tree failed: {}", e))?;
                if !read_out.status.success() {
                    return Err(String::from_utf8_lossy(&read_out.stderr).trim().to_string());
                }

                let mut child = new_git_command(&cp.root)
                    .env("GIT_INDEX_FILE", &tmp_index)
                    .args(["checkout-index", "-f", "--stdin", "-z"])
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .map_err(|e| format!("git checkout-index spawn failed: {}", e))?;

                if let Some(mut stdin) = child.stdin.take() {
                    for ch in &to_restore {
                        let _ = stdin.write_all(ch.rel_path.as_bytes());
                        let _ = stdin.write_all(&[0]);
                    }
                }
                let out = child
                    .wait_with_output()
                    .map_err(|e| format!("git checkout-index wait failed: {}", e))?;
                if !out.status.success() {
                    return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
                }

                for ch in &to_restore {
                    restored_count += 1;
                    touched_files.push(ch.rel_path.clone());
                    touched_abs_files.push(ch.abs_path.clone());
                }
            }
        }

        Ok(GitRollbackResult {
            restored_count,
            deleted_count,
            files: touched_files,
            abs_files: touched_abs_files,
        })
    })
    .await
    .map_err(|e| format!("git_restore_checkpoints task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn in_memory_diff_identical_returns_empty() {
        let hunks = diff_text_to_hunks_in_memory("a\nb\nc\n", "a\nb\nc\n");
        assert!(hunks.is_empty());
    }

    #[test]
    fn in_memory_diff_pure_addition_middle() {
        let hunks = diff_text_to_hunks_in_memory("a\nc\n", "a\nb1\nb2\nc\n");
        assert_eq!(hunks.len(), 2);
        assert_eq!(hunks[0].kind, "added");
        assert_eq!(hunks[0].line, 2);
        assert_eq!(hunks[0].hunk_start, 2);
        assert_eq!(hunks[0].hunk_end, 3);
        assert_eq!(hunks[0].old_count, 0);
        assert_eq!(hunks[0].new_count, 2);
        assert_eq!(hunks[0].new_lines.as_deref(), Some(&["b1".to_string(), "b2".to_string()][..]));
        assert_eq!(hunks[1].line, 3);
        assert!(hunks[1].new_lines.is_none());
    }

    #[test]
    fn in_memory_diff_pure_deletion() {
        let hunks = diff_text_to_hunks_in_memory("a\nb\nc\nd\n", "a\nd\n");
        assert_eq!(hunks.len(), 1);
        assert_eq!(hunks[0].kind, "deleted");
        assert_eq!(hunks[0].line, 1);
        assert_eq!(hunks[0].new_start, 1);
        assert_eq!(hunks[0].new_count, 0);
        assert_eq!(hunks[0].old_count, 2);
        assert_eq!(hunks[0].old_lines.as_deref(), Some(&["b".to_string(), "c".to_string()][..]));
    }

    #[test]
    fn in_memory_diff_deletion_at_top() {
        let hunks = diff_text_to_hunks_in_memory("first\nsecond\n", "second\n");
        assert_eq!(hunks.len(), 1);
        assert_eq!(hunks[0].kind, "deleted");
        assert_eq!(hunks[0].line, 1);
        assert_eq!(hunks[0].new_start, 0);
        assert_eq!(hunks[0].new_count, 0);
        assert_eq!(hunks[0].old_lines.as_deref(), Some(&["first".to_string()][..]));
    }

    #[test]
    fn in_memory_diff_modification_grow() {
        let hunks = diff_text_to_hunks_in_memory("a\nold\nc\n", "a\nnew1\nnew2\nc\n");
        assert_eq!(hunks.len(), 2);
        assert_eq!(hunks[0].kind, "modified");
        assert_eq!(hunks[0].line, 2);
        assert_eq!(hunks[0].old_lines.as_deref(), Some(&["old".to_string()][..]));
        assert_eq!(hunks[0].new_lines.as_deref(), Some(&["new1".to_string(), "new2".to_string()][..]));
        assert_eq!(hunks[1].kind, "added");
        assert_eq!(hunks[1].line, 3);
    }

    #[test]
    fn in_memory_diff_multiple_hunks() {
        let base = "1\n2\n3\n4\n5\n6\n";
        let live = "1\n2x\n3\n4\n5\n6\n7\n";
        let hunks = diff_text_to_hunks_in_memory(base, live);
        assert_eq!(hunks.len(), 2);
        assert_eq!(hunks[0].line, 2);
        assert_eq!(hunks[0].kind, "modified");
        assert_eq!(hunks[1].line, 7);
        assert_eq!(hunks[1].kind, "added");
    }

    #[test]
    fn in_memory_diff_modification_shrink_and_eof_delete() {
        let hunks = diff_text_to_hunks_in_memory("a\nold1\nold2\nold3\nz\ntail\n", "a\nnew1\nz\n");
        assert_eq!(hunks.len(), 2);
        assert_eq!(hunks[0].kind, "modified");
        assert_eq!(hunks[0].line, 2);
        assert_eq!(hunks[0].old_count, 3);
        assert_eq!(hunks[0].new_count, 1);
        assert_eq!(hunks[1].kind, "deleted");
        assert_eq!(hunks[1].line, 3);
        assert_eq!(hunks[1].old_lines.as_deref(), Some(&["tail".to_string()][..]));
    }

    #[test]
    fn in_memory_diff_exceeding_myers_cap_degrades_gracefully() {
        let base: String = (0..1200).map(|i| format!("old-{}\n", i)).collect();
        let live: String = (0..1200).map(|i| format!("new-{}\n", i)).collect();
        let hunks = diff_text_to_hunks_in_memory(&base, &live);
        assert_eq!(hunks.len(), 1200);
        assert_eq!(hunks[0].kind, "modified");
        assert_eq!(hunks[0].line, 1);
        assert_eq!(hunks[0].hunk_start, 1);
        assert_eq!(hunks[0].hunk_end, 1200);
    }

    #[test]
    fn git_repo_stamp_supports_worktree_commondir() {
        let base = std::env::temp_dir().join(format!(
            "mb-wt-stamp-test-{}-{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        let main_git = base.join("main/.git");
        let wt_git = main_git.join("worktrees/wt");
        let wt_root = base.join("wt");
        let ref_file = main_git.join("refs/heads/main");

        fs::create_dir_all(main_git.join("refs/heads")).unwrap();
        fs::create_dir_all(&wt_git).unwrap();
        fs::create_dir_all(&wt_root).unwrap();

        fs::write(
            wt_root.join(".git"),
            format!("gitdir: {}\n", wt_git.to_string_lossy()),
        )
        .unwrap();
        fs::write(wt_git.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(wt_git.join("commondir"), "../..\n").unwrap();
        fs::write(wt_git.join("index"), "idx").unwrap();
        fs::write(&ref_file, "1111111111111111111111111111111111111111\n").unwrap();

        let git_dirs = Arc::new(Mutex::new(HashMap::new()));
        let wt_root_str = wt_root.to_string_lossy().to_string();
        let stamp1 = git_repo_stamp(&wt_root_str, &git_dirs).expect("stamp1");
        assert_ne!(stamp1.head_ref_mtime_ms, 0);

        // Append extra bytes so len changes reliably even within the same millisecond tick
        fs::write(&ref_file, "2222222222222222222222222222222222222222\nextra\n").unwrap();
        let stamp2 = git_repo_stamp(&wt_root_str, &git_dirs).expect("stamp2");
        assert_ne!(stamp1.head_ref_len, stamp2.head_ref_len);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn in_memory_diff_eof_newline_only_change() {
        let hunks_removed = diff_text_to_hunks_in_memory("a\nb\n", "a\nb");
        assert_eq!(hunks_removed.len(), 1);
        assert_eq!(hunks_removed[0].kind, "modified");
        assert_eq!(hunks_removed[0].line, 2);
        assert_eq!(hunks_removed[0].base_has_trailing_newline, Some(true));

        let hunks_added = diff_text_to_hunks_in_memory("a\nb", "a\nb\n");
        assert_eq!(hunks_added.len(), 1);
        assert_eq!(hunks_added[0].kind, "modified");
        assert_eq!(hunks_added[0].line, 2);
        assert_eq!(hunks_added[0].base_has_trailing_newline, Some(false));
    }

    #[test]
    fn parse_porcelain_v1_z_handles_utf8_renames_and_monorepo_filter() {
        let raw = b" M sub/b\xc3\xa1o_c\xc3\xa1o m\xe1\xbb\x9bi.md\0R  sub/new_name.ts\0sub/old_name.ts\0?? sub/other.ts\0 M outside/skip.ts\0";
        let top = Path::new(if cfg!(windows) { r"C:\repo" } else { "/repo" });
        let sub = top.join("sub");
        let parsed = parse_porcelain_v1_z(raw, top, &sub);
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].path, "sub/báo_cáo mới.md");
        assert!(parsed[0].unstaged && !parsed[0].staged);
        assert_eq!(parsed[1].path, "sub/new_name.ts");
        assert!(parsed[1].staged && !parsed[1].unstaged);
        assert_eq!(parsed[2].path, "sub/other.ts");
        assert!(parsed[2].untracked);
    }

    #[test]
    fn git_repo_stamp_oid_hash_detects_same_length_commit() {
        let base = std::env::temp_dir().join(format!(
            "mb-oid-hash-test-{}-{}",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        let git_dir = base.join(".git");
        let ref_file = git_dir.join("refs/heads/main");
        fs::create_dir_all(git_dir.join("refs/heads")).unwrap();
        fs::write(git_dir.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(git_dir.join("index"), "idx").unwrap();
        fs::write(&ref_file, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n").unwrap();

        let git_dirs = Arc::new(Mutex::new(HashMap::new()));
        let root_str = base.to_string_lossy().to_string();
        let stamp1 = git_repo_stamp(&root_str, &git_dirs).expect("stamp1");
        fs::write(&ref_file, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n").unwrap();
        let stamp2 = git_repo_stamp(&root_str, &git_dirs).expect("stamp2");
        assert_eq!(stamp1.head_ref_len, stamp2.head_ref_len);
        assert_ne!(stamp1.head_oid_hash, stamp2.head_oid_hash);

        let _ = fs::remove_dir_all(&base);
    }
}
