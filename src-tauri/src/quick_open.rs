use crate::fs_ops::{is_ignored_dir_path, is_ignored_file_name, scan_workspace_files_sync};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use tauri::State;

const DEFAULT_MAX_FILES_PER_ROOT: usize = 80_000;
const DEFAULT_QUERY_LIMIT: usize = 50;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickOpenStats {
    pub total_files: usize,
    pub root_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickOpenMatchItem {
    pub abs_path: String,
    pub rel_path: String,
    pub project_name: String,
    pub base: String,
    pub dir: String,
    pub is_open: bool,
    pub recent_rank: i32,
    pub project_hits: Vec<usize>,
    pub base_hits: Vec<usize>,
    pub dir_hits: Vec<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickOpenQueryResult {
    pub items: Vec<QuickOpenMatchItem>,
    pub total_indexed: usize,
    pub target_line: Option<u32>,
    pub distinct_projects: usize,
}

#[derive(Clone)]
struct IndexedFileEntry {
    abs_path: String,
    abs_lower: String,
    norm_key: String,
    rel_path: String,
    project_name: String,
    project_lower: String,
    base: String,
    base_lower: String,
    base_stripped: String,
    dir: String,
    dir_lower: String,
    rel_lower: String,
    rel_stripped: String,
    full_lower: String,
    full_stripped: String,
    is_vendor_like: bool,
}

impl IndexedFileEntry {
    fn new(root: &str, rel_path: String, project_name: String) -> Self {
        let abs_path = join_path(root, &rel_path);
        let abs_lower = abs_path.replace('\\', "/").to_lowercase();
        let norm_key = normalize_key(&abs_path);
        let norm_rel = rel_path.replace('\\', "/");
        let (dir, base) = split_dir_base(&norm_rel);
        let project_lower = project_name.to_lowercase();
        let base_lower = base.to_lowercase();
        let dir_lower = dir.to_lowercase();
        let rel_lower = norm_rel.to_lowercase();
        let rel_stripped = strip_separators(&rel_lower);
        let full_lower = format!("{}/{}", project_lower, rel_lower);
        let base_stripped = strip_separators(&base_lower);
        let full_stripped = strip_separators(&full_lower);
        let is_vendor_like = is_vendor_like_dir(&dir_lower);
        Self {
            abs_path,
            abs_lower,
            norm_key,
            rel_path: norm_rel,
            project_name,
            project_lower,
            base,
            base_lower,
            base_stripped,
            dir,
            dir_lower,
            rel_lower,
            rel_stripped,
            full_lower,
            full_stripped,
            is_vendor_like,
        }
    }

    fn from_abs_path(abs_path: String, scope_root: Option<&str>, label_override: Option<String>) -> Self {
        let norm_key = normalize_key(&abs_path);
        let abs_clean = abs_path.replace('\\', "/");
        let abs_lower = abs_clean.to_lowercase();
        let (rel_path, project_name) = if let Some(root) = scope_root {
            if let Some(rel) = extract_rel_under_root(&abs_path, root) {
                (rel, label_override.unwrap_or_else(|| path_basename(root)))
            } else {
                (abs_clean.clone(), label_override.unwrap_or_default())
            }
        } else {
            (abs_clean.clone(), label_override.unwrap_or_default())
        };
        let (dir, base) = split_dir_base(&rel_path);
        let project_lower = project_name.to_lowercase();
        let base_lower = base.to_lowercase();
        let dir_lower = dir.to_lowercase();
        let rel_lower = rel_path.to_lowercase();
        let rel_stripped = strip_separators(&rel_lower);
        let full_lower = if project_lower.is_empty() {
            rel_lower.clone()
        } else {
            format!("{}/{}", project_lower, rel_lower)
        };
        let base_stripped = strip_separators(&base_lower);
        let full_stripped = strip_separators(&full_lower);
        let is_vendor_like = is_vendor_like_dir(&dir_lower);
        Self {
            abs_path,
            abs_lower,
            norm_key,
            rel_path,
            project_name,
            project_lower,
            base,
            base_lower,
            base_stripped,
            dir,
            dir_lower,
            rel_lower,
            rel_stripped,
            full_lower,
            full_stripped,
            is_vendor_like,
        }
    }
}

struct RootBucket {
    root: String,
    norm_root: String,
    label: String,
    entries: Vec<IndexedFileEntry>,
    keys: HashSet<String>,
}

#[derive(Default)]
struct QuickOpenIndexInner {
    roots_order: Vec<String>,
    buckets: HashMap<String, RootBucket>,
    labels: HashMap<String, String>,
}

impl QuickOpenIndexInner {
    fn total_files(&self) -> usize {
        if self.buckets.len() <= 1 {
            return self.buckets.values().map(|b| b.entries.len()).sum();
        }
        let mut seen: HashSet<&str> = HashSet::new();
        for b in self.buckets.values() {
            for e in &b.entries {
                seen.insert(e.norm_key.as_str());
            }
        }
        seen.len()
    }

    fn stats(&self) -> QuickOpenStats {
        QuickOpenStats {
            total_files: self.total_files(),
            root_count: self.buckets.len(),
        }
    }

    fn recompute_labels(&mut self) {
        let pairs: Vec<(&str, &str)> = self
            .roots_order
            .iter()
            .filter_map(|nr| self.buckets.get(nr).map(|b| (nr.as_str(), b.root.as_str())))
            .collect();
        let labels = compute_project_labels(&pairs);
        for (norm_root, label) in &labels {
            if let Some(bucket) = self.buckets.get_mut(norm_root) {
                if bucket.label != *label {
                    bucket.label = label.clone();
                    let label_lower = label.to_lowercase();
                    for entry in &mut bucket.entries {
                        entry.project_name = label.clone();
                        entry.project_lower = label_lower.clone();
                        entry.full_lower = format!("{}/{}", label_lower, entry.rel_lower);
                        entry.full_stripped = strip_separators(&entry.full_lower);
                    }
                }
            }
        }
        self.labels = labels;
    }
}

#[derive(Default, Clone)]
pub struct QuickOpenIndexState {
    inner: Arc<RwLock<QuickOpenIndexInner>>,
}

fn strip_trailing_sep(p: &str) -> &str {
    let bytes = p.as_bytes();
    let mut end = bytes.len();
    while end > 1 && (bytes[end - 1] == b'/' || bytes[end - 1] == b'\\') {
        end -= 1;
    }
    // Preserve Windows drive root like "C:\"
    if cfg!(windows) && end == 2 && bytes.len() >= 3 && bytes[1] == b':' {
        return &p[..3];
    }
    &p[..end]
}

fn normalize_key(p: &str) -> String {
    let clean = strip_trailing_sep(p).replace('\\', "/");
    if cfg!(windows) {
        clean.to_lowercase()
    } else {
        clean
    }
}

fn norm_path_is_under_root(norm_abs: &str, norm_root: &str) -> bool {
    if norm_root.ends_with('/') {
        norm_abs.starts_with(norm_root) && norm_abs.len() > norm_root.len()
    } else {
        norm_abs.starts_with(norm_root)
            && norm_abs.as_bytes().get(norm_root.len()) == Some(&b'/')
    }
}

fn extract_rel_under_root(abs: &str, owner_root: &str) -> Option<String> {
    let abs_path = Path::new(abs);
    let root_path = Path::new(owner_root);
    if let Ok(rel) = abs_path.strip_prefix(root_path) {
        let s = rel.to_string_lossy().replace('\\', "/");
        let trimmed = s.trim_start_matches('/');
        return if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        };
    }
    let root_clean = strip_trailing_sep(owner_root).replace('\\', "/");
    let abs_clean = abs.replace('\\', "/");
    let root_parts: Vec<&str> = root_clean.split('/').filter(|p| !p.is_empty()).collect();
    let abs_parts: Vec<&str> = abs_clean.split('/').filter(|p| !p.is_empty()).collect();
    if abs_parts.len() <= root_parts.len() {
        return None;
    }
    let prefix_matches = root_parts.iter().zip(abs_parts.iter()).all(|(rp, ap)| {
        if cfg!(windows) {
            rp.eq_ignore_ascii_case(ap) || rp.to_lowercase() == ap.to_lowercase()
        } else {
            rp == ap
        }
    });
    if prefix_matches {
        let rel = abs_parts[root_parts.len()..].join("/");
        if !rel.is_empty() {
            return Some(rel);
        }
    }
    None
}

fn join_path(root: &str, rel: &str) -> String {
    let clean_root = strip_trailing_sep(root);
    let clean_rel = rel.trim_start_matches(&['/', '\\'][..]);
    if cfg!(windows) && clean_root.contains('\\') {
        let formatted_rel = clean_rel.replace('/', "\\");
        if clean_root.ends_with('\\') {
            format!("{}{}", clean_root, formatted_rel)
        } else {
            format!("{}\\{}", clean_root, formatted_rel)
        }
    } else {
        let formatted_rel = clean_rel.replace('\\', "/");
        if clean_root.ends_with('/') {
            format!("{}{}", clean_root, formatted_rel)
        } else {
            format!("{}/{}", clean_root, formatted_rel)
        }
    }
}

fn path_basename(p: &str) -> String {
    let clean = strip_trailing_sep(p);
    clean
        .rsplit(&['/', '\\'][..])
        .next()
        .unwrap_or(clean)
        .to_string()
}

fn is_vendor_like_dir(dir_lower: &str) -> bool {
    dir_lower.split('/').any(|seg| {
        matches!(seg, "node_modules" | "vendor" | "dist" | "build")
    })
}

fn split_dir_base(norm_rel: &str) -> (String, String) {
    if let Some(idx) = norm_rel.rfind('/') {
        (norm_rel[..idx].to_string(), norm_rel[idx + 1..].to_string())
    } else {
        (String::new(), norm_rel.to_string())
    }
}

fn compute_project_labels(roots: &[(&str, &str)]) -> HashMap<String, String> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    for &(_, orig_root) in roots {
        let base = path_basename(orig_root);
        let base_key = if cfg!(windows) {
            base.to_lowercase()
        } else {
            base
        };
        *counts.entry(base_key).or_insert(0) += 1;
    }
    let mut out = HashMap::new();
    for &(norm_root, orig_root) in roots {
        let base = path_basename(orig_root);
        let base_key = if cfg!(windows) {
            base.to_lowercase()
        } else {
            base.clone()
        };
        if counts.get(&base_key).copied().unwrap_or(0) <= 1 {
            out.insert(norm_root.to_string(), base);
        } else {
            let clean = strip_trailing_sep(orig_root).replace('\\', "/");
            let parts: Vec<&str> = clean.split('/').filter(|s| !s.is_empty()).collect();
            if parts.len() >= 2 {
                out.insert(
                    norm_root.to_string(),
                    format!("{}/{}", parts[parts.len() - 2], parts[parts.len() - 1]),
                );
            } else {
                out.insert(norm_root.to_string(), base);
            }
        }
    }
    out
}

