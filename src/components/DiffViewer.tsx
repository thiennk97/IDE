import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, FileCode2, X } from "lucide-react";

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
const DIFF_LINE_HEIGHT = 20;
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

  const { lines, totalLines, truncated } = useMemo(() => {
    if (!diffText) {
      return { lines: [] as string[], totalLines: 0, truncated: false };
    }
    const all = diffText.split("\n");
    if (all.length > MAX_DIFF_LINES) {
      return {
        lines: all.slice(0, MAX_DIFF_LINES),
        totalLines: all.length,
        truncated: true,
      };
    }
    return { lines: all, totalLines: all.length, truncated: false };
  }, [diffText]);

  useEffect(() => {
    setScrollTop(0);
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0;
    }
  }, [diffText, relPath]);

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
  const endIdx = Math.min(lines.length, startIdx + visibleCount);
  const topPad = startIdx * DIFF_LINE_HEIGHT;
  const bottomPad = Math.max(0, (lines.length - endIdx) * DIFF_LINE_HEIGHT);

  return (
    <div className="diff-viewer">
      <div className="diff-header">
        <div className="diff-title">
          <span className={`diff-pill ${commitHash ? "commit" : staged ? "staged" : "working"}`}>
            {badgeLabel || (staged ? "STAGED DIFF" : "WORKING DIFF")}
          </span>
          <span className="diff-path">{relPath}</span>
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
        {lines.length === 0 ? (
          <div className="tree-muted">No diff output for this file.</div>
        ) : (
          <>
            {topPad > 0 && <div style={{ height: topPad }} aria-hidden="true" />}
            {lines.slice(startIdx, endIdx).map((line, offset) => {
              const i = startIdx + offset;
              let cls = "diff-line";
              if (line.startsWith("+++") || line.startsWith("---")) cls += " meta";
              else if (line.startsWith("@@")) cls += " hunk";
              else if (line.startsWith("+")) cls += " add";
              else if (line.startsWith("-")) cls += " del";
              return (
                <div
                  key={i}
                  className={cls}
                  style={{
                    height: DIFF_LINE_HEIGHT,
                    lineHeight: `${DIFF_LINE_HEIGHT}px`,
                    marginTop: 0,
                  }}
                >
                  <span className="diff-line-no">{i + 1}</span>
                  <span className="diff-line-text">{line || " "}</span>
                </div>
              );
            })}
            {bottomPad > 0 && <div style={{ height: bottomPad }} aria-hidden="true" />}
          </>
        )}
      </div>
    </div>
  );
};
