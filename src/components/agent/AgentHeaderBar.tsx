import React from "react";
import {
  Bot,
  Check,
  Clock,
  Eraser,
  History,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
} from "lucide-react";
import type { AcpSessionSummary, AgentProvider } from "../../lib/tauri";
import { MOD_SYMBOL, pathBasename } from "../../lib/pathUtils";
import { LogoLoading } from "./ChatMessageRow";
import { formatThreadTime, MAX_OPEN_THREADS } from "./agentUtils";
import type { ThreadState } from "./types";

interface AgentHeaderBarProps {
  provider: AgentProvider;
  onProviderChange: (provider: AgentProvider) => void;
  runningCountByProvider: Record<AgentProvider, number>;
  status: "idle" | "connecting" | "ready" | "error";
  isAuthenticated: boolean;
  isInitializing: boolean;
  atThreadLimit: boolean;
  openThreadCount: number;
  historyMenuRef: React.RefObject<HTMLDivElement | null>;
  historyOpen: boolean;
  historyLoading: boolean;
  historySearch: string;
  historyScope: "workspace" | "all";
  sessions: AcpSessionSummary[];
  filteredSessions: AcpSessionSummary[];
  currentSessionId: string;
  threadsById: Record<string, ThreadState>;
  workspaceDir: string;
  activeThreadWorkspaceDir?: string;
  onToggleHistory: () => void;
  onHistoryScopeChange: (scope: "workspace" | "all") => void;
  onHistorySearchChange: (val: string) => void;
  onRefreshSessions: () => void;
  onSelectSession: (sess: AcpSessionSummary) => void;
  onNewSession: () => void;
  onClearCurrentSession: () => void;
  autoApprove?: boolean;
  onToggleAutoApprove?: (next: boolean) => void;
  hasActiveStream?: boolean;
}

