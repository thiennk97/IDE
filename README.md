# MatchBoxIDE

Lightweight Sublime-inspired desktop IDE (Tauri 2 + CodeMirror 6) với **Git Source Control**, **LSP (`ruby-lsp` / `typescript-language-server`)**, và tích hợp **Antigravity ACP (`agy acp`) / Codex / Claude** hỗ trợ chạy đa luồng (multi-thread) song song — hoạt động trên cả **macOS** và **Windows**.

## Multiple Threads (Đa luồng Agent)
- **Tối đa 5 tab thread cùng lúc (`x/5`)**: Đủ 5 tab sẽ khóa nút `+`; mở hội thoại từ **History** sẽ tự thay vào tab đang rảnh.
- **2 chế độ trên mỗi tab**:
  - **`Code`** *(mặc định)*: Agent sửa file, chạy lệnh và tự chụp Git checkpoint để **Rollback chọn lọc từng file**.
  - **`Ask`** *(Read-only)*: Chỉ đọc/điều tra bug, không sửa file và không tạo checkpoint.
- **Chạy nhiều thread trên cùng 1 project**: Nên để **1 `Code` + nhiều `Ask`**, hoặc nhiều `Code` trên **các file tách biệt** (nếu sửa trùng 1 file, luồng ghi sau sẽ đè luồng ghi trước).
- **An toàn file & Rollback**: Khi Agent sửa file đang mở (không có nháp chưa lưu), Editor **tự cập nhật realtime**; nếu anh đang gõ dở cùng file đó thì `autoSaveOnBlur` sẽ không ghi đè nhầm (chuột phải tab → **Reload from Disk**). Nút xác nhận Rollback tự khóa khi repo đang có thread khác chạy dở.

## Chạy Development & Test Local
```bash
npm install
npm run tauri:dev   # Chạy app local
npm run test:be     # Chạy toàn bộ test Backend (Rust)
```

## Build & Package

### macOS (`.app` & `.dmg`)
```bash
npm run release:mac
```
Output: `MatchBoxIDE_0.1.0_aarch64.dmg` (and `src-tauri/target/release/bundle/dmg/`).

#### Troubleshooting macOS install / permission errors
Because the `.dmg` is not Apple-notarized yet, macOS may block installation or opening:

- **"MatchBoxIDE is damaged and can't be opened"** or **"cannot be verified" (Gatekeeper):**
  ```bash
  # Remove macOS quarantine attribute
  xattr -cr /Applications/MatchBoxIDE.app
  # Or with sudo if /Applications requires admin permission
  sudo xattr -cr /Applications/MatchBoxIDE.app
  ```
  You can also allow it via **System Settings → Privacy & Security → Open Anyway** (or right-click `MatchBoxIDE.app` → **Open**).

- **No admin permission to install into `/Applications`:**
  Copy the app to your user `~/Applications` folder instead:
  ```bash
  mkdir -p ~/Applications
  cp -R /Volumes/MatchBoxIDE/MatchBoxIDE.app ~/Applications/
  xattr -cr ~/Applications/MatchBoxIDE.app
  open ~/Applications/MatchBoxIDE.app
  ```

### Windows (`.exe` NSIS Installer)
```bash
npm run release:win
```
Output: `src-tauri/target/release/bundle/nsis/MatchBoxIDE_0.1.0_x64-setup.exe` (copied to `MatchBoxIDE_0.1.0_x64-setup.exe`).

### Automated Cross-Platform Build (macOS + Windows)
GitHub Actions workflow [`.github/workflows/build.yml`](.github/workflows/build.yml) builds both macOS (`.dmg`) and Windows (`-setup.exe` / `.msi`) on `v*` tags or manual workflow dispatch.

## Keyboard Shortcuts
- `Cmd+P` / `Ctrl+P`: Goto Anything (fuzzy file open, supports `file:line`)
- `Cmd+Shift+F` / `Ctrl+Shift+F`: Ripgrep search across workspace
- `Cmd+Shift+G` / `Ctrl+Shift+G`: Open Git Source Control & Diff panel
- `Cmd+S` / `Ctrl+S`: Save active file
- `Cmd+W` / `Ctrl+W`: Close active tab
- `Cmd+D` / `Ctrl+D`: Multi-cursor select next occurrence
- `Cmd+/` / `Ctrl+/`: Toggle comment
- `F12` or `Cmd+Click` / `Ctrl+Click`: Go to Definition (LSP)
- `Cmd+I` / `Ctrl+I`: Inline Antigravity prompt on active line / selection
- `Cmd+B` / `Ctrl+B`: Toggle left sidebar (Files / Search / Git)
- `Cmd+L` / `Ctrl+L`: Attach active file/line to Agent sidebar
- `Ctrl+-` / `Ctrl+Shift+-` (macOS) or `Alt+Left` / `Alt+Right` (Windows): Navigate Back / Forward
