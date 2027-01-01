import React from "react";
import { Undo2, X } from "lucide-react";
import { FileIcon } from "../FileIcon";
import { pathBasename } from "../../lib/pathUtils";
import { LogoLoading } from "./ChatMessageRow";
import type { RollbackDialogState } from "./types";

interface RollbackDialogModalProps {
  dialog: RollbackDialogState;
  isRepoBusy: boolean;
  onClose: () => void;
  onChange: React.Dispatch<React.SetStateAction<RollbackDialogState | null>>;
  onConfirm: () => void;
  onOpenFile: (absPath: string) => void;
}

export const RollbackDialogModal: React.FC<RollbackDialogModalProps> = ({
  dialog,
  isRepoBusy,
  onClose,
  onChange,
  onConfirm,
  onOpenFile,
}) => {
  const selectedCount = dialog.changes.filter(
    (ch) => Boolean(dialog.selectedPaths[ch.absPath])
  ).length;
  const allSelected = dialog.changes.length > 0 && selectedCount === dialog.changes.length;
  const showProjectPrefix =
    dialog.checkpoints.length > 1 ||
    new Set(dialog.changes.map((c) => c.root)).size > 1;

  return (
    <div
      className="modal-backdrop"
      onClick={() => !dialog.restoring && onClose()}
    >
      <div className="rollback-modal" onClick={(e) => e.stopPropagation()}>
        <div className="rollback-modal-header">
          <div className="rollback-modal-title">
            <Undo2 size={14} className="accent-icon" />
            <span>Rollback code về trước yêu cầu này</span>
          </div>
          <button
            type="button"
            className="icon-btn"
            disabled={dialog.restoring}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
        <div className="rollback-modal-body">
          <div className="rollback-prompt-preview">
            “{dialog.promptText.slice(0, 140)}
            {dialog.promptText.length > 140 ? "…" : ""}”
          </div>
          {dialog.loading ? (
            <div className="rollback-loading">
              <LogoLoading size={14} />
              <span>Đang quét các file đã thay đổi...</span>
            </div>
          ) : dialog.error ? (
            <div className="rollback-error">{dialog.error}</div>
          ) : (
            <>
              {isRepoBusy && (
                <div className="rollback-busy-warn">
                  Đang có thread khác chạy trên dự án này — hãy đợi hoàn tất hoặc bấm Stop
                  trước khi xác nhận Rollback.
                </div>
              )}
              <div className="rollback-toolbar">
                <span className="rollback-summary">
                  Chọn file hoàn tác ({selectedCount}/{dialog.changes.length}):
                </span>
                <button
                  type="button"
                  className="rollback-select-toggle"
                  disabled={dialog.restoring}
                  onClick={() => {
                    onChange((prev) => {
                      if (!prev) return null;
                      const nextVal = !allSelected;
                      const nextMap: Record<string, boolean> = {};
                      for (const ch of prev.changes) {
                        nextMap[ch.absPath] = nextVal;
                      }
                      return { ...prev, selectedPaths: nextMap };
                    });
                  }}
                >
                  {allSelected ? "Bỏ chọn hết" : "Chọn tất cả"}
                </button>
              </div>
              <div className="rollback-file-list">
                {dialog.changes.map((ch) => {
                  const checked = Boolean(dialog.selectedPaths[ch.absPath]);
                  return (
                    <div
                      key={`${ch.root}:${ch.relPath}`}
                      className={`rollback-file-item ${checked ? "checked" : ""}`}
                    >
                      <input
                        type="checkbox"
                        className="rollback-file-check"
                        checked={checked}
                        disabled={dialog.restoring}
                        onChange={(e) => {
                          const val = e.target.checked;
                          onChange((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  selectedPaths: {
                                    ...prev.selectedPaths,
                                    [ch.absPath]: val,
                                  },
                                }
                              : null
                          );
                        }}
                        aria-label={`Chọn rollback ${ch.relPath}`}
                      />
                      <button
                        type="button"
                        className="rollback-file-row"
                        onClick={() => onOpenFile(ch.absPath)}
                        title={`Mở ${ch.absPath}`}
                      >
                        <span
                          className={`rollback-status-badge st-${ch.status.toLowerCase()}`}
                        >
                          {ch.status === "A"
                            ? "Xoá mới"
                            : ch.status === "D"
                              ? "Khôi phục"
                              : "Hoàn tác"}
                        </span>
                        <FileIcon name={ch.relPath} size={13} />
                        <span className="rollback-file-path">
                          {showProjectPrefix
                            ? `${pathBasename(ch.root)}/${ch.relPath}`
                            : ch.relPath}
                        </span>
                      </button>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
        <div className="rollback-modal-footer">
          <button
            type="button"
            className="topbar-btn"
            disabled={dialog.restoring}
            onClick={onClose}
          >
            Huỷ
          </button>
          <button
            type="button"
            className="rollback-confirm-btn"
            disabled={
              dialog.loading || dialog.restoring || isRepoBusy || selectedCount === 0
            }
            onClick={onConfirm}
          >
            <Undo2 size={12} />
            <span>
              {dialog.restoring ? "Đang rollback..." : `Rollback ${selectedCount} file`}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