export const AgentHeaderBar: React.FC<AgentHeaderBarProps> = ({
  provider,
  onProviderChange,
  runningCountByProvider,
  status,
  isAuthenticated,
  isInitializing,
  atThreadLimit,
  openThreadCount,
  historyMenuRef,
  historyOpen,
  historyLoading,
  historySearch,
  historyScope,
  sessions,
  filteredSessions,
  currentSessionId,
  threadsById,
  workspaceDir,
  activeThreadWorkspaceDir,
  onToggleHistory,
  onHistoryScopeChange,
  onHistorySearchChange,
  onRefreshSessions,
  onSelectSession,
  onNewSession,
  onClearCurrentSession,
  autoApprove = true,
  onToggleAutoApprove,
  hasActiveStream = false,
}) => (
  <div className="agent-header">
    <div className="agent-title">
      <div className="provider-switch" role="tablist" aria-label="Agent Provider">
        <button
          type="button"
          role="tab"
          aria-selected={provider === "antigravity"}
          className={`provider-switch-btn ${provider === "antigravity" ? "active" : ""} ${runningCountByProvider.antigravity > 0 ? "has-running" : ""}`}
          onClick={() => provider !== "antigravity" && onProviderChange("antigravity")}
        >
          {runningCountByProvider.antigravity > 0 ? (
            <LogoLoading size={12} className="provider-running-star" />
          ) : (
            <Sparkles size={11} />
          )}
          <span className="provider-label-full">Antigravity</span>
          <span className="provider-label-short" aria-hidden="true">AGY</span>
          {runningCountByProvider.antigravity > 0 && (
            <span className="provider-running-count">
              {runningCountByProvider.antigravity}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={provider === "codex"}
          className={`provider-switch-btn ${provider === "codex" ? "active" : ""} ${runningCountByProvider.codex > 0 ? "has-running" : ""}`}
          onClick={() => provider !== "codex" && onProviderChange("codex")}
        >
          {runningCountByProvider.codex > 0 ? (
            <LogoLoading size={12} className="provider-running-star" />
          ) : (
            <Terminal size={11} />
          )}
          <span className="provider-label">Codex</span>
          {runningCountByProvider.codex > 0 && (
            <span className="provider-running-count">
              {runningCountByProvider.codex}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={provider === "claude"}
          className={`provider-switch-btn ${provider === "claude" ? "active" : ""} ${runningCountByProvider.claude > 0 ? "has-running" : ""}`}
          onClick={() => provider !== "claude" && onProviderChange("claude")}
        >
          {runningCountByProvider.claude > 0 ? (
            <LogoLoading size={12} className="provider-running-star" />
          ) : (
            <Bot size={11} />
          )}
          <span className="provider-label">Claude</span>
          {runningCountByProvider.claude > 0 && (
            <span className="provider-running-count">
              {runningCountByProvider.claude}
            </span>
          )}
        </button>
      </div>
      <span
        className={`acp-dot ${status === "ready" && !isAuthenticated ? "connecting" : status}`}
      />
    </div>
    <div className="agent-header-actions">
      {onToggleAutoApprove && (
        <button
          type="button"
          className={`header-approve-toggle ${autoApprove ? "auto" : "ask"}`}
          disabled={hasActiveStream}
          onClick={() => {
            if (!hasActiveStream) onToggleAutoApprove(!autoApprove);
          }}
          title={
            hasActiveStream
              ? "Đợi hoặc dừng thread đang chạy trước khi đổi chế độ Auto/Ask (sẽ khởi động lại ACP)"
              : autoApprove
                ? "Auto-Approve đang bật — click để hỏi xác nhận trước khi chạy lệnh/sửa file"
                : provider === "claude"
                  ? "Chế độ Ask đang bật (Claude CLI non-interactive sẽ chặn sửa file/chạy lệnh) — click để bật Auto-Approve"
                  : "Chế độ hỏi xác nhận đang bật — click để bật Auto-Approve"
          }
          aria-label={autoApprove ? "Auto-Approve enabled" : "Ask before running actions"}
          aria-pressed={autoApprove}
        >
          {autoApprove ? <ShieldCheck size={11} /> : <ShieldAlert size={11} />}
          <span>{autoApprove ? "Auto" : "Ask"}</span>
        </button>
      )}
      <div className="history-picker-wrap" ref={historyMenuRef}>
        <button
          className={`icon-btn ${historyOpen ? "active" : ""}`}
          onClick={onToggleHistory}
          aria-label="Lịch sử các thread"
          disabled={status !== "ready"}
        >
          <History size={14} />
        </button>

        {historyOpen && (
          <div className="history-popover">
            <div className="history-popover-header">
              <span className="history-popover-title">
                Threads ({sessions.length})
              </span>
              <div className="history-popover-actions">
                <div className="history-scope-toggle" role="group" aria-label="History scope">
                  <button
                    type="button"
                    className={`history-scope-btn ${historyScope === "workspace" ? "active" : ""}`}
                    onClick={() => onHistoryScopeChange("workspace")}
                  >
                    Workspace
                  </button>
                  <button
                    type="button"
                    className={`history-scope-btn ${historyScope === "all" ? "active" : ""}`}
                    onClick={() => onHistoryScopeChange("all")}
                  >
                    All
                  </button>
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={onRefreshSessions}
                  aria-label="Refresh threads"
                  disabled={historyLoading}
                >
                  <RefreshCw size={11} className={historyLoading ? "spin" : ""} />
                </button>
                <button
                  type="button"
                  className="history-new-btn"
                  onClick={onNewSession}
                  disabled={status !== "ready" || isInitializing || atThreadLimit}
                  title={
                    atThreadLimit
                      ? `Tối đa ${MAX_OPEN_THREADS} threads mở cùng lúc — hãy đóng bớt 1 tab đã xong`
                      : "Mở thread song song mới"
                  }
                >
                  <Plus size={11} />
                  <span>New</span>
                </button>
              </div>
            </div>

            {sessions.length > 4 && (
              <div className="history-search-box">
                <Search size={11} className="muted-icon" />
                <input
                  type="text"
                  className="history-search-input"
                  value={historySearch}
                  onChange={(e) => onHistorySearchChange(e.target.value)}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  placeholder="Tìm thread..."
                  autoFocus
                />
              </div>
            )}

            <div className="history-popover-list">
              {historyLoading && sessions.length === 0 ? (
                <div className="history-empty">
                  <LogoLoading size={15} />
                  <span>Đang tải lịch sử thread...</span>
                </div>
              ) : filteredSessions.length === 0 ? (
                <div className="history-empty">
                  <span>
                    {historySearch.trim()
                      ? "Không tìm thấy thread phù hợp"
                      : "Chưa có lịch sử thread nào"}
                  </span>
                </div>
              ) : (
                filteredSessions.map((sess) => {
                  const isCurrent = sess.sessionId === currentSessionId;
                  const memThread = threadsById[sess.sessionId];
                  const isRunning = !!memThread?.isStreaming;
                  return (
                    <button
                      key={sess.sessionId}
                      type="button"
                      className={`history-item ${isCurrent ? "active" : ""}`}
                      onClick={() => onSelectSession(sess)}
                      title={`${sess.title}${sess.updatedAt ? `\n${sess.updatedAt}` : ""}`}
                    >
                      {isRunning ? (
                        <LogoLoading size={14} className="history-item-running-icon" />
                      ) : (
                        <MessageSquare size={12} className="history-item-icon" />
                      )}
                      <div className="history-item-main">
                        <div className="history-item-title">{sess.title}</div>
                        <div className="history-item-meta">
                          <Clock size={10} />
                          <span>{formatThreadTime(sess.updatedAt)}</span>
                          {sess.cwd &&
                            (historyScope === "all" ||
                              sess.cwd !== (activeThreadWorkspaceDir || workspaceDir)) && (
                              <span className="history-cwd-tag">
                                {pathBasename(sess.cwd)}
                              </span>
                            )}
                          {isRunning && <span className="history-running-tag">Running</span>}
                          {!isRunning && memThread?.hasUnreadDone && (
                            <span className="history-done-tag">Done</span>
                          )}
                        </div>
                      </div>
                      {isCurrent && <Check size={12} className="history-item-check" />}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>
      <button
        className="icon-btn"
        onClick={onClearCurrentSession}
        aria-label="Clear tab hiện tại & tạo session mới"
        title={`Clear tab hiện tại & tạo session mới (${MOD_SYMBOL}K)`}
        disabled={status !== "ready" || isInitializing}
      >
        <Eraser size={14} />
      </button>
      <button
        className="icon-btn"
        onClick={onNewSession}
        aria-label="New Parallel Thread"
        title={
          atThreadLimit
            ? `Tối đa ${MAX_OPEN_THREADS} threads mở cùng lúc — hãy đóng bớt 1 tab đã xong`
            : `New Parallel Thread (${openThreadCount}/${MAX_OPEN_THREADS})`
        }
        disabled={status !== "ready" || isInitializing || atThreadLimit}
      >
        <Plus size={14} />
      </button>
    </div>
  </div>
);
