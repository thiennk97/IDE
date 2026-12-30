import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { listDir, type FileEntry } from "../lib/tauri";
import { FileIcon, FolderIcon } from "./FileIcon";
import { isSamePath, isSubpathOf, pathDirname } from "../lib/pathUtils";

export type GitDecorStatus = "modified" | "staged" | "untracked" | "deleted";

const FOLDER_PAGE_SIZE = 500;
let lastConsumedRevealSeq = 0;

export interface FileRevealRequest {
  path: string;
  seq: number;
}

interface FileTreeProps {
  rootPath: string;
  activeFilePath: string | null;
  revealRequest?: FileRevealRequest | null;
  gitFileMap: Record<string, GitDecorStatus>;
  gitDirtyDirs: Set<string>;
  onSelectFile: (path: string, rootPath?: string) => void;
  onContextMenuEntry: (e: React.MouseEvent, entry: FileEntry, rootPath: string) => void;
  refreshTrigger: number;
  dropTargetDir?: string | null;
  lastDroppedDir?: { path: string; seq: number } | null;
}

interface TreeNodeProps {
  entry: FileEntry;
  rootPath: string;
  depth: number;
  activeFilePath: string | null;
  revealRequest?: FileRevealRequest | null;
  gitFileMap: Record<string, GitDecorStatus>;
  gitDirtyDirs: Set<string>;
  onSelectFile: (path: string, rootPath?: string) => void;
  onContextMenuEntry: (e: React.MouseEvent, entry: FileEntry, rootPath: string) => void;
  refreshTrigger: number;
  dropTargetDir?: string | null;
  lastDroppedDir?: { path: string; seq: number } | null;
}

function statusLetter(st: GitDecorStatus): string {
  switch (st) {
    case "staged":
      return "S";
    case "untracked":
      return "U";
    case "deleted":
      return "D";
    default:
      return "M";
  }
}

function isAncestorDir(dirPath: string, targetFilePath: string | null): boolean {
  if (!targetFilePath) return false;
  return isSubpathOf(targetFilePath, dirPath);
}

function sameFileEntries(a: FileEntry[] | null, b: FileEntry[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].path !== b[i].path || a[i].name !== b[i].name || a[i].isDir !== b[i].isDir) {
      return false;
    }
  }
  return true;
}

