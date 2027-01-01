import React from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { pathBasename } from "../../lib/pathUtils";
import { LogoLoading } from "./ChatMessageRow";
import { MAX_OPEN_THREADS } from "./agentUtils";
import type { RunningSubagentInfo, ThreadState } from "./types";

interface ThreadTabDragGhost {
  id: string;
  isActive: boolean;
  top: number;
  width: number;
  height: number;
}

interface ThreadTabsBarProps {
  showThreadTabs: boolean;
  showProjectBadge?: boolean;
  openThreadIds: string[];
  threadsById: Record<string, ThreadState>;
  currentSessionId: string;
  atThreadLimit: boolean;
  threadTabsScrollRef: React.RefObject<HTMLDivElement | null>;
  threadTabElsRef: React.MutableRefObject<Map<string, HTMLDivElement>>;
  threadCountPillRef: React.RefObject<HTMLSpanElement | null>;
  threadTabGhostElRef: React.RefObject<HTMLDivElement | null>;
  threadTabGhostLeftRef: React.MutableRefObject<number>;
  suppressThreadTabClickRef: React.MutableRefObject<boolean>;
  threadTabDragGhost: ThreadTabDragGhost | null;
  onStartThreadTabDrag: (e: React.MouseEvent<HTMLDivElement>, tid: string, isActive: boolean) => void;
  onSwitchThreadTab: (tid: string) => void;
  onCloseThreadTab: (e: React.MouseEvent, tid: string) => void;
  onEnsureOpenTab: (sessionId: string) => void;
  showSubagentBar: boolean;
  subagentListOpen: boolean;
  onToggleSubagentList: () => void;
  runningSubagents: RunningSubagentInfo[];
  runningThreads: ThreadState[];
  runningThreadsCount: number;
  pendingPermissionCounts?: Record<string, number>;
}

