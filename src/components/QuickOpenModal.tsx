import React, { useEffect, useMemo, useRef, useState } from "react";
import { quickOpenQuery, type QuickOpenMatchItem } from "../lib/tauri";
import { FileIcon } from "./FileIcon";
import type { GitDecorStatus } from "./FileTree";

export interface QuickOpenEntry {
  absPath: string;
  relPath: string;
  projectName?: string;
}

interface QuickOpenModalProps {
  open: boolean;
  scopeRoot?: string | null;
  activeProjectName?: string;
  openTabPaths?: string[];
  recentPaths?: string[];
  activeTabPath?: string | null;
  gitFileMap: Record<string, GitDecorStatus>;
  totalCountHint?: number;
  onClose: () => void;
  onOpenFile: (absPath: string, line?: number) => void;
}

const MAX_RESULTS = 50;

function parseTargetLine(raw: string): number | undefined {
  let trimmed = raw.trim();
  if (!trimmed) return undefined;
  while (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith("`") && trimmed.endsWith("`")) ||
      (trimmed.startsWith("<") && trimmed.endsWith(">")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (/^file:\/\//i.test(trimmed)) {
    trimmed = trimmed.slice(7).trim();
  }
  const hashMatch = trimmed.match(/#[lL]?(\d+)(?:-[lL]?\d+)?$/);
  if (hashMatch) {
    const n = parseInt(hashMatch[1], 10);
    return n > 0 ? n : undefined;
  }
  const parenMatch = trimmed.match(/\((\d+)(?:\s*,\s*\d+)?\)$/);
  if (parenMatch) {
    const n = parseInt(parenMatch[1], 10);
    return n > 0 ? n : undefined;
  }
  while (trimmed.endsWith(":") && !/^[a-zA-Z]:$/.test(trimmed)) {
    trimmed = trimmed.slice(0, -1).trimEnd();
  }
  const lineColMatch = trimmed.match(/:(\d+):(\d+)$/);
  if (lineColMatch) {
    const n = parseInt(lineColMatch[1], 10);
    return n > 0 ? n : undefined;
  }
  const colonMatch = trimmed.match(/:(\d+)$/);
  if (colonMatch) {
    const n = parseInt(colonMatch[1], 10);
    return n > 0 ? n : undefined;
  }
  return undefined;
}

function renderHighlighted(text: string, hits: number[]): React.ReactNode {
  if (!hits || hits.length === 0) return text;
  const hitSet = new Set(hits);
  const chars = Array.from(text);
  const nodes: React.ReactNode[] = [];
  let buf = "";
  let inHit = false;

  for (let i = 0; i < chars.length; i++) {
    const isHit = hitSet.has(i);
    if (i === 0) {
      inHit = isHit;
      buf = chars[i];
      continue;
    }
    if (isHit === inHit) {
      buf += chars[i];
    } else {
      nodes.push(
        inHit ? (
          <mark key={i} className="quick-open-hl">
            {buf}
          </mark>
        ) : (
          <React.Fragment key={i}>{buf}</React.Fragment>
        )
      );
      inHit = isHit;
      buf = chars[i];
    }
  }
  if (buf) {
    nodes.push(
      inHit ? (
        <mark key="end" className="quick-open-hl">
          {buf}
        </mark>
      ) : (
        <React.Fragment key="end">{buf}</React.Fragment>
      )
    );
  }
  return nodes;
}

export const QuickOpenModal: React.FC<QuickOpenModalProps> = React.memo(
  ({
    open,
    scopeRoot = null,
    activeProjectName,
    openTabPaths = [],
    recentPaths = [],
    activeTabPath = null,
    gitFileMap,
    totalCountHint = 0,
    onClose,
    onOpenFile,
  }) => {
    const [input, setInput] = useState("");
    const [selectedIdx, setSelectedIdx] = useState(0);
    const [items, setItems] = useState<QuickOpenMatchItem[]>([]);
    const [totalIndexed, setTotalIndexed] = useState(totalCountHint);
    const [targetLine, setTargetLine] = useState<number | undefined>(undefined);
    const [distinctProjects, setDistinctProjects] = useState(1);

    const inputRef = useRef<HTMLInputElement>(null);
    const itemRefs = useRef<(HTMLDivElement | null)[]>([]);
    const reqSeqRef = useRef(0);
    const enterReqSeqRef = useRef(0);
    const lastResolvedQueryRef = useRef<string | null>(null);
    const openRef = useRef(open);
    openRef.current = open;

    const projectColorMap = useMemo(() => {
      const map = new Map<string, number>();
      let idx = 0;
      for (const it of items) {
        if (it.projectName && !map.has(it.projectName)) {
          map.set(it.projectName, idx % 6);
          idx++;
        }
      }
      return map;
    }, [items]);

    useEffect(() => {
      enterReqSeqRef.current += 1;
      if (!open) return;
      setInput("");
      setSelectedIdx(0);
      lastResolvedQueryRef.current = null;
      const timer = window.setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 15);
      return () => window.clearTimeout(timer);
    }, [open]);

    useEffect(() => {
      if (!open) return;
      const seq = ++reqSeqRef.current;
      const currentQuery = input;
      void quickOpenQuery({
        query: currentQuery,
        scopeRoot,
        openPaths: openTabPaths,
        recentPaths,
        activePath: activeTabPath,
        limit: MAX_RESULTS,
      })
        .then((res) => {
          if (seq !== reqSeqRef.current || !openRef.current) return;
          const queryChanged = lastResolvedQueryRef.current !== currentQuery;
          lastResolvedQueryRef.current = currentQuery;
          setItems(res.items);
          setTotalIndexed(res.totalIndexed);
          setTargetLine(res.targetLine ?? parseTargetLine(currentQuery));
          setDistinctProjects(res.distinctProjects);
          if (queryChanged) {
            setSelectedIdx(0);
          } else {
            setSelectedIdx((i) => Math.min(i, Math.max(0, res.items.length - 1)));
          }
        })
        .catch(() => {
          // ignore transient IPC error
        });
    }, [open, input, scopeRoot, openTabPaths, recentPaths, activeTabPath, totalCountHint]);

    const effectiveSelectedIdx =
      items.length > 0 ? Math.min(selectedIdx, items.length - 1) : 0;

    useEffect(() => {
      const el = itemRefs.current[effectiveSelectedIdx];
      if (el) {
        el.scrollIntoView({ block: "nearest" });
      }
    }, [effectiveSelectedIdx]);

    if (!open) return null;

    const choose = (absPath: string, explicitLine?: number) => {
      const resolvedLine =
        explicitLine ??
        (lastResolvedQueryRef.current === input ? targetLine : parseTargetLine(input));
      onOpenFile(absPath, resolvedLine);
      onClose();
    };

    const handleKeyDown = (e: React.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        enterReqSeqRef.current += 1;
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        enterReqSeqRef.current += 1;
        setSelectedIdx((i) => Math.min(i + 1, Math.max(0, items.length - 1)));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        enterReqSeqRef.current += 1;
        setSelectedIdx((i) => Math.max(i - 1, 0));
      } else if (e.key === "PageDown") {
        e.preventDefault();
        enterReqSeqRef.current += 1;
        setSelectedIdx((i) => Math.min(i + 8, Math.max(0, items.length - 1)));
      } else if (e.key === "PageUp") {
        e.preventDefault();
        enterReqSeqRef.current += 1;
        setSelectedIdx((i) => Math.max(i - 8, 0));
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (lastResolvedQueryRef.current !== input) {
          const querySnapshot = input;
          const enterSeq = ++enterReqSeqRef.current;
          void quickOpenQuery({
            query: querySnapshot,
            scopeRoot,
            openPaths: openTabPaths,
            recentPaths,
            activePath: activeTabPath,
            limit: 1,
          })
            .then((res) => {
              if (!openRef.current || enterSeq !== enterReqSeqRef.current) return;
              const first = res.items[0];
              if (first) {
                choose(first.absPath, res.targetLine ?? parseTargetLine(querySnapshot));
              }
            })
            .catch(() => {});
          return;
        }
        const target = items[effectiveSelectedIdx];
        if (target) {
          choose(target.absPath);
        }
      }
    };

    return (
      <div className="modal-backdrop" onClick={onClose}>
        <div className="quick-open-modal" onClick={(e) => e.stopPropagation()}>
          <input
            ref={inputRef}
            className="quick-open-input"
            value={input}
            onChange={(e) => {
              enterReqSeqRef.current += 1;
              setInput(e.target.value);
            }}
            onKeyDown={handleKeyDown}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder={
              activeProjectName
                ? `Goto Anything (${activeProjectName})... vd: schema.rb, AuditLogTracker, file:line`
                : distinctProjects > 1
                  ? "Goto Anything (all projects)... vd: schema.rb, proj file, file:line"
                  : "Goto Anything... (vd: schema.rb, AuditLogTracker, admin audit, file:line)"
            }
          />
          <div className="quick-open-list">
            {items.map((item, idx) => {
              const gitSt = gitFileMap[item.absPath];
              const colorIdx = item.projectName ? projectColorMap.get(item.projectName) ?? 0 : 0;
              return (
                <div
                  key={item.absPath}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  className={`quick-open-item ${idx === effectiveSelectedIdx ? "selected" : ""}`}
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={() => choose(item.absPath)}
                >
                  {item.projectName && (
                    <span
                      className={`quick-open-project proj-c${colorIdx}`}
                      title={item.projectName}
                    >
                      {renderHighlighted(item.projectName, item.projectHits)}
                    </span>
                  )}
                  <FileIcon name={item.base} size={14} />
                  <span className={`quick-open-base ${gitSt ? `git-${gitSt}` : ""}`}>
                    {renderHighlighted(item.base, item.baseHits)}
                  </span>
                  {item.dir && (
                    <span className="quick-open-dir" title={item.relPath}>
                      {renderHighlighted(item.dir, item.dirHits)}
                    </span>
                  )}
                  {item.isOpen ? (
                    <span className="quick-open-tag">Open</span>
                  ) : item.recentRank >= 0 ? (
                    <span className="quick-open-tag recent">Recent</span>
                  ) : null}
                  {gitSt && (
                    <span className={`tree-git-badge ${gitSt}`}>
                      {gitSt === "staged"
                        ? "S"
                        : gitSt === "untracked"
                          ? "U"
                          : gitSt === "deleted"
                            ? "D"
                            : "M"}
                    </span>
                  )}
                </div>
              );
            })}
            {items.length === 0 && (
              <div className="quick-open-empty">No matching files</div>
            )}
          </div>
          <div className="quick-open-footer">
            <span>
              {totalIndexed.toLocaleString()} files
              {activeProjectName
                ? ` in ${activeProjectName}`
                : distinctProjects > 1
                  ? ` • ${distinctProjects} projects`
                  : " indexed"}
              {targetLine ? ` • Jump to line ${targetLine}` : ""}
            </span>
            <span>↑↓ navigate • Enter open • :line</span>
          </div>
        </div>
      </div>
    );
  }
);
