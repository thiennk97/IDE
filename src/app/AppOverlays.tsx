import React from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  Check,
  Copy,
  Edit3,
  FilePlus,
  FolderOpen,
  FolderPlus,
  Link2,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { revealInFinder, type FileEntry } from "../lib/tauri";
import {
  isSubpathOf,
  MOD_SYMBOL,
  pathToFileUrl,
  relativePathFrom,
  REVEAL_IN_OS_LABEL,
} from "../lib/pathUtils";
import type { OpenTab } from "./appUtils";

export interface SidebarContextMenuState {
  x: number;
  y: number;
  entry: FileEntry;
  rootPath: string;
  isProjectRoot?: boolean;
}

export interface TabContextMenuState {
  x: number;
  y: number;
  path: string;
}

export interface FilePromptState {
  mode: "new_file" | "new_folder" | "rename";
  targetDir: string;
  oldPath?: string;
  initialValue: string;
}

interface AppOverlaysProps {
  contextMenu: SidebarContextMenuState | null;
  setContextMenu: React.Dispatch<React.SetStateAction<SidebarContextMenuState | null>>;
  parentDirOf: (p: string) => string;
  projects: string[];
  switchActiveProject: (dir: string) => void;
  setShowLeft: (show: boolean) => void;
  setLeftTab: (tab: "files" | "search" | "git") => void;
  setSearchPresetWhere: (v: { glob: string; seq: number }) => void;
  moveProjectToTop: (dir: string) => void;
  moveProjectByOffset: (dir: string, offset: -1 | 1) => void;
  handleDeleteEntry: (entry: FileEntry) => void;
  copyToClipboard: (text: string, label: string) => void;
  showToast: (msg: string) => void;
  setShowRight: (show: boolean) => void;
  onAttachContextRef: (path: string) => void;

  tabContextMenu: TabContextMenuState | null;
  setTabContextMenu: React.Dispatch<React.SetStateAction<TabContextMenuState | null>>;
  tabs: OpenTab[];
  workspaceDir: string;
  closeTab: (path: string) => void;
  closeOtherTabs: (path: string) => void;
  closeTabsToLeft: (path: string) => void;
  closeTabsToRight: (path: string) => void;
  closeSavedTabs: () => void;
  closeAllTabs: () => void;
  onReloadTabFromDisk: (path: string) => void;

  filePrompt: FilePromptState | null;
  setFilePrompt: React.Dispatch<React.SetStateAction<FilePromptState | null>>;
  filePromptValue: string;
  setFilePromptValue: React.Dispatch<React.SetStateAction<string>>;
  onFilePromptSubmit: (e: React.FormEvent) => void;
}