export const ThreadTabsBar: React.FC<ThreadTabsBarProps> = ({
  showThreadTabs,
  showProjectBadge = false,
  openThreadIds,
  threadsById,
  currentSessionId,
  atThreadLimit,
  threadTabsScrollRef,
  threadTabElsRef,
  threadCountPillRef,
  threadTabGhostElRef,
  threadTabGhostLeftRef,
  suppressThreadTabClickRef,
  threadTabDragGhost,
  onStartThreadTabDrag,
  onSwitchThreadTab,
  onCloseThreadTab,
  onEnsureOpenTab,
  showSubagentBar,
  subagentListOpen,
  onToggleSubagentList,
  runningSubagents,
  runningThreads,
  runningThreadsCount,
  pendingPermissionCounts,
}) => (
  <>
    {showThreadTabs && (
      <>
        <div
          className="agent-thread-tabs"
          ref={threadTabsScrollRef}
          onWheel={(e) => {
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && threadTabsScrollRef.current) {
              threadTabsScrollRef.current.scrollLeft += e.deltaY;
            }
          }}
        >
          {openThreadIds.map((tid) => {
            const t = threadsById[tid];
            if (!t) return null;
            const isActive = tid === currentSessionId;
            const isDragging = threadTabDragGhost?.id === tid;
            const projectDir = t.focusedProjectDir || t.workspaceDir || "";
            const projectLabel = projectDir ? pathBasename(projectDir) : "";
            return (
              <div
                key={tid}
                ref={(el) => {
                  if (el) threadTabElsRef.current.set(tid, el);
                  else threadTabElsRef.current.delete(tid);
                }}
                className={`agent-thread-tab ${isActive ? "active" : ""} ${t.isStreaming ? "running" : ""} ${isDragging ? "dragging-slot" : ""}`}
                onMouseDown={(e) => onStartThreadTabDrag(e, tid, isActive)}
                onClick={() => {
                  if (suppressThreadTabClickRef.current) return;
                  onSwitchThreadTab(tid);
                }}
                title={`${projectLabel ? `[${projectLabel}] ` : ""}${t.title}`}
              >
                {pendingPermissionCounts && pendingPermissionCounts[tid] > 0 ? (
                  <span
                    className="thread-tab-perm-dot"
                    title={`Chờ duyệt ${pendingPermissionCounts[tid]} quyền`}
                  />
                ) : t.isStreaming ? (
                  <LogoLoading size={18} className="thread-tab-spinner" />
                ) : t.hasUnreadDone ? (
                  <span className="thread-tab-done-dot" />
                ) : null}
                {showProjectBadge && projectLabel && (
                  <span className="agent-thread-tab-project">{projectLabel}</span>
                )}
                <span className="agent-thread-tab-title">{t.title}</span>
                {t.queue.length > 0 && (
                  <span className="thread-tab-queue-badge">
                    +{t.queue.length}
                  </span>
                )}
                {!t.isStreaming && openThreadIds.length > 1 && (
                  <button
                    type="button"
                    className="agent-thread-tab-close"
                    onClick={(e) => onCloseThreadTab(e, tid)}
                    aria-label="Đóng tab thread"
                  >
                    <X size={10} />
                  </button>
                )}
              </div>
            );
          })}
          <span
            ref={threadCountPillRef}
            className={`thread-count-pill ${atThreadLimit ? "full" : ""}`}
            title={`Số thread đang mở (${openThreadIds.length}/${MAX_OPEN_THREADS})`}
          >
            {openThreadIds.length}/{MAX_OPEN_THREADS}
          </span>
        </div>
        {threadTabDragGhost && (() => {
          const gt = threadsById[threadTabDragGhost.id];
          if (!gt) return null;
          const ghostProjectDir = gt.focusedProjectDir || gt.workspaceDir || "";
          const ghostProjectLabel = ghostProjectDir ? pathBasename(ghostProjectDir) : "";
          return (
            <div
              ref={threadTabGhostElRef}
              className={`agent-thread-tab agent-thread-tab-drag-ghost ${threadTabDragGhost.isActive ? "active" : ""} ${gt.isStreaming ? "running" : ""}`}
              style={{
                left: `${threadTabGhostLeftRef.current}px`,
                top: `${threadTabDragGhost.top}px`,
                width: `${threadTabDragGhost.width}px`,
                height: `${threadTabDragGhost.height}px`,
              }}
              aria-hidden="true"
            >
              {gt.isStreaming ? (
                <LogoLoading size={18} className="thread-tab-spinner" />
              ) : gt.hasUnreadDone ? (
                <span className="thread-tab-done-dot" />
              ) : null}
              {showProjectBadge && ghostProjectLabel && (
                <span className="agent-thread-tab-project">{ghostProjectLabel}</span>
              )}
              <span className="agent-thread-tab-title">{gt.title}</span>
              {gt.queue.length > 0 && (
                <span className="thread-tab-queue-badge">+{gt.queue.length}</span>
              )}
            </div>
          );
        })()}
      </>
    )}

    {showSubagentBar && (
      <div className="agent-subagent-bar">
        <button
          type="button"
          className={`agent-subagent-pill ${subagentListOpen ? "open" : ""}`}
          onClick={onToggleSubagentList}
        >
          <span className="agent-subagent-dot" aria-hidden="true" />
          <span className="agent-subagent-summary">
            {runningSubagents.length > 0 && runningThreadsCount > 1
              ? `${runningSubagents.length} ${runningSubagents.length === 1 ? "subagent" : "subagents"} đang chạy · ${runningThreadsCount} threads đang chạy`
              : runningSubagents.length > 0
                ? `${runningSubagents.length} ${runningSubagents.length === 1 ? "subagent" : "subagents"} đang chạy`
                : `${runningThreadsCount} threads đang chạy`}
          </span>
          {subagentListOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
        </button>

        {subagentListOpen && (
          <div className="agent-subagent-list">
            {runningSubagents.map((sa) => (
              <button
                key={sa.id}
                type="button"
                className={`agent-subagent-item ${sa.isCurrentThread ? "current" : ""}`}
                onClick={() => {
                  if (!sa.isCurrentThread && threadsById[sa.sessionId]) {
                    onEnsureOpenTab(sa.sessionId);
                    onSwitchThreadTab(sa.sessionId);
                  }
                }}
              >
                <span className="agent-subagent-dot small" aria-hidden="true" />
                <span className="agent-subagent-item-title">{sa.title}</span>
                <span className="agent-subagent-item-thread">{sa.threadTitle}</span>
              </button>
            ))}
            {runningThreadsCount > 1 &&
              runningThreads
                .filter((rt) => !runningSubagents.some((sa) => sa.sessionId === rt.sessionId))
                .map((rt) => (
                  <button
                    key={rt.sessionId}
                    type="button"
                    className={`agent-subagent-item thread-only ${rt.sessionId === currentSessionId ? "current" : ""}`}
                    onClick={() => {
                      if (rt.sessionId !== currentSessionId) {
                        onEnsureOpenTab(rt.sessionId);
                        onSwitchThreadTab(rt.sessionId);
                      }
                    }}
                  >
                    <LogoLoading size={15} />
                    <span className="agent-subagent-item-title">{rt.title}</span>
                    <span className="agent-subagent-item-thread">
                      {rt.sessionId === currentSessionId ? "Đang xem" : "Chạy nền"}
                    </span>
                  </button>
                ))}
          </div>
        )}
      </div>
    )}
  </>
);
