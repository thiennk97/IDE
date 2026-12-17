use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::Mutex;

#[derive(Default)]
pub struct DepsState {
    pub installing: Mutex<bool>,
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

fn home_dir() -> String {
    std::env::var("HOME").unwrap_or_default()
}

pub fn matchbox_bin_dir() -> PathBuf {
    PathBuf::from(home_dir()).join(".matchbox-ide").join("bin")
}

pub fn matchbox_npm_bin_dir() -> PathBuf {
    PathBuf::from(home_dir())
        .join(".matchbox-ide")
        .join("npm")
        .join("bin")
}

fn is_executable(path: &Path) -> bool {
    if let Ok(meta) = fs::metadata(path) {
        if meta.is_file() {
            return meta.permissions().mode() & 0o111 != 0;
        }
    }
    false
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
        .map(|d| d.join(sub))
        .filter(|p| p.is_dir())
        .map(|p| p.to_string_lossy().to_string())
        .collect()
}

pub fn build_enriched_path() -> String {
    let home = home_dir();
    let mut parts: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut push_dir = |dir: String| {
        if !dir.is_empty() && seen.insert(dir.clone()) {
            parts.push(dir);
        }
    };

    if !home.is_empty() {
        push_dir(format!("{}/.matchbox-ide/bin", home));
        push_dir(format!("{}/.matchbox-ide/npm/bin", home));
        push_dir(format!("{}/.matchbox-ide/node/bin", home));
        push_dir(format!("{}/.claude/local", home));
        push_dir(format!("{}/.local/bin", home));
        push_dir(format!("{}/.rbenv/shims", home));
        push_dir(format!("{}/.rbenv/bin", home));
        push_dir(format!("{}/.asdf/shims", home));
        push_dir(format!("{}/.local/share/mise/shims", home));
        push_dir(format!("{}/.volta/bin", home));
        push_dir(format!("{}/.npm-global/bin", home));
        push_dir(format!("{}/.bun/bin", home));

        for d in collect_versioned_bins(Path::new(&format!("{}/.nvm/versions/node", home)), "bin") {
            push_dir(d);
        }
        for d in collect_versioned_bins(Path::new(&format!("{}/.gem/ruby", home)), "bin") {
            push_dir(d);
        }
        for d in collect_versioned_bins(Path::new(&format!("{}/.rvm/rubies", home)), "bin") {
            push_dir(d);
        }
        push_dir(format!("{}/.rvm/bin", home));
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
        push_dir(sys_dir.to_string());
    }

    if let Ok(base) = std::env::var("PATH") {
        for seg in base.split(':') {
            push_dir(seg.to_string());
        }
    }

    parts.join(":")
}

pub fn find_executable(name: &str) -> Option<String> {
    let enriched = build_enriched_path();
    for dir in enriched.split(':') {
        if dir.is_empty() {
            continue;
        }
        let candidate = Path::new(dir).join(name);
        if is_executable(&candidate) {
            return Some(candidate.to_string_lossy().to_string());
        }
    }
    None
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
        let vendor_ruby = Path::new(ws).join("vendor/bundle/ruby");
        for bin_dir in collect_versioned_bins(&vendor_ruby, "bin") {
            let candidate = Path::new(&bin_dir).join("ruby-lsp");
            if is_executable(&candidate) {
                return Some(candidate.to_string_lossy().to_string());
            }
        }
    }
    find_executable("ruby-lsp")
}

pub fn resolve_ts_lsp(workspace_dir: Option<&str>) -> Option<String> {
    if let Some(ws) = workspace_dir.filter(|s| !s.trim().is_empty()) {
        for rel in [
            "node_modules/.bin/typescript-language-server",
            "frontend/node_modules/.bin/typescript-language-server",
        ] {
            let candidate = Path::new(ws).join(rel);
            if is_executable(&candidate) {
                return Some(candidate.to_string_lossy().to_string());
            }
        }
    }
    find_executable("typescript-language-server")
}

