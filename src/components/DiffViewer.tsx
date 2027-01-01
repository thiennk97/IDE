import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, FileCode2, X } from "lucide-react";
import { parseUnifiedDiff } from "../lib/diffUtils";

interface DiffViewerProps {
  relPath: string;
  absPath: string;
  staged: boolean;
  diffText: string;
  badgeLabel?: string;
  subtitle?: string;
  commitHash?: string;
  onOpenFile: (absPath: string) => void;
  onClose: () => void;
}

const MAX_DIFF_LINES = 20000;
const DIFF_LINE_HEIGHT = 21;
const DIFF_OVERSCAN = 30;

export const DiffViewer: React.FC<DiffViewerProps> = ({
  relPath,
  absPath,
  staged,
  diffText,
  badgeLabel,
  subtitle,
  commitHash,
  onOpenFile,
  onClose,
}) => {
  const [copiedHash, setCopiedHash] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const scrollRafRef = useRef<number | null>(null);

  const { rows, addedCount, removedCount, totalLines, truncated } = useMemo(
    () => parseUnifiedDiff(diffText, MAX_DIFF_LINES),
    [diffText]
  );

  // Reset both vertical and horizontal scroll when switching to a different diff target.
  useEffect(() => {
    setScrollTop(0);
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0;
      bodyRef.current.scrollLeft = 0;
    }
  }, [relPath, staged, commitHash]);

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

  const startIdx = Math.max(0, Math.floor(scrollTop / DIFF_LINE_HEIGHT) - DIFF_OVERSCAN);
  const visibleCount = Math.ceil(viewportHeight / DIFF_LINE_HEIGHT) + DIFF_OVERSCAN * 2;
  const endIdx = Math.min(rows.length, startIdx + visibleCount);
  const topPad = startIdx * DIFF_LINE_HEIGHT;
  const bottomPad = Math.max(0, (rows.length - endIdx) * DIFF_LINE_HEIGHT);

  return (
    <div className="diff-viewer">
      <div className="diff-header">
        <div className="diff-title">
          <span className={`diff-pill ${commitHash ? "commit" : staged ? "staged" : "working"}`}>
            {badgeLabel || (staged ? "STAGED DIFF" : "WORKING DIFF")}
          </span>
          <span className="diff-path" title={relPath}>
            {relPath}
          </span>
          {(addedCount > 0 || removedCount > 0) && (
            <span className="diff-stats" aria-label={`+${addedCount} -${removedCount}`}>
              <span className="diff-stats-add">+{addedCount}</span>
              <span className="diff-stats-del">-{removedCount}</span>
            </span>
          )}
          {subtitle && (
            <span className="diff-subtitle" title={subtitle}>
              {subtitle}
            </span>
          )}
        </div>
        <div className="diff-actions">
          {commitHash && (
            <button
              className="topbar-btn"
              onClick={() => {
                void navigator.clipboard.writeText(commitHash).then(() => {
                  setCopiedHash(true);
                  window.setTimeout(() => setCopiedHash(false), 1500);
                });
              }}
              title={`Copy commit ${commitHash}`}
            >
              {copiedHash ? <Check size={12} /> : <Copy size={12} />}
              <span>{copiedHash ? "Copied" : commitHash.slice(0, 7)}</span>
            </button>
          )}
          <button className="topbar-btn" onClick={() => onOpenFile(absPath)}>
            <FileCode2 size={13} />
            <span>Open File</span>
          </button>
          <button className="icon-btn" onClick={onClose} title="Close Diff">
            <X size={14} />
          </button>
        </div>
      </div>

      {truncated && (
        <div
          className="tree-muted"
          style={{
            padding: "6px 12px",
            borderBottom: "1px solid var(--border)",
            background: "rgba(255, 255, 255, 0.03)",
          }}
        >
          Diff truncated to first {MAX_DIFF_LINES.toLocaleString()} of {totalLines.toLocaleString()} lines for performance.
        </div>
      )}

      <div ref={bodyRef} className="diff-body" onScroll={handleScroll}>
        {rows.length === 0 ? (
          <div className="tree-muted" style={{ padding: "12px 16px" }}>
            No diff output for this file.
          </div>
        ) : (
          <div className="diff-lines-inner">
            {topPad > 0 && <div style={{ height: topPad }} aria-hidden="true" />}
            {rows.slice(startIdx, endIdx).map((row, offset) => {
              const i = startIdx + offset;
              const cls =
                row.kind === "context" ? "diff-line" : `diff-line ${row.kind}`;
              return (
                <div
                  key={i}
                  className={cls}
                  style={{
                    height: DIFF_LINE_HEIGHT,
                    lineHeight: `${DIFF_LINE_HEIGHT}px`,
                  }}
                >
                  <span className="diff-gutter" aria-hidden="true">
                    <span className="diff-line-no old">
                      {row.oldLineNo ?? ""}
                    </span>
                    <span className="diff-line-no new">
                      {row.newLineNo ?? ""}
                    </span>
                    <span className="diff-sign">
                      {row.kind === "hunk" ? "⋯" : row.sign}
                    </span>
                  </span>
                  <span className="diff-line-text">{row.text || " "}</span>
                </div>
              );
            })}
            {bottomPad > 0 && <div style={{ height: bottomPad }} aria-hidden="true" />}
          </div>
        )}
      </div>
    </div>
  );
};
