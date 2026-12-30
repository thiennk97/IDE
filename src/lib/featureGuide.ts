import { MOD_LABEL } from "./pathUtils";

export type FeatureGuideGroupId =
  | "agent"
  | "media_dnd"
  | "editor_lsp"
  | "git_terminal"
  | "extensions"
  | "shortcuts";

export interface FeatureGuideItem {
  title: string;
  description: string;
  tip?: string;
}

export interface FeatureGuideGroup {
  id: FeatureGuideGroupId;
  title: string;
  summary: string;
  items: FeatureGuideItem[];
}

export function getFeatureGuideGroups(modLabel: string = MOD_LABEL): FeatureGuideGroup[] {
  return [
    {
      id: "agent",
      title: "AI Agent Đa luồng & Chạy nền",
      summary: "Đa luồng 5 tab · Chống sleep · History · /Skill",
      items: [
        {
          title: "Chạy đa luồng song song (Multiple Threads, tối đa 5 tab)",
          description:
            "Mở đồng thời tối đa 5 tab thread (x/5) cho Antigravity ACP (agy), Codex và Claude. Mỗi tab giữ riêng Project Focus, Model, bản nháp và không ngắt luồng khi chuyển tab.",
          tip: "Khi chạm 5/5, nút + tạm khóa và mở thread từ History sẽ thay vào tab đang rảnh.",
        },
        {
          title: "Chạy nền xuyên suốt khi khóa máy (Auto Keep-Awake)",
          description:
            "Tự động chặn idle sleep khi có Agent đang chạy (macOS caffeinate -i -w, Windows SetThreadExecutionState), không cần cấp quyền và tự trả về chế độ sleep bình thường ngay khi chạy xong.",
          tip: "Khóa màn hình chạy tiếp bình thường; gập nắp MacBook không cắm màn hình ngoài vẫn sleep theo phần cứng.",
        },
        {
          title: "Xem lại Threads (History) & Selective Rollback",
          description:
            "Mở lại toàn bộ lịch sử hội thoại theo từng dự án (gồm cả ảnh đã gửi/dán), xem diff theo checkpoint và chọn từng file cần khôi phục.",
        },
        {
          title: "Menu / chọn Skill & Command nhanh",
          description:
            "Gõ / trong ô chat để tìm và chèn Skill/Command từ Workspace, Packages, Plugins và Global (~/.gemini, ~/.claude, ~/.codex).",
        },
      ],
    },
    {
      id: "media_dnd",
      title: "Ảnh, Kéo-Thả & Đính kèm thông minh",
      summary: "Drag-drop Sidebar/Chat · Dán ảnh · Lightbox",
      items: [
        {
          title: "Kéo-thả file/ảnh/thư mục vào Sidebar trái",
          description:
            "Kéo trực tiếp từ Finder/Explorer vào đúng thư mục đích ở cột trái (tự đổi tên nếu trùng, không đính kèm nhầm sang ô chat, banner nổi không làm xê dịch cây thư mục).",
        },
        {
          title: "Kéo-thả & Dán ảnh vào Agent Chat",
          description:
            `Dán ảnh chụp màn hình (${modLabel}+V) hoặc kéo file vào khung chat để đính kèm nhanh. Ảnh dán được lưu bền vững vào ~/.matchbox-ide/pasted-images/ để xem lại ở History cho cả Gemini, Codex và Claude.`,
        },
        {
          title: "Xem trước & Lightbox ảnh",
          description:
            "Bấm vào ảnh trong hội thoại để phóng to, zoom và xem chi tiết. Nếu file gốc đã bị xóa trên đĩa, giao diện vẫn hiển thị gọn không vỡ khung.",
        },
        {
          title: "Gửi nhanh code vào Agent",
          description:
            `Bôi đen code rồi bấm ${modLabel}+L để đính kèm kèm ngữ cảnh dòng, hoặc ${modLabel}+I để gọi inline prompt ngay trong Editor.`,
        },
      ],
    },
    {
      id: "editor_lsp",
      title: "Editor Siêu nhẹ & Multi-LSP Thời gian thực",
      summary: "Multi-LSP JSON · Check chính tả · Live Reload",
      items: [
        {
          title: "Hiệu năng Sublime-style (Tauri 2 + CodeMirror 6)",
          description:
            `Hỗ trợ Multi-project workspace, mở nhanh file (${modLabel}+P kèm file:line), tìm toàn workspace bằng Ripgrep (${modLabel}+Shift+F), multi-cursor (${modLabel}+D) và kéo giãn mượt các cột.`,
        },
        {
          title: "Multi-LSP JSON & Check chính tả realtime",
          description:
            "Tích hợp sẵn ruby-lsp, typescript-language-server và chạy song song nhiều Language Server cấu hình bằng JSON (~/.matchbox-ide/packages/lsp/*.json, .matchbox/lsp/*.json).",
          tip: "Có mẫu 1-click typos-lsp để kiểm tra chính tả và hot-reload khi sửa/xóa cấu hình.",
        },
        {
          title: "Điều hướng code & Mở link ngoài",
          description:
            `F12 hoặc ${modLabel}+Click để nhảy tới định nghĩa (Go to Definition), Hover xem docs; bấm link https://, http://, mailto: trong Chat, Markdown & LSP Hover để mở thẳng ra trình duyệt mặc định.`,
        },
        {
          title: "Live Reload & Xác nhận an toàn",
          description:
            "Tự reload tab đang mở khi Agent sửa file trên đĩa. Luôn hiện hộp thoại native xác nhận trước khi xóa file/thư mục, discard Git hoặc ghi đè file có xung đột.",
        },
      ],
    },
    {
      id: "git_terminal",
      title: "Git Source Control, Diff & Terminal",
      summary: "Stage/Commit/Diff · Gutter · PTY Terminal",
      items: [
        {
          title: `Git Source Control (${modLabel}+Shift+G)`,
          description:
            "Xem danh sách file thay đổi, stage/unstage, discard an toàn (có hộp thoại xác nhận), commit và xem Diff trực quan ngay trong IDE.",
        },
        {
          title: "Live Git Gutter & Blame",
          description:
            "Đánh dấu dòng thêm/sửa/xóa ngay ở lề Editor và xem commit blame theo từng dòng.",
        },
        {
          title: "Terminal PTY tích hợp",
          description:
            "Mở nhiều phiên terminal ngay dưới đáy cửa sổ với UTF-8 streaming mượt mà.",
        },
      ],
    },
    {
      id: "extensions",
      title: "MCP Servers, Plugins, Themes & Icons",
      summary: "Đồng bộ MCP · Plugins · Themes/Icons",
      items: [
        {
          title: "Đồng bộ MCP Servers 1 chỗ",
          description:
            "Quản lý và đồng bộ danh sách MCP cho các Agent CLI trong tab MCP Servers mà không ghi đè các cấu hình riêng khác.",
        },
        {
          title: "Plugins & Skills mở rộng",
          description:
            "Quét, bật/tắt và cài đặt plugin (MCP, Skills, Hooks, Rules) ngay trong tab Plugins.",
        },
        {
          title: "Themes, Icon Packs & Giao diện Modern/Classic",
          description:
            "Chuyển nhanh giao diện Modern/Classic, theme sáng/tối (Mariana, Daylight...) và import gói .json tùy chỉnh trong tab Themes & Icons.",
        },
      ],
    },
    {
      id: "shortcuts",
      title: "Phím tắt nhanh",
      summary: "Editor · Tìm kiếm · Agent · Điều hướng",
      items: [
        {
          title: `${modLabel}+P · ${modLabel}+Shift+F · ${modLabel}+Shift+G`,
          description: "Mở file nhanh (file:line) · Tìm toàn workspace (Ripgrep) · Mở bảng Git.",
        },
        {
          title: `${modLabel}+B · ${modLabel}+,`,
          description: "Ẩn/hiện sidebar trái (Files / Search / Git) · Mở bảng Settings.",
        },
        {
          title: `${modLabel}+L · ${modLabel}+I · ${modLabel}+V`,
          description: "Đính kèm code vào Agent · Gọi inline prompt · Dán ảnh vào ô chat.",
        },
        {
          title: `${modLabel}+S · ${modLabel}+W · ${modLabel}+D · ${modLabel}+/`,
          description: "Lưu file · Đóng tab · Multi-cursor · Bật/tắt comment.",
        },
        {
          title: `F12 · ${modLabel}+Click`,
          description: "Nhảy tới định nghĩa (Go to Definition - LSP).",
        },
      ],
    },
  ];
}

export const FEATURE_GUIDE_GROUPS: FeatureGuideGroup[] = getFeatureGuideGroups(MOD_LABEL);
