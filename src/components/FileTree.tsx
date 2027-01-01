import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { listDir, type FileEntry } from "../lib/tauri";
import { FileIcon, FolderIcon } from "./FileIcon";
import { isSamePath, isSubpathOf, normalizeForCompare, pathDirname } from "../lib/pathUtils";

export type GitDecorStatus = "modified" | "staged" | "untracked" | "deleted";

const DEFAULT_TREE_ROW_HEIGHT = 22;
const TREE_OVERSCAN = 25;
const MAX_FOLDER_CHILDREN_CAP = 10_000;
let lastConsumedRevealSeq = 0;

function measureTreeRowPitch(treeEl: HTMLElement | null): number {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return DEFAULT_TREE_ROW_HEIGHT;
  }
  const sampleRow = treeEl?.querySelector(".tree-row") as HTMLElement | null;
  if (treeEl && sampleRow) {
    const rect = sampleRow.getBoundingClientRect();
    const cs = window.getComputedStyle(sampleRow);
    const mt = parseFloat(cs.marginTop) || 0;
    const mb = parseFloat(cs.marginBottom) || 0;
    // Adjacent flex-column items do NOT collapse margins, block items collapse vertically.
    // Check container display to measure exact vertical stride.
    const parentDisplay = window.getComputedStyle(treeEl).display;
    const verticalMargins =
      parentDisplay.includes("flex") || parentDisplay.includes("grid")
        ? mt + mb
        : Math.max(mt, mb);
    const pitch = Math.round((rect.height + verticalMargins) * 100) / 100;
    if (pitch >= 14 && pitch <= 64) {
      return pitch;
    }
  }
  const shell =
    treeEl?.closest(".ide-shell") ||
    document.querySelector(".ide-shell") ||
    document.documentElement;
  const cs = window.getComputedStyle(shell);
  const raw = parseFloat(cs.getPropertyValue("--sidebar-row-height"));
  const baseHeight = Number.isFinite(raw) && raw >= 14 && raw <= 64 ? raw : DEFAULT_TREE_ROW_HEIGHT;
  const isModern = shell.getAttribute("data-ui-style") === "modern";
  return baseHeight + (isModern ? 1 : 0);
}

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

type FlatTreeRow =
  | {
      kind: "entry";
      key: string;
      entry: FileEntry;
      depth: number;
      isExpanded: boolean;
    }
  | {
      kind: "loading";
      key: string;
      dirPath: string;
      depth: number;
    };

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

function sameFileEntries(a: FileEntry[] | undefined, b: FileEntry[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].path !== b[i].path || a[i].name !== b[i].name || a[i].isDir !== b[i].isDir) {
      return false;
    }
  }
  return true;
}

