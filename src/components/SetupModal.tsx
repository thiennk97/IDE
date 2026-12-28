import React, { useEffect, useMemo, useRef } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Download,
  RefreshCw,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import type { DepStatus } from "../lib/tauri";
import { isMac } from "../lib/pathUtils";

export interface SetupPanelProps {
  deps: DepStatus[];
  loading: boolean;
  installing: boolean;
  activeDepId: string | null;
  logs: string[];
  onRefresh: () => void;
  onInstallIds: (ids: string[]) => void;
  embedded?: boolean;
}

interface SetupModalProps extends SetupPanelProps {
  open: boolean;
  onClose: () => void;
}

const MAX_DISPLAY_LOG_LINES = 500;

export const SetupPanel: React.FC<SetupPanelProps> = ({
  deps,
  loading,
  installing,
  activeDepId,
  logs,
  onRefresh,
  onInstallIds,
  embedded = false,
}) => {
  const logPreRef = useRef<HTMLPreElement | null>(null);
  const visibleLogs = useMemo(
    () => (logs.length > MAX_DISPLAY_LOG_LINES ? logs.slice(-MAX_DISPLAY_LOG_LINES) : logs),
    [logs]
  );

  useEffect(() => {
    if (visibleLogs.length === 0) return;
    const rafId = window.requestAnimationFrame(() => {
      const el = logPreRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [visibleLogs]);

  const missingInstallable = deps.filter((d) => !d.installed && d.canAutoInstall);
  const missingRequired = deps.filter((d) => d.required && !d.installed);
  const allInstalled = deps.length > 0 && deps.every((d) => d.installed);
  const activeDep = deps.find((d) => d.id === activeDepId);

  return (
    <div className={embedded ? "setup-embedded-panel" : "setup-modal-body"}>
      {embedded && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginBottom: 10,
          }}
        >
          <div className="settings-section-title" style={{ marginBottom: 0 }}>
            Thiết lập công cụ MatchBoxIDE (rg, agy, codex, claude, LSP)
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onRefresh}
            disabled={loading || installing}
            title="Kiểm tra lại công cụ"
          >
            <RefreshCw size={13} className={loading ? "spin" : ""} />
          </button>
        </div>
      )}

      {installing ? (
        <div className="setup-banner running">
          <img
            src="/mb-logo-app.png"
            alt=""
            className="mb-logo-loading"
            style={{ width: 16, height: 16 }}
          />
          <span>
            Đang tự động cài đặt{activeDep ? `: ${activeDep.name}` : "..."}
            {isMac ? " (có thể hiện hộp thoại hỏi quyền macOS nếu cần)" : ""}
          </span>
        </div>
      ) : allInstalled ? (
        <div className="setup-banner ok">
          <CheckCircle2 size={14} />
          <span>Tất cả công cụ đã sẵn sàng — MatchBoxIDE đang chạy full tính năng.</span>
        </div>
      ) : (
        <div className="setup-banner warn">
          <AlertCircle size={14} />
          <span>
            {missingRequired.length > 0
              ? `Còn thiếu ${missingRequired.length} công cụ bắt buộc (${missingRequired
                  .map((d) => d.name)
                  .join(", ")}).`
              : `Còn ${missingInstallable.length} công cụ tuỳ chọn chưa cài.`}
          </span>
          {missingInstallable.length > 0 && (
            <button
              type="button"
              className="setup-install-all-btn"
              onClick={() => onInstallIds(missingInstallable.map((d) => d.id))}
            >
              <Download size={12} />
              <span>Cài tất cả ({missingInstallable.length})</span>
            </button>
          )}
        </div>
      )}

      <div className="setup-deps-list">
        {deps.map((dep) => {
          const isInstallingThis = installing && activeDepId === dep.id;
          return (
            <div
              key={dep.id}
              className={`setup-dep-row ${dep.installed ? "installed" : ""} ${
                isInstallingThis ? "installing" : ""
              }`}
            >
              <div className="setup-dep-info">
                <div className="setup-dep-top">
                  <span className="setup-dep-name">{dep.name}</span>
                  <span className={`setup-dep-badge ${dep.required ? "req" : "opt"}`}>
                    {dep.required ? "Bắt buộc" : "Tuỳ chọn"}
                  </span>
                </div>
                <div className="setup-dep-desc">{dep.description}</div>
                {dep.installed && dep.resolvedPath && (
                  <div className="setup-dep-path" title={dep.resolvedPath}>
                    {dep.resolvedPath}
                  </div>
                )}
                {!dep.installed && dep.error && (
                  <div className="setup-dep-error">{dep.error}</div>
                )}
                {!dep.installed && !dep.error && (
                  <div className="setup-dep-hint">{dep.installHint}</div>
                )}
              </div>

              <div className="setup-dep-action">
                {dep.installed ? (
                  <span className="setup-status-ok">
                    <CheckCircle2 size={14} />
                    <span>Đã cài</span>
                  </span>
                ) : isInstallingThis ? (
                  <span className="setup-status-installing">
                    <img
                      src="/mb-logo-app.png"
                      alt=""
                      className="mb-logo-loading"
                      style={{ width: 14, height: 14 }}
                    />
                    <span>Đang cài...</span>
                  </span>
                ) : dep.canAutoInstall ? (
                  <button
                    type="button"
                    className="setup-dep-btn"
                    disabled={installing}
                    onClick={() => onInstallIds([dep.id])}
                  >
                    <Download size={12} />
                    <span>Cài ngay</span>
                  </button>
                ) : (
                  <span className="setup-status-manual">Cần cài tay</span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {logs.length > 0 && (
        <div className="setup-log-box">
          <div className="setup-log-title">
            <Terminal size={12} />
            <span>Log cài đặt trực tiếp</span>
          </div>
          <pre ref={logPreRef} className="setup-log-pre">
            {visibleLogs.join("\n")}
          </pre>
        </div>
      )}

      {embedded && (
        <div className="setup-footer-note" style={{ marginTop: 12 }}>
          Công cụ được cài tự động vào <code>~/.matchbox-ide/</code> hoặc <code>~/.local/bin/</code>
        </div>
      )}
    </div>
  );
};

export const SetupModal: React.FC<SetupModalProps> = ({
  open,
  deps,
  loading,
  installing,
  activeDepId,
  logs,
  onClose,
  onRefresh,
  onInstallIds,
}) => {
  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={() => !installing && onClose()}>
      <div className="setup-modal" onClick={(e) => e.stopPropagation()}>
        <div className="setup-modal-header">
          <div className="setup-modal-title">
            <Wrench size={15} className="accent-icon" />
            <span>Thiết lập công cụ MatchBoxIDE</span>
          </div>
          <div className="setup-modal-header-actions">
            <button
              type="button"
              className="icon-btn"
              onClick={onRefresh}
              disabled={loading || installing}
              title="Kiểm tra lại công cụ"
            >
              <RefreshCw size={13} className={loading ? "spin" : ""} />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              title={installing ? "Ẩn cửa sổ (cài đặt vẫn chạy nền)" : "Đóng"}
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <SetupPanel
          deps={deps}
          loading={loading}
          installing={installing}
          activeDepId={activeDepId}
          logs={logs}
          onRefresh={onRefresh}
          onInstallIds={onInstallIds}
        />

        <div className="setup-modal-footer">
          <span className="setup-footer-note">
            Công cụ được cài tự động vào <code>~/.matchbox-ide/</code> hoặc <code>~/.local/bin/</code>
          </span>
          <button type="button" className="account-btn" onClick={onClose}>
            {installing ? "Chạy nền" : "Đóng"}
          </button>
        </div>
      </div>
    </div>
  );
};
