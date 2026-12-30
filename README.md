# MatchBoxIDE

IDE desktop siêu nhẹ lấy cảm hứng từ Sublime Text (Tauri 2 + CodeMirror 6) tích hợp **Git Source Control**, **LSP (`ruby-lsp` / `typescript-language-server`)** và chạy đa luồng **Antigravity ACP (`agy acp`) / Codex / Claude** — hỗ trợ cả **macOS** và **Windows**.

## Tính năng nổi bật

### 1. AI Agent đa luồng & Chạy nền khi khóa máy
- **Đa luồng song song (Multiple Threads, tối đa 5 tab `x/5`):** hỗ trợ Antigravity ACP (`agy acp`), Codex và Claude; mỗi tab giữ riêng Project Focus, Model, bản nháp và không ngắt luồng khi chuyển tab.
- **Chạy nền khi khóa máy (Auto Keep-Awake):** tự động chống idle sleep khi có Agent đang chạy (macOS `caffeinate -i -w`, Windows `SetThreadExecutionState`), không cần cấp quyền và tự trả về sleep bình thường khi xong. *(Khóa màn hình chạy bình thường; gập nắp MacBook không cắm màn hình ngoài vẫn sleep theo phần cứng.)*
- **History & Selective Rollback:** mở lại toàn bộ threads cũ theo từng dự án (kèm ảnh đã gửi/dán), xem diff checkpoint và chọn từng file cần khôi phục.
- **Menu `/` chọn Skill & Command:** quét tự động Workspace, Packages, Plugins và Global (`~/.gemini`, `~/.claude`, `~/.codex`).

### 2. Ảnh, Kéo-Thả & Đính kèm thông minh
- **Kéo-thả vào Sidebar trái:** kéo file/ảnh/thư mục trực tiếp từ Finder/Explorer vào đúng thư mục đích (tự đổi tên tránh ghi đè, không đính kèm nhầm sang ô chat).
- **Dán & kéo-thả vào Agent Chat:** dán ảnh `Cmd/Ctrl+V` (lưu bền vững tại `~/.matchbox-ide/pasted-images/` để xem lại trong History) hoặc kéo file vào khung chat.
- **Preview & Lightbox ảnh:** bấm ảnh trong chat để phóng to, zoom; file gốc bị xóa vẫn hiển thị gọn không vỡ khung.
- **Gửi nhanh code:** `Cmd/Ctrl+L` đính kèm đoạn đang chọn kèm ngữ cảnh dòng; `Cmd/Ctrl+I` gọi inline prompt ngay trong Editor.

### 3. Editor siêu nhẹ & Multi-LSP thời gian thực
- **Sublime-style (Tauri 2 + CodeMirror 6):** hỗ trợ Multi-project workspace, mở nhanh `Cmd/Ctrl+P` (`file:line`), tìm toàn workspace bằng Ripgrep `Cmd/Ctrl+Shift+F`, multi-cursor `Cmd/Ctrl+D`.
- **Multi-LSP JSON & check chính tả realtime:** tích hợp sẵn `ruby-lsp`, `typescript-language-server` và chạy song song nhiều Language Server qua JSON (`~/.matchbox-ide/packages/lsp/*.json`, `.matchbox/lsp/*.json`, mẫu 1-click `typos-lsp` + hot-reload).
- **Mở link ngoài & điều hướng code:** `F12` / `Cmd/Ctrl+Click` Go to Definition, Hover xem docs; mở link `https://`, `http://`, `mailto:` trực tiếp ra trình duyệt mặc định.
- **Live Reload & xác nhận an toàn:** tự reload tab đang mở khi Agent sửa file trên đĩa; hộp thoại native xác nhận trước khi xóa, discard Git hoặc ghi đè file có xung đột.

