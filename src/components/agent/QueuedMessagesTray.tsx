import React from "react";
import { Check, CornerDownLeft, Pencil, X } from "lucide-react";
import type { QueuedPromptItem } from "./types";

interface QueuedMessagesTrayProps {
  activeQueue: QueuedPromptItem[];
  currentSessionId: string;
  editingQueueId: string | null;
  editingQueueText: string;
  onEditingQueueTextChange: (val: string) => void;
  onStartEdit: (item: QueuedPromptItem) => void;
  onCancelEdit: (sessionId: string) => void;
  onSaveEdit: (sessionId: string, itemId: string) => void;
  onRemoveItem: (sessionId: string, itemId: string) => void;
  onSendNow: (sessionId: string, itemId: string) => void;
}

export const QueuedMessagesTray: React.FC<QueuedMessagesTrayProps> = ({
  activeQueue,
  currentSessionId,
  editingQueueId,
  editingQueueText,
  onEditingQueueTextChange,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onRemoveItem,
  onSendNow,
}) => {
  if (activeQueue.length === 0) return null;
  return (
    <div className="queued-tray">
      <div className="queued-tray-header">
        <span>Queued ({activeQueue.length}) — tự động gửi khi lượt hiện tại xong</span>
      </div>
      <div className="queued-tray-list">
        {activeQueue.map((qItem, idx) => {
          const isEditing = editingQueueId === qItem.id;
          return (
            <div key={qItem.id} className={`queued-item ${isEditing ? "editing" : ""}`}>
              <span className="queued-index">#{idx + 1}</span>
              <div className="queued-item-body">
                {isEditing ? (
                  <textarea
                    className="queued-edit-input"
                    rows={2}
                    autoFocus
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    value={editingQueueText}
                    onChange={(e) => onEditingQueueTextChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        onSaveEdit(currentSessionId, qItem.id);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        onCancelEdit(currentSessionId);
                      }
                    }}
                    placeholder="Chỉnh sửa tin nhắn đang chờ... (Enter để lưu, Esc để huỷ)"
                  />
                ) : (
                  <div
                    className="queued-item-text"
                    onDoubleClick={() => onStartEdit(qItem)}
                  >
                    {qItem.rawPrompt.trim() || "(Attached files)"}
                  </div>
                )}
                {qItem.attachmentLabels.length > 0 && (
                  <div className="queued-item-atts">
                    {qItem.attachmentLabels.join(", ")}
                  </div>
                )}
              </div>
              {isEditing ? (
                <div className="queued-edit-actions">
                  <button
                    type="button"
                    className="queued-action-btn save"
                    onClick={() => onSaveEdit(currentSessionId, qItem.id)}
                  >
                    <Check size={11} />
                    <span>Lưu</span>
                  </button>
                  <button
                    type="button"
                    className="queued-action-btn remove"
                    onClick={() => onCancelEdit(currentSessionId)}
                    aria-label="Huỷ sửa"
                  >
                    <X size={11} />
                  </button>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    className="queued-action-btn edit"
                    onClick={() => onStartEdit(qItem)}
                    aria-label="Chỉnh sửa tin nhắn đang chờ"
                  >
                    <Pencil size={11} />
                  </button>
                  <button
                    type="button"
                    className="queued-action-btn steer"
                    onClick={() => onSendNow(currentSessionId, qItem.id)}
                  >
                    <CornerDownLeft size={11} />
                    <span>Gửi ngay</span>
                  </button>
                  <button
                    type="button"
                    className="queued-action-btn remove"
                    onClick={() => onRemoveItem(currentSessionId, qItem.id)}
                    aria-label="Xoá khỏi hàng chờ"
                  >
                    <X size={11} />
                  </button>
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