fn is_word_boundary_char(prev: char, cur: char) -> bool {
    matches!(prev, '/' | '\\' | '_' | '-' | '.' | ' ')
        || (prev.is_ascii_lowercase() && cur.is_ascii_uppercase())
}

fn strip_separators(s: &str) -> String {
    s.chars()
        .filter(|c| !matches!(c, '_' | '-' | '.' | '/' | '\\' | ' '))
        .collect()
}

fn percent_decode_uri(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn strip_matching_wrappers(mut s: &str) -> &str {
    loop {
        let t = s.trim();
        let next = if (t.starts_with('"') && t.ends_with('"') && t.len() >= 2)
            || (t.starts_with('\'') && t.ends_with('\'') && t.len() >= 2)
            || (t.starts_with('`') && t.ends_with('`') && t.len() >= 2)
            || (t.starts_with('<') && t.ends_with('>') && t.len() >= 2)
        {
            &t[1..t.len() - 1]
        } else {
            return t;
        };
        s = next;
    }
}

pub fn parse_quick_open_input(raw: &str) -> (String, Option<u32>) {
    let trimmed_initial = strip_matching_wrappers(raw);
    if trimmed_initial.is_empty() {
        return (String::new(), None);
    }

    // Strip file:// URI prefix (including optional localhost host & percent-encoding) — UTF-8 safe
    let owned_decoded: String;
    let mut trimmed = trimmed_initial;
    if trimmed
        .as_bytes()
        .get(..7)
        .map(|b| b.eq_ignore_ascii_case(b"file://"))
        .unwrap_or(false)
    {
        let mut rest = &trimmed[7..];
        if rest
            .as_bytes()
            .get(..9)
            .map(|b| b.eq_ignore_ascii_case(b"localhost"))
            .unwrap_or(false)
            && rest.as_bytes().get(9) == Some(&b'/')
        {
            rest = &rest[9..];
        }
        owned_decoded = percent_decode_uri(rest);
        let decoded = owned_decoded.as_str();
        let cleaned = if decoded.len() >= 4
            && decoded.as_bytes()[0] == b'/'
            && decoded.as_bytes()[1].is_ascii_alphabetic()
            && decoded.as_bytes()[2] == b':'
        {
            &decoded[1..]
        } else {
            decoded
        };
        trimmed = cleaned.trim();
    }

    // 1. path#L45, path#L45-L60, path#45, or in-progress trailing # / #L
    if let Some(hash_idx) = trimmed.rfind('#') {
        let frag = &trimmed[hash_idx + 1..];
        let path_part = &trimmed[..hash_idx];
        if !path_part.is_empty() {
            if frag.is_empty() || frag.eq_ignore_ascii_case("l") {
                return (path_part.trim().to_string(), None);
            }
            if frag.starts_with('L') || frag.starts_with('l') {
                let digits: String = frag[1..].chars().take_while(|c| c.is_ascii_digit()).collect();
                if let Ok(line_num) = digits.parse::<u32>() {
                    if line_num > 0 {
                        return (path_part.trim().to_string(), Some(line_num));
                    }
                }
            } else if frag.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(line_num) = frag.parse::<u32>() {
                    if line_num > 0 {
                        return (path_part.trim().to_string(), Some(line_num));
                    }
                }
            }
        }
    }

    // 2. path(45,12) or path(45)
    if trimmed.ends_with(')') {
        if let Some(open_idx) = trimmed.rfind('(') {
            let inner = &trimmed[open_idx + 1..trimmed.len() - 1];
            let path_part = &trimmed[..open_idx];
            if !path_part.is_empty() {
                let first = inner.split(',').next().unwrap_or("").trim();
                let second_ok = inner
                    .split(',')
                    .nth(1)
                    .map(|c| c.trim().bytes().all(|b| b.is_ascii_digit()) && !c.trim().is_empty())
                    .unwrap_or(true);
                let only_two = inner.split(',').count() <= 2;
                if only_two
                    && second_ok
                    && !first.is_empty()
                    && first.bytes().all(|b| b.is_ascii_digit())
                {
                    if let Ok(line_num) = first.parse::<u32>() {
                        if line_num > 0 {
                            return (path_part.trim().to_string(), Some(line_num));
                        }
                    }
                }
            }
        }
    }

    // Strip in-progress trailing colon (e.g. "App.tsx:" or "App.tsx:45:"), preserving bare "C:"
    while trimmed.ends_with(':') {
        let is_win_drive = trimmed.len() == 2 && trimmed.as_bytes()[0].is_ascii_alphabetic();
        if is_win_drive {
            break;
        }
        trimmed = trimmed[..trimmed.len() - 1].trim_end();
    }

    // 3. path:line:col or path:line
    if let Some(last_colon) = trimmed.rfind(':') {
        let last_part = &trimmed[last_colon + 1..];
        let before_last = &trimmed[..last_colon];
        if !before_last.is_empty()
            && !last_part.is_empty()
            && last_part.bytes().all(|b| b.is_ascii_digit())
            && !before_last.ends_with('/')
            && !before_last.ends_with('\\')
        {
            if let Some(prev_colon) = before_last.rfind(':') {
                let mid_part = &before_last[prev_colon + 1..];
                let path_part = &before_last[..prev_colon];
                if !path_part.is_empty()
                    && !mid_part.is_empty()
                    && mid_part.bytes().all(|b| b.is_ascii_digit())
                    && !path_part.ends_with('/')
                    && !path_part.ends_with('\\')
                {
                    if let Ok(line_num) = mid_part.parse::<u32>() {
                        if line_num > 0 {
                            return (path_part.trim().to_string(), Some(line_num));
                        }
                    }
                }
            }
            if let Ok(line_num) = last_part.parse::<u32>() {
                if line_num > 0 {
                    return (before_last.trim().to_string(), Some(line_num));
                }
            }
        }
    }

    (trimmed.to_string(), None)
}

