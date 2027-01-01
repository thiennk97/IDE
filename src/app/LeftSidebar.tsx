import React from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CopyMinus,
  Files,
  FolderPlus,
  GitBranch,
  LocateFixed,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { FileEntry, SearchOptions } from "../lib/tauri";
import { isSamePath, isSubpathOf, pathBasename } from "../lib/pathUtils";
import { FileTree, type FileRevealRequest } from "../components/FileTree";
import { SearchPanel } from "../components/SearchPanel";
import { GitPanel } from "../components/GitPanel";
import type { SearchHighlightSpec } from "../components/EditorPane";
import { EMPTY_DIR_SET, EMPTY_GIT_MAP } from "./appUtils";
import { useGitStore, type GitStore } from "../stores/externalStores";

const SidebarGitBadge: React.FC<{ gitStore: GitStore; workspaceDir: string }> = React.memo(
  ({ gitStore, workspaceDir }) => {
    const count = useGitStore(
      gitStore,
      (s) => (workspaceDir && s.byProject[workspaceDir]?.status.changedCount) || 0
    );
    if (count <= 0) return null;
    return <span className="sidebar-badge">{count}</span>;
  }
);

const ProjectGitCount: React.FC<{ gitStore: GitStore; projDir: string }> = React.memo(
  ({ gitStore, projDir }) => {
    const count = useGitStore(
      gitStore,
      (s) => s.byProject[projDir]?.status.changedCount || 0
    );
    if (count <= 0) return null;
    return <span className="project-git-count">{count}</span>;
  }
);

const ConnectedFileTree: React.FC<{
  gitStore: GitStore;
  rootPath: string;
  activeFilePath: string | null;
  revealRequest: FileRevealRequest | null;
  onSelectFile: (path: string, rootPath?: string) => void;
  onContextMenuEntry: (e: React.MouseEvent, entry: FileEntry, rootPath: string) => void;
  refreshTrigger: number;
  dropTargetDir: string | null;
  lastDroppedDir: { path: string; seq: number } | null;
}> = React.memo(({ gitStore, rootPath, ...rest }) => {
  const fileMap = useGitStore(gitStore, (s) => s.byProject[rootPath]?.fileMap ?? EMPTY_GIT_MAP);
  const dirtyDirs = useGitStore(
    gitStore,
    (s) => s.byProject[rootPath]?.dirtyDirs ?? EMPTY_DIR_SET
  );
  return <FileTree rootPath={rootPath} gitFileMap={fileMap} gitDirtyDirs={dirtyDirs} {...rest} />;
});

interface LeftSidebarProps {
  leftSidebarRef: React.RefObject<HTMLElement | null>;
  sidebarDropDir: string | null;
  leftTab: "files" | "search" | "git";
  setLeftTab: (tab: "files" | "search" | "git") => void;
  setSearchFocusSeq: React.Dispatch<React.SetStateAction<number>>;
  setGitRefreshSeq: React.Dispatch<React.SetStateAction<number>>;
  gitStore: GitStore;
  projects: string[];
  allProjectsCollapsed: boolean;
  onToggleCollapseOrRevealActive: () => void;
  onAddProjectFolder: () => void;
  onRefreshWorkspace: () => void;
  workspaceDir: string;
  collapsedProjects: Record<string, boolean>;
  setCollapsedProjects: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  draggedProjectDir: string | null;
  setDraggedProjectDir: React.Dispatch<React.SetStateAction<string | null>>;
  dragOverProject: { dir: string; position: "above" | "below" } | null;
  setDragOverProject: React.Dispatch<
    React.SetStateAction<{ dir: string; position: "above" | "below" } | null>
  >;
  onDropProjectAt: (fromDir: string, toDir: string, position: "above" | "below") => void;
  onOpenContextMenu: (
    e: React.MouseEvent,
    entry: FileEntry,
    rootPath: string,
    isProjectRoot: boolean
  ) => void;
  onMoveProjectByOffset: (dir: string, offset: -1 | 1, e?: React.MouseEvent) => void;
  onRemoveProjectFolder: (dir: string, e: React.MouseEvent) => void;
  activeTabPath: string | null;
  revealRequest: FileRevealRequest | null;
  onFileTreeSelectFile: (p: string, projDir?: string) => void;
  onFileTreeContextMenu: (e: React.MouseEvent, entry: FileEntry, rootPath: string) => void;
  treeRefreshSeq: number;
  lastDroppedDir: { path: string; seq: number } | null;
  searchFocusSeq: number;
  searchPresetWhere: { glob: string; seq: number } | null;
  searchPresetQuery: { query: string; seq: number } | null;
  onSelectSearchMatch: (
    absPath: string,
    line: number,
    highlight?: SearchHighlightSpec
  ) => void;
  onSearchHighlightChange: (spec: SearchHighlightSpec | null) => void;
  onOpenFindResultsTab: (opts: Omit<SearchOptions, "root">) => Promise<void> | void;
  gitRefreshSeq: number;
  onGitOpenFile: (absPath: string) => void;
  onSelectGitDiff: (relPath: string, absPath: string, staged: boolean) => void;
  onGitMutated: (msg?: string) => void;
}

