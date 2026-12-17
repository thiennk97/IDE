import React, { useEffect, useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import type { SearchResponse, SearchResultLine } from "../lib/tauri";
import { FileIcon } from "./FileIcon";
import { MOD_LABEL, pathBasename } from "../lib/pathUtils";

interface FindResultsViewProps {
  response: SearchResponse;
  includeGlob?: string;
  onJumpToMatch: (absPath: string, line: number) => void;
  onClose: () => void;
}

const MAX_LINE_CHARS = 400;
const CONTEXT_BEFORE_MATCH = 80;
const MAX_MARKS_PER_LINE = 30;
const ROW_HEIGHT = 22;
const OVERSCAN_ROWS = 30;

export function renderHighlightedLine(line: SearchResultLine): React.ReactNode {
  const { text, ranges } = line;
  if (!ranges || ranges.length === 0) {
    if (!text) return " ";
    return text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}…` : text;
  }

  let winStart = 0;
  let winEnd = text.length;
  if (text.length > MAX_LINE_CHARS) {
    const firstMatchStart = Math.max(0, Math.min(text.length, ranges[0][0]));
    winStart = Math.max(0, firstMatchStart - CONTEXT_BEFORE_MATCH);
    winEnd = Math.min(text.length, winStart + MAX_LINE_CHARS);
    if (winEnd === text.length) {
      winStart = Math.max(0, winEnd - MAX_LINE_CHARS);
    }
  }

  const nodes: React.ReactNode[] = [];
  if (winStart > 0) {
    nodes.push(<span key="lead-ellipsis">…</span>);
  }

  let cursor = winStart;
  let markCount = 0;
  for (let i = 0; i < ranges.length; i++) {
    if (markCount >= MAX_MARKS_PER_LINE) break;
    const rawStart = ranges[i][0];
    const rawEnd = ranges[i][1];
    if (rawEnd <= winStart) continue;
    if (rawStart >= winEnd) break;

    const start = Math.max(cursor, rawStart);
    const end = Math.min(winEnd, rawEnd);
    if (start > cursor) {
      nodes.push(<span key={`t-${i}`}>{text.slice(cursor, start)}</span>);
    }
    if (end > start) {
      nodes.push(
        <mark key={`m-${i}`} className="find-match-hl">
          {text.slice(start, end)}
        </mark>
      );
      markCount++;
    }
    cursor = Math.max(cursor, end);
  }

  if (cursor < winEnd) {
    nodes.push(<span key="tail">{text.slice(cursor, winEnd)}</span>);
  }
  if (winEnd < text.length) {
    nodes.push(<span key="trail-ellipsis">…</span>);
  }
  return nodes;
}

type FlatRow =
  | {
      kind: "header";
      key: string;
      path: string;
      relPath: string;
      base: string;
      matchCount: number;
      firstMatchLine: number;
    }
  | { kind: "gap"; key: string }
  | { kind: "line"; key: string; path: string; ln: SearchResultLine }
  | { kind: "group-space"; key: string };

export const FindResultsView: React.FC<FindResultsViewProps> = ({
  response,
  includeGlob,
  onJumpToMatch,
  onClose,
}) => {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const scrollRafRef = useRef<number | null>(null);

  const flatRows = useMemo<FlatRow[]>(() => {
    const out: FlatRow[] = [];
    for (let gIdx = 0; gIdx < response.groups.length; gIdx++) {
      const group = response.groups[gIdx];
      if (gIdx > 0) {
        out.push({ kind: "group-space", key: `space:${group.path}:${gIdx}` });
      }
      const base = pathBasename(group.relPath) || group.relPath;
      const firstMatchLine = group.lines.find((l) => l.isMatch)?.line || 1;
      out.push({
        kind: "header",
        key: `hdr:${group.path}`,
        path: group.path,
        relPath: group.relPath,
        base,
        matchCount: group.matchCount,
        firstMatchLine,
      });

      for (let idx = 0; idx < group.lines.length; idx++) {
        const ln = group.lines[idx];
        const prevLine = idx > 0 ? group.lines[idx - 1].line : null;
        if (prevLine !== null && ln.line > prevLine + 1) {
          out.push({ kind: "gap", key: `gap:${group.path}:${ln.line}` });
        }
        out.push({
          kind: "line",
          key: `ln:${group.path}:${ln.line}`,
          path: group.path,
          ln,
        });
      }
    }
    return out;
  }, [response.groups]);

  useEffect(() => {
    setScrollTop(0);
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0;
    }
  }, [response]);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    setViewportHeight(el.clientHeight || 600);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height;
      if (h && h > 0) setViewportHeight(h);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const nextTop = e.currentTarget.scrollTop;
    if (scrollRafRef.current !== null) {
      window.cancelAnimationFrame(scrollRafRef.current);
    }
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      setScrollTop(nextTop);
    });
  };

  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN_ROWS);
  const visibleCount = Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN_ROWS * 2;
  const endIdx = Math.min(flatRows.length, startIdx + visibleCount);
  const topPad = startIdx * ROW_HEIGHT;
  const bottomPad = Math.max(0, (flatRows.length - endIdx) * ROW_HEIGHT);

  return (
    <div className="find-results-view">
      <div className="find-results-header">
        <div className="find-results-meta">
          <Search size={13} className="accent-icon" />
          <span className="find-results-summary">
            Searching for <strong>"{response.query}"</strong>
            {includeGlob ? ` in ${includeGlob}` : ""} —{" "}
            <span className="find-results-count">
              {response.totalMatches}
              {response.truncated ? "+" : ""} matches across {response.totalFiles} files
            </span>{" "}
            <span className="find-results-time">({response.elapsedMs}ms)</span>
          </span>
        </div>
        <button className="icon-btn" onClick={onClose} title={`Close Find Results (${MOD_LABEL}+W)`}>
          <X size={14} />
        </button>
      </div>

      <div ref={bodyRef} className="find-results-body" onScroll={handleScroll}>
        {flatRows.length === 0 ? (
          <div className="find-results-empty">
            0 matches across 0 files for "{response.query}"
          </div>
        ) : (
          <>
            {topPad > 0 && <div style={{ height: topPad }} aria-hidden="true" />}
            {flatRows.slice(startIdx, endIdx).map((row) => {
              if (row.kind === "group-space") {
                return <div key={row.key} style={{ height: ROW_HEIGHT }} aria-hidden="true" />;
              }
              if (row.kind === "header") {
                return (
                  <div
                    key={row.key}
                    style={{ height: ROW_HEIGHT, display: "flex", alignItems: "center" }}
                  >
                    <div
                      className="find-results-file-header"
                      style={{ marginBottom: 0 }}
                      onClick={() => onJumpToMatch(row.path, row.firstMatchLine)}
                    >
                      <FileIcon name={row.base} size={13} />
                      <span className="find-results-file-path">{row.relPath}:</span>
                      <span className="find-results-file-count">{row.matchCount}</span>
                    </div>
                  </div>
                );
              }
              if (row.kind === "gap") {
                return (
                  <div
                    key={row.key}
                    className="find-results-gap"
                    style={{ height: ROW_HEIGHT, lineHeight: `${ROW_HEIGHT}px` }}
                  >
                    {"    ...."}
                  </div>
                );
              }
              const { ln } = row;
              return (
                <div
                  key={row.key}
                  className={`find-results-line ${ln.isMatch ? "is-match" : "is-context"}`}
                  style={{ height: ROW_HEIGHT, lineHeight: `${ROW_HEIGHT}px` }}
                  onClick={() => onJumpToMatch(row.path, ln.line)}
                  title="Click to jump to line"
                >
                  <span className="find-results-lineno">
                    {ln.line}
                    {ln.isMatch ? ":" : " "}
                  </span>
                  <span className="find-results-code">
                    {renderHighlightedLine(ln)}
                  </span>
                </div>
              );
            })}
            {bottomPad > 0 && <div style={{ height: bottomPad }} aria-hidden="true" />}
          </>
        )}

        {response.truncated && (
          <div className="find-results-truncated">
            Results capped at {response.totalMatches} matches. Narrow your query or add a "Where" filter (e.g. *.rb) to see more.
          </div>
        )}
      </div>
    </div>
  );
};