const TreeNode: React.FC<TreeNodeProps> = React.memo(
  ({
    entry,
    rootPath,
    depth,
    activeFilePath,
    revealRequest = null,
    gitFileMap,
    gitDirtyDirs,
    onSelectFile,
    onContextMenuEntry,
    refreshTrigger,
    dropTargetDir = null,
    lastDroppedDir = null,
  }) => {
    const [expanded, setExpanded] = useState(false);
    const [children, setChildren] = useState<FileEntry[] | null>(null);
    const [loading, setLoading] = useState(false);
    const [showAll, setShowAll] = useState(false);
    const rowRef = useRef<HTMLDivElement>(null);
    const mountedRef = useRef(true);
    const loadReqIdRef = useRef(0);
    const childrenRef = useRef<FileEntry[] | null>(null);
    const loadingRef = useRef(false);

    childrenRef.current = children;
    loadingRef.current = loading;

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        loadReqIdRef.current += 1;
      };
    }, []);

    const loadChildren = useCallback(
      async (force = false) => {
        if (!force && (childrenRef.current !== null || loadingRef.current)) return;
        const reqId = ++loadReqIdRef.current;
        // Only show "Loading..." on initial expand; never flicker during background refreshes
        const isInitialLoad = childrenRef.current === null;
        if (isInitialLoad) {
          setLoading(true);
        }
        try {
          const items = await listDir(entry.path);
          if (!mountedRef.current || reqId !== loadReqIdRef.current) return;
          if (!sameFileEntries(childrenRef.current, items)) {
            setChildren(items);
          }
        } catch {
          if (!mountedRef.current || reqId !== loadReqIdRef.current) return;
          if (childrenRef.current === null || childrenRef.current.length > 0) {
            setChildren([]);
          }
        } finally {
          if (mountedRef.current && reqId === loadReqIdRef.current) {
            setLoading(false);
          }
        }
      },
      [entry.path]
    );

    // Auto-expand ancestor folders when activeFilePath changes or reveal is triggered
    useEffect(() => {
      const targetPath =
        revealRequest && revealRequest.seq > lastConsumedRevealSeq
          ? revealRequest.path
          : activeFilePath;
      if (entry.isDir && isAncestorDir(entry.path, targetPath)) {
        setExpanded(true);
        void loadChildren(false);
      }
    }, [activeFilePath, revealRequest, entry.isDir, entry.path, loadChildren]);

    // Reload already-expanded folders when refreshTrigger changes (after create/rename/delete)
    useEffect(() => {
      if (entry.isDir && expanded && refreshTrigger > 0) {
        void loadChildren(true);
      }
    }, [refreshTrigger, entry.isDir, expanded, loadChildren]);

    // Auto-expand and reload folders when external files are dropped into them (or a descendant)
    useEffect(() => {
      if (
        entry.isDir &&
        lastDroppedDir &&
        lastDroppedDir.seq > 0 &&
        (isSamePath(entry.path, lastDroppedDir.path) ||
          isSubpathOf(lastDroppedDir.path, entry.path))
      ) {
        setExpanded(true);
        void loadChildren(true);
      }
    }, [lastDroppedDir, entry.isDir, entry.path, loadChildren]);

    const isActive = activeFilePath === entry.path;

    useEffect(() => {
      if (
        !entry.isDir &&
        revealRequest &&
        revealRequest.seq > lastConsumedRevealSeq &&
        isSamePath(entry.path, revealRequest.path) &&
        rowRef.current
      ) {
        lastConsumedRevealSeq = revealRequest.seq;
        rowRef.current.scrollIntoView({
          block: "center",
          behavior: "smooth",
        });
      }
    }, [entry.isDir, entry.path, revealRequest]);

    const toggleDir = async () => {
      if (!entry.isDir) {
        onSelectFile(entry.path, rootPath);
        return;
      }
      const next = !expanded;
      setExpanded(next);
      if (next) {
        await loadChildren(false);
      }
    };

    const gitStatus = entry.isDir ? undefined : gitFileMap[entry.path];
    const dirHasChanges = entry.isDir && gitDirtyDirs.has(entry.path);
    const rowDropDir = entry.isDir ? entry.path : pathDirname(entry.path) || rootPath;
    const isDropTarget =
      entry.isDir && Boolean(dropTargetDir) && isSamePath(entry.path, dropTargetDir!);
    const visibleChildren =
      children && !showAll && children.length > FOLDER_PAGE_SIZE
        ? children.slice(0, FOLDER_PAGE_SIZE)
        : children;

    return (
      <div>
        <div
          ref={rowRef}
          data-drop-dir={rowDropDir}
          className={`tree-row ${isActive ? "active" : ""} ${gitStatus ? `git-${gitStatus}` : ""} ${dirHasChanges ? "git-dir-dirty" : ""} ${isDropTarget ? "drop-target" : ""}`}
          style={{ paddingLeft: `${8 + depth * 13}px` }}
          draggable={!entry.isDir}
          onDragStart={(e) => {
            if (!entry.isDir) {
              e.dataTransfer.setData("text/x-matchbox-path", entry.path);
              e.dataTransfer.setData("text/plain", `@[${entry.path}]`);
              e.dataTransfer.effectAllowed = "copy";
            }
          }}
          onClick={toggleDir}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onContextMenuEntry(e, entry, rootPath);
          }}
          title={entry.path}
        >
          {entry.isDir ? (
            <>
              <span className="tree-chevron">
                {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </span>
              <span className={`tree-icon folder ${dirHasChanges ? "dirty" : ""}`}>
                <FolderIcon name={entry.name} open={expanded} dirty={dirHasChanges} size={16} />
              </span>
            </>
          ) : (
            <>
              <span className="tree-chevron" />
              <FileIcon name={entry.name} size={16} />
            </>
          )}
          <span className="tree-label">{entry.name}</span>
          {gitStatus && (
            <span className={`tree-git-badge ${gitStatus}`}>{statusLetter(gitStatus)}</span>
          )}
          {dirHasChanges && <span className="tree-git-dot" title="Contains uncommitted changes" />}
        </div>
        {expanded && loading && (
          <div className="tree-muted" style={{ paddingLeft: `${24 + depth * 13}px` }}>
            Loading...
          </div>
        )}
        {expanded &&
          visibleChildren &&
          visibleChildren.map((child) => (
            <TreeNode
              key={child.path}
              entry={child}
              rootPath={rootPath}
              depth={depth + 1}
              activeFilePath={activeFilePath}
              revealRequest={revealRequest}
              gitFileMap={gitFileMap}
              gitDirtyDirs={gitDirtyDirs}
              onSelectFile={onSelectFile}
              onContextMenuEntry={onContextMenuEntry}
              refreshTrigger={refreshTrigger}
              dropTargetDir={dropTargetDir}
              lastDroppedDir={lastDroppedDir}
            />
          ))}
        {expanded && children && !showAll && children.length > FOLDER_PAGE_SIZE && (
          <button
            type="button"
            className="tree-muted"
            style={{
              paddingLeft: `${24 + depth * 13}px`,
              background: "none",
              border: "none",
              cursor: "pointer",
              textAlign: "left",
              width: "100%",
              textDecoration: "underline",
            }}
            onClick={() => setShowAll(true)}
          >
            Show all {children.length} items
          </button>
        )}
      </div>
    );
  }
);

