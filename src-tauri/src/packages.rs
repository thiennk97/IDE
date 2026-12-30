use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

const MAX_PACKAGE_FILE_BYTES: u64 = 2 * 1024 * 1024; // 2MB per theme/icon JSON

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomPackageFile {
    pub id: String,
    pub file_name: String,
    pub path: String,
    pub raw_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackagesBundle {
    pub packages_dir: String,
    pub themes_dir: String,
    pub icons_dir: String,
    pub lsp_dir: String,
    pub user_css_path: String,
    pub themes: Vec<CustomPackageFile>,
    pub icon_packs: Vec<CustomPackageFile>,
    pub lsp_configs: Vec<CustomPackageFile>,
    pub user_css: String,
}

pub fn matchbox_home_dir() -> Result<PathBuf, String> {
    let home = crate::deps::home_dir();
    if home.is_empty() {
        return Err("Cannot determine home directory".to_string());
    }
    Ok(PathBuf::from(home).join(".matchbox-ide"))
}

pub fn packages_root_dir() -> Result<PathBuf, String> {
    Ok(matchbox_home_dir()?.join("packages"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserSettingsFile {
    pub path: String,
    pub settings: Value,
}

#[tauri::command]
pub fn settings_load() -> Result<UserSettingsFile, String> {
    let dir = matchbox_home_dir()?;
    settings_load_from_dir(&dir)
}

pub fn settings_load_from_dir(dir: &Path) -> Result<UserSettingsFile, String> {
    fs::create_dir_all(dir)
        .map_err(|e| format!("Cannot create config dir {}: {}", dir.display(), e))?;
    let file_path = dir.join("settings.json");

    if !file_path.exists() {
        let default_json = serde_json::json!({
            "themeName": "mariana",
            "iconPackId": "a-file-icon",
            "uiStyle": "modern",
            "editorFontSize": 14,
            "sidebarFontSize": 11,
            "chatFontSize": 14.5,
            "terminalFontSize": 13,
            "tabSize": 2,
            "wordWrap": false,
            "ruler_enabled": false,
            "ruler_column": 120,
            "auto_complete": true,
            "auto_complete_on_typing": true,
            "auto_complete_delay_ms": 120,
            "auto_complete_max_rendered": 100,
            "autoSaveOnBlur": true,
            "ensure_newline_at_eof_on_save": true,
            "trim_trailing_whitespace_on_save": false,
            "autoApproveAgent": true
        });
        let text = format!(
            "{}\n",
            serde_json::to_string_pretty(&default_json).unwrap_or_else(|_| "{}".to_string())
        );
        let _ = fs::write(&file_path, text);
    }

    let raw = fs::read_to_string(&file_path)
        .map_err(|e| format!("Cannot read {}: {}", file_path.display(), e))?;
    let parsed: Value = serde_json::from_str(&raw).unwrap_or_else(|_| serde_json::json!({}));

    Ok(UserSettingsFile {
        path: file_path.to_string_lossy().to_string(),
        settings: parsed,
    })
}

#[tauri::command]
pub fn settings_save(settings: Value) -> Result<String, String> {
    let dir = matchbox_home_dir()?;
    settings_save_to_dir(&dir, settings)
}

pub fn settings_save_to_dir(dir: &Path, settings: Value) -> Result<String, String> {
    fs::create_dir_all(dir)
        .map_err(|e| format!("Cannot create config dir {}: {}", dir.display(), e))?;
    let file_path = dir.join("settings.json");
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(&settings)
            .map_err(|e| format!("Serialize settings failed: {}", e))?
    );
    fs::write(&file_path, text)
        .map_err(|e| format!("Cannot write {}: {}", file_path.display(), e))?;
    Ok(file_path.to_string_lossy().to_string())
}

pub fn ensure_packages_dirs_in(root: &Path) -> Result<(PathBuf, PathBuf, PathBuf, PathBuf), String> {
    let themes = root.join("themes");
    let icons = root.join("icons");
    let lsp = root.join("lsp");
    let skills = root.join("skills");
    let mcp = root.join("mcp");
    let plugins = root.join("plugins");
    for d in [&themes, &icons, &lsp, &skills, &mcp, &plugins] {
        fs::create_dir_all(d)
            .map_err(|e| format!("Cannot create package dir {}: {}", d.display(), e))?;
    }
    let readme = root.join("README.md");
    if !readme.exists() {
        let guide = r#"# MatchBoxIDE Packages (Sublime-style Extensions)

Drop JSON packages or plugin folders here — no IDE rebuild required!
Editing and saving any file inside this folder auto-reloads Themes, Icon Packs & Custom LSP configs live.

## Folder Structure
- `themes/*.json` or `*.sublime-color-scheme` — Color themes (MatchBox JSON, VS Code Theme JSON, or Sublime Color Scheme).
- `icons/*.json` — File & Folder Icon Packs (folder colors, filename/extension badges, inline SVGs).
- `lsp/*.json` — Custom LSP servers & spellcheckers (e.g. `typos-lsp`, `cspell-lsp`, `pyright`, `rust-analyzer`, `gopls`).
- `skills/<skill-name>/SKILL.md` — Reusable Agent Skills available via `/` in Agent Chat.
- `mcp/*.json` — Drop-in MCP server configs (`{ "mcpServers": { ... } }` or single `{ "id", "command", "args", "env" }`). Open Settings -> MCP Servers -> Lưu & Đồng bộ to sync to Antigravity/Claude/Codex.
- `plugins/<plugin-name>/` — Agent plugins (with `plugin.json` / `skills/` / `rules/` / `lsp.json` / `mcp.json`).
- `user.css` — Optional custom CSS overrides for the IDE UI.
"#;
        let _ = fs::write(&readme, guide.as_bytes());
    }
    Ok((root.to_path_buf(), themes, icons, lsp))
}

fn ensure_packages_dirs() -> Result<(PathBuf, PathBuf, PathBuf, PathBuf), String> {
    let root = packages_root_dir()?;
    ensure_packages_dirs_in(&root)
}

/// Strip JSONC `//` and `/* */` comments and trailing commas so VS Code themes &
/// `.sublime-color-scheme` files parse cleanly as standard JSON.
pub fn strip_jsonc(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;
    let mut in_str = false;
    let mut escape = false;

    while i < len {
        let b = bytes[i];
        if in_str {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            if escape {
                escape = false;
            } else if ch == '\\' {
                escape = true;
            } else if ch == '"' {
                in_str = false;
            }
            i += ch.len_utf8();
            continue;
        }

        if b == b'"' {
            in_str = true;
            out.push('"');
            i += 1;
            continue;
        }

        if b == b'/' && i + 1 < len && bytes[i + 1] == b'/' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(len);
            continue;
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    // Remove trailing commas before `}` or `]` outside strings
    let out_bytes = out.as_bytes();
    let olen = out_bytes.len();
    let mut clean = String::with_capacity(olen);
    let mut j = 0;
    in_str = false;
    escape = false;

    while j < olen {
        let ch = out[j..].chars().next().unwrap();
        if in_str {
            clean.push(ch);
            if escape {
                escape = false;
            } else if ch == '\\' {
                escape = true;
            } else if ch == '"' {
                in_str = false;
            }
            j += ch.len_utf8();
            continue;
        }

        if ch == '"' {
            in_str = true;
            clean.push(ch);
            j += 1;
            continue;
        }

        if ch == ',' {
            let mut k = j + 1;
            while k < olen && out_bytes[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < olen && (out_bytes[k] == b'}' || out_bytes[k] == b']') {
                j += 1;
                continue;
            }
        }

        clean.push(ch);
        j += ch.len_utf8();
    }

    clean
}

pub fn sanitize_slug(raw: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            slug.push(lower);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    let trimmed = slug.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "custom-package".to_string()
    } else {
        trimmed
    }
}

pub fn read_package_dir(dir: &Path, allowed_exts: &[&str]) -> Vec<CustomPackageFile> {
    let mut items = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return items;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if meta.len() > MAX_PACKAGE_FILE_BYTES {
            continue;
        }
        let file_name = entry.file_name().to_string_lossy().to_string();
        let lower = file_name.to_ascii_lowercase();
        if !allowed_exts.iter().any(|ext| lower.ends_with(ext)) {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let cleaned = strip_jsonc(&raw);
        if serde_json::from_str::<Value>(&cleaned).is_err() {
            continue;
        }
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&file_name);
        let id = format!("custom:{}", sanitize_slug(stem));
        items.push(CustomPackageFile {
            id,
            file_name,
            path: path.to_string_lossy().to_string(),
            raw_json: cleaned,
        });
    }

    items.sort_by(|a, b| a.file_name.to_lowercase().cmp(&b.file_name.to_lowercase()));
    items
}

pub fn load_bundle_from_root(root_path: &Path) -> Result<PackagesBundle, String> {
    let (root, themes_dir, icons_dir, lsp_dir) = ensure_packages_dirs_in(root_path)?;
    let user_css_path = root.join("user.css");
    let user_css = if user_css_path.is_file() {
        fs::metadata(&user_css_path)
            .ok()
            .filter(|m| m.len() <= 512 * 1024)
            .and_then(|_| fs::read_to_string(&user_css_path).ok())
            .unwrap_or_default()
    } else {
        String::new()
    };

    let themes = read_package_dir(&themes_dir, &[".json", ".sublime-color-scheme"]);
    let icon_packs = read_package_dir(&icons_dir, &[".json"]);
    let lsp_configs = read_package_dir(&lsp_dir, &[".json"]);

    Ok(PackagesBundle {
        packages_dir: root.to_string_lossy().to_string(),
        themes_dir: themes_dir.to_string_lossy().to_string(),
        icons_dir: icons_dir.to_string_lossy().to_string(),
        lsp_dir: lsp_dir.to_string_lossy().to_string(),
        user_css_path: user_css_path.to_string_lossy().to_string(),
        themes,
        icon_packs,
        lsp_configs,
        user_css,
    })
}

fn load_bundle_sync() -> Result<PackagesBundle, String> {
    let root = packages_root_dir()?;
    load_bundle_from_root(&root)
}

pub fn import_package_file(source_path: &str, target_dir: &Path, default_ext: &str) -> Result<String, String> {
    let src = Path::new(source_path);
    if !src.is_file() {
        return Err(format!("File not found: {}", source_path));
    }
    let meta = fs::metadata(src).map_err(|e| format!("Cannot stat {}: {}", source_path, e))?;
    if meta.len() > MAX_PACKAGE_FILE_BYTES {
        return Err("Package file is larger than 2MB".to_string());
    }
    let raw = fs::read_to_string(src).map_err(|e| format!("Cannot read {}: {}", source_path, e))?;
    let cleaned = strip_jsonc(&raw);
    let parsed: Value = serde_json::from_str(&cleaned)
        .map_err(|e| format!("Invalid JSON format: {}", e))?;

    let fallback_stem = src
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("custom");
    let raw_name = parsed["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(fallback_stem);
    let slug = sanitize_slug(raw_name);
    let dest = target_dir.join(format!("{}{}", slug, default_ext));
    fs::write(&dest, raw.as_bytes())
        .map_err(|e| format!("Cannot write {}: {}", dest.display(), e))?;
    Ok(dest.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn packages_list() -> Result<PackagesBundle, String> {
    tokio::task::spawn_blocking(load_bundle_sync)
        .await
        .map_err(|e| format!("packages_list failed: {}", e))?
}

#[tauri::command]
pub async fn packages_import_theme(source_path: String) -> Result<PackagesBundle, String> {
    tokio::task::spawn_blocking(move || {
        let (_, themes_dir, _, _) = ensure_packages_dirs()?;
        let ext = if source_path.to_ascii_lowercase().ends_with(".sublime-color-scheme") {
            ".sublime-color-scheme"
        } else {
            ".json"
        };
        import_package_file(&source_path, &themes_dir, ext)?;
        load_bundle_sync()
    })
    .await
    .map_err(|e| format!("packages_import_theme failed: {}", e))?
}

#[tauri::command]
pub async fn packages_import_icon_pack(source_path: String) -> Result<PackagesBundle, String> {
    tokio::task::spawn_blocking(move || {
        let (_, _, icons_dir, _) = ensure_packages_dirs()?;
        import_package_file(&source_path, &icons_dir, ".json")?;
        load_bundle_sync()
    })
    .await
    .map_err(|e| format!("packages_import_icon_pack failed: {}", e))?
}

#[tauri::command]
pub async fn packages_import_lsp(source_path: String) -> Result<PackagesBundle, String> {
    tokio::task::spawn_blocking(move || {
        let (_, _, _, lsp_dir) = ensure_packages_dirs()?;
        import_package_file(&source_path, &lsp_dir, ".json")?;
        load_bundle_sync()
    })
    .await
    .map_err(|e| format!("packages_import_lsp failed: {}", e))?
}

pub fn create_sample_lsp_in_dir(lsp_dir: &Path) -> Result<String, String> {
    fs::create_dir_all(lsp_dir)
        .map_err(|e| format!("Cannot create LSP dir {}: {}", lsp_dir.display(), e))?;
    let dest = lsp_dir.join("typos-lsp.json");
    if !dest.exists() {
        let sample = r##"{
  // Check chính tả realtime trên mọi file code & markdown (không gạch đỏ nhầm camelCase/snake_case).
  // Cài binary 1 lần:
  //   macOS:   brew install typos-lsp
  //   Cargo:   cargo install typos-lsp
  //   Windows: scoop install typos-lsp   (hoặc tải từ github.com/tekumara/typos-lsp/releases)
  //
  // Ví dụ cấu hình LSP khác (tạo thêm file .json tương tự trong thư mục lsp/):
  //   Python: { "id": "pyright", "name": "Pyright", "command": "pyright-langserver", "args": ["--stdio"], "extensions": [".py"] }
  //   Rust:   { "id": "rust-analyzer", "name": "rust-analyzer", "command": "rust-analyzer", "args": [], "extensions": [".rs"] }
  //   Go:     { "id": "gopls", "name": "gopls", "command": "gopls", "args": [], "extensions": [".go"] }
  "id": "typos-lsp",
  "name": "Typos Spellcheck",
  "command": "typos-lsp",
  "args": [],
  "extensions": ["*"],
  "excludeExtensions": [".lock", ".svg", ".min.js", ".min.css", ".map"],
  "enabled": true
}
"##;
        fs::write(&dest, sample.as_bytes())
            .map_err(|e| format!("Cannot create sample LSP config: {}", e))?;
    }
    Ok(dest.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn packages_create_sample_lsp(preset: Option<String>) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let (_, _, _, lsp_dir) = ensure_packages_dirs()?;
        let _preset = preset.unwrap_or_else(|| "typos-lsp".to_string());
        create_sample_lsp_in_dir(&lsp_dir)
    })
    .await
    .map_err(|e| format!("packages_create_sample_lsp failed: {}", e))?
}

#[tauri::command]
pub async fn packages_create_sample_theme() -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let (_, themes_dir, _, _) = ensure_packages_dirs()?;
        let dest = themes_dir.join("catppuccin-mocha.json");
        if !dest.exists() {
            let sample = r##"{
  "name": "Catppuccin Mocha",
  "type": "dark",
  "ui": {
    "bgChrome": "#11111b",
    "bgTabbar": "#181825",
    "bgSidebar": "#181825",
    "bgEditor": "#1e1e2e",
    "bgElevated": "#252538",
    "bgHover": "#313244",
    "bgActive": "#45475a",
    "border": "#11111b",
    "borderLight": "#313244",
    "text": "#cdd6f4",
    "textMuted": "#a6adc8",
    "accent": "#cba6f7",
    "accentStrong": "#f5c2e7",
    "blue": "#89b4fa",
    "green": "#a6e3a1",
    "cyan": "#94e2d5",
    "red": "#f38ba8",
    "yellow": "#f9e2af"
  },
  "editor": {
    "bg": "#1e1e2e",
    "fg": "#cdd6f4",
    "activeLine": "rgba(203, 166, 247, 0.08)",
    "selection": "#45475a",
    "caret": "#f5e0dc",
    "gutterFg": "#6c7086",
    "gutterActiveFg": "#cdd6f4",
    "panelBg": "#181825",
    "border": "#313244",
    "tooltipBg": "#181825",
    "indentGuide": "rgba(205, 214, 244, 0.10)",
    "indentGuideActive": "rgba(203, 166, 247, 0.35)"
  },
  "syntax": {
    "keyword": "#cba6f7",
    "function": "#89b4fa",
    "type": "#f9e2af",
    "property": "#89dceb",
    "variable": "#cdd6f4",
    "self": "#f38ba8",
    "number": "#fab387",
    "bool": "#fab387",
    "string": "#a6e3a1",
    "regexp": "#94e2d5",
    "operator": "#89dceb",
    "punctuation": "#9399b2",
    "comment": "#6c7086",
    "meta": "#f5c2e7",
    "tag": "#f38ba8",
    "attribute": "#f9e2af"
  }
}
"##;
            fs::write(&dest, sample.as_bytes())
                .map_err(|e| format!("Cannot create sample theme: {}", e))?;
        }
        Ok(dest.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("packages_create_sample_theme failed: {}", e))?
}

#[tauri::command]
pub async fn packages_create_sample_icon_pack() -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let (_, _, icons_dir, _) = ensure_packages_dirs()?;
        let dest = icons_dir.join("sublime-custom-icons.json");
        if !dest.exists() {
            let sample = r##"{
  "name": "Sublime Custom Icons",
  "description": "Custom folder colors, file badges, and inline SVG overrides",
  "defaultFolder": { "tab": "#4f6580", "body": "#7393b8" },
  "dirtyFolder": { "tab": "#b38024", "body": "#e8b34a" },
  "folders": {
    "app": { "tab": "#a8324a", "body": "#e05872" },
    "config": { "tab": "#6b4db8", "body": "#9b7be6" },
    "db": { "tab": "#1f7a8c", "body": "#3cb0c4" },
    "spec": { "tab": "#2b8a4e", "body": "#4cc778" },
    "src": { "tab": "#2f66b0", "body": "#5794e8" }
  },
  "files": {
    "database.yml": { "label": "DB", "bg": "#1e3a5f", "fg": "#60a5fa" },
    "gemfile": { "label": "GM", "bg": "#7f1d1d", "fg": "#fca5a5" }
  },
  "extensions": {
    "rb": { "label": "RB", "bg": "#881337", "fg": "#fda4af" },
    "yml": { "label": "YL", "bg": "#3b1d5e", "fg": "#d8b4fe" },
    "yaml": { "label": "YL", "bg": "#3b1d5e", "fg": "#d8b4fe" },
    "env": { "label": "EN", "bg": "#422006", "fg": "#fde047" }
  }
}
"##;
            fs::write(&dest, sample.as_bytes())
                .map_err(|e| format!("Cannot create sample icon pack: {}", e))?;
        }
        Ok(dest.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("packages_create_sample_icon_pack failed: {}", e))?
}