struct ParsedToken {
    lower: String,
    lower_chars: Vec<char>,
    stripped: String,
    has_slash: bool,
    has_dot: bool,
    git_alt_lower: Option<String>,
}

fn precompute_tokens(query: &str) -> Vec<ParsedToken> {
    query
        .split_whitespace()
        .filter_map(|raw| {
            let unquoted = raw.trim_matches(|c| matches!(c, '"' | '\'' | '`'));
            if unquoted.is_empty() {
                return None;
            }
            let normalized = unquoted.replace('\\', "/");
            let mut trimmed = normalized.as_str();
            while let Some(rest) = trimmed.strip_prefix("./") {
                trimmed = rest;
            }
            if trimmed.is_empty() {
                return None;
            }
            let lower = trimmed.to_lowercase();
            let stripped = strip_separators(&lower);
            let lower_chars = lower.chars().collect();
            let git_alt_lower = if lower.len() > 2
                && (lower.starts_with("a/") || lower.starts_with("b/"))
            {
                Some(lower[2..].to_string())
            } else {
                None
            };
            Some(ParsedToken {
                has_slash: lower.contains('/'),
                has_dot: lower.contains('.'),
                lower,
                lower_chars,
                stripped,
                git_alt_lower,
            })
        })
        .collect()
}

fn is_subsequence_chars(needle: &[char], hay: &[char]) -> bool {
    if needle.is_empty() {
        return true;
    }
    let mut ni = 0usize;
    for &ch in hay {
        if ch == needle[ni] {
            ni += 1;
            if ni == needle.len() {
                return true;
            }
        }
    }
    false
}

fn is_subsequence_str(needle: &[char], hay: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    let mut ni = 0usize;
    for ch in hay.chars() {
        if ch == needle[ni] {
            ni += 1;
            if ni == needle.len() {
                return true;
            }
        }
    }
    false
}

