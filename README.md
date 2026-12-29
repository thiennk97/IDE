# MatchBoxIDE

Lightweight Sublime-inspired desktop IDE (Tauri 2 + CodeMirror 6) với **Git Source Control**, **LSP (`ruby-lsp` / `typescript-language-server`)**, và tích hợp **Antigravity ACP (`agy acp`) / Codex / Claude** hỗ trợ chạy đa luồng (multi-thread) song song — hoạt động trên cả **macOS** và **Windows**.

## Hướng dẫn sử dụng Multiple Threads (Đa luồng Agent)

MatchBoxIDE cho phép mở và chạy song song nhiều luồng chat Agent cùng lúc (trên nhiều project khác nhau hoặc ngay trên **cùng 1 project**).

### 1. Giới hạn & quản lý tab Thread (`x/5`)
- **Tối đa 5 tab thread mở cùng lúc** (hiển thị bộ đếm `x/5` trên thanh tab Agent).
- Khi đã chạm **`5/5`**, nút **`+`** tạo tab mới sẽ tạm khóa để tránh quá tải tiến trình nền.
- Khi đang mở đủ 5 tab mà bấm mở một hội thoại cũ từ **History**, IDE sẽ tự động **thay thế vào tab đang rảnh** (ưu tiên tab hiện tại nếu rảnh, hoặc tab rảnh cũ nhất). Nếu cả 5 tab đều đang chạy (streaming), IDE sẽ hiện thông báo nhắc chờ hoặc tắt bớt 1 tab.
- **Trạng thái khởi tạo (`isInitializing`)**: Khi vừa bấm `+` hoặc `Clear`, anh/chị vẫn có thể **gõ nháp ngay lập tức (0ms)** trong ô nhập liệu; các nút `Send`, đổi `Model`, đổi `Project Focus` và `+` sẽ tự mở khóa ngay khi session backend khởi tạo xong.
- **Project Focus & Nháp độc lập**: Mỗi thread giữ riêng `Project Focus` (gắn thẳng `cwd` backend vào đúng project đó) và nội dung nháp riêng, chuyển qua lại giữa các tab không mất chữ đang gõ.

### 2. Hai chế độ hoạt động trên từng Thread: `Code` vs `Ask`
Mỗi tab thread có nút chuyển chế độ ngay ở thanh dưới ô chat:

| Chế độ | Mục đích | Sửa file / Chạy lệnh ghi | Git Checkpoint & Rollback |
|---|---|---|---|
| **`Code`** (mặc định) | Code tính năng mới, sửa lỗi, refactor | Có — Agent được quyền sửa file và chạy lệnh | Tự động chụp Git checkpoint trước mỗi lượt gửi để có thể Rollback |
| **`Ask`** (Read-only) | Điều tra nguyên nhân bug, đọc code, phân tích kiến trúc | **Không** — gắn chỉ thị chỉ đọc, không sửa file | Bỏ qua chụp checkpoint để nhẹ và không tạo thay đổi rác |

### 3. Các tình huống chạy nhiều Thread trên cùng 1 Project
- **1 thread `Code` + 1 (hoặc nhiều) thread `Ask`** *(khuyên dùng)*: Vừa để 1 luồng code tính năng chính, vừa mở luồng khác ở chế độ **`Ask`** để điều tra bug hoặc hỏi kiến trúc song song mà không bao giờ đụng file nhau.
- **2 thread cùng ở chế độ `Code` trên 2 nhóm file khác nhau** (ví dụ 1 thread làm FE `src/`, 1 thread làm BE `src-tauri/`): Chạy song song ổn định, mỗi luồng stream độc lập, không bị trộn chữ.
- **2 thread cùng ở chế độ `Code` đụng trùng 1 file**: Vì dùng chung thư mục working tree trên đĩa, thread ghi sau sẽ ghi đè bản của thread ghi trước. Nên chia rõ phạm vi file nếu chạy song song nhiều thread `Code`.

### 4. Cơ chế an toàn khi chỉnh sửa & Rollback
- **Selective Rollback (khôi phục chọn lọc)**: Khi bấm **Rollback** ở một tin nhắn, modal hiển thị danh sách file đã đổi kèm **checkbox cho từng file** — giúp chọn khôi phục đúng file của thread này mà không làm mất code do thread khác sửa.
- **Khóa Rollback khi repo đang bận**: Nếu trên cùng repo đang có một thread khác **đang streaming**, nút xác nhận Rollback sẽ tạm khóa để tránh khôi phục ngang chừng gây hỏng file. Sau khi Rollback xong, các tab đang mở trên Editor sẽ tự động reload lại nội dung mới (hoặc tự đóng nếu là file mới bị xóa).
- **Bảo vệ file khi vừa gõ vừa chạy Agent (`mtime` guard)**:
  - Chỉ người dùng sửa → `autoSaveOnBlur` và `Ctrl/Cmd+S` lưu bình thường.
  - Chỉ Agent sửa (tab không có thay đổi chưa lưu) → Editor tự động reload bản mới từ đĩa.
  - Cả hai cùng sửa 1 file cùng lúc → `autoSaveOnBlur` tạm dừng không ghi đè âm thầm code của Agent; bấm `Ctrl/Cmd+S` sẽ hỏi xác nhận, hoặc chuột phải vào tab chọn **`Reload from Disk`** để lấy bản mới nhất từ đĩa.

## Chạy ở môi trường Development & Test Local
```bash
npm install
npm run tauri:dev

# Chạy toàn bộ bộ test Backend (Rust unit + integration specs)
npm run test:be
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
