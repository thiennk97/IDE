import React, { useEffect, useState, useSyncExternalStore } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpCircle,
  Check,
  Cpu,
  GitBranch,
  Palette,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import {
  gitLineBlame,
  type AccountQuotaResponse,
  type AgentProvider,
  type GitBlameInfo,
} from "../lib/tauri";
import { isSubpathOf, MOD_LABEL } from "../lib/pathUtils";
import { detectLanguageLabel, type EditorThemeName } from "../lib/languages";
import type { ModelQuotaSummary } from "../components/AgentPanel";
import type { AvailableUpdateInfo } from "../components/UpdateModal";
import { EMPTY_GIT_STATUS, INITIAL_CURSOR_INFO, type CursorStore } from "./appUtils";
import {
  useDiagnosticsForPath,
  useGitStore,
  type DiagnosticsStore,
  type GitStore,
} from "../stores/externalStores";

const StatusGitBranch: React.FC<{
  gitStore: GitStore;
  workspaceDir: string;
  onOpenGitPanel: () => void;
}> = React.memo(({ gitStore, workspaceDir, onOpenGitPanel }) => {
  const gitStatus = useGitStore(
    gitStore,
    (s) => (workspaceDir && s.byProject[workspaceDir]?.status) || EMPTY_GIT_STATUS
  );
  if (!gitStatus.branch) return null;
  return (
    <button
      className="status-btn"
      onClick={onOpenGitPanel}
      title={`Open Git Panel (${MOD_LABEL}+Shift+G)`}
    >
      <GitBranch size={12} />
      <span>{gitStatus.branch}</span>
      {gitStatus.changedCount > 0 && (
        <span className="status-badge">{gitStatus.changedCount}</span>
      )}
    </button>
  );
});

const StatusDiagnostics: React.FC<{
  diagnosticsStore: DiagnosticsStore;
  activeTabPath: string | null;
}> = React.memo(({ diagnosticsStore, activeTabPath }) => {
  const activeDiagnostics = useDiagnosticsForPath(diagnosticsStore, activeTabPath);
  const errorCount = activeDiagnostics.filter((d) => d.severity === "error").length;
  const warnCount = activeDiagnostics.filter((d) => d.severity === "warning").length;
  if (errorCount === 0 && warnCount === 0) return null;
  return (
    <span className="status-item">
      {errorCount > 0 && (
        <span className="diag-count error">
          <AlertCircle size={11} /> {errorCount}
        </span>
      )}
      {warnCount > 0 && (
        <span className="diag-count warn">
          <AlertTriangle size={11} /> {warnCount}
        </span>
      )}
    </span>
  );
});

const StatusCursor: React.FC<{ store: CursorStore }> = React.memo(({ store }) => {
  const cursor = useSyncExternalStore(store.subscribe, store.get, store.get);
  return (
    <span className="status-item">
      Ln {cursor.line}, Col {cursor.col}
    </span>
  );
});

