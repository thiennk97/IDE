import React, { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { listDir, type FileEntry } from "../lib/tauri";
import { FileIcon, FolderIcon } from "./FileIcon";

export type GitDecorStatus = "modified" | "staged" | "untracked" | "deleted";

interface FileTreeProps {
  rootPath: string;
  activeFilePath: string | null;
  gitFileMap: Record<string, GitDecorStatus>;
  gitDirtyDirs: Set<string>;
  onSelectFile: (path: string) => void;
  onContextMenuEntry: (e: React.MouseEvent, entry: FileEntry, rootPath: string) => void;
  refreshTrigger: number;
}

interface TreeNodeProps {
  entry: FileEntry;
  rootPath: string;
  depth: number;
  activeFilePath: string | null;
  gitFileMap: Record<string, GitDecorStatus>;
  gitDirtyDirs: Set<string>;
  onSelectFile: (path: string) => void;
  onContextMenuEntry: (e: React.MouseEvent, entry: FileEntry, rootPath: string) => void;
  refreshTrigger: number;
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
  const prefix = dirPath.endsWith("/") ? dirPath : `${dirPath}/`;
  return targetFilePath.startsWith(prefix);
}

const TreeNode: React.FC<TreeNodeProps> = ({
  entry,
  rootPath,
  depth,
  activeFilePath,
  gitFileMap,
  gitDirtyDirs,
  onSelectFile,
  onContextMenuEntry,
  refreshTrigger,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [children, setChildren] = useState<FileEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);

  const loadChildren = async (force = false) => {
    if (!force && (children !== null || loading)) return;
    setLoading(true);
    try {
      const items = await listDir(entry.path);
      setChildren(items);
    } catch {
      setChildren([]);
    } finally {
      setLoading(false);
    }
  };

  // Auto-expand ancestor folders when activeFilePath changes
  useEffect(() => {
    if (entry.isDir && isAncestorDir(entry.path, activeFilePath)) {
      setExpanded(true);
      void loadChildren(false);
    }
  }, [activeFilePath, entry.isDir, entry.path]);

  // Reload already-expanded folders when refreshTrigger changes (after create/rename/delete)
  useEffect(() => {
    if (entry.isDir && expanded && refreshTrigger > 0) {
      void loadChildren(true);
    }
  }, [refreshTrigger]);

  const isActive = activeFilePath === entry.path;

  useEffect(() => {
    if (isActive && rowRef.current) {
      rowRef.current.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [isActive]);

  const toggleDir = async () => {
    if (!entry.isDir) {
      onSelectFile(entry.path);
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

  return (
    <div>
      <div
        ref={rowRef}
        className={`tree-row ${isActive ? "active" : ""} ${gitStatus ? `git-${gitStatus}` : ""} ${dirHasChanges ? "git-dir-dirty" : ""}`}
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
        children &&
        children.map((child) => (
          <TreeNode
            key={child.path}
            entry={child}
            rootPath={rootPath}
            depth={depth + 1}
            activeFilePath={activeFilePath}
            gitFileMap={gitFileMap}
            gitDirtyDirs={gitDirtyDirs}
            onSelectFile={onSelectFile}
            onContextMenuEntry={onContextMenuEntry}
            refreshTrigger={refreshTrigger}
          />
        ))}
    </div>
  );
};

export const FileTree: React.FC<FileTreeProps> = ({
  rootPath,
  activeFilePath,
  gitFileMap,
  gitDirtyDirs,
  onSelectFile,
  onContextMenuEntry,
  refreshTrigger,
}) => {
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!rootPath) return;
    setError(null);
    listDir(rootPath)
      .then(setEntries)
      .catch((e) => setError(String(e)));
  }, [rootPath, refreshTrigger]);

  if (error) {
    return <div className="tree-muted">{error}</div>;
  }

  return (
    <div className="file-tree">
      {entries.map((entry) => (
        <TreeNode
          key={entry.path}
          entry={entry}
          rootPath={rootPath}
          depth={0}
          activeFilePath={activeFilePath}
          gitFileMap={gitFileMap}
          gitDirtyDirs={gitDirtyDirs}
          onSelectFile={onSelectFile}
          onContextMenuEntry={onContextMenuEntry}
          refreshTrigger={refreshTrigger}
        />
      ))}
    </div>
  );
};