fn fuzzy_match_score(needle: &str, orig: &str, lower: &str) -> Option<(i32, Vec<usize>)> {
    let n_chars: Vec<char> = needle.chars().collect();
    if n_chars.is_empty() {
        return Some((0, Vec::new()));
    }
    let l_chars: Vec<char> = lower.chars().collect();
    let o_chars: Vec<char> = orig.chars().collect();
    if !is_subsequence_chars(&n_chars, &l_chars) {
        return None;
    }

    let mut score = 0i32;
    let mut hits = Vec::with_capacity(n_chars.len());
    let mut search_from = 0usize;
    let mut prev_idx: Option<usize> = None;

    // Precompute the rightmost index at which each needle char can match so the
    // boundary lookahead below stays O(|needle| + |hay|) instead of quadratic.
    let mut max_pos = vec![0usize; n_chars.len()];
    let mut hi = l_chars.len();
    for qi in (0..n_chars.len()).rev() {
        let target = n_chars[qi];
        while hi > 0 && l_chars[hi - 1] != target {
            hi -= 1;
        }
        if hi == 0 {
            return None;
        }
        hi -= 1;
        max_pos[qi] = hi;
    }

    for (qi, &nc) in n_chars.iter().enumerate() {
        let limit = max_pos[qi];
        let mut found: Option<usize> = None;
        let mut best_boundary: Option<usize> = None;
        for idx in search_from..=limit {
            if l_chars[idx] == nc {
                if found.is_none() {
                    found = Some(idx);
                }
                let is_boundary = idx == 0
                    || (idx < o_chars.len()
                        && idx > 0
                        && is_word_boundary_char(o_chars[idx - 1], o_chars[idx]));
                let is_consec = prev_idx.map(|p| idx == p + 1).unwrap_or(false);
                if is_consec || is_boundary {
                    best_boundary = Some(idx);
                    break;
                }
            }
        }
        let chosen = best_boundary.or(found)?;
        hits.push(chosen);
        score += 10;
        if let Some(p) = prev_idx {
            if chosen == p + 1 {
                score += 18;
            } else {
                let gap = (chosen - p - 1).min(20) as i32;
                score -= gap;
            }
        } else if chosen == 0 {
            score += 20;
        }
        if chosen > 0 && chosen < o_chars.len() && is_word_boundary_char(o_chars[chosen - 1], o_chars[chosen]) {
            score += 14;
        }
        prev_idx = Some(chosen);
        search_from = chosen + 1;
    }

    Some((score, hits))
}

fn find_substring_hits(hay_lower: &str, needle_lower: &str) -> Option<(usize, Vec<usize>)> {
    let byte_pos = hay_lower.find(needle_lower)?;
    let char_start = hay_lower[..byte_pos].chars().count();
    let char_len = needle_lower.chars().count();
    let hits = (char_start..char_start + char_len).collect();
    Some((char_start, hits))
}

fn has_path_boundary_suffix(hay: &str, needle: &str) -> bool {
    if hay.len() <= needle.len() || !hay.ends_with(needle) {
        return false;
    }
    let boundary_idx = hay.len() - needle.len() - 1;
    hay.as_bytes().get(boundary_idx) == Some(&b'/')
}

fn score_token_fast(tok: &ParsedToken, item: &IndexedFileEntry, include_project: bool) -> Option<i32> {
    let q = &tok.lower;

    // 1. Exact filename match
    if item.base_lower == *q {
        return Some(1200);
    }

    // 2. Prefix / substring in filename
    if let Some(pos) = item.base_lower.find(q.as_str()) {
        let mut s = if pos == 0 { 920 } else { 700 - (pos.min(40) as i32) * 3 };
        if tok.has_dot && item.base_lower.ends_with(q.as_str()) {
            s += 90;
        }
        s -= item.base.len().min(60) as i32;
        return Some(s);
    }

    // 3. Stripped separator match in filename (e.g. "AuditLogTracker" -> "audit_log_tracker.rb")
    if !tok.stripped.is_empty() && item.base_stripped.contains(tok.stripped.as_str()) {
        let pos = item.base_stripped.find(tok.stripped.as_str()).unwrap_or(0);
        let mut s = 620 - (pos.min(30) as i32) * 4 - (item.base.len().min(60) as i32);
        if pos == 0 {
            s += 80;
        }
        return Some(s);
    }

    // 3b. Exact or boundary-suffix match for explicit/pasted paths (absolute paths, cross-clone paths)
    if tok.has_slash {
        if item.rel_lower == *q
            || item.abs_lower == *q
            || (include_project && item.full_lower == *q)
        {
            return Some(1300);
        }
        if has_path_boundary_suffix(&item.abs_lower, q)
            || has_path_boundary_suffix(q, &item.rel_lower)
        {
            return Some(1150 - (item.rel_path.len().min(80) as i32));
        }
    }

    // 4. Explicit path, dir, or (multi-project only) project substring match
    let path_hay = if include_project {
        item.full_lower.as_str()
    } else {
        item.rel_lower.as_str()
    };
    if tok.has_slash
        || item.dir_lower.contains(q.as_str())
        || (include_project && item.project_lower.contains(q.as_str()))
    {
        if let Some(pos) = path_hay.find(q.as_str()) {
            return Some(440 - (pos.min(60) as i32) * 2 - (item.rel_path.len().min(80) as i32));
        }
    }
    if tok.has_slash {
        if let Some(pos) = item.abs_lower.find(q.as_str()) {
            return Some(410 - (pos.min(60) as i32) - (item.rel_path.len().min(80) as i32));
        }
        if let Some(ref alt) = tok.git_alt_lower {
            if item.rel_lower == *alt {
                return Some(1250);
            }
            if let Some(pos) = item.rel_lower.find(alt.as_str()) {
                return Some(430 - (pos.min(60) as i32) * 2 - (item.rel_path.len().min(80) as i32));
            }
        }
    }

    // 5. Stripped separator match across path (excluding project name in single-project mode)
    let path_stripped = if include_project {
        item.full_stripped.as_str()
    } else {
        item.rel_stripped.as_str()
    };
    if !tok.stripped.is_empty() && path_stripped.contains(tok.stripped.as_str()) {
        let pos = path_stripped.find(tok.stripped.as_str()).unwrap_or(0);
        return Some(360 - (pos.min(60) as i32) * 2 - (item.rel_path.len().min(80) as i32));
    }

    // 6. Fuzzy subsequence in filename first (zero-alloc prefilter)
    if is_subsequence_str(&tok.lower_chars, &item.base_lower) {
        if let Some((fscore, _)) = fuzzy_match_score(q, &item.base, &item.base_lower) {
            return Some(300 + fscore - (item.base.len().min(60) as i32));
        }
    }

    // 7. Fuzzy subsequence on path (excluding project name in single-project mode)
    if tok.lower_chars.len() >= 2 && is_subsequence_str(&tok.lower_chars, path_hay) {
        if let Some((fscore, _)) = fuzzy_match_score(q, &item.rel_path, &item.rel_lower) {
            return Some(80 + fscore - (item.rel_path.len().min(80) as i32));
        }
        return Some(60 - (item.rel_path.len().min(60) as i32));
    }

    None
}