const StatusLineBlame: React.FC<{
  store: CursorStore;
  projects: string[];
  workspaceDir: string;
  activeTabPath: string | null;
  activeIsBinary: boolean;
  gitRefreshSeq: number;
}> = React.memo(({ store, projects, workspaceDir, activeTabPath, activeIsBinary, gitRefreshSeq }) => {
  const cursorLine = useSyncExternalStore(
    store.subscribe,
    () => store.get().line,
    () => INITIAL_CURSOR_INFO.line
  );
  const [lineBlame, setLineBlame] = useState<GitBlameInfo | null>(null);

  useEffect(() => {
    if (!activeTabPath || activeIsBinary || !cursorLine) {
      setLineBlame(null);
      return;
    }
    const ownerRoot = projects.find((p) => isSubpathOf(activeTabPath, p)) || workspaceDir;
    if (!ownerRoot) {
      setLineBlame(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      gitLineBlame(ownerRoot, activeTabPath, cursorLine)
        .then((info) => {
          if (!cancelled) setLineBlame(info);
        })
        .catch(() => {
          if (!cancelled) setLineBlame(null);
        });
    }, 280);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [projects, workspaceDir, activeTabPath, activeIsBinary, cursorLine, gitRefreshSeq]);

  if (!lineBlame) return null;
  return (
    <span
      className="status-blame"
      title={`${lineBlame.hash} • ${lineBlame.author} (${lineBlame.date}) ${lineBlame.summary}`}
    >
      {lineBlame.author}, {lineBlame.date}
      {lineBlame.summary ? ` — ${lineBlame.summary}` : ""}
    </span>
  );
});

export interface ThemeOptionItem {
  id: EditorThemeName;
  label: string;
  swatches: string[];
  custom?: boolean;
}

interface StatusBarProps {
  gitStore: GitStore;
  diagnosticsStore: DiagnosticsStore;
  onOpenGitPanel: () => void;
  modelQuota: ModelQuotaSummary | null;
  accountQuota: AccountQuotaResponse | null;
  quotaLoading: boolean;
  quotaPopoverRef: React.RefObject<HTMLDivElement | null>;
  quotaPopoverOpen: boolean;
  setQuotaPopoverOpen: React.Dispatch<React.SetStateAction<boolean>>;
  onRefreshQuota: (force?: boolean) => void;
  acpConnected: boolean;
  acpStatusLabel: string;
  agentProvider: AgentProvider;
  activeLspSummary: { status: string; label: string; tooltip: string } | null;
  cursorStore: CursorStore;
  projects: string[];
  workspaceDir: string;
  activeTabPath: string | null;
  activeIsBinary: boolean;
  gitRefreshSeq: number;
  toast: string | null;
  updateInfo: AvailableUpdateInfo | null;
  appVersion: string;
  onOpenUpdateModal: () => void;
  onCheckUpdates: () => void;
  hasActiveTab: boolean;
  themeMenuRef: React.RefObject<HTMLDivElement | null>;
  themeMenuOpen: boolean;
  setThemeMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  allThemes: ThemeOptionItem[];
  themeName: EditorThemeName;
  onSelectTheme: (id: EditorThemeName) => void;
}

export const StatusBar: React.FC<StatusBarProps> = ({
  gitStore,
  diagnosticsStore,
  onOpenGitPanel,
  modelQuota,
  accountQuota,
  quotaLoading,
  quotaPopoverRef,
  quotaPopoverOpen,
  setQuotaPopoverOpen,
  onRefreshQuota,
  acpConnected,
  acpStatusLabel,
  agentProvider,
  activeLspSummary,
  cursorStore,
  projects,
  workspaceDir,
  activeTabPath,
  activeIsBinary,
  gitRefreshSeq,
  toast,
  updateInfo,
  appVersion,
  onOpenUpdateModal,
  onCheckUpdates,
  hasActiveTab,
  themeMenuRef,
  themeMenuOpen,
  setThemeMenuOpen,
  allThemes,
  themeName,
  onSelectTheme,
}) => {
  const selectedModelId = modelQuota?.modelId || "";
  const isThirdPartyModel =
    selectedModelId.startsWith("claude-") || selectedModelId.startsWith("gpt-");
  const activeGroup =
    accountQuota?.groups.find((g) => {
      const n = g.name.toLowerCase();
      return isThirdPartyModel ? n.includes("claude") || n.includes("gpt") : n.includes("gemini");
    }) || accountQuota?.groups[0];

  const bucket5h = activeGroup?.buckets.find((b) => b.window === "5h");
  const bucketWeekly = activeGroup?.buckets.find((b) => b.window === "weekly");
  const pct5h = bucket5h?.remainingPercent;
  const pctWeekly = bucketWeekly?.remainingPercent;
  const barClass = (pct?: number | null) =>
    pct == null ? "ok" : pct <= 15 ? "danger" : pct <= 35 ? "warn" : "ok";

  const formatResetShort = (iso?: string | null) => {
    if (!iso) return "";
    const diffMs = new Date(iso).getTime() - Date.now();
    if (!Number.isFinite(diffMs) || diffMs <= 0) return "refreshing soon";
    const mins = Math.round(diffMs / 60000);
    if (mins < 60) return `resets in ${mins}m`;
    const hrs = Math.floor(mins / 60);
    const remM = mins % 60;
    if (hrs < 24) return `resets in ${hrs}h ${remM}m`;
    const days = Math.floor(hrs / 24);
    const remH = hrs % 24;
    return `resets in ${days}d ${remH}h`;
  };

  return (
    <footer className="statusbar">
      <div className="status-left">
        <StatusGitBranch
          gitStore={gitStore}
          workspaceDir={workspaceDir}
          onOpenGitPanel={onOpenGitPanel}
        />
        <div className="quota-status-wrap" ref={quotaPopoverRef}>
          <button
            type="button"
            className="status-quota"
            onClick={() => {
              setQuotaPopoverOpen((v) => !v);
              if (!quotaPopoverOpen) onRefreshQuota(false);
            }}
            title="Click để xem chi tiết Quota 5-hour & Weekly giống Antigravity"
          >
            <Sparkles size={11} className={acpConnected ? "accent-icon" : "muted-icon"} />
            <span className="quota-model">
              {modelQuota?.modelName || acpStatusLabel}
            </span>
            {pct5h != null && (
              <span className="quota-metric">
                <span className="quota-label">5h</span>
                <span className="quota-bar">
                  <span
                    className={`quota-bar-fill ${barClass(pct5h)}`}
                    style={{ width: `${pct5h}%` }}
                  />
                </span>
                <span className={`quota-pct ${barClass(pct5h)}`}>{pct5h}%</span>
              </span>
            )}
            {pctWeekly != null && (
              <span className="quota-metric">
                <span className="quota-label">Wk</span>
                <span className="quota-bar">
                  <span
                    className={`quota-bar-fill ${barClass(pctWeekly)}`}
                    style={{ width: `${pctWeekly}%` }}
                  />
                </span>
                <span className={`quota-pct ${barClass(pctWeekly)}`}>{pctWeekly}%</span>
              </span>
            )}
          </button>

          {quotaPopoverOpen && (
            <div className="quota-popover">
              <div className="quota-popover-header">
                <span>
                  Quota (
                  {modelQuota?.tierName ||
                    (agentProvider === "codex"
                      ? "Codex"
                      : agentProvider === "claude"
                        ? "Claude"
                        : "Antigravity")}
                  )
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => onRefreshQuota(true)}
                  title="Refresh Quota"
                >
                  <RefreshCw size={11} className={quotaLoading ? "spin" : ""} />
                </button>
              </div>
              <div className="quota-popover-body">
                {!accountQuota || accountQuota.groups.length === 0 ? (
                  <div className="tree-muted">
                    {quotaLoading
                      ? "Đang tải quota..."
                      : accountQuota?.description || "Không có dữ liệu quota."}
                  </div>
                ) : (
                  accountQuota.groups.map((grp) => {
                    const isCurrent = grp.name === activeGroup?.name;
                    return (
                      <div
                        key={grp.name}
                        className={`quota-group-card ${isCurrent ? "active-group" : ""}`}
                      >
                        <div className="quota-group-title">
                          <span>{grp.name}</span>
                          {isCurrent && <span className="quota-active-tag">Active</span>}
                        </div>
                        {grp.buckets.map((b) => {
                          const p = b.remainingPercent ?? 0;
                          const cls = barClass(b.remainingPercent);
                          const resetLabel = formatResetShort(b.resetTime);
                          return (
                            <div key={b.id} className="quota-bucket-row">
                              <div className="quota-bucket-top">
                                <span className="quota-bucket-name">
                                  {b.window === "5h"
                                    ? "5-Hour Limit"
                                    : b.window === "weekly"
                                      ? "Weekly Limit"
                                      : b.name}
                                </span>
                                <span className={`quota-pct ${cls}`}>
                                  {b.remainingPercent != null ? `${p}%` : "N/A"}
                                </span>
                              </div>
                              <div className="quota-popover-bar">
                                <div
                                  className={`quota-bar-fill ${cls}`}
                                  style={{ width: `${p}%` }}
                                />
                              </div>
                              {resetLabel && (
                                <div className="quota-bucket-reset">{resetLabel}</div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>
        {activeLspSummary && (
          <span
            className={`status-item lsp-status ${activeLspSummary.status}`}
            title={activeLspSummary.tooltip}
          >
            <Cpu size={11} />
            <span>{activeLspSummary.label}</span>
          </span>
        )}
        <StatusDiagnostics
          diagnosticsStore={diagnosticsStore}
          activeTabPath={activeTabPath}
        />
        <StatusLineBlame
          store={cursorStore}
          projects={projects}
          workspaceDir={workspaceDir}
          activeTabPath={activeTabPath}
          activeIsBinary={activeIsBinary}
          gitRefreshSeq={gitRefreshSeq}
        />
      </div>

      <div className="status-right">
        {toast && <span className="status-toast">{toast}</span>}
        <button
          type="button"
          className={`status-btn status-version-btn ${updateInfo ? "has-update" : ""}`}
          onClick={() => {
            if (updateInfo) onOpenUpdateModal();
            else onCheckUpdates();
          }}
          title={
            updateInfo
              ? `Có bản cập nhật v${updateInfo.version} — nhấn để cập nhật`
              : `MatchBoxIDE v${appVersion} — nhấn để kiểm tra cập nhật`
          }
        >
          {updateInfo && <ArrowUpCircle size={11} />}
          <span>{updateInfo ? `v${appVersion} → v${updateInfo.version}` : `v${appVersion}`}</span>
        </button>
        {hasActiveTab && activeTabPath && (
          <>
            <StatusCursor store={cursorStore} />
            <span className="status-item">{detectLanguageLabel(activeTabPath)}</span>
          </>
        )}
        <div className="theme-picker-wrap" ref={themeMenuRef}>
          <button
            className={`status-btn theme-btn ${themeMenuOpen ? "open" : ""}`}
            onClick={() => setThemeMenuOpen((v) => !v)}
            title="Switch Color Theme"
          >
            <Palette size={11} />
            <span>{allThemes.find((t) => t.id === themeName)?.label || "Mariana"}</span>
          </button>

          {themeMenuOpen && (
            <div className="theme-popover">
              <div className="theme-popover-header">Color Theme</div>
              <div className="theme-popover-list">
                {allThemes.map((opt) => {
                  const isSelected = opt.id === themeName;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`theme-option ${isSelected ? "selected" : ""}`}
                      onClick={() => {
                        onSelectTheme(opt.id);
                        setThemeMenuOpen(false);
                      }}
                    >
                      <span className="theme-swatches" aria-hidden="true">
                        {opt.swatches.map((hex, i) => (
                          <span
                            key={i}
                            className="theme-swatch-dot"
                            style={{ backgroundColor: hex }}
                          />
                        ))}
                      </span>
                      <span className="theme-option-name">{opt.label}</span>
                      {opt.custom && <span className="theme-custom-tag">PKG</span>}
                      {isSelected && <Check size={12} className="theme-option-check" />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </footer>
  );
};
