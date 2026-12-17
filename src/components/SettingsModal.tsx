import React from "react";
import { RotateCcw, Settings, X } from "lucide-react";
import { EDITOR_THEMES, type EditorThemeName } from "../lib/languages";

export interface IdeSettings {
  themeName: EditorThemeName;
  editorFontSize: number;
  chatFontSize: number;
  terminalFontSize: number;
  tabSize: 2 | 4;
  wordWrap: boolean;
  autoSaveOnBlur: boolean;
  autoApproveAgent: boolean;
}

export const DEFAULT_IDE_SETTINGS: IdeSettings = {
  themeName: "mariana",
  editorFontSize: 14,
  chatFontSize: 14.5,
  terminalFontSize: 13,
  tabSize: 2,
  wordWrap: false,
  autoSaveOnBlur: true,
  autoApproveAgent: true,
};

interface SettingsModalProps {
  open: boolean;
  settings: IdeSettings;
  onChange: (next: IdeSettings) => void;
  onReset: () => void;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  settings,
  onChange,
  onReset,
  onClose,
}) => {
  if (!open) return null;

  const patch = <K extends keyof IdeSettings>(key: K, value: IdeSettings[K]) => {
    onChange({ ...settings, [key]: value });
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="settings-modal" onClick={(e) => e.stopPropagation()}>
        <div className="setup-modal-header">
          <div className="setup-modal-title">
            <Settings size={15} className="accent-icon" />
            <span>Cài đặt MatchBoxIDE</span>
          </div>
          <div className="setup-modal-header-actions">
            <button
              type="button"
              className="icon-btn"
              onClick={onReset}
              title="Khôi phục mặc định"
            >
              <RotateCcw size={13} />
            </button>
            <button type="button" className="icon-btn" onClick={onClose} title="Đóng">
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="settings-modal-body">
          <section className="settings-section">
            <div className="settings-section-title">Giao diện & Editor</div>

            <div className="settings-row">
              <div className="settings-info">
                <div className="settings-label">Giao diện màu (Theme)</div>
                <div className="settings-desc">Đổi bảng màu toàn bộ IDE và trình soạn code</div>
              </div>
              <select
                className="settings-select"
                value={settings.themeName}
                onChange={(e) => patch("themeName", e.target.value as EditorThemeName)}
              >
                {EDITOR_THEMES.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="settings-row">
              <div className="settings-info">
                <div className="settings-label">Cỡ chữ Editor ({settings.editorFontSize}px)</div>
                <div className="settings-desc">Kích thước chữ trong khung soạn thảo code</div>
              </div>
              <input
                type="range"
                min={10}
                max={22}
                step={1}
                value={settings.editorFontSize}
                onChange={(e) => patch("editorFontSize", Number(e.target.value))}
                className="settings-range"
              />
            </div>

            <div className="settings-row">
              <div className="settings-info">
                <div className="settings-label">Kích thước Tab (Spaces)</div>
                <div className="settings-desc">Số khoảng trắng cho mỗi mức thụt lề</div>
              </div>
              <div className="settings-segmented">
                <button
                  type="button"
                  className={settings.tabSize === 2 ? "active" : ""}
                  onClick={() => patch("tabSize", 2)}
                >
                  2 spaces
                </button>
                <button
                  type="button"
                  className={settings.tabSize === 4 ? "active" : ""}
                  onClick={() => patch("tabSize", 4)}
                >
                  4 spaces
                </button>
              </div>
            </div>

            <label className="settings-row clickable">
              <div className="settings-info">
                <div className="settings-label">Tự xuống dòng (Word Wrap)</div>
                <div className="settings-desc">Tự ngắt dòng dài cho vừa khung editor</div>
              </div>
              <input
                type="checkbox"
                checked={settings.wordWrap}
                onChange={(e) => patch("wordWrap", e.target.checked)}
                className="settings-toggle"
              />
            </label>

            <label className="settings-row clickable">
              <div className="settings-info">
                <div className="settings-label">Tự động lưu khi chuyển tab / rời editor</div>
                <div className="settings-desc">Tự lưu file chưa lưu để Agent luôn đọc đúng bản mới nhất</div>
              </div>
              <input
                type="checkbox"
                checked={settings.autoSaveOnBlur}
                onChange={(e) => patch("autoSaveOnBlur", e.target.checked)}
                className="settings-toggle"
              />
            </label>
          </section>

          <section className="settings-section">
            <div className="settings-section-title">Khung chat Agent & Terminal</div>

            <div className="settings-row">
              <div className="settings-info">
                <div className="settings-label">Cỡ chữ trò chuyện ({settings.chatFontSize}px)</div>
                <div className="settings-desc">Kích thước chữ tin nhắn User, Assistant và Markdown</div>
              </div>
              <input
                type="range"
                min={12.5}
                max={17.5}
                step={0.5}
                value={settings.chatFontSize}
                onChange={(e) => patch("chatFontSize", Number(e.target.value))}
                className="settings-range"
              />
            </div>

            <div className="settings-row">
              <div className="settings-info">
                <div className="settings-label">Cỡ chữ Terminal ({settings.terminalFontSize}px)</div>
                <div className="settings-desc">Kích thước chữ trong khung Terminal tích hợp</div>
              </div>
              <input
                type="range"
                min={11}
                max={18}
                step={1}
                value={settings.terminalFontSize}
                onChange={(e) => patch("terminalFontSize", Number(e.target.value))}
                className="settings-range"
              />
            </div>

            <label className="settings-row clickable">
              <div className="settings-info">
                <div className="settings-label">Tự động duyệt quyền Agent (Auto-Approve)</div>
                <div className="settings-desc">Cho phép Agent tự chạy lệnh & sửa file không cần hỏi từng bước</div>
              </div>
              <input
                type="checkbox"
                checked={settings.autoApproveAgent}
                onChange={(e) => patch("autoApproveAgent", e.target.checked)}
                className="settings-toggle"
              />
            </label>
          </section>
        </div>
      </div>
    </div>
  );
};
