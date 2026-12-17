import React from "react";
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

export function renderHighlightedLine(line: SearchResultLine): React.ReactNode {
  const { text, ranges } = line;
  if (!ranges || ranges.length === 0) return text || " ";

  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < ranges.length; i++) {
    const [start, end] = ranges[i];
    if (start > cursor) {
      nodes.push(<span key={`t-${i}`}>{text.slice(cursor, start)}</span>);
    }
    if (end > start) {
      nodes.push(
        <mark key={`m-${i}`} className="find-match-hl">
          {text.slice(start, end)}
        </mark>
      );
    }
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) {
    nodes.push(<span key="tail">{text.slice(cursor)}</span>);
  }
  return nodes;
}

export const FindResultsView: React.FC<FindResultsViewProps> = ({
  response,
  includeGlob,
  onJumpToMatch,
  onClose,
}) => {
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

      <div className="find-results-body">
        {response.groups.length === 0 ? (
          <div className="find-results-empty">
            0 matches across 0 files for "{response.query}"
          </div>
        ) : (
          response.groups.map((group) => {
            const base = pathBasename(group.relPath) || group.relPath;
            return (
              <div key={group.path} className="find-results-group">
                <div
                  className="find-results-file-header"
                  onClick={() =>
                    onJumpToMatch(group.path, group.lines.find((l) => l.isMatch)?.line || 1)
                  }
                >
                  <FileIcon name={base} size={13} />
                  <span className="find-results-file-path">{group.relPath}:</span>
                  <span className="find-results-file-count">{group.matchCount}</span>
                </div>

                {group.lines.map((ln, idx) => {
                  const prevLine = idx > 0 ? group.lines[idx - 1].line : null;
                  const hasGap = prevLine !== null && ln.line > prevLine + 1;
                  return (
                    <React.Fragment key={`${group.path}:${ln.line}`}>
                      {hasGap && <div className="find-results-gap">    ....</div>}
                      <div
                        className={`find-results-line ${ln.isMatch ? "is-match" : "is-context"}`}
                        onClick={() => onJumpToMatch(group.path, ln.line)}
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
                    </React.Fragment>
                  );
                })}
              </div>
            );
          })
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
