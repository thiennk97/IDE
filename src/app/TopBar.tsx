import React from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Check,
  ChevronDown,
  FolderOpen,
  FolderPlus,
  PanelLeft,
  PanelRight,
  Save,
  Settings,
  TerminalSquare,
  UserCircle2,
} from "lucide-react";
import type { AgentProvider } from "../lib/tauri";
import { isMac, MOD_LABEL, pathBasename } from "../lib/pathUtils";
import type { ModelQuotaSummary } from "../components/AgentPanel";

interface TopBarProps {
  projects: string[];
  workspaceDir: string;
  workspaceName: string;
  projectMenuRef: React.RefObject<HTMLDivElement | null>;
  projectMenuOpen: boolean;
  setProjectMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  onAddProjectFolder: () => void;
  onSelectActiveProject: (projDir: string) => void;
  activeTabDirty: boolean;
  onSaveActiveFile: () => void;
  agentProvider: AgentProvider;
  acpConnected: boolean;
  modelQuota: ModelQuotaSummary | null;
  onOpenAccountModal: () => void;
  showTerminal: boolean;
  onToggleTerminal: () => void;
  depsInstalling: boolean;
  missingDepsCount: number;
  onOpenSettings: () => void;
  showLeft: boolean;
  onToggleLeft: () => void;
  showRight: boolean;
  onToggleRight: () => void;
  isWindowMaximized: boolean;
}