fn score_entry_fast(
    tokens: &[ParsedToken],
    item: &IndexedFileEntry,
    is_active: bool,
    is_open: bool,
    recent_rank: i32,
    include_project: bool,
) -> Option<i32> {
    let mut total = 0i32;
    for tok in tokens {
        let s = score_token_fast(tok, item, include_project)?;
        total += s;
    }

    if is_open {
        total += 110;
    }
    if recent_rank >= 0 {
        total += (85 - recent_rank * 4).max(15);
    }
    if is_active {
        total -= 10;
    }
    if item.is_vendor_like {
        total -= 120;
    }

    Some(total)
}

fn map_rel_hit_to_dir_base(
    ri: usize,
    dir_char_len: usize,
    has_dir: bool,
    dir_set: &mut HashSet<usize>,
    base_set: &mut HashSet<usize>,
) {
    if !has_dir {
        base_set.insert(ri);
    } else if ri < dir_char_len {
        dir_set.insert(ri);
    } else if ri > dir_char_len {
        base_set.insert(ri - dir_char_len - 1);
    }
}

fn compute_highlights(
    tokens: &[ParsedToken],
    item: &IndexedFileEntry,
    include_project: bool,
) -> (Vec<usize>, Vec<usize>, Vec<usize>) {
    let mut proj_set: HashSet<usize> = HashSet::new();
    let mut base_set: HashSet<usize> = HashSet::new();
    let mut dir_set: HashSet<usize> = HashSet::new();
    let has_dir = !item.dir.is_empty();
    let dir_char_len = item.dir_lower.chars().count();
    let proj_char_len = item.project_lower.chars().count();

    for tok in tokens {
        let q = tok.lower.as_str();
        if !tok.has_slash {
            if let Some((_, hits)) = find_substring_hits(&item.base_lower, q) {
                for h in hits {
                    base_set.insert(h);
                }
                continue;
            }
            if !tok.stripped.is_empty() {
                if let Some(byte_start) = item.base_stripped.find(tok.stripped.as_str()) {
                    let char_start = item.base_stripped[..byte_start].chars().count();
                    let char_len = tok.stripped.chars().count();
                    let mut non_sep_idx = 0usize;
                    for (bi, ch) in item.base_lower.chars().enumerate() {
                        if matches!(ch, '_' | '-' | '.' | '/' | '\\' | ' ') {
                            continue;
                        }
                        if non_sep_idx >= char_start && non_sep_idx < char_start + char_len {
                            base_set.insert(bi);
                        }
                        non_sep_idx += 1;
                        if non_sep_idx >= char_start + char_len {
                            break;
                        }
                    }
                    continue;
                }
            }
        }

        // Cross-boundary rel_path substring match (e.g. "components/FileTree", "src/App.tsx", or "a/src/App.tsx")
        let rel_hits_opt = find_substring_hits(&item.rel_lower, q).or_else(|| {
            tok.git_alt_lower
                .as_deref()
                .and_then(|alt| find_substring_hits(&item.rel_lower, alt))
        });
        if let Some((_, hits)) = rel_hits_opt {
            for ri in hits {
                map_rel_hit_to_dir_base(ri, dir_char_len, has_dir, &mut dir_set, &mut base_set);
            }
            continue;
        }

        if include_project {
            if let Some((_, hits)) = find_substring_hits(&item.full_lower, q) {
                for fi in hits {
                    if fi < proj_char_len {
                        proj_set.insert(fi);
                    } else if fi > proj_char_len {
                        map_rel_hit_to_dir_base(
                            fi - proj_char_len - 1,
                            dir_char_len,
                            has_dir,
                            &mut dir_set,
                            &mut base_set,
                        );
                    }
                }
                continue;
            }
            if let Some((_, hits)) = find_substring_hits(&item.project_lower, q) {
                for h in hits {
                    proj_set.insert(h);
                }
            }
        }

        // Pasted absolute path / cross-clone suffix match: highlight matching tail in rel_path
        if tok.has_slash
            && (has_path_boundary_suffix(q, &item.rel_lower)
                || has_path_boundary_suffix(&item.abs_lower, q)
                || item.abs_lower == *q)
        {
            let rel_len = item.rel_lower.chars().count();
            let q_len = q.chars().count();
            let start = if has_path_boundary_suffix(q, &item.rel_lower) || item.abs_lower == *q {
                0
            } else {
                rel_len.saturating_sub(q_len)
            };
            for ri in start..rel_len {
                map_rel_hit_to_dir_base(ri, dir_char_len, has_dir, &mut dir_set, &mut base_set);
            }
            continue;
        }

        if let Some((_, hits)) = find_substring_hits(&item.dir_lower, q) {
            for h in hits {
                dir_set.insert(h);
            }
            continue;
        }
        if let Some((_, hits)) = fuzzy_match_score(q, &item.base, &item.base_lower) {
            for h in hits {
                base_set.insert(h);
            }
        } else if let Some((_, hits)) = fuzzy_match_score(q, &item.dir, &item.dir_lower) {
            for h in hits {
                dir_set.insert(h);
            }
        } else if let Some((_, hits)) = fuzzy_match_score(q, &item.rel_path, &item.rel_lower) {
            for ri in hits {
                map_rel_hit_to_dir_base(ri, dir_char_len, has_dir, &mut dir_set, &mut base_set);
            }
        }
    }

    let mut p: Vec<usize> = proj_set.into_iter().collect();
    let mut b: Vec<usize> = base_set.into_iter().collect();
    let mut d: Vec<usize> = dir_set.into_iter().collect();
    p.sort_unstable();
    b.sort_unstable();
    d.sort_unstable();
    (p, b, d)
}

