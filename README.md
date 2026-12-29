# MatchBoxIDE

IDE desktop siêu nhẹ lấy cảm hứng từ Sublime Text (Tauri 2 + CodeMirror 6) tích hợp **Git Source Control**, **LSP (`ruby-lsp` / `typescript-language-server`)** và chạy đa luồng **Antigravity ACP (`agy acp`) / Codex / Claude** — hỗ trợ cả **macOS** và **Windows**.

## Multiple Threads (Đa luồng Agent)
- Mở tối đa **5 tab thread cùng lúc** (`x/5`); khi chạm `5/5`, nút `+` sẽ khóa và mở hội thoại từ **History** sẽ tự thay vào tab đang rảnh.
- Mỗi tab giữ riêng **Project Focus**, **Model**, **bản nháp** và chọn được 1 trong 2 chế độ ở góc dưới ô chat:
  - **`Code`**: Agent sửa file, chạy lệnh và hỗ trợ **Rollback** (có thể chọn từng file cần khôi phục).
  - **`Ask`**: Chế độ chỉ đọc (không sửa file), phù hợp để hỏi đáp hoặc điều tra bug song song.

## Chạy Development & Test Local
```bash
npm install
npm run tauri:dev   # Chạy app ở chế độ dev local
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