function collectAncestorDirs(rootPath: string, targetPath: string): string[] {
  const result: string[] = [];
  if (!rootPath || !targetPath || !isSubpathOf(targetPath, rootPath)) return result;
  let cur = pathDirname(targetPath);
  let guard = 0;
  while (cur && guard < 128) {
    guard += 1;
    if (isSamePath(cur, rootPath)) break;
    if (!isSubpathOf(cur, rootPath)) break;
    result.push(cur);
    const parent = pathDirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  result.reverse();
  return result;
}

function isDirKeyVisiblyOpen(
  targetKey: string,
  rootKey: string,
  expandedMap: Record<string, boolean>,
  rawMap: Record<string, string>
): boolean {
  if (!expandedMap[targetKey]) return false;
  const rawTarget = rawMap[targetKey] || targetKey;
  const rawRoot = rawMap[rootKey] || rootKey;
  if (!isSubpathOf(rawTarget, rawRoot)) return false;
  const ancestors = collectAncestorDirs(rawRoot, rawTarget);
  for (const anc of ancestors) {
    if (!expandedMap[normalizeForCompare(anc)]) return false;
  }
  return true;
}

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
    const [dirEntries, setDirEntries] = useState<Record<string, FileEntry[]>>({});
    const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
    const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
    const [error, setError] = useState<string | null>(null);
    const [rowPitch, setRowPitch] = useState<number>(() => measureTreeRowPitch(null));
    const [sliceRange, setSliceRange] = useState<{ start: number; end: number }>({
      start: 0,
      end: 80,
    });

    const treeRef = useRef<HTMLDivElement>(null);
    const mountedRef = useRef(true);
    const dirEntriesRef = useRef(dirEntries);
    dirEntriesRef.current = dirEntries;
    const expandedDirsRef = useRef(expandedDirs);
    expandedDirsRef.current = expandedDirs;
    const loadingDirsRef = useRef(loadingDirs);
    loadingDirsRef.current = loadingDirs;
    const loadSeqByDirRef = useRef<Record<string, number>>({});
    const rawDirByKeyRef = useRef<Record<string, string>>({});
    const loadedRootRef = useRef<string>("");
    const totalRowsRef = useRef<number>(0);
    const rowPitchRef = useRef<number>(rowPitch);
    rowPitchRef.current = rowPitch;

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    const loadDirectory = useCallback(
      async (dirPath: string, force = false) => {
        if (!dirPath) return;
        const dirKey = normalizeForCompare(dirPath);
        if (!rawDirByKeyRef.current[dirKey]) {
          rawDirByKeyRef.current[dirKey] = dirPath;
        }
        if (!force && (dirEntriesRef.current[dirKey] !== undefined || loadingDirsRef.current[dirKey])) {
          return;
        }
        const seq = (loadSeqByDirRef.current[dirKey] || 0) + 1;
        loadSeqByDirRef.current[dirKey] = seq;
        const isInitial = dirEntriesRef.current[dirKey] === undefined;
        if (isInitial) {
          setLoadingDirs((prev) => (prev[dirKey] ? prev : { ...prev, [dirKey]: true }));
        }
        try {
          const items = await listDir(rawDirByKeyRef.current[dirKey] || dirPath);
          if (!mountedRef.current || loadSeqByDirRef.current[dirKey] !== seq) return;
          const capped =
            items.length > MAX_FOLDER_CHILDREN_CAP
              ? items.slice(0, MAX_FOLDER_CHILDREN_CAP)
              : items;
          for (let i = 0; i < capped.length; i++) {
            if (capped[i].isDir) {
              rawDirByKeyRef.current[normalizeForCompare(capped[i].path)] = capped[i].path;
            }
          }
          setDirEntries((prev) => {
            if (sameFileEntries(prev[dirKey], capped)) return prev;
            return { ...prev, [dirKey]: capped };
          });
          if (isSamePath(dirPath, loadedRootRef.current)) {
            setError(null);
          }
        } catch (err) {
          if (!mountedRef.current || loadSeqByDirRef.current[dirKey] !== seq) return;
          if (isSamePath(dirPath, loadedRootRef.current)) {
            setError(String(err));
          } else {
            setExpandedDirs((prev) => {
              if (!prev[dirKey]) return prev;
              const next = { ...prev };
              delete next[dirKey];
              return next;
            });
            setDirEntries((prev) => {
              if (!(dirKey in prev)) return prev;
              const next = { ...prev };
              delete next[dirKey];
              return next;
            });
          }
        } finally {
          if (mountedRef.current && loadSeqByDirRef.current[dirKey] === seq) {
            setLoadingDirs((prev) => {
              if (!prev[dirKey]) return prev;
              const next = { ...prev };
              delete next[dirKey];
              return next;
            });
          }
        }
      },
      []
    );

    // Load root directory & reset state when rootPath changes
    useEffect(() => {
      if (!rootPath) return;
      const rootChanged = !isSamePath(loadedRootRef.current, rootPath);
      if (rootChanged) {
        loadedRootRef.current = rootPath;
        loadSeqByDirRef.current = {};
        rawDirByKeyRef.current = { [normalizeForCompare(rootPath)]: rootPath };
        dirEntriesRef.current = {};
        expandedDirsRef.current = {};
        loadingDirsRef.current = {};
        setDirEntries({});
        setExpandedDirs({});
        setLoadingDirs({});
        setError(null);
      } else {
        rawDirByKeyRef.current[normalizeForCompare(rootPath)] = rootPath;
      }
      void loadDirectory(rootPath, true);
    }, [rootPath, loadDirectory]);

    // Reload root & visibly expanded folders on refreshTrigger change, evicting collapsed caches
    useEffect(() => {
      if (!rootPath || refreshTrigger <= 0) return;
      const rootKey = normalizeForCompare(rootPath);
      rawDirByKeyRef.current[rootKey] = rootPath;
      const visiblyOpenKeys = Object.keys(expandedDirsRef.current).filter((k) =>
        isDirKeyVisiblyOpen(k, rootKey, expandedDirsRef.current, rawDirByKeyRef.current)
      );
      const keepSet = new Set<string>([rootKey, ...visiblyOpenKeys]);
      const pruned: Record<string, FileEntry[]> = {};
      let evicted = false;
      for (const [k, v] of Object.entries(dirEntriesRef.current)) {
        if (keepSet.has(k)) {
          pruned[k] = v;
        } else {
          evicted = true;
        }
      }
      if (evicted) {
        dirEntriesRef.current = pruned;
        setDirEntries((prev) => {
          const next: Record<string, FileEntry[]> = {};
          let changed = false;
          for (const [k, v] of Object.entries(prev)) {
            if (keepSet.has(k)) {
              next[k] = v;
            } else {
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      void loadDirectory(rootPath, true);
      for (const k of visiblyOpenKeys) {
        void loadDirectory(rawDirByKeyRef.current[k] || k, true);
      }
    }, [refreshTrigger, rootPath, loadDirectory]);

    // Auto-expand ancestor folders for activeFilePath or revealRequest
    useEffect(() => {
      if (!rootPath) return;
      const targetPath =
        revealRequest && revealRequest.seq > lastConsumedRevealSeq
          ? revealRequest.path
          : activeFilePath;
      if (!targetPath || !isSubpathOf(targetPath, rootPath)) return;
      const ancestors = collectAncestorDirs(rootPath, targetPath);
      if (ancestors.length === 0) return;
      for (const dir of ancestors) {
        const k = normalizeForCompare(dir);
        if (!rawDirByKeyRef.current[k]) {
          rawDirByKeyRef.current[k] = dir;
        }
      }
      setExpandedDirs((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const dir of ancestors) {
          const k = normalizeForCompare(dir);
          if (!next[k]) {
            next[k] = true;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      for (const dir of ancestors) {
        void loadDirectory(dir, false);
      }
    }, [rootPath, activeFilePath, revealRequest, loadDirectory]);

    // Auto-expand and reload folders when external files are dropped into them
    useEffect(() => {
      if (!rootPath || !lastDroppedDir || lastDroppedDir.seq <= 0) return;
      const dropped = lastDroppedDir.path;
      if (!isSamePath(dropped, rootPath) && !isSubpathOf(dropped, rootPath)) return;
      if (isSamePath(dropped, rootPath)) {
        void loadDirectory(rootPath, true);
        return;
      }
      const ancestors = collectAncestorDirs(rootPath, dropped);
      const dirsToOpen = [...ancestors, dropped];
      for (const d of dirsToOpen) {
        const k = normalizeForCompare(d);
        if (!rawDirByKeyRef.current[k]) {
          rawDirByKeyRef.current[k] = d;
        }
      }
      setExpandedDirs((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const d of dirsToOpen) {
          const k = normalizeForCompare(d);
          if (!next[k]) {
            next[k] = true;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      for (const d of ancestors) {
        void loadDirectory(d, false);
      }
      void loadDirectory(dropped, true);
    }, [rootPath, lastDroppedDir, loadDirectory]);

    // Flatten visible tree rows in depth-first order
    const flatRows = useMemo<FlatTreeRow[]>(() => {
      const rootKey = normalizeForCompare(rootPath);
      const rootItems = dirEntries[rootKey];
      if (!rootItems || rootItems.length === 0) return [];
      const rows: FlatTreeRow[] = [];
      const walk = (entries: FileEntry[], depth: number) => {
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          const entryKey = normalizeForCompare(entry.path);
          const isExpanded = entry.isDir && Boolean(expandedDirs[entryKey]);
          rows.push({
            kind: "entry",
            key: entry.path,
            entry,
            depth,
            isExpanded,
          });
          if (isExpanded) {
            const children = dirEntries[entryKey];
            if (children) {
              if (children.length > 0) {
                walk(children, depth + 1);
              }
            } else if (loadingDirs[entryKey]) {
              rows.push({
                kind: "loading",
                key: `__loading__:${entry.path}`,
                dirPath: entry.path,
                depth: depth + 1,
              });
            }
          }
        }
      };
      walk(rootItems, 0);
      return rows;
    }, [rootPath, dirEntries, expandedDirs, loadingDirs]);

    totalRowsRef.current = flatRows.length;

    const recomputeVisibleRange = useCallback(() => {
      const treeEl = treeRef.current;
      const total = totalRowsRef.current;
      if (!treeEl || total === 0) {
        setSliceRange((prev) => (prev.start === 0 && prev.end === 0 ? prev : { start: 0, end: 0 }));
        return;
      }
      const measuredPitch = measureTreeRowPitch(treeEl);
      if (Math.abs(measuredPitch - rowPitchRef.current) > 0.25) {
        rowPitchRef.current = measuredPitch;
        setRowPitch(measuredPitch);
      }
      const pitch = rowPitchRef.current || DEFAULT_TREE_ROW_HEIGHT;
      const scroller = treeEl.closest(".sidebar-body") as HTMLElement | null;
      if (!scroller) {
        const end = Math.min(total, 120);
        setSliceRange((prev) => (prev.start === 0 && prev.end === end ? prev : { start: 0, end }));
        return;
      }
      const treeRect = treeEl.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const viewTopInTree = scrollerRect.top - treeRect.top;
      const viewBottomInTree = viewTopInTree + (scroller.clientHeight || 600);
      const rawStart = Math.floor(viewTopInTree / pitch) - TREE_OVERSCAN;
      const rawEnd = Math.ceil(viewBottomInTree / pitch) + TREE_OVERSCAN;
      const start = Math.max(0, Math.min(total, rawStart));
      const end = Math.max(start, Math.min(total, rawEnd));
      setSliceRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    }, []);

    // Keep slice synchronized with `.sidebar-body` scroll, resize, and sibling collapse/expand
    useEffect(() => {
      const treeEl = treeRef.current;
      if (!treeEl) return;
      const scroller = treeEl.closest(".sidebar-body") as HTMLElement | null;
      const projectsContainer = treeEl.closest(".projects-sidebar") as HTMLElement | null;
      let rafId = 0;
      const schedule = () => {
        if (rafId) return;
        rafId = window.requestAnimationFrame(() => {
          rafId = 0;
          recomputeVisibleRange();
        });
      };
      recomputeVisibleRange();
      scroller?.addEventListener("scroll", schedule, { passive: true });
      let ro: ResizeObserver | null = null;
      const observeContainerChildren = () => {
        if (!ro) return;
        if (scroller) {
          for (const child of Array.from(scroller.children)) {
            ro.observe(child);
          }
        }
        if (projectsContainer && projectsContainer !== scroller) {
          for (const child of Array.from(projectsContainer.children)) {
            ro.observe(child);
          }
        }
      };
      if (typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver(schedule);
        if (scroller) {
          ro.observe(scroller);
        }
        if (projectsContainer && projectsContainer !== scroller) {
          ro.observe(projectsContainer);
        }
        observeContainerChildren();
        ro.observe(treeEl);
      }
      let mo: MutationObserver | null = null;
      if (typeof MutationObserver !== "undefined") {
        mo = new MutationObserver(() => {
          observeContainerChildren();
          schedule();
        });
        if (scroller) {
          mo.observe(scroller, { childList: true });
        }
        if (projectsContainer && projectsContainer !== scroller) {
          mo.observe(projectsContainer, { childList: true });
        }
      }
      window.addEventListener("resize", schedule);
      return () => {
        scroller?.removeEventListener("scroll", schedule);
        window.removeEventListener("resize", schedule);
        ro?.disconnect();
        mo?.disconnect();
        if (rafId) window.cancelAnimationFrame(rafId);
      };
    }, [recomputeVisibleRange, flatRows.length]);

    // Scroll `.sidebar-body` directly to revealed row index even when row is virtualized offscreen
    useEffect(() => {
      if (!revealRequest || revealRequest.seq <= lastConsumedRevealSeq) return;
      const idx = flatRows.findIndex(
        (row) => row.kind === "entry" && !row.entry.isDir && isSamePath(row.entry.path, revealRequest.path)
      );
      if (idx < 0) return;
      const treeEl = treeRef.current;
      const scroller = treeEl?.closest(".sidebar-body") as HTMLElement | null;
      if (!treeEl || !scroller) return;
      const pitch = measureTreeRowPitch(treeEl);
      if (Math.abs(pitch - rowPitch) > 0.25) {
        // Wait for committed spacer height update so browser scrollTo doesn't clamp short
        rowPitchRef.current = pitch;
        setRowPitch(pitch);
        return;
      }
      lastConsumedRevealSeq = revealRequest.seq;
      const treeRect = treeEl.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const rowTopInScroller = treeRect.top - scrollerRect.top + scroller.scrollTop + idx * pitch;
      const targetTop = Math.max(
        0,
        rowTopInScroller - Math.floor((scroller.clientHeight - pitch) / 2)
      );
      scroller.scrollTo({ top: targetTop, behavior: "smooth" });
    }, [flatRows, revealRequest, rowPitch]);

    const handleToggleDir = useCallback(
      (entry: FileEntry) => {
        if (!entry.isDir) {
          onSelectFile(entry.path, rootPath);
          return;
        }
        const entryKey = normalizeForCompare(entry.path);
        rawDirByKeyRef.current[entryKey] = entry.path;
        const nextOpen = !expandedDirsRef.current[entryKey];
        const nextExpanded = { ...expandedDirsRef.current, [entryKey]: nextOpen };
        expandedDirsRef.current = nextExpanded;
        setExpandedDirs((prev) => ({ ...prev, [entryKey]: nextOpen }));
        if (nextOpen) {
          void loadDirectory(entry.path, false);
          const rootKey = normalizeForCompare(rootPath);
          for (const descKey of Object.keys(nextExpanded)) {
            if (!nextExpanded[descKey] || descKey === entryKey) continue;
            const rawDesc = rawDirByKeyRef.current[descKey];
            if (
              rawDesc &&
              isSubpathOf(rawDesc, entry.path) &&
              dirEntriesRef.current[descKey] === undefined &&
              isDirKeyVisiblyOpen(descKey, rootKey, nextExpanded, rawDirByKeyRef.current)
            ) {
              void loadDirectory(rawDesc, false);
            }
          }
        }
      },
      [onSelectFile, rootPath, loadDirectory]
    );

    if (error) {
      return <div className="tree-muted">{error}</div>;
    }

    const startIdx = Math.max(0, Math.min(sliceRange.start, flatRows.length));
    const endIdx = Math.max(startIdx, Math.min(sliceRange.end, flatRows.length));
    const effectivePitch = rowPitch || DEFAULT_TREE_ROW_HEIGHT;
    const topPad = startIdx * effectivePitch;
    const bottomPad = Math.max(0, (flatRows.length - endIdx) * effectivePitch);

    return (
      <div className="file-tree" ref={treeRef}>
        {topPad > 0 && <div style={{ height: topPad }} aria-hidden="true" />}
        {flatRows.slice(startIdx, endIdx).map((row) => {
          if (row.kind === "loading") {
            return (
              <div
                key={row.key}
                className="tree-muted"
                style={{
                  paddingLeft: `${24 + row.depth * 13}px`,
                  height: effectivePitch,
                  lineHeight: `${effectivePitch}px`,
                }}
              >
                Loading...
              </div>
            );
          }

          const { entry, depth, isExpanded } = row;
          const isActive = Boolean(activeFilePath && isSamePath(activeFilePath, entry.path));
          const gitStatus = entry.isDir ? undefined : gitFileMap[entry.path];
          const dirHasChanges = entry.isDir && gitDirtyDirs.has(entry.path);
          const rowDropDir = entry.isDir ? entry.path : pathDirname(entry.path) || rootPath;
          const isDropTarget =
            entry.isDir && Boolean(dropTargetDir) && isSamePath(entry.path, dropTargetDir!);

          return (
            <div
              key={row.key}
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
              onClick={() => handleToggleDir(entry)}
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
                    {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </span>
                  <span className={`tree-icon folder ${dirHasChanges ? "dirty" : ""}`}>
                    <FolderIcon name={entry.name} open={isExpanded} dirty={dirHasChanges} size={16} />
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
              {dirHasChanges && (
                <span className="tree-git-dot" title="Contains uncommitted changes" />
              )}
            </div>
          );
        })}
        {bottomPad > 0 && <div style={{ height: bottomPad }} aria-hidden="true" />}
      </div>
    );
  }
);