fn build_bucket(root: String, label: String, rel_files: Vec<String>) -> RootBucket {
    let norm_root = normalize_key(&root);
    let mut entries = Vec::with_capacity(rel_files.len());
    let mut keys = HashSet::with_capacity(rel_files.len());
    for rel in rel_files {
        let entry = IndexedFileEntry::new(&root, rel, label.clone());
        if keys.insert(entry.norm_key.clone()) {
            entries.push(entry);
        }
    }
    RootBucket {
        root,
        norm_root,
        label,
        entries,
        keys,
    }
}

pub fn path_is_inside_ignored_dir(rel: &str) -> bool {
    let p = Path::new(rel);
    let mut partial = PathBuf::new();
    let mut comps = p.components().peekable();
    while let Some(c) = comps.next() {
        let is_last = comps.peek().is_none();
        if let std::path::Component::Normal(os_name) = c {
            let name = os_name.to_string_lossy();
            partial.push(os_name);
            if is_last {
                if is_ignored_file_name(name.as_ref()) {
                    return true;
                }
            } else if is_ignored_dir_path(&partial, name.as_ref()) {
                return true;
            }
        }
    }
    false
}

impl QuickOpenIndexState {
    pub async fn sync_roots(
        &self,
        roots: Vec<String>,
        max_files_per_root: usize,
    ) -> Result<QuickOpenStats, String> {
        let mut seen_norm: HashSet<String> = HashSet::new();
        let mut valid_roots: Vec<(String, String)> = Vec::new();
        for r in roots {
            if r.trim().is_empty() {
                continue;
            }
            let nr = normalize_key(&r);
            if seen_norm.insert(nr.clone()) {
                valid_roots.push((nr, r));
            }
        }
        let valid_norm_order: Vec<String> = valid_roots.iter().map(|(nr, _)| nr.clone()).collect();
        let valid_set: HashSet<String> = seen_norm;

        let to_scan: Vec<(String, String)> = {
            let mut inner = self
                .inner
                .write()
                .map_err(|_| "QuickOpen index lock poisoned".to_string())?;
            inner.roots_order = valid_norm_order;
            inner.buckets.retain(|k, _| valid_set.contains(k));
            let missing: Vec<(String, String)> = valid_roots
                .into_iter()
                .filter(|(nr, _)| !inner.buckets.contains_key(nr))
                .collect();
            if missing.is_empty() {
                inner.recompute_labels();
                return Ok(inner.stats());
            }
            missing
        };

        let scanned = tokio::task::spawn_blocking(move || {
            to_scan
                .into_iter()
                .map(|(nr, root)| {
                    let files = scan_workspace_files_sync(Path::new(&root), max_files_per_root);
                    (nr, root, files)
                })
                .collect::<Vec<_>>()
        })
        .await
        .map_err(|e| format!("QuickOpen sync failed: {}", e))?;

        let mut inner = self
            .inner
            .write()
            .map_err(|_| "QuickOpen index lock poisoned".to_string())?;
        let active_set: HashSet<String> = inner.roots_order.iter().cloned().collect();
        for (nr, root, files) in scanned {
            if !active_set.contains(&nr) {
                continue;
            }
            let label = path_basename(&root);
            inner
                .buckets
                .insert(nr, build_bucket(root, label, files));
        }
        inner.recompute_labels();
        Ok(inner.stats())
    }

    pub async fn rescan_roots(
        &self,
        roots: Vec<String>,
        max_files_per_root: usize,
    ) -> Result<QuickOpenStats, String> {
        let mut seen_norm: HashSet<String> = HashSet::new();
        let mut targets: Vec<(String, String)> = Vec::new();
        for r in roots {
            if r.trim().is_empty() {
                continue;
            }
            let nr = normalize_key(&r);
            if seen_norm.insert(nr.clone()) {
                targets.push((nr, r));
            }
        }
        if targets.is_empty() {
            let inner = self
                .inner
                .read()
                .map_err(|_| "QuickOpen index lock poisoned".to_string())?;
            return Ok(inner.stats());
        }

        let scanned = tokio::task::spawn_blocking(move || {
            targets
                .into_iter()
                .map(|(nr, root)| {
                    let files = scan_workspace_files_sync(Path::new(&root), max_files_per_root);
                    (nr, root, files)
                })
                .collect::<Vec<_>>()
        })
        .await
        .map_err(|e| format!("QuickOpen rescan failed: {}", e))?;

        let mut inner = self
            .inner
            .write()
            .map_err(|_| "QuickOpen index lock poisoned".to_string())?;
        let active_set: HashSet<String> = inner.roots_order.iter().cloned().collect();
        for (nr, root, files) in scanned {
            if !active_set.contains(&nr) {
                continue;
            }
            let label = inner
                .labels
                .get(&nr)
                .cloned()
                .unwrap_or_else(|| path_basename(&root));
            inner
                .buckets
                .insert(nr, build_bucket(root, label, files));
        }
        inner.recompute_labels();
        Ok(inner.stats())
    }

