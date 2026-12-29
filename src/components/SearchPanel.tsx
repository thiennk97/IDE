import React, { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, ExternalLink, Search } from "lucide-react";
import {
  searchWorkspace,
  type SearchOptions,
  type SearchResponse,
} from "../lib/tauri";
import { FileIcon } from "./FileIcon";
import { pathBasename, pathDirname } from "../lib/pathUtils";
import { renderHighlightedLine } from "./FindResultsView";
import type { SearchHighlightSpec } from "./EditorPane";

interface SearchPanelProps {
  rootPath: string;
  focusTrigger: number;
  presetWhere?: { glob: string; seq: number } | null;
  presetQuery?: { query: string; seq: number } | null;
  onSelectMatch: (path: string, line: number, highlight?: SearchHighlightSpec) => void;
  onSearchHighlightChange?: (highlight: SearchHighlightSpec | null) => void;
  onOpenFindResultsTab: (opts: Omit<SearchOptions, "root">) => void;
}

export const SearchPanel: React.FC<SearchPanelProps> = React.memo(({
  rootPath,
  focusTrigger,
  presetWhere,
  presetQuery,
  onSelectMatch,
  onSearchHighlightChange,
  onOpenFindResultsTab,
}) => {
  const [query, setQuery] = useState("");
  const [includeGlob, setIncludeGlob] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);

  const [response, setResponse] = useState<SearchResponse | null>(null);
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    if (focusTrigger > 0) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [focusTrigger]);

  useEffect(() => {
    if (presetWhere) {
      setIncludeGlob(presetWhere.glob);
      setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 20);
    }
  }, [presetWhere]);

  useEffect(() => {
    if (presetQuery) {
      setQuery(presetQuery.query);
      setIncludeGlob("");
      setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 20);
    }
  }, [presetQuery]);

  // Smooth debounced live-search (160ms) with stale-response suppression
  useEffect(() => {
    const trimmed = query.trim();
    if (!rootPath || trimmed.length < 2) {
      reqSeqRef.current += 1;
      setResponse(null);
      setSearching(false);
      setError(null);
      if (!trimmed) {
        onSearchHighlightChange?.(null);
      }
      return;
    }

    const seq = ++reqSeqRef.current;
    const timer = window.setTimeout(async () => {
      setSearching(true);
      setError(null);
      try {
        const res = await searchWorkspace({
          root: rootPath,
          query: trimmed,
          caseSensitive,
          useRegex,
          wholeWord,
          includeGlob: includeGlob.trim() || undefined,
          contextLines: 0,
          maxMatches: 180,
        });
        if (seq !== reqSeqRef.current || res.cancelled) return;
        setResponse(res);
        setCollapsedFiles({});
      } catch (err) {
        if (seq === reqSeqRef.current) setError(String(err));
      } finally {
        if (seq === reqSeqRef.current) setSearching(false);
      }
    }, 160);

    return () => window.clearTimeout(timer);
  }, [rootPath, query, includeGlob, caseSensitive, useRegex, wholeWord, onSearchHighlightChange]);

  const handleSubmitEnter = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!rootPath || !trimmed) return;
    onOpenFindResultsTab({
      query: trimmed,
      caseSensitive,
      useRegex,
      wholeWord,
      includeGlob: includeGlob.trim() || undefined,
      contextLines: 2,
      maxMatches: 600,
    });
  };

  return (
    <div className="search-panel">
      <form className="search-form" onSubmit={handleSubmitEnter}>
        <div className="search-input-wrap">
          <Search size={13} className="search-icon" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Find in files (Enter → Find Results tab)"
            className="search-input"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          <button
            type="button"
            className={`case-btn ${caseSensitive ? "active" : ""}`}
            onClick={() => setCaseSensitive((v) => !v)}
            title="Phân biệt hoa/thường (Match Case)"
          >
            Aa
          </button>
          <button
            type="button"
            className={`case-btn ${wholeWord ? "active" : ""}`}
            onClick={() => setWholeWord((v) => !v)}
            title="Tìm chính xác nguyên từ (Whole Word — không dính tiền tố/hậu tố)"
          >
            \b
          </button>
          <button
            type="button"
            className={`case-btn ${useRegex ? "active" : ""}`}
            onClick={() => setUseRegex((v) => !v)}
            title="Biểu thức chính quy (Regular Expression)"
          >
            .*
          </button>
        </div>
        <div className="search-where-wrap">
          <input
            type="text"
            value={includeGlob}
            onChange={(e) => setIncludeGlob(e.target.value)}
            placeholder="Where: *.rb, app/** (optional)"
            className="search-where-input"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          {query.trim().length > 0 && (
            <button
              type="submit"
              className="icon-btn"
              title="Open in Find Results tab (Enter)"
            >
              <ExternalLink size={12} />
            </button>
          )}
        </div>
      </form>

      <div className="search-meta">
        {searching
          ? "Searching..."
          : response
            ? `${response.totalMatches}${response.truncated ? "+" : ""} matches in ${response.totalFiles} files (${response.elapsedMs}ms) • Enter = Tab`
            : query.trim().length === 1
              ? "Type 2+ chars or press Enter"
              : "Live Ripgrep search • Enter = Find Results tab"}
      </div>

      {error && <div className="search-error">{error}</div>}

      <div className="search-results">
        {response?.groups.map((group) => {
          const base = pathBasename(group.relPath) || group.relPath;
          const relDir = pathDirname(group.relPath);
          const isCollapsed = !!collapsedFiles[group.path];
          return (
            <div key={group.path} className="search-group">
              <div
                className="search-group-header"
                onClick={() =>
                  setCollapsedFiles((prev) => ({
                    ...prev,
                    [group.path]: !prev[group.path],
                  }))
                }
                title={group.relPath}
              >
                <span className="tree-chevron">
                  {isCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                </span>
                <FileIcon name={base} size={13} />
                <span className="search-group-name">{base}</span>
                <span className="search-group-dir">{relDir}</span>
                <span className="search-group-count">{group.matchCount}</span>
              </div>

              {!isCollapsed &&
                group.lines.map((ln) => (
                  <div
                    key={`${group.path}:${ln.line}`}
                    className="search-match-row"
                    onClick={() => {
                      const trimmed = query.trim();
                      onSelectMatch(
                        group.path,
                        ln.line,
                        trimmed
                          ? { query: trimmed, caseSensitive, useRegex, wholeWord }
                          : undefined
                      );
                    }}
                  >
                    <span className="search-line-badge">{ln.line}</span>
                    <span className="search-row-text">
                      {renderHighlightedLine(ln)}
                    </span>
                  </div>
                ))}
            </div>
          );
        })}
      </div>
    </div>
  );
});
