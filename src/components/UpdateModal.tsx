import React from "react";
import { ArrowUpCircle, CheckCircle2, Download, RefreshCw, Sparkles, X } from "lucide-react";

export type UpdateStatus =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "installing"
  | "error";

export interface AvailableUpdateInfo {
  version: string;
  date?: string;
  body?: string;
}

interface UpdateModalProps {
  open: boolean;
  currentVersion: string;
  status: UpdateStatus;
  updateInfo: AvailableUpdateInfo | null;
  progressPct: number;
  downloadedBytes: number;
  totalBytes: number;
  errorMsg: string | null;
  onCheckNow: () => void;
  onInstallNow: () => void;
  onClose: () => void;
}

function formatMB(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 MB";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const UpdateModal: React.FC<UpdateModalProps> = ({
  open,
  currentVersion,
  status,
  updateInfo,
  progressPct,
  downloadedBytes,
  totalBytes,
  errorMsg,
  onCheckNow,
  onInstallNow,
  onClose,
}) => {
  if (!open) return null;

  const isBusy = status === "checking" || status === "downloading" || status === "installing";

  return (
    <div className="modal-backdrop" onClick={() => !isBusy && onClose()}>
      <div className="update-modal" onClick={(e) => e.stopPropagation()}>
        <div className="update-modal-header">
          <div className="update-modal-title">
            <Sparkles size={15} className="accent-icon" />
            <span>MatchBoxIDE Updates</span>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            disabled={isBusy}
            title="Close"
          >
            <X size={14} />
          </button>
        </div>

        <div className="update-modal-body">
          <div className="update-version-row">
            <span className="update-ver-pill">Current: v{currentVersion}</span>
            {updateInfo && (
              <>
                <span className="update-ver-arrow">→</span>
                <span className="update-ver-pill new">New: v{updateInfo.version}</span>
              </>
            )}
          </div>

          {status === "checking" && (
            <div className="update-state-box">
              <RefreshCw size={16} className="spin accent-icon" />
              <span>Đang kiểm tra phiên bản mới nhất từ GitHub Releases...</span>
            </div>
          )}

          {status === "up-to-date" && (
            <div className="update-state-box ok">
              <CheckCircle2 size={16} />
              <span>MatchBoxIDE v{currentVersion} đang là phiên bản mới nhất!</span>
            </div>
          )}

          {status === "available" && updateInfo && (
            <div className="update-notes-card">
              <div className="update-notes-head">
                <strong>Có bản cập nhật mới v{updateInfo.version}</strong>
                {updateInfo.date && (
                  <span className="update-notes-date">
                    {updateInfo.date.slice(0, 10)}
                  </span>
                )}
              </div>
              <pre className="update-notes-text">
                {updateInfo.body?.trim() || "Cải thiện hiệu năng, giao diện và sửa lỗi mới nhất."}
              </pre>
            </div>
          )}

          {(status === "downloading" || status === "installing") && (
            <div className="update-progress-wrap">
              <div className="update-progress-meta">
                <span>
                  {status === "installing"
                    ? "Đang cài đặt & khởi động lại..."
                    : "Đang tải bản cập nhật..."}
                </span>
                <span>
                  {totalBytes > 0
                    ? `${formatMB(downloadedBytes)} / ${formatMB(totalBytes)} (${progressPct}%)`
                    : `${progressPct}%`}
                </span>
              </div>
              <div className="update-progress-bar">
                <div
                  className="update-progress-fill"
                  style={{ width: `${Math.min(100, Math.max(4, progressPct))}%` }}
                />
              </div>
            </div>
          )}

          {status === "error" && (
            <div className="update-state-box err">
              <span>{errorMsg || "Không thể kiểm tra cập nhật lúc này."}</span>
            </div>
          )}
        </div>

        <div className="update-modal-footer">
          <button
            type="button"
            className="topbar-btn"
            onClick={onCheckNow}
            disabled={isBusy}
          >
            <RefreshCw size={12} className={status === "checking" ? "spin" : ""} />
            <span>Kiểm tra lại</span>
          </button>

          <div className="update-modal-footer-right">
            <button
              type="button"
              className="topbar-btn"
              onClick={onClose}
              disabled={isBusy}
            >
              Để sau
            </button>
            {updateInfo && (status === "available" || status === "error") && (
              <button
                type="button"
                className="update-primary-btn"
                onClick={onInstallNow}
                disabled={isBusy}
              >
                {status === "error" ? <ArrowUpCircle size={13} /> : <Download size={13} />}
                <span>Cập nhật &amp; Khởi động lại</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