    pub fn apply_fs_changes(
        &self,
        upsert_files: &[String],
        removed_paths: &[String],
        content_paths: &[String],
    ) -> bool {
        if upsert_files.is_empty() && removed_paths.is_empty() && content_paths.is_empty() {
            return false;
        }

        // Snapshot root metadata under a brief read lock so disk stats run without holding write lock
        let root_keys: Vec<(String, String)> = {
            let Ok(inner) = self.inner.read() else {
                return false;
            };
            let mut rk: Vec<(String, String)> = inner
                .buckets
                .values()
                .map(|b| (b.root.clone(), b.norm_root.clone()))
                .collect();
            // Sort longest-first (apply_fs_changes inserts into ALL matching monorepo roots)
            rk.sort_by(|a, b| b.1.len().cmp(&a.1.len()));
            rk
        };

        if root_keys.is_empty() {
            return !upsert_files.is_empty() || !removed_paths.is_empty();
        }

        let mut to_insert: Vec<(String, String, String)> = Vec::new();
        for abs in upsert_files.iter().chain(content_paths.iter()) {
            let norm_abs = normalize_key(abs);
            let mut matched_roots: Vec<(&String, String)> = Vec::new();
            for (owner_root, owner_norm) in &root_keys {
                if !norm_path_is_under_root(&norm_abs, owner_norm) {
                    continue;
                }
                let Some(rel) = extract_rel_under_root(abs, owner_root) else {
                    continue;
                };
                if rel.is_empty() || path_is_inside_ignored_dir(&rel) {
                    continue;
                }
                matched_roots.push((owner_norm, rel));
            }
            if matched_roots.is_empty() || !Path::new(abs).is_file() {
                continue;
            }
            for (owner_norm, rel) in matched_roots {
                to_insert.push((owner_norm.clone(), norm_abs.clone(), rel));
            }
        }

        let removed_keys: Vec<String> = removed_paths.iter().map(|p| normalize_key(p)).collect();

        if removed_keys.is_empty() && to_insert.is_empty() {
            return false;
        }

        let Ok(mut inner) = self.inner.write() else {
            return false;
        };

        let mut mutated = false;

        if !removed_keys.is_empty() {
            for bucket in inner.buckets.values_mut() {
                bucket.entries.retain(|entry| {
                    let should_remove = removed_keys.iter().any(|rk| {
                        entry.norm_key == *rk || norm_path_is_under_root(&entry.norm_key, rk)
                    });
                    if should_remove {
                        if bucket.keys.remove(&entry.norm_key) {
                            mutated = true;
                        }
                        false
                    } else {
                        true
                    }
                });
            }
        }

        for (owner_norm, norm_abs, rel) in to_insert {
            if let Some(bucket) = inner.buckets.get_mut(&owner_norm) {
                if bucket.keys.contains(&norm_abs) {
                    continue;
                }
                let entry = IndexedFileEntry::new(&bucket.root, rel, bucket.label.clone());
                if bucket.keys.insert(entry.norm_key.clone()) {
                    bucket.entries.push(entry);
                    mutated = true;
                }
            }
        }

        mutated
    }

    pub fn query(
        &self,
        query: &str,
        scope_root: Option<&str>,
        open_paths: &[String],
        recent_paths: &[String],
        active_path: Option<&str>,
        limit: usize,
    ) -> QuickOpenQueryResult {
        let max_items = limit.clamp(1, 200);
        let (file_query, target_line) = parse_quick_open_input(query);

        let Ok(inner) = self.inner.read() else {
            return QuickOpenQueryResult {
                items: Vec::new(),
                total_indexed: 0,
                target_line,
                distinct_projects: 0,
            };
        };

        let norm_scope = scope_root
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(normalize_key);

        let mut scoped_buckets: Vec<&RootBucket> = Vec::new();
        for norm_root in &inner.roots_order {
            if let Some(bucket) = inner.buckets.get(norm_root) {
                if let Some(ref ns) = norm_scope {
                    if &bucket.norm_root != ns {
                        continue;
                    }
                }
                scoped_buckets.push(bucket);
            }
        }

        let distinct_projects = scoped_buckets.len();
        let multi_bucket = distinct_projects > 1;
        let open_set: HashSet<String> = open_paths.iter().map(|p| normalize_key(p)).collect();
        let mut recent_map: HashMap<String, i32> = HashMap::new();
        for (idx, p) in recent_paths.iter().enumerate() {
            recent_map.entry(normalize_key(p)).or_insert(idx as i32);
        }
        let active_key = active_path.map(normalize_key);

        // Deduplicate entries across nested monorepo roots
        let mut seen_keys: HashSet<String> = HashSet::new();
        let mut total_indexed = 0usize;
        if multi_bucket {
            for b in &scoped_buckets {
                for e in &b.entries {
                    if seen_keys.insert(e.norm_key.clone()) {
                        total_indexed += 1;
                    }
                }
            }
            seen_keys.clear();
        } else {
            total_indexed = scoped_buckets.iter().map(|b| b.entries.len()).sum();
        }

        // Collect unindexed open tabs (e.g. .env or files in gitignored/external paths)
        let mut indexed_keys_for_open: HashSet<&str> = HashSet::new();
        for b in &scoped_buckets {
            for k in &b.keys {
                indexed_keys_for_open.insert(k.as_str());
            }
        }
        let mut root_lookup: Vec<(&str, &str, &str)> = scoped_buckets
            .iter()
            .map(|b| (b.root.as_str(), b.norm_root.as_str(), b.label.as_str()))
            .collect();
        root_lookup.sort_by(|a, b| b.1.len().cmp(&a.1.len()));

        let mut extra_open_entries: Vec<IndexedFileEntry> = Vec::new();
        let mut seen_extra: HashSet<String> = HashSet::new();
        for p in open_paths {
            let trimmed = p.trim();
            if trimmed.is_empty() {
                continue;
            }
            let nk = normalize_key(trimmed);
            if indexed_keys_for_open.contains(nk.as_str()) || !seen_extra.insert(nk.clone()) {
                continue;
            }
            if let Some((root, _, label)) = root_lookup
                .iter()
                .find(|(_, nr, _)| norm_path_is_under_root(&nk, nr))
            {
                extra_open_entries.push(IndexedFileEntry::from_abs_path(
                    trimmed.to_string(),
                    Some(root),
                    Some((*label).to_string()),
                ));
            } else if norm_scope.is_none() {
                extra_open_entries.push(IndexedFileEntry::from_abs_path(
                    trimmed.to_string(),
                    None,
                    None,
                ));
            }
        }

        if file_query.is_empty() {
            let mut recent_non_active: Vec<(&IndexedFileEntry, bool, i32)> = Vec::new();
            let mut open_other: Vec<(&IndexedFileEntry, bool, i32)> = Vec::new();
            let mut active_item: Option<(&IndexedFileEntry, bool, i32)> = None;
            let mut rest: Vec<(&IndexedFileEntry, bool, i32)> = Vec::new();

            let iter_all = scoped_buckets
                .iter()
                .flat_map(|b| b.entries.iter())
                .chain(extra_open_entries.iter());
            for entry in iter_all {
                if multi_bucket && !seen_keys.insert(entry.norm_key.clone()) {
                    continue;
                }
                let is_active = active_key.as_deref() == Some(entry.norm_key.as_str());
                let is_open = open_set.contains(&entry.norm_key);
                let recent_rank = recent_map.get(&entry.norm_key).copied().unwrap_or(-1);
                if is_active {
                    active_item = Some((entry, is_open, recent_rank));
                } else if recent_rank >= 0 {
                    recent_non_active.push((entry, is_open, recent_rank));
                } else if is_open {
                    open_other.push((entry, is_open, recent_rank));
                } else if rest.len() < max_items {
                    rest.push((entry, false, -1));
                }
            }
            recent_non_active.sort_by_key(|x| x.2);

            let mut combined = Vec::with_capacity(max_items);
            for item in recent_non_active
                .into_iter()
                .chain(open_other)
                .chain(active_item)
                .chain(rest)
                .take(max_items)
            {
                let (e, is_open, recent_rank) = item;
                combined.push(QuickOpenMatchItem {
                    abs_path: e.abs_path.clone(),
                    rel_path: e.rel_path.clone(),
                    project_name: e.project_name.clone(),
                    base: e.base.clone(),
                    dir: e.dir.clone(),
                    is_open,
                    recent_rank,
                    project_hits: Vec::new(),
                    base_hits: Vec::new(),
                    dir_hits: Vec::new(),
                });
            }
            return QuickOpenQueryResult {
                items: combined,
                total_indexed,
                target_line,
                distinct_projects,
            };
        }

        let tokens = precompute_tokens(&file_query);
        if tokens.is_empty() {
            return QuickOpenQueryResult {
                items: Vec::new(),
                total_indexed,
                target_line,
                distinct_projects,
            };
        }

        let mut top: Vec<(&IndexedFileEntry, i32, bool, i32)> = Vec::with_capacity(max_items + 1);
        let iter_all = scoped_buckets
            .iter()
            .flat_map(|b| b.entries.iter())
            .chain(extra_open_entries.iter());
        for entry in iter_all {
            if multi_bucket && !seen_keys.insert(entry.norm_key.clone()) {
                continue;
            }
            let is_active = active_key.as_deref() == Some(entry.norm_key.as_str());
            let is_open = open_set.contains(&entry.norm_key);
            let recent_rank = recent_map.get(&entry.norm_key).copied().unwrap_or(-1);
            let Some(score) = score_entry_fast(&tokens, entry, is_active, is_open, recent_rank, multi_bucket)
            else {
                continue;
            };
            if top.len() == max_items && score <= top[max_items - 1].1 {
                continue;
            }
            let pos = top.partition_point(|x| x.1 >= score);
            top.insert(pos, (entry, score, is_open, recent_rank));
            if top.len() > max_items {
                top.pop();
            }
        }

        let items = top
            .into_iter()
            .map(|(entry, _, is_open, recent_rank)| {
                let (project_hits, base_hits, dir_hits) =
                    compute_highlights(&tokens, entry, multi_bucket);
                QuickOpenMatchItem {
                    abs_path: entry.abs_path.clone(),
                    rel_path: entry.rel_path.clone(),
                    project_name: entry.project_name.clone(),
                    base: entry.base.clone(),
                    dir: entry.dir.clone(),
                    is_open,
                    recent_rank,
                    project_hits,
                    base_hits,
                    dir_hits,
                }
            })
            .collect();

        QuickOpenQueryResult {
            items,
            total_indexed,
            target_line,
            distinct_projects,
        }
    }
}