export const FileTree: React.FC<FileTreeProps> = React.memo(
  ({
    rootPath,
    activeFilePath,
    revealRequest = null,
    gitFileMap,
    gitDirtyDirs,
    onSelectFile,
    onContextMenuEntry,
    refreshTrigger,
    dropTargetDir = null,
    lastDroppedDir = null,
  }) => {
    const [entries, setEntries] = useState<FileEntry[]>([]);
    const entriesRef = useRef<FileEntry[]>(entries);
    entriesRef.current = entries;
    const loadedRootRef = useRef<string>("");
    const [error, setError] = useState<string | null>(null);
    const [showAllRoot, setShowAllRoot] = useState(false);

    useEffect(() => {
      setShowAllRoot(false);
    }, [rootPath]);

    useEffect(() => {
      if (!rootPath) return;
      let cancelled = false;
      const rootChanged = loadedRootRef.current !== rootPath;
      if (rootChanged) {
        loadedRootRef.current = rootPath;
        entriesRef.current = [];
        setEntries([]);
      }
      setError(null);
      listDir(rootPath)
        .then((items) => {
          if (!cancelled && !sameFileEntries(entriesRef.current, items)) {
            setEntries(items);
          }
        })
        .catch((e) => {
          if (!cancelled) {
            if (rootChanged) {
              entriesRef.current = [];
              setEntries([]);
            }
            setError(String(e));
          }
        });
      return () => {
        cancelled = true;
      };
    }, [rootPath, refreshTrigger]);

    if (error) {
      return <div className="tree-muted">{error}</div>;
    }

    const visibleEntries =
      !showAllRoot && entries.length > FOLDER_PAGE_SIZE
        ? entries.slice(0, FOLDER_PAGE_SIZE)
        : entries;

    return (
      <div className="file-tree">
        {visibleEntries.map((entry) => (
          <TreeNode
            key={entry.path}
            entry={entry}
            rootPath={rootPath}
            depth={0}
            activeFilePath={activeFilePath}
            revealRequest={revealRequest}
            gitFileMap={gitFileMap}
            gitDirtyDirs={gitDirtyDirs}
            onSelectFile={onSelectFile}
            onContextMenuEntry={onContextMenuEntry}
            refreshTrigger={refreshTrigger}
            dropTargetDir={dropTargetDir}
            lastDroppedDir={lastDroppedDir}
          />
        ))}
        {!showAllRoot && entries.length > FOLDER_PAGE_SIZE && (
          <button
            type="button"
            className="tree-muted"
            style={{
              paddingLeft: "24px",
              background: "none",
              border: "none",
              cursor: "pointer",
              textAlign: "left",
              width: "100%",
              textDecoration: "underline",
            }}
            onClick={() => setShowAllRoot(true)}
          >
            Show all {entries.length} items
          </button>
        )}
      </div>
    );
  }
);
