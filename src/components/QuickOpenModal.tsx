import React, { useEffect, useMemo, useRef, useState } from "react";
import { FileIcon } from "./FileIcon";
import { joinPath, splitPathSegments } from "../lib/pathUtils";
import type { GitDecorStatus } from "./FileTree";

interface QuickOpenModalProps {
  open: boolean;
  files: string[];
  rootPath: string;
  gitFileMap: Record<string, GitDecorStatus>;
  onClose: () => void;
  onOpenFile: (absPath: string, line?: number) => void;
}

function fuzzyScoreLower(q: string, t: string): number {
  if (!q) return 1;
  let qi = 0;
  let score = 0;
  let streak = 0;

  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
      streak++;
      score += 10 + streak * 4;
      if (ti === 0 || t[ti - 1] === "/" || t[ti - 1] === "_" || t[ti - 1] === "-") {
        score += 15;
      }
    } else {
      streak = 0;
    }
  }
  if (qi < q.length) return -1;
  return score - t.length * 0.1;
}

export const QuickOpenModal: React.FC<QuickOpenModalProps> = ({
  open,
  files,
  rootPath,
  gitFileMap,
  onClose,
  onOpenFile,
}) => {
  const [input, setInput] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setInput("");
    setSelectedIdx(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 10);
    return () => window.clearTimeout(timer);
  }, [open]);

  const indexedFiles = useMemo(
    () => files.map((f) => ({ f, lower: f.toLowerCase() })),
    [files]
  );

  const { fileQuery, targetLine } = useMemo(() => {
    const parts = input.split(":");
    const lineNum = parts.length > 1 ? parseInt(parts[1], 10) : NaN;
    return {
      fileQuery: parts[0].trim(),
      targetLine: Number.isFinite(lineNum) && lineNum > 0 ? lineNum : undefined,
    };
  }, [input]);

  const filtered = useMemo(() => {
    if (!open) return [];
    if (!fileQuery) return files.slice(0, 40);
    const qLower = fileQuery.toLowerCase();
    const matches: { f: string; score: number }[] = [];
    for (let i = 0; i < indexedFiles.length; i++) {
      const item = indexedFiles[i];
      const score = fuzzyScoreLower(qLower, item.lower);
      if (score >= 0) {
        matches.push({ f: item.f, score });
      }
    }
    matches.sort((a, b) => b.score - a.score);
    return matches.slice(0, 40).map((x) => x.f);
  }, [open, files, indexedFiles, fileQuery]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [fileQuery]);

  if (!open) return null;

  const toAbs = (relPath: string) => joinPath(rootPath, relPath);

  const choose = (relPath: string) => {
    onOpenFile(toAbs(relPath), targetLine);
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIdx((i) => Math.min(i + 1, Math.max(0, filtered.length - 1)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter" && filtered[selectedIdx]) {
      e.preventDefault();
      choose(filtered[selectedIdx]);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="quick-open-modal" onClick={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="quick-open-input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Goto Anything... (file name, or file:line)"
        />
        <div className="quick-open-list">
          {filtered.map((relPath, idx) => {
            const parts = splitPathSegments(relPath);
            const base = parts.pop() || relPath;
            const dir = parts.join("/");
            const gitSt = gitFileMap[toAbs(relPath)];
            return (
              <div
                key={relPath}
                className={`quick-open-item ${idx === selectedIdx ? "selected" : ""}`}
                onMouseEnter={() => setSelectedIdx(idx)}
                onClick={() => choose(relPath)}
              >
                <FileIcon name={base} size={14} />
                <span className={`quick-open-base ${gitSt ? `git-${gitSt}` : ""}`}>{base}</span>
                {dir && <span className="quick-open-dir">{dir}</span>}
                {gitSt && (
                  <span className={`tree-git-badge ${gitSt}`}>
                    {gitSt === "staged" ? "S" : gitSt === "untracked" ? "U" : gitSt === "deleted" ? "D" : "M"}
                  </span>
                )}
              </div>
            );
          })}
          {filtered.length === 0 && <div className="quick-open-empty">No matching files</div>}
        </div>
      </div>
    </div>
  );
};