export const TopBar: React.FC<TopBarProps> = ({
  projects,
  workspaceDir,
  workspaceName,
  projectMenuRef,
  projectMenuOpen,
  setProjectMenuOpen,
  onAddProjectFolder,
  onSelectActiveProject,
  activeTabDirty,
  onSaveActiveFile,
  agentProvider,
  acpConnected,
  modelQuota,
  onOpenAccountModal,
  showTerminal,
  onToggleTerminal,
  depsInstalling,
  missingDepsCount,
  onOpenSettings,
  showLeft,
  onToggleLeft,
  showRight,
  onToggleRight,
  isWindowMaximized,
}) => (
  <header
    className={`topbar ${isMac ? "topbar-mac-overlay" : "topbar-win-frameless"}`}
    data-tauri-drag-region
  >
    <div className="topbar-left" data-tauri-drag-region>
      <div className="brand" data-tauri-drag-region>
        <img src="/mb-logo-app.png" alt="MatchBoxIDE" className="brand-logo" />
        <span className="brand-name">MatchBoxIDE</span>
      </div>
      <div className="workspace-switcher" ref={projectMenuRef}>
        <button
          type="button"
          className={`workspace-btn ${projectMenuOpen ? "open" : ""}`}
          onClick={() => {
            if (projects.length === 0) {
              onAddProjectFolder();
            } else {
              setProjectMenuOpen((v) => !v);
            }
          }}
          title={
            workspaceDir
              ? `Active Project: ${workspaceDir} (click để đổi dự án focus)`
              : "Add Project Folder"
          }
        >
          <FolderOpen size={13} />
          <span className="workspace-btn-label">
            {workspaceDir ? workspaceName : "Add Project"}
          </span>
          {projects.length > 0 && <ChevronDown size={11} className="workspace-btn-caret" />}
        </button>

        {projectMenuOpen && (
          <div className="workspace-popover">
            <div className="workspace-popover-header">Active Project</div>
            <div className="workspace-popover-list">
              {projects.map((projDir) => {
                const name = pathBasename(projDir) || projDir;
                const isSelected = projDir === workspaceDir;
                return (
                  <button
                    key={projDir}
                    type="button"
                    className={`workspace-option ${isSelected ? "selected" : ""}`}
                    onClick={() => onSelectActiveProject(projDir)}
                    title={projDir}
                  >
                    <FolderOpen size={13} className="workspace-option-icon" />
                    <span className="workspace-option-name">{name}</span>
                    {isSelected && <Check size={12} className="workspace-option-check" />}
                  </button>
                );
              })}
            </div>
            <div className="workspace-popover-sep" />
            <button
              type="button"
              className="workspace-option add-project-opt"
              onClick={() => {
                setProjectMenuOpen(false);
                onAddProjectFolder();
              }}
            >
              <FolderPlus size={13} />
              <span className="workspace-option-name">Add Project Folder...</span>
            </button>
          </div>
        )}
      </div>
    </div>

    <div
      className="topbar-drag-spacer"
      data-tauri-drag-region
      onDoubleClick={() => {
        if (!isMac) void getCurrentWindow().toggleMaximize().catch(() => {});
      }}
    />

    <div className="topbar-right">
      {activeTabDirty && (
        <button className="topbar-btn accent" onClick={onSaveActiveFile} title={`Save (${MOD_LABEL}+S)`}>
          <Save size={13} />
          <span>Save</span>
        </button>
      )}
      <button
        className="topbar-btn account-trigger-btn"
        onClick={onOpenAccountModal}
        title={
          agentProvider === "codex"
            ? "Quản lý / Đăng nhập tài khoản OpenAI Codex"
            : agentProvider === "claude"
              ? "Quản lý / Đăng nhập tài khoản Anthropic Claude"
              : "Quản lý / Đổi tài khoản Google Antigravity"
        }
      >
        <UserCircle2 size={13} className={acpConnected ? "accent-icon" : "muted-icon"} />
        <span>
          {modelQuota?.tierName ||
            (agentProvider === "codex"
              ? "Codex"
              : agentProvider === "claude"
                ? "Claude"
                : "Account")}
        </span>
      </button>
      <button
        className={`icon-btn ${showTerminal ? "active" : ""}`}
        onClick={onToggleTerminal}
        title={`Toggle Integrated Terminal (${MOD_LABEL}+\`)`}
      >
        <TerminalSquare size={15} />
      </button>
      <button
        className="icon-btn"
        onClick={onOpenSettings}
        title={
          depsInstalling
            ? `Cài đặt MatchBoxIDE (${MOD_LABEL}+,) — đang cài công cụ...`
            : missingDepsCount > 0
              ? `Cài đặt MatchBoxIDE (${MOD_LABEL}+,) — còn thiếu ${missingDepsCount} công cụ trong tab Setup`
              : `Cài đặt MatchBoxIDE (${MOD_LABEL}+,)`
        }
        style={{ position: "relative" }}
      >
        <Settings size={15} />
        {(missingDepsCount > 0 || depsInstalling) && (
          <span
            style={{
              position: "absolute",
              top: 3,
              right: 3,
              width: 6,
              height: 6,
              borderRadius: "50%",
              background: depsInstalling ? "var(--accent)" : "var(--yellow, #fac863)",
            }}
          />
        )}
      </button>
      <button
        className={`icon-btn ${showLeft ? "active" : ""}`}
        onClick={onToggleLeft}
        title={`Toggle Sidebar (${MOD_LABEL}+B)`}
      >
        <PanelLeft size={15} />
      </button>
      <button
        className={`icon-btn ${showRight ? "active" : ""}`}
        onClick={onToggleRight}
        title={`Toggle Antigravity Agent (${MOD_LABEL}+L)`}
      >
        <PanelRight size={15} />
      </button>
      {!isMac && (
        <div className="win-window-controls" aria-label="Window controls">
          <button
            type="button"
            className="win-ctrl-btn"
            onClick={() => void getCurrentWindow().minimize().catch(() => {})}
            title="Minimize"
            aria-label="Minimize"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path d="M1 5.5h8" stroke="currentColor" strokeWidth="1" />
            </svg>
          </button>
          <button
            type="button"
            className="win-ctrl-btn"
            onClick={() => void getCurrentWindow().toggleMaximize().catch(() => {})}
            title={isWindowMaximized ? "Restore" : "Maximize"}
            aria-label={isWindowMaximized ? "Restore" : "Maximize"}
          >
            {isWindowMaximized ? (
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <path
                  d="M3 2.5V1.5h5.5V7H7.5M1.5 3.5h5.5V9H1.5z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1"
                />
              </svg>
            ) : (
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <rect
                  x="1.5"
                  y="1.5"
                  width="7"
                  height="7"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1"
                />
              </svg>
            )}
          </button>
          <button
            type="button"
            className="win-ctrl-btn close"
            onClick={() => void getCurrentWindow().close().catch(() => {})}
            title="Close"
            aria-label="Close"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path
                d="M1.5 1.5l7 7M8.5 1.5l-7 7"
                stroke="currentColor"
                strokeWidth="1.1"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>
      )}
    </div>
  </header>
);