### 4. Git Source Control, Diff & Terminal tích hợp
- Bảng Git (`Cmd/Ctrl+Shift+G`) hỗ trợ stage/unstage, discard an toàn, commit và xem Diff trực quan.
- Live Git Gutter & blame ngay trên lề Editor; Terminal PTY đa phiên streaming UTF-8 mượt mà.

### 5. Mở rộng & Hướng dẫn ngay trong Settings (`Cmd+,` / `Ctrl+,`)
- Đồng bộ **MCP Servers**, quản lý **Plugins/Skills**, **Themes & Icon Packs** (Modern/Classic, Mariana/Daylight, gói `.json` tùy chỉnh).
- Có sẵn tab **Hướng dẫn** dạng accordion (đóng/mở theo từng cụm) ngay trong Settings.

## Chạy Development & Test Local
```bash
npm install
npm run tauri:dev   # Chạy app ở chế độ dev local
npm run test:fe     # Chạy toàn bộ bộ test Frontend (Node + esbuild)
npm run test:be     # Chạy toàn bộ bộ test Backend (Rust)
```

## Build & Đóng gói

### macOS (`.app` & `.dmg`)
```bash
npm run release:mac
```
File đầu ra: `src-tauri/target/release/bundle/dmg/MatchBoxIDE_*_aarch64.dmg`.

#### Xử lý lỗi cài đặt / quyền mở app trên macOS
Do bản `.dmg` chưa được Apple notarized, macOS có thể chặn khi cài hoặc mở lần đầu:

- **Lỗi `"MatchBoxIDE is damaged and can't be opened"` hoặc `"cannot be verified"` (Gatekeeper):**
  ```bash
  # Gỡ cờ quarantine của macOS
  xattr -cr /Applications/MatchBoxIDE.app
  # Hoặc thêm sudo nếu /Applications yêu cầu quyền admin
  sudo xattr -cr /Applications/MatchBoxIDE.app
  ```
  Hoặc mở qua **System Settings → Privacy & Security → Open Anyway** (hay chuột phải `MatchBoxIDE.app` → **Open**).

- **Không có quyền admin để cài vào `/Applications`:**
  Chép app vào thư mục `~/Applications` của user:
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
File đầu ra: `src-tauri/target/release/bundle/nsis/MatchBoxIDE_*_x64-setup.exe`.

### Build tự động đa nền tảng (macOS + Windows)
Workflow GitHub Actions [`.github/workflows/build.yml`](.github/workflows/build.yml) tự động build cả macOS (`.dmg`) và Windows (`-setup.exe` / `.msi`) khi push tag `v*` hoặc chạy thủ công (workflow dispatch).

## Phím tắt
- `Cmd+P` / `Ctrl+P`: Mở file nhanh (hỗ trợ `file:line`)
- `Cmd+Shift+F` / `Ctrl+Shift+F`: Tìm kiếm toàn workspace (Ripgrep)
- `Cmd+Shift+G` / `Ctrl+Shift+G`: Mở bảng Git Source Control & Diff
- `Cmd+S` / `Ctrl+S`: Lưu file hiện tại
- `Cmd+W` / `Ctrl+W`: Đóng tab hiện tại
- `Cmd+D` / `Ctrl+D`: Multi-cursor chọn lần xuất hiện tiếp theo
- `Cmd+/` / `Ctrl+/`: Bật/tắt comment
- `F12` hoặc `Cmd+Click` / `Ctrl+Click`: Nhảy tới định nghĩa (Go to Definition - LSP)
- `Cmd+I` / `Ctrl+I`: Gọi prompt Antigravity inline tại dòng / đoạn đang bôi đen
- `Cmd+B` / `Ctrl+B`: Ẩn/hiện thanh sidebar trái (Files / Search / Git)
- `Cmd+L` / `Ctrl+L`: Đính kèm file/dòng đang chọn vào Agent sidebar
- `Ctrl+-` / `Ctrl+Shift+-` (macOS) hoặc `Alt+Left` / `Alt+Right` (Windows): Quay lại / đi tiếp vị trí con trỏ
