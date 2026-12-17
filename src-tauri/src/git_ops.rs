use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::process::Command;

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

#[tauri::command]
pub fn git_changed_files(root: String) -> Result<Vec<GitChangedFile>, String> {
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
        let bytes = line.as_bytes();
        let x = bytes[0] as char;
        let y = bytes[1] as char;
        let raw_path = line[3..].trim();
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
}

#[tauri::command]
pub fn git_file_diff(root: String, rel_path: String, staged: bool) -> Result<String, String> {
    let args: Vec<&str> = if staged {
        vec!["diff", "--cached", "--", &rel_path]
    } else {
        vec!["diff", "--", &rel_path]
    };

    let diff = run_git(&root, &args)?;
    if !diff.trim().is_empty() {
        return Ok(diff);
    }

    // Fallback for untracked file: show full file as added lines (capped at 2MB to avoid RAM spikes)
    if !staged {
        let abs = Path::new(&root).join(&rel_path);
        if abs.is_file() {
            if let Ok(meta) = fs::metadata(&abs) {
                if meta.len() > 2 * 1024 * 1024 {
                    return Ok(format!(
                        "--- /dev/null\n+++ b/{}\n@@ -0,0 +1,1 @@\n+[File too large to preview diff ({:.1} MB)]\n",
                        rel_path,
                        meta.len() as f64 / (1024.0 * 1024.0)
                    ));
                }
            }
            if let Ok(content) = fs::read_to_string(&abs) {
                let mut out = format!("--- /dev/null\n+++ b/{}\n@@ -0,0 +1,{} @@\n", rel_path, content.lines().count());
                for line in content.lines() {
                    out.push('+');
                    out.push_str(line);
                    out.push('\n');
                }
                return Ok(out);
            }
        }
    }

    Ok(String::new())
}

#[tauri::command]
pub fn git_stage_file(root: String, rel_path: String) -> Result<(), String> {
    run_git(&root, &["add", "--", &rel_path]).map(|_| ())
}

#[tauri::command]
pub fn git_unstage_file(root: String, rel_path: String) -> Result<(), String> {
    run_git(&root, &["reset", "HEAD", "--", &rel_path]).map(|_| ())
}

#[tauri::command]
pub fn git_stage_all(root: String) -> Result<(), String> {
    run_git(&root, &["add", "-A"]).map(|_| ())
}

#[tauri::command]
pub fn git_discard_file(root: String, rel_path: String, untracked: bool) -> Result<(), String> {
    if untracked {
        let abs = Path::new(&root).join(&rel_path);
        if abs.exists() {
            fs::remove_file(&abs).map_err(|e| format!("Failed removing untracked file: {}", e))?;
        }
        Ok(())
    } else {
        run_git(&root, &["checkout", "--", &rel_path]).map(|_| ())
    }
}

#[tauri::command]
pub fn git_commit(root: String, message: String) -> Result<String, String> {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err("Commit message cannot be empty".to_string());
    }
    run_git(&root, &["commit", "-m", trimmed])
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

fn parse_diff_hunks(stdout: &str) -> Vec<GitLineHunk> {
    let mut hunks = Vec::new();
    for line in stdout.lines() {
        if !line.starts_with("@@ ") {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 3 {
            continue;
        }
        let (_, old_count) = parse_hunk_range(parts[1]);
        let (new_start, new_count) = parse_hunk_range(parts[2]);

        if new_count == 0 {
            hunks.push(GitLineHunk {
                line: new_start.max(1),
                kind: "deleted".to_string(),
            });
        } else if old_count == 0 {
            for offset in 0..new_count {
                hunks.push(GitLineHunk {
                    line: new_start + offset,
                    kind: "added".to_string(),
                });
            }
        } else {
            for offset in 0..new_count {
                let kind = if offset < old_count { "modified" } else { "added" };
                hunks.push(GitLineHunk {
                    line: new_start + offset,
                    kind: kind.to_string(),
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
pub fn git_file_gutter(
    root: String,
    abs_path: String,
    live_content: Option<String>,
) -> Result<Vec<GitLineHunk>, String> {
    if let Some(live) = live_content {
        if let Some(rel) = rel_path_for_git(&root, &abs_path) {
            // Read baseline from git index (or HEAD) so live edits & rollbacks reflect immediately
            let index_spec = format!(":{}", rel);
            let head_spec = format!("HEAD:{}", rel);
            let base_out = new_git_command(&root)
                .args(["show", &index_spec])
                .output()
                .ok()
                .filter(|o| o.status.success())
                .or_else(|| {
                    new_git_command(&root)
                        .args(["show", &head_spec])
                        .output()
                        .ok()
                        .filter(|o| o.status.success())
                });

            if let Some(out) = base_out {
                let base_norm = String::from_utf8_lossy(&out.stdout).replace("\r\n", "\n");
                let live_norm = live.replace("\r\n", "\n");
                if base_norm == live_norm {
                    return Ok(Vec::new());
                }

                let stamp = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                let pid = std::process::id();
                let tmp_dir = std::env::temp_dir();
                let base_tmp = tmp_dir.join(format!("mb-git-base-{}-{}.tmp", pid, stamp));
                let live_tmp = tmp_dir.join(format!("mb-git-live-{}-{}.tmp", pid, stamp));

                let wrote = fs::write(&base_tmp, base_norm.as_bytes()).is_ok()
                    && fs::write(&live_tmp, live_norm.as_bytes()).is_ok();
                if wrote {
                    let diff_out = new_git_command(&root)
                        .args([
                            "diff",
                            "--no-index",
                            "-U0",
                            "--no-color",
                            "--ignore-cr-at-eol",
                            "--",
                            &base_tmp.to_string_lossy(),
                            &live_tmp.to_string_lossy(),
                        ])
                        .output();
                    let _ = fs::remove_file(&base_tmp);
                    let _ = fs::remove_file(&live_tmp);
                    if let Ok(d) = diff_out {
                        let stdout = String::from_utf8_lossy(&d.stdout);
                        return Ok(parse_diff_hunks(&stdout));
                    }
                } else {
                    let _ = fs::remove_file(&base_tmp);
                    let _ = fs::remove_file(&live_tmp);
                }
            }
        }
    }

    let output = new_git_command(&root)
        .args([
            "diff",
            "-U0",
            "--no-color",
            "--ignore-cr-at-eol",
            "--",
            &abs_path,
        ])
        .output()
        .map_err(|e| format!("git diff failed: {}", e))?;

    if !output.status.success() {
        return Ok(Vec::new());
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(parse_diff_hunks(&stdout))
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
pub fn git_line_blame(
    root: String,
    abs_path: String,
    line: usize,
) -> Result<Option<GitBlameInfo>, String> {
    if line == 0 {
        return Ok(None);
    }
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
}