fn check_one(id: &str, workspace_dir: Option<&str>) -> DepStatus {
    let has_npm = find_executable("npm").is_some();
    let has_gem = find_executable("gem").is_some();

    match id {
        "rg" => {
            let found = find_executable("rg");
            DepStatus {
                id: "rg".to_string(),
                name: "Ripgrep (rg)".to_string(),
                description: "Tìm kiếm nhanh toàn project (Cmd+Shift+F) & Find Symbol Definitions"
                    .to_string(),
                required: true,
                installed: found.is_some(),
                resolved_path: found,
                can_auto_install: true,
                install_hint: "Tự động cài qua Homebrew hoặc tải binary chính thức về ~/.matchbox-ide/bin/rg".to_string(),
                error: None,
            }
        }
        "agy" => {
            let found = find_executable("agy");
            DepStatus {
                id: "agy".to_string(),
                name: "Antigravity CLI (agy)".to_string(),
                description: "AI Agent Antigravity, xem Quota & đăng nhập Google".to_string(),
                required: true,
                installed: found.is_some(),
                resolved_path: found,
                can_auto_install: true,
                install_hint: "curl -fsSL https://antigravity.google/cli/install.sh | bash"
                    .to_string(),
                error: None,
            }
        }
        "codex" => {
            let found = find_executable("codex");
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
                    "Tự động tải Node.js vào ~/.matchbox-ide/node rồi cài @openai/codex@latest".to_string()
                },
                error: None,
            }
        }
        "claude" => {
            let found = find_executable("claude");
            DepStatus {
                id: "claude".to_string(),
                name: "Claude Code CLI (claude)".to_string(),
                description: "AI Agent Anthropic Claude Code (tuỳ chọn nếu dùng tab Claude)".to_string(),
                required: false,
                installed: found.is_some(),
                resolved_path: found,
                can_auto_install: true,
                install_hint: "curl -fsSL https://claude.ai/install.sh | bash".to_string(),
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
                    "Tự động tải Node.js vào ~/.matchbox-ide/node rồi cài TypeScript LSP".to_string()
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
                    "gem install ruby-lsp --no-document (tự hỏi quyền macOS nếu cần)".to_string()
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

const ALL_DEP_IDS: [&str; 6] = ["rg", "agy", "codex", "claude", "ts_lsp", "ruby_lsp"];

pub fn check_all(workspace_dir: Option<&str>) -> Vec<DepStatus> {
    ALL_DEP_IDS
        .iter()
        .map(|id| check_one(id, workspace_dir))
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
    let mut cmd = Command::new("/bin/bash");
    cmd.args(["-c", script])
        .env("PATH", build_enriched_path())
        .env("HOME", home_dir())
        .env("NONINTERACTIVE", "1")
        .env("HOMEBREW_NO_AUTO_UPDATE", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Không thể chạy trình cài đặt: {}", e))?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let app_out = app.clone();
    let id_out = id.to_string();
    let out_task = tokio::spawn(async move {
        if let Some(out) = stdout {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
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
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(line)) = lines.next_line().await {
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
        Ok(Ok(s)) => s,
        Ok(Err(e)) => return Err(format!("Lỗi tiến trình cài đặt: {}", e)),
        Err(_) => {
            let _ = child.kill().await;
            return Err("Quá thời gian cài đặt (5 phút)".to_string());
        }
    };

    let _ = out_task.await;
    let err_tail = err_task.await.unwrap_or_default();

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
    {
        let mut guard = state.installing.lock().await;
        if *guard {
            return Err("Đang có tiến trình cài đặt khác chạy, vui lòng đợi xong.".to_string());
        }
        *guard = true;
    }

    let _ = fs::create_dir_all(matchbox_bin_dir());
    let _ = fs::create_dir_all(matchbox_npm_bin_dir());

    let mut errors: std::collections::HashMap<String, String> = std::collections::HashMap::new();

    for id in ids {
        let current = check_one(&id, workspace_dir.as_deref());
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
                    let after = check_one(&id, workspace_dir.as_deref());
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

    {
        let mut guard = state.installing.lock().await;
        *guard = false;
    }

    let mut statuses = check_all(workspace_dir.as_deref());
    for st in &mut statuses {
        if let Some(err) = errors.get(&st.id) {
            if !st.installed {
                st.error = Some(err.clone());
            }
        }
    }
    Ok(statuses)
}