pub async fn quick_open_sync_roots_with_state(
    state: &QuickOpenIndexState,
    roots: Vec<String>,
    max_files_per_root: Option<usize>,
) -> Result<QuickOpenStats, String> {
    state
        .sync_roots(roots, max_files_per_root.unwrap_or(DEFAULT_MAX_FILES_PER_ROOT))
        .await
}

#[tauri::command]
pub async fn quick_open_sync_roots(
    state: State<'_, QuickOpenIndexState>,
    roots: Vec<String>,
    max_files_per_root: Option<usize>,
) -> Result<QuickOpenStats, String> {
    quick_open_sync_roots_with_state(&state, roots, max_files_per_root).await
}

pub async fn quick_open_rescan_roots_with_state(
    state: &QuickOpenIndexState,
    roots: Vec<String>,
    max_files_per_root: Option<usize>,
) -> Result<QuickOpenStats, String> {
    state
        .rescan_roots(roots, max_files_per_root.unwrap_or(DEFAULT_MAX_FILES_PER_ROOT))
        .await
}

#[tauri::command]
pub async fn quick_open_rescan_roots(
    state: State<'_, QuickOpenIndexState>,
    roots: Vec<String>,
    max_files_per_root: Option<usize>,
) -> Result<QuickOpenStats, String> {
    quick_open_rescan_roots_with_state(&state, roots, max_files_per_root).await
}

pub async fn quick_open_query_with_state(
    state: &QuickOpenIndexState,
    query: String,
    scope_root: Option<String>,
    open_paths: Option<Vec<String>>,
    recent_paths: Option<Vec<String>>,
    active_path: Option<String>,
    limit: Option<usize>,
) -> Result<QuickOpenQueryResult, String> {
    let cloned = state.clone();
    tokio::task::spawn_blocking(move || {
        cloned.query(
            &query,
            scope_root.as_deref(),
            open_paths.as_deref().unwrap_or(&[]),
            recent_paths.as_deref().unwrap_or(&[]),
            active_path.as_deref(),
            limit.unwrap_or(DEFAULT_QUERY_LIMIT),
        )
    })
    .await
    .map_err(|e| format!("QuickOpen query failed: {}", e))
}

#[tauri::command]
pub async fn quick_open_query(
    state: State<'_, QuickOpenIndexState>,
    query: String,
    scope_root: Option<String>,
    open_paths: Option<Vec<String>>,
    recent_paths: Option<Vec<String>>,
    active_path: Option<String>,
    limit: Option<usize>,
) -> Result<QuickOpenQueryResult, String> {
    quick_open_query_with_state(
        &state,
        query,
        scope_root,
        open_paths,
        recent_paths,
        active_path,
        limit,
    )
    .await
}