export const AppOverlays: React.FC<AppOverlaysProps> = ({
  contextMenu,
  setContextMenu,
  parentDirOf,
  projects,
  switchActiveProject,
  setShowLeft,
  setLeftTab,
  setSearchPresetWhere,
  moveProjectToTop,
  moveProjectByOffset,
  handleDeleteEntry,
  copyToClipboard,
  showToast,
  setShowRight,
  onAttachContextRef,
  tabContextMenu,
  setTabContextMenu,
  tabs,
  workspaceDir,
  closeTab,
  closeOtherTabs,
  closeTabsToLeft,
  closeTabsToRight,
  closeSavedTabs,
  closeAllTabs,
  onReloadTabFromDisk,
  filePrompt,
  setFilePrompt,
  filePromptValue,
  setFilePromptValue,
  onFilePromptSubmit,
}) => (
  <>
    {contextMenu && (() => {
      const { entry, rootPath, isProjectRoot } = contextMenu;
      const targetDir = entry.isDir ? entry.path : parentDirOf(entry.path);
      const relPath = relativePathFrom(entry.path, rootPath);

      return (
        <div
          className="context-menu"
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            className="context-menu-item"
            onClick={() => {
              setContextMenu(null);
              setFilePromptValue("");
              setFilePrompt({ mode: "new_file", targetDir, initialValue: "" });
            }}
          >
            <FilePlus size={13} />
            <span>New File...</span>
          </button>
          <button
            className="context-menu-item"
            onClick={() => {
              setContextMenu(null);
              setFilePromptValue("");
              setFilePrompt({ mode: "new_folder", targetDir, initialValue: "" });
            }}
          >
            <FolderPlus size={13} />
            <span>New Folder...</span>
          </button>
          {entry.isDir && (
            <button
              className="context-menu-item"
              onClick={() => {
                setContextMenu(null);
                switchActiveProject(rootPath);
                setShowLeft(true);
                setLeftTab("search");
                setSearchPresetWhere({
                  glob: relPath ? `${relPath.replace(/\\/g, "/")}/**` : "",
                  seq: Date.now(),
                });
              }}
            >
              <Search size={13} />
              <span>Find in Folder...</span>
            </button>
          )}

          <div className="context-menu-sep" />

          {isProjectRoot && projects.length > 1 && (() => {
            const pIdx = projects.indexOf(rootPath);
            if (pIdx === -1) return null;
            return (
              <>
                <button
                  className="context-menu-item"
                  disabled={pIdx === 0}
                  onClick={() => {
                    setContextMenu(null);
                    moveProjectToTop(rootPath);
                  }}
                >
                  <ArrowUpToLine size={13} />
                  <span>Move Project to Top</span>
                </button>
                <button
                  className="context-menu-item"
                  disabled={pIdx === 0}
                  onClick={() => {
                    setContextMenu(null);
                    moveProjectByOffset(rootPath, -1);
                  }}
                >
                  <ArrowUp size={13} />
                  <span>Move Project Up</span>
                </button>
                <button
                  className="context-menu-item"
                  disabled={pIdx === projects.length - 1}
                  onClick={() => {
                    setContextMenu(null);
                    moveProjectByOffset(rootPath, 1);
                  }}
                >
                  <ArrowDown size={13} />
                  <span>Move Project Down</span>
                </button>
                <div className="context-menu-sep" />
              </>
            );
          })()}

          {!isProjectRoot && (
            <>
              <button
                className="context-menu-item"
                onClick={() => {
                  setContextMenu(null);
                  setFilePromptValue(entry.name);
                  setFilePrompt({
                    mode: "rename",
                    targetDir: parentDirOf(entry.path),
                    oldPath: entry.path,
                    initialValue: entry.name,
                  });
                }}
              >
                <Edit3 size={13} />
                <span>Rename...</span>
              </button>
              <button
                className="context-menu-item danger"
                onClick={() => {
                  setContextMenu(null);
                  handleDeleteEntry(entry);
                }}
              >
                <Trash2 size={13} />
                <span>Delete</span>
              </button>
              <div className="context-menu-sep" />
            </>
          )}

          <button
            className="context-menu-item"
            onClick={() => {
              setContextMenu(null);
              copyToClipboard(entry.path, "Path");
            }}
          >
            <Copy size={13} />
            <span>Copy Path</span>
          </button>
          {relPath && (
            <button
              className="context-menu-item"
              onClick={() => {
                setContextMenu(null);
                copyToClipboard(relPath, "Relative Path");
              }}
            >
              <Copy size={13} />
              <span>Copy Relative Path</span>
            </button>
          )}
          <button
            className="context-menu-item"
            onClick={() => {
              setContextMenu(null);
              copyToClipboard(pathToFileUrl(entry.path), "File URL");
            }}
          >
            <Link2 size={13} />
            <span>Copy File URL</span>
          </button>

          <div className="context-menu-sep" />

          <button
            className="context-menu-item"
            onClick={() => {
              setContextMenu(null);
              void revealInFinder(entry.path).catch((err) => showToast(String(err)));
            }}
          >
            <FolderOpen size={13} />
            <span>{REVEAL_IN_OS_LABEL}</span>
          </button>

          {!entry.isDir && (
            <button
              className="context-menu-item"
              onClick={() => {
                setContextMenu(null);
                setShowRight(true);
                onAttachContextRef(entry.path);
              }}
            >
              <Sparkles size={13} className="accent-icon" />
              <span>Attach to Antigravity</span>
            </button>
          )}
        </div>
      );
    })()}

    {tabContextMenu && (() => {
      const targetIdx = tabs.findIndex((t) => t.path === tabContextMenu.path);
      const targetTab = targetIdx >= 0 ? tabs[targetIdx] : null;
      if (!targetTab) return null;
      const hasOthers = tabs.length > 1;
      const hasLeft = targetIdx > 0;
      const hasRight = targetIdx < tabs.length - 1;
      const hasSaved = tabs.some((t) => !t.isDirty);
      const ownerRoot =
        projects.find((p) => isSubpathOf(targetTab.path, p)) || workspaceDir || "";
      const relPath = ownerRoot ? relativePathFrom(targetTab.path, ownerRoot) : targetTab.path;

      return (
        <div
          className="context-menu"
          style={{ left: `${tabContextMenu.x}px`, top: `${tabContextMenu.y}px` }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            className="context-menu-item"
            onClick={() => {
              setTabContextMenu(null);
              closeTab(targetTab.path);
            }}
          >
            <X size={13} />
            <span>Close</span>
            <span className="context-menu-shortcut">{MOD_SYMBOL}W</span>
          </button>
          <button
            className="context-menu-item"
            disabled={!hasOthers}
            onClick={() => {
              setTabContextMenu(null);
              closeOtherTabs(targetTab.path);
            }}
          >
            <X size={13} />
            <span>Close Others</span>
          </button>
          <button
            className="context-menu-item"
            disabled={!hasLeft}
            onClick={() => {
              setTabContextMenu(null);
              closeTabsToLeft(targetTab.path);
            }}
          >
            <X size={13} />
            <span>Close to the Left</span>
          </button>
          <button
            className="context-menu-item"
            disabled={!hasRight}
            onClick={() => {
              setTabContextMenu(null);
              closeTabsToRight(targetTab.path);
            }}
          >
            <X size={13} />
            <span>Close to the Right</span>
          </button>
          <button
            className="context-menu-item"
            disabled={!hasSaved}
            onClick={() => {
              setTabContextMenu(null);
              closeSavedTabs();
            }}
          >
            <Check size={13} />
            <span>Close Saved</span>
          </button>
          <button
            className="context-menu-item danger"
            onClick={() => {
              setTabContextMenu(null);
              closeAllTabs();
            }}
          >
            <Trash2 size={13} />
            <span>Close All</span>
          </button>

          <div className="context-menu-sep" />

          {!targetTab.isUntitled && (
            <button
              className="context-menu-item"
              onClick={() => {
                setTabContextMenu(null);
                onReloadTabFromDisk(targetTab.path);
              }}
            >
              <RefreshCw size={13} />
              <span>Reload from Disk</span>
            </button>
          )}

          <button
            className="context-menu-item"
            onClick={() => {
              setTabContextMenu(null);
              copyToClipboard(targetTab.path, "path");
            }}
          >
            <Copy size={13} />
            <span>Copy Path</span>
          </button>
          <button
            className="context-menu-item"
            onClick={() => {
              setTabContextMenu(null);
              copyToClipboard(relPath, "relative path");
            }}
          >
            <Copy size={13} />
            <span>Copy Relative Path</span>
          </button>
          <button
            className="context-menu-item"
            onClick={() => {
              setTabContextMenu(null);
              void revealInFinder(targetTab.path);
            }}
          >
            <FolderOpen size={13} />
            <span>{REVEAL_IN_OS_LABEL}</span>
          </button>
        </div>
      );
    })()}

    {filePrompt && (
      <div className="modal-backdrop" onClick={() => setFilePrompt(null)}>
        <form
          className="file-prompt-modal"
          onClick={(e) => e.stopPropagation()}
          onSubmit={onFilePromptSubmit}
        >
          <div className="file-prompt-title">
            {filePrompt.mode === "new_file"
              ? "New File"
              : filePrompt.mode === "new_folder"
                ? "New Folder"
                : "Rename"}
          </div>
          <div className="file-prompt-dir">{filePrompt.targetDir}</div>
          <input
            type="text"
            className="file-prompt-input"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            value={filePromptValue}
            onChange={(e) => setFilePromptValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setFilePrompt(null);
              }
            }}
            placeholder={
              filePrompt.mode === "new_file"
                ? "e.g. my_service.rb or sub/my_file.ts"
                : filePrompt.mode === "new_folder"
                  ? "Folder name"
                  : "New name"
            }
            autoFocus
          />
          <div className="file-prompt-actions">
            <button
              type="button"
              className="account-btn"
              onClick={() => setFilePrompt(null)}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="account-btn primary"
              disabled={!filePromptValue.trim()}
            >
              Confirm
            </button>
          </div>
        </form>
      </div>
    )}
  </>
);
