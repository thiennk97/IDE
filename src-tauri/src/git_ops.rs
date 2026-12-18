use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;
const MAX_GUTTER_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_GUTTER_HUNKS: usize = 10_000;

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
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBlameInfo {
    pub hash: String,
    pub author: String,
    pub date: String,
    pub summary: String,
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

#[tauri::command]
pub async fn git_changed_files(root: String) -> Result<Vec<GitChangedFile>, String> {
    tokio::task::spawn_blocking(move || {
        let output = new_git_command(&root)
            .args(["status", "--porcelain=v1", "-uall"])
            .output()
            .map_err(|e| format!("git status failed: {}", e))?;

        if !output.status.success() {
            return Ok(Vec::new());
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let root_path = Path::new(&root);
        let mut files = Vec::new();

        for line in stdout.lines() {
            if line.len() < 4 {
                continue;
            }
            let Some(raw_slice) = line.get(3..) else {
                continue;
            };
            let bytes = line.as_bytes();
            let x = bytes[0] as char;
            let y = bytes[1] as char;
            let raw_path = raw_slice.trim();
            let path_part = raw_path
                .split(" -> ")
                .last()
                .unwrap_or(raw_path)
                .trim_matches('"')
                .to_string();

            let untracked = x == '?' && y == '?';
            let staged = !untracked && x != ' ';
            let unstaged = !untracked && y != ' ';
            let abs_path = {
                #[cfg(windows)]
                {
                    root_path
                        .join(path_part.replace('/', "\\"))
                        .to_string_lossy()
                        .to_string()
                }
                #[cfg(not(windows))]
                {
                    root_path.join(&path_part).to_string_lossy().to_string()
                }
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

        Ok(files)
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
        let args: Vec<&str> = if staged {
            vec!["diff", "--cached", "--", &rel_path]
        } else {
            vec!["diff", "--", &rel_path]
        };

        let (mut diff, truncated, _ok) = run_git_capped_stdout(&root, &args, MAX_DIFF_BYTES)?;
        if !diff.trim().is_empty() {
            if truncated {
                diff.push_str("\n... [Diff truncated at 2.0 MB for performance] ...\n");
            }
            return Ok(diff);
        }

        // Fallback for untracked file: show full file as added lines (capped at 2MB)
        if !staged {
            let abs = Path::new(&root).join(&rel_path);
            if abs.is_file() {
                if let Ok(meta) = fs::metadata(&abs) {
                    if meta.len() > MAX_DIFF_BYTES as u64 {
                        return Ok(format!(
                            "--- /dev/null\n+++ b/{}\n@@ -0,0 +1,1 @@\n+[File too large to preview diff ({:.1} MB)]\n",
                            rel_path,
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
                                rel_path,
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
    tokio::task::spawn_blocking(move || run_git(&root, &["add", "--", &rel_path]).map(|_| ()))
        .await
        .map_err(|e| format!("git_stage_file task failed: {}", e))?
}

#[tauri::command]
pub async fn git_unstage_file(root: String, rel_path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        run_git(&root, &["reset", "HEAD", "--", &rel_path]).map(|_| ())
    })
    .await
    .map_err(|e| format!("git_unstage_file task failed: {}", e))?
}

#[tauri::command]
pub async fn git_stage_all(root: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || run_git(&root, &["add", "-A"]).map(|_| ()))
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
        if untracked {
            let abs = Path::new(&root).join(&rel_path);
            if abs.exists() {
                fs::remove_file(&abs)
                    .map_err(|e| format!("Failed removing untracked file: {}", e))?;
            }
            Ok(())
        } else {
            run_git(&root, &["checkout", "--", &rel_path]).map(|_| ())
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
        run_git(&root, &["commit", "-m", trimmed])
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
        while idx < lines.len() {
            let l = lines[idx];
            if l.starts_with("@@ ") || l.starts_with("diff --git ") {
                break;
            }
            if let Some(rest) = l.strip_prefix('-') {
                if old_lines.len() < MAX_HUNK_PREVIEW_LINES {
                    old_lines.push(rest.to_string());
                }
            } else if let Some(rest) = l.strip_prefix('+') {
                if new_lines.len() < MAX_HUNK_PREVIEW_LINES {
                    new_lines.push(rest.to_string());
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
            });
        } else if old_count == 0 {
            let cap = new_count.min(MAX_GUTTER_HUNKS.saturating_sub(hunks.len()));
            let hunk_end = new_start.saturating_add(new_count.saturating_sub(1));
            let mut old_opt = Some(old_lines);
            let mut new_opt = Some(new_lines);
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
                });
            }
        } else {
            let cap = new_count.min(MAX_GUTTER_HUNKS.saturating_sub(hunks.len()));
            let hunk_end = new_start.saturating_add(new_count.saturating_sub(1));
            let mut old_opt = Some(old_lines);
            let mut new_opt = Some(new_lines);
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
    root: String,
    abs_path: String,
    live_content: Option<String>,
) -> Result<Vec<GitLineHunk>, String> {
    tokio::task::spawn_blocking(move || {
        if let Some(live) = live_content {
            if live.len() <= MAX_GUTTER_FILE_BYTES {
                if let Some(rel) = rel_path_for_git(&root, &abs_path) {
                    // Read baseline from git index (or HEAD) capped to MAX_GUTTER_FILE_BYTES
                    let index_spec = format!(":{}", rel);
                    let head_spec = format!("HEAD:{}", rel);
                    let base_str = run_git_capped_stdout(
                        &root,
                        &["show", &index_spec],
                        MAX_GUTTER_FILE_BYTES,
                    )
                    .ok()
                    .filter(|(_, trunc, ok)| *ok && !*trunc)
                    .map(|(s, _, _)| s)
                    .or_else(|| {
                        run_git_capped_stdout(
                            &root,
                            &["show", &head_spec],
                            MAX_GUTTER_FILE_BYTES,
                        )
                        .ok()
                        .filter(|(_, trunc, ok)| *ok && !*trunc)
                        .map(|(s, _, _)| s)
                    });

                    if let Some(base_raw) = base_str {
                        let base_norm = base_raw.replace("\r\n", "\n");
                        let live_norm = live.replace("\r\n", "\n");
                        if base_norm == live_norm {
                            return Ok(Vec::new());
                        }

                        let seq = TMP_SEQ.fetch_add(1, Ordering::SeqCst);
                        let pid = std::process::id();
                        let tmp_dir = std::env::temp_dir();
                        let base_tmp = tmp_dir.join(format!("mb-git-base-{}-{}.tmp", pid, seq));
                        let live_tmp = tmp_dir.join(format!("mb-git-live-{}-{}.tmp", pid, seq));
                        let _guard = TempFileGuard(vec![base_tmp.clone(), live_tmp.clone()]);

                        if fs::write(&base_tmp, base_norm.as_bytes()).is_ok()
                            && fs::write(&live_tmp, live_norm.as_bytes()).is_ok()
                        {
                            if let Ok((stdout, _, _)) = run_git_capped_stdout(
                                &root,
                                &[
                                    "diff",
                                    "--no-index",
                                    "-U0",
                                    "--no-color",
                                    "--ignore-cr-at-eol",
                                    "--",
                                    &base_tmp.to_string_lossy(),
                                    &live_tmp.to_string_lossy(),
                                ],
                                MAX_DIFF_BYTES,
                            ) {
                                return Ok(parse_diff_hunks(&stdout));
                            }
                        }
                    }
                }
            }
        }

        let (stdout, _, ok) = run_git_capped_stdout(
            &root,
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
        let range = format!("{},{}", line, line);
        let output = new_git_command(&root)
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