pub fn delete_package_in_root(
    root: &Path,
    kind: &str,
    file_name: &str,
) -> Result<PackagesBundle, String> {
    if file_name.is_empty()
        || file_name.contains('/')
        || file_name.contains('\\')
        || file_name.contains("..")
    {
        return Err("Invalid package file name".to_string());
    }
    let (_, themes_dir, icons_dir, lsp_dir) = ensure_packages_dirs_in(root)?;
    let base = match kind {
        "theme" => themes_dir,
        "icon_pack" => icons_dir,
        "lsp" => lsp_dir,
        _ => return Err("Invalid package kind".to_string()),
    };
    let target = base.join(file_name);
    if target.is_file() {
        fs::remove_file(&target)
            .map_err(|e| format!("Cannot delete {}: {}", target.display(), e))?;
    }
    load_bundle_from_root(root)
}

#[tauri::command]
pub async fn packages_delete(kind: String, file_name: String) -> Result<PackagesBundle, String> {
    tokio::task::spawn_blocking(move || {
        let root = packages_root_dir()?;
        delete_package_in_root(&root, &kind, &file_name)
    })
    .await
    .map_err(|e| format!("packages_delete failed: {}", e))?
}

#[tauri::command]
pub async fn packages_open_dir() -> Result<String, String> {
    let root = tokio::task::spawn_blocking(|| {
        let (root, _, _, _) = ensure_packages_dirs()?;
        Ok::<String, String>(root.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("packages_open_dir failed: {}", e))??;

    crate::fs_ops::open_with_default_app(root.clone())?;
    Ok(root)
}