export const LeftSidebar: React.FC<LeftSidebarProps> = ({
  leftSidebarRef,
  sidebarDropDir,
  leftTab,
  setLeftTab,
  setSearchFocusSeq,
  setGitRefreshSeq,
  gitStore,
  projects,
  allProjectsCollapsed,
  onToggleCollapseOrRevealActive,
  onAddProjectFolder,
  onRefreshWorkspace,
  workspaceDir,
  collapsedProjects,
  setCollapsedProjects,
  draggedProjectDir,
  setDraggedProjectDir,
  dragOverProject,
  setDragOverProject,
  onDropProjectAt,
  onOpenContextMenu,
  onMoveProjectByOffset,
  onRemoveProjectFolder,
  activeTabPath,
  revealRequest,
  onFileTreeSelectFile,
  onFileTreeContextMenu,
  treeRefreshSeq,
  lastDroppedDir,
  searchFocusSeq,
  searchPresetWhere,
  searchPresetQuery,
  onSelectSearchMatch,
  onSearchHighlightChange,
  onOpenFindResultsTab,
  gitRefreshSeq,
  onSelectGitDiff,
  onGitOpenFile,
  onGitMutated,
}) => (
  <aside
    ref={leftSidebarRef}
    className={`left-sidebar${sidebarDropDir ? " drag-over-files" : ""}`}
    style={{ width: "var(--left-sidebar-width)" }}
  >
    <div className="sidebar-tabs">
      <button
        className={`sidebar-tab ${leftTab === "files" ? "active" : ""}`}
        onClick={() => setLeftTab("files")}
      >
        <Files size={13} />
        <span>Folders</span>
      </button>
      <button
        className={`sidebar-tab ${leftTab === "search" ? "active" : ""}`}
        onClick={() => {
          setLeftTab("search");
          setSearchFocusSeq((n) => n + 1);
        }}
      >
        <Search size={13} />
        <span>Search</span>
      </button>
      <button
        className={`sidebar-tab ${leftTab === "git" ? "active" : ""}`}
        onClick={() => {
          setLeftTab("git");
          setGitRefreshSeq((n) => n + 1);
        }}
      >
        <GitBranch size={13} />
        <span>Git</span>
        <SidebarGitBadge gitStore={gitStore} workspaceDir={workspaceDir} />
      </button>
      <button
        className="icon-btn ml-auto"
        onClick={onToggleCollapseOrRevealActive}
        disabled={projects.length === 0}
        title={
          allProjectsCollapsed
            ? "Định vị & mở đúng dự án chứa file đang xem"
            : "Thu gọn toàn bộ dự án về thư mục root"
        }
      >
        {allProjectsCollapsed ? <LocateFixed size={13} /> : <CopyMinus size={13} />}
      </button>
      <button
        className="icon-btn"
        onClick={onAddProjectFolder}
        title="Add Project Folder"
      >
        <FolderPlus size={13} />
      </button>
      <button
        className="icon-btn"
        onClick={onRefreshWorkspace}
        title="Refresh Workspace"
      >
        <RefreshCw size={12} />
      </button>
    </div>

    <div className="sidebar-body">
      {leftTab === "files" && (
        <div className="projects-sidebar">
          {projects.length === 0 ? (
            <div className="empty-projects">
              <p>Chưa thêm dự án nào vào Sidebar.</p>
              <button className="add-project-cta" onClick={onAddProjectFolder}>
                <FolderPlus size={13} />
                <span>Add Project Folder</span>
              </button>
            </div>
          ) : (
            projects.map((projDir, projIdx) => {
              const projName = pathBasename(projDir) || projDir;
              const isActiveProject = projDir === workspaceDir;
              const isCollapsed = !!collapsedProjects[projDir];
              const isDragging = draggedProjectDir === projDir;
              const dragPos =
                dragOverProject && dragOverProject.dir === projDir
                  ? dragOverProject.position
                  : null;
              return (
                <div
                  key={projDir}
                  data-drop-dir={projDir}
                  className={`project-group${isActiveProject ? " active-project" : ""}${
                    isDragging ? " dragging" : ""
                  }${dragPos === "above" ? " drag-over-above" : ""}${
                    dragPos === "below" ? " drag-over-below" : ""
                  }${
                    sidebarDropDir && isSamePath(sidebarDropDir, projDir)
                      ? " drop-target"
                      : ""
                  }`}
                >
                  <div
                    className="project-header"
                    data-drop-dir={projDir}
                    draggable={projects.length > 1}
                    onDragStart={(e) => {
                      setDraggedProjectDir(projDir);
                      e.dataTransfer.effectAllowed = "move";
                      try {
                        e.dataTransfer.setData("text/plain", projDir);
                      } catch {
                        // ignore WebView restrictions
                      }
                    }}
                    onDragOver={(e) => {
                      if (!draggedProjectDir || draggedProjectDir === projDir) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      const rect = e.currentTarget.getBoundingClientRect();
                      const position: "above" | "below" =
                        e.clientY < rect.top + rect.height / 2 ? "above" : "below";
                      setDragOverProject((prev) =>
                        prev && prev.dir === projDir && prev.position === position
                          ? prev
                          : { dir: projDir, position }
                      );
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        setDragOverProject((prev) =>
                          prev && prev.dir === projDir ? null : prev
                        );
                      }
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const fromDir =
                        draggedProjectDir || e.dataTransfer.getData("text/plain");
                      const rect = e.currentTarget.getBoundingClientRect();
                      const position: "above" | "below" =
                        e.clientY < rect.top + rect.height / 2 ? "above" : "below";
                      if (fromDir && fromDir !== projDir) {
                        onDropProjectAt(fromDir, projDir, position);
                      }
                      setDraggedProjectDir(null);
                      setDragOverProject(null);
                    }}
                    onDragEnd={() => {
                      setDraggedProjectDir(null);
                      setDragOverProject(null);
                    }}
                    onClick={() => {
                      setCollapsedProjects((prev) => ({
                        ...prev,
                        [projDir]: !prev[projDir],
                      }));
                    }}
                    onContextMenu={(e) =>
                      onOpenContextMenu(
                        e,
                        { name: projName, path: projDir, isDir: true },
                        projDir,
                        true
                      )
                    }
                    title={projDir}
                  >
                    <span className="tree-chevron">
                      {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                    </span>
                    <span className="project-name">{projName}</span>
                    <ProjectGitCount gitStore={gitStore} projDir={projDir} />
                    {projects.length > 1 && (
                      <span className="project-reorder-actions">
                        <button
                          type="button"
                          className="project-move-btn"
                          disabled={projIdx === 0}
                          onClick={(e) => onMoveProjectByOffset(projDir, -1, e)}
                          title="Di chuyển dự án lên trên"
                        >
                          <ArrowUp size={12} />
                        </button>
                        <button
                          type="button"
                          className="project-move-btn"
                          disabled={projIdx === projects.length - 1}
                          onClick={(e) => onMoveProjectByOffset(projDir, 1, e)}
                          title="Di chuyển dự án xuống dưới"
                        >
                          <ArrowDown size={12} />
                        </button>
                      </span>
                    )}
                    <button
                      className="project-remove-btn"
                      onClick={(e) => onRemoveProjectFolder(projDir, e)}
                      title="Remove folder from sidebar"
                    >
                      <X size={15} />
                    </button>
                  </div>
                  {!isCollapsed && (
                    <ConnectedFileTree
                      gitStore={gitStore}
                      rootPath={projDir}
                      activeFilePath={activeTabPath}
                      revealRequest={
                        revealRequest && isSubpathOf(revealRequest.path, projDir)
                          ? revealRequest
                          : null
                      }
                      onSelectFile={onFileTreeSelectFile}
                      onContextMenuEntry={onFileTreeContextMenu}
                      refreshTrigger={treeRefreshSeq}
                      dropTargetDir={sidebarDropDir}
                      lastDroppedDir={lastDroppedDir}
                    />
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
      {leftTab === "search" && (
        <SearchPanel
          rootPath={workspaceDir}
          focusTrigger={searchFocusSeq}
          presetWhere={searchPresetWhere}
          presetQuery={searchPresetQuery}
          onSelectMatch={onSelectSearchMatch}
          onSearchHighlightChange={onSearchHighlightChange}
          onOpenFindResultsTab={onOpenFindResultsTab}
        />
      )}
      {leftTab === "git" && (
        <GitPanel
          rootPath={workspaceDir}
          refreshTrigger={gitRefreshSeq}
          onSelectDiff={onSelectGitDiff}
          onOpenFile={onGitOpenFile}
          onGitMutated={onGitMutated}
        />
      )}
    </div>
    {leftTab === "files" && sidebarDropDir && (
      <div className="sidebar-drop-banner">
        Thả để lưu vào: <strong>{pathBasename(sidebarDropDir) || sidebarDropDir}</strong>
      </div>
    )}
  </aside>
);
