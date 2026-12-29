import React, { useEffect, useMemo, useRef, useState } from "react";
import { FileIcon } from "./FileIcon";
import { splitPathSegments } from "../lib/pathUtils";
import type { GitDecorStatus } from "./FileTree";

export interface QuickOpenEntry {
  absPath: string;
  relPath: string;
  projectName?: string;
}

interface QuickOpenModalProps {
  open: boolean;
  entries: QuickOpenEntry[];
  projectCount?: number;
  openTabPaths: string[];
  recentPaths?: string[];
  activeTabPath: string | null;
  gitFileMap: Record<string, GitDecorStatus>;
  onClose: () => void;
  onOpenFile: (absPath: string, line?: number) => void;
}

interface IndexedEntry {
  entry: QuickOpenEntry;
  projectName: string;
  projectLower: string;
  base: string;
  baseLower: string;
  baseStemLower: string;
  baseCompact: string;
  dir: string;
  fullText: string;
  fullLower: string;
  fullCompact: string;
  absLower: string;
  projectOffset: number;
  dirOffset: number;
  baseOffset: number;
  isOpen: boolean;
  isActive: boolean;
  recentRank: number;
}

/**
 * Parses pasted paths & line numbers in all common formats:
 * - app/models/long_term_offer.rb
 * - app/models/long_term_offer.rb:45
 * - app/models/long_term_offer.rb:45:12 (RSpec / RuboCop / tsc)
 * - app/models/long_term_offer.rb#L45-L60 (GitHub / GitLab)
 * - app/models/long_term_offer.rb(45,12)
 * - ./app/models/long_term_offer.rb:45, `path`, "path", file:///abs/path
 */
function parseQuickOpenInput(rawInput: string): { fileQuery: string; targetLine?: number } {
  let s = rawInput.trim();
  if (!s) return { fileQuery: "" };

  // Strip surrounding backticks, quotes, or trailing commas/semicolons
  s = s.replace(/^[`"'(\[]+/, "").replace(/[`"'),;\]]+$/, "").trim();
  // Strip optional file:// URL prefix
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, "");
    try {
      s = decodeURIComponent(s);
    } catch {
      // ignore malformed URI encoding
    }
  }

  let targetLine: number | undefined;

  // 1) Match #L123, #L123-L456, #123, :L123, :123:45, :123-140, :123, or trailing lone ':'
  const suffixMatch = s.match(/^(.*?)(?:[:#]L?(\d+)(?:(?:[:,-]L?\d+)*)?|[:#]L?)$/i);
  if (suffixMatch) {
    const candidatePath = suffixMatch[1].trim();
    if (candidatePath) {
      s = candidatePath;
      if (suffixMatch[2]) {
        const parsed = parseInt(suffixMatch[2], 10);
        if (Number.isFinite(parsed) && parsed > 0) targetLine = parsed;
      }
    }
  } else {
    // 2) Match path(123) or path(123,45)
    const parenMatch = s.match(/^(.*?)\((\d+)(?:,\s*\d+)?\)$/);
    if (parenMatch && parenMatch[1].trim()) {
      s = parenMatch[1].trim();
      const parsed = parseInt(parenMatch[2], 10);
      if (Number.isFinite(parsed) && parsed > 0) targetLine = parsed;
    }
  }

  // Normalize Windows backslashes and strip leading "./"
  s = s.replace(/\\/g, "/").replace(/^\.\//, "");
  return { fileQuery: s, targetLine };
}

function isWordBoundary(str: string, idx: number): boolean {
  if (idx === 0) return true;
  const prev = str[idx - 1];
  const cur = str[idx];
  if (prev === "/" || prev === "\\" || prev === "_" || prev === "-" || prev === "." || prev === " ") {
    return true;
  }
  // camelCase transition: aB
  if (prev >= "a" && prev <= "z" && cur >= "A" && cur <= "Z") {
    return true;
  }
  return false;
}

function stripSeparators(s: string): string {
  return s.replace(/[_\-.\\/ ]+/g, "");
}

/**
 * Boundary-aware fuzzy match returning score + matched indices in `target`.
 * Strongly prefers word boundaries (snake_case, kebab-case, CamelCase, path slashes)
 * and contiguous runs, similar to VS Code / Sublime / RubyMine.
 */
function matchToken(
  rawToken: string,
  target: string,
  targetLower: string
): { score: number; indices: number[] } | null {
  const qLower = rawToken.toLowerCase();
  const qLen = qLower.length;
  const tLen = targetLower.length;
  if (qLen === 0) return { score: 1, indices: [] };
  if (qLen > tLen) return null;

  // Fast-path exact contiguous substring check — pick the best occurrence (preferring word boundary)
  let bestSubIdx = -1;
  let searchFrom = 0;
  while (searchFrom <= tLen - qLen) {
    const found = targetLower.indexOf(qLower, searchFrom);
    if (found === -1) break;
    if (bestSubIdx === -1 || isWordBoundary(target, found)) {
      bestSubIdx = found;
      if (isWordBoundary(target, found)) break;
    }
    searchFrom = found + 1;
  }

  if (bestSubIdx !== -1) {
    const indices: number[] = [];
    for (let i = 0; i < qLen; i++) indices.push(bestSubIdx + i);
    let score = 140 + qLen * 18;
    if (bestSubIdx === 0) score += 90;
    else if (isWordBoundary(target, bestSubIdx)) score += 65;
    if (qLen === tLen) score += 200;
    score -= bestSubIdx * 0.4 + tLen * 0.15;
    return { score, indices };
  }

  // Subsequence fuzzy match with lookahead for word boundaries (handles AuditLogTracker -> audit_log_tracker.rb, alt -> audit_log_tracker.rb)
  const indices: number[] = [];
  let ti = 0;
  let score = 0;
  let streak = 0;

  for (let qi = 0; qi < qLen; qi++) {
    const qc = qLower[qi];
    const isUpperHint = rawToken[qi] >= "A" && rawToken[qi] <= "Z";

    // Look for a boundary match first if available within remaining string
    let picked = -1;
    let firstMatch = -1;
    for (let j = ti; j < tLen; j++) {
      if (targetLower[j] === qc) {
        if (firstMatch === -1) firstMatch = j;
        // Prefer consecutive match if already in a streak and not an uppercase CamelCase jump
        if (streak > 0 && j === ti && !isUpperHint) {
          picked = j;
          break;
        }
        if (isWordBoundary(target, j)) {
          // Verify remaining query can still match after j
          let remQi = qi + 1;
          for (let k = j + 1; k < tLen && remQi < qLen; k++) {
            if (targetLower[k] === qLower[remQi]) remQi++;
          }
          if (remQi === qLen) {
            picked = j;
            break;
          }
        }
      }
    }

    if (picked === -1) picked = firstMatch;
    if (picked === -1) return null;

    const consecutive = indices.length > 0 && picked === indices[indices.length - 1] + 1;
    if (consecutive) {
      streak++;
      score += 14 + Math.min(streak, 6) * 5;
    } else {
      streak = 1;
      score += 8;
      if (indices.length > 0) {
        const gap = picked - indices[indices.length - 1] - 1;
        score -= Math.min(gap * 0.6, 12);
      }
    }

    if (isWordBoundary(target, picked)) {
      score += isUpperHint ? 34 : 24;
    }
    if (picked === 0) {
      score += 22;
    }

    indices.push(picked);
    ti = picked + 1;
  }

  score -= tLen * 0.15;
  return { score, indices };
}

function scoreEntry(
  tokens: string[],
  item: IndexedEntry
): { score: number; projectHits: Set<number>; baseHits: Set<number>; dirHits: Set<number> } | null {
  let totalScore = 0;
  const projectHits = new Set<number>();
  const baseHits = new Set<number>();
  const dirHits = new Set<number>();

  for (let i = 0; i < tokens.length; i++) {
    const rawTok = tokens[i].replace(/\\/g, "/");
    const cleanTok = rawTok.replace(/^\.\//, "");
    const tokLower = cleanTok.toLowerCase();
    const tokNoGitPrefix = tokLower.replace(/^[ab]\//, "");
    const tokCompact = stripSeparators(tokLower);
    const hasSlash = cleanTok.includes("/");

    let bestTokScore = -Infinity;
    let tokProjectIndices: number[] | null = null;
    let tokBaseIndices: number[] | null = null;
    let tokFullIndices: number[] | null = null;

    // 0) Direct suffix/path match against fullText or absPath (handles pasted full paths,
    //    "./app/...", "a/app/...", "mb-web-app/app/...", or "/Users/.../app/models/long_term_offer.rb")
    if (hasSlash) {
      const candidates =
        tokNoGitPrefix !== tokLower ? [tokLower, tokNoGitPrefix] : [tokLower];
      for (const cand of candidates) {
        if (!cand) continue;
        if (item.fullLower === cand) {
          bestTokScore = 2400;
          tokFullIndices = Array.from({ length: item.fullText.length }, (_, k) => k);
          break;
        }
        if (item.absLower === cand || item.absLower.endsWith(`/${cand}`)) {
          bestTokScore = 2200;
          const idx = item.fullLower.indexOf(cand);
          if (idx >= 0) {
            tokFullIndices = Array.from({ length: cand.length }, (_, k) => idx + k);
          } else {
            tokFullIndices = Array.from({ length: item.fullText.length }, (_, k) => k);
          }
          break;
        }
        // Pasted absolute or project-prefixed path longer than relPath: e.g. /Users/.../app/models/foo.rb
        if (cand.endsWith(`/${item.fullLower}`) || cand === item.fullLower) {
          bestTokScore = 2300;
          tokFullIndices = Array.from({ length: item.fullText.length }, (_, k) => k);
          break;
        }
      }
    }

    // 1) Try matching basename directly (heavily prioritized!)
    if (!hasSlash && bestTokScore === -Infinity) {
      const baseRes = matchToken(cleanTok, item.base, item.baseLower);
      if (baseRes) {
        let s = baseRes.score * 2.1 + 120;
        if (item.baseLower === tokLower) s += 900;
        else if (item.baseStemLower === tokLower) s += 780;
        else if (tokCompact.length >= 2 && item.baseCompact === tokCompact) s += 740;
        else if (item.baseLower.startsWith(tokLower)) s += 260;
        else if (tokCompact.length >= 2 && item.baseCompact.startsWith(tokCompact)) s += 220;
        bestTokScore = s;
        tokBaseIndices = baseRes.indices;
      } else if (tokCompact.length >= 2) {
        // Fallback: separator-insensitive match (e.g. "audit-log-tracker" or "AuditLog.rb" -> "audit_log_tracker.rb")
        const compactRes = matchToken(tokCompact, item.base, item.baseLower);
        if (compactRes) {
          let s = compactRes.score * 1.9 + 95;
          if (item.baseCompact === tokCompact) s += 720;
          else if (item.baseCompact.startsWith(tokCompact)) s += 200;
          bestTokScore = s;
          tokBaseIndices = compactRes.indices;
        }
      }

      // 1b) When multi-project, also allow matching a token against project name (e.g. "mb schema")
      if (item.projectName) {
        const projRes = matchToken(cleanTok, item.projectName, item.projectLower);
        if (projRes) {
          let s = projRes.score * 1.45 + 75;
          if (item.projectLower === tokLower) s += 420;
          else if (item.projectLower.startsWith(tokLower)) s += 160;
          if (s > bestTokScore) {
            bestTokScore = s;
            tokProjectIndices = projRes.indices;
            tokBaseIndices = null;
          }
        }
      }
    }

    // 2) Try matching full relative path (handles "db/schema", "admin audit", "app/models/long_term_offer.rb")
    if (bestTokScore < 2000) {
      const fullRes = matchToken(cleanTok, item.fullText, item.fullLower);
      if (fullRes) {
        const s = fullRes.score + (hasSlash ? 180 : 20);
        if (s > bestTokScore) {
          bestTokScore = s;
          tokProjectIndices = null;
          tokBaseIndices = null;
          tokFullIndices = fullRes.indices;
        }
      } else if (tokNoGitPrefix !== tokLower) {
        const noGitRes = matchToken(tokNoGitPrefix, item.fullText, item.fullLower);
        if (noGitRes) {
          const s = noGitRes.score + 160;
          if (s > bestTokScore) {
            bestTokScore = s;
            tokProjectIndices = null;
            tokBaseIndices = null;
            tokFullIndices = noGitRes.indices;
          }
        }
      } else if (tokBaseIndices === null && tokProjectIndices === null && tokCompact.length >= 2) {
        const compactFull = matchToken(tokCompact, item.fullText, item.fullLower);
        if (compactFull) {
          bestTokScore = compactFull.score;
          tokFullIndices = compactFull.indices;
        }
      }
    }

    if (bestTokScore === -Infinity) return null;

    totalScore += bestTokScore;
    if (tokProjectIndices) {
      for (const idx of tokProjectIndices) projectHits.add(idx);
    } else if (tokBaseIndices) {
      for (const idx of tokBaseIndices) baseHits.add(idx);
    } else if (tokFullIndices) {
      const projEnd = item.projectOffset >= 0 ? item.projectOffset + item.projectName.length : -1;
      const dirEnd = item.dirOffset >= 0 ? item.dirOffset + item.dir.length : -1;
      for (const idx of tokFullIndices) {
        if (idx >= item.baseOffset) {
          baseHits.add(idx - item.baseOffset);
        } else if (item.dirOffset >= 0 && idx >= item.dirOffset && idx < dirEnd) {
          dirHits.add(idx - item.dirOffset);
        } else if (item.projectOffset >= 0 && idx >= item.projectOffset && idx < projEnd) {
          projectHits.add(idx - item.projectOffset);
        }
      }
    }
  }

  // Tie-breakers: prefer open files and shallower paths
  if (item.isActive) totalScore += 18;
  else if (item.isOpen) totalScore += 32;
  totalScore -= item.fullText.length * 0.12;

  return { score: totalScore, projectHits, baseHits, dirHits };
}

function renderHighlighted(text: string, hits?: Set<number>): React.ReactNode {
  if (!hits || hits.size === 0) return text;
  const parts: React.ReactNode[] = [];
  let buf = "";
  let inHit = false;
  for (let i = 0; i < text.length; i++) {
    const isHit = hits.has(i);
    if (isHit !== inHit) {
      if (buf) {
        parts.push(
          inHit ? (
            <mark key={`h-${i}`} className="quick-open-hl">
              {buf}
            </mark>
          ) : (
            <React.Fragment key={`t-${i}`}>{buf}</React.Fragment>
          )
        );
      }
      buf = text[i];
      inHit = isHit;
    } else {
      buf += text[i];
    }
  }
  if (buf) {
    parts.push(
      inHit ? (
        <mark key="h-end" className="quick-open-hl">
          {buf}
        </mark>
      ) : (
        <React.Fragment key="t-end">{buf}</React.Fragment>
      )
    );
  }
  return parts;
}

export const QuickOpenModal: React.FC<QuickOpenModalProps> = ({
  open,
  entries,
  projectCount,
  openTabPaths,
  recentPaths = [],
  activeTabPath,
  gitFileMap,
  onClose,
  onOpenFile,
}) => {
  const [input, setInput] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<(HTMLDivElement | null)[]>([]);

  useEffect(() => {
    if (!open) return;
    setInput("");
    setSelectedIdx(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 10);
    return () => window.clearTimeout(timer);
  }, [open]);

  const { indexedEntries, projectColorMap, distinctProjectCount } = useMemo(() => {
    const openSet = new Set(openTabPaths);
    const recentRankMap = new Map<string, number>();
    for (let i = 0; i < recentPaths.length; i++) {
      if (!recentRankMap.has(recentPaths[i])) {
        recentRankMap.set(recentPaths[i], i);
      }
    }
    const projSet = new Set<string>();
    for (let i = 0; i < entries.length; i++) {
      const pn = entries[i].projectName;
      if (pn) projSet.add(pn);
    }
    const distinctCount = Math.max(projectCount || 0, projSet.size);
    const showProject = distinctCount > 1;
    const colorMap = new Map<string, number>();
    let colorSeq = 0;
    for (const pn of projSet) {
      colorMap.set(pn, colorSeq % 6);
      colorSeq++;
    }

    const indexed = entries.map<IndexedEntry>((entry) => {
      const normalized = entry.relPath.replace(/\\/g, "/");
      const parts = splitPathSegments(normalized);
      const base = parts.pop() || normalized;
      const relDir = parts.join("/");
      const projectName = showProject ? entry.projectName || "" : "";
      const fullText = projectName ? `${projectName}/${normalized}` : normalized;
      const projectOffset = projectName ? 0 : -1;
      const dirOffset = relDir ? (projectName ? projectName.length + 1 : 0) : -1;
      const baseOffset = projectName
        ? relDir
          ? projectName.length + 1 + relDir.length + 1
          : projectName.length + 1
        : relDir
          ? relDir.length + 1
          : 0;
      const baseLower = base.toLowerCase();
      const dotIdx = baseLower.lastIndexOf(".");
      const baseStemLower = dotIdx > 0 ? baseLower.slice(0, dotIdx) : baseLower;
      const fullLower = fullText.toLowerCase();
      return {
        entry,
        projectName,
        projectLower: projectName.toLowerCase(),
        base,
        baseLower,
        baseStemLower,
        baseCompact: stripSeparators(baseStemLower),
        dir: relDir,
        fullText,
        fullLower,
        fullCompact: stripSeparators(fullLower),
        absLower: entry.absPath.replace(/\\/g, "/").toLowerCase(),
        projectOffset,
        dirOffset,
        baseOffset,
        isOpen: openSet.has(entry.absPath),
        isActive: entry.absPath === activeTabPath,
        recentRank: recentRankMap.get(entry.absPath) ?? -1,
      };
    });

    return {
      indexedEntries: indexed,
      projectColorMap: colorMap,
      distinctProjectCount: distinctCount,
    };
  }, [entries, projectCount, openTabPaths, recentPaths, activeTabPath]);

  const { fileQuery, targetLine } = useMemo(() => parseQuickOpenInput(input), [input]);

  const filtered = useMemo<
    {
      item: IndexedEntry;
      projectHits?: Set<number>;
      baseHits?: Set<number>;
      dirHits?: Set<number>;
    }[]
  >(() => {
    if (!open) return [];
    if (!fileQuery) {
      // Show Recent Files (MRU, non-active first so Cmd+P -> Enter flips to last file instantly),
      // followed by other open tabs, active file, then remaining workspace files.
      type MatchRow = {
        item: IndexedEntry;
        projectHits?: Set<number>;
        baseHits?: Set<number>;
        dirHits?: Set<number>;
      };
      const recentNonActive: MatchRow[] = [];
      const openOther: MatchRow[] = [];
      let activeRow: MatchRow | null = null;
      const rest: MatchRow[] = [];

      for (let i = 0; i < indexedEntries.length; i++) {
        const it = indexedEntries[i];
        if (it.isActive) {
          activeRow = { item: it };
        } else if (it.recentRank >= 0) {
          recentNonActive.push({ item: it });
        } else if (it.isOpen) {
          openOther.push({ item: it });
        } else if (rest.length < 50) {
          rest.push({ item: it });
        }
      }
      recentNonActive.sort((a, b) => a.item.recentRank - b.item.recentRank);
      const combined = [
        ...recentNonActive,
        ...openOther,
        ...(activeRow ? [activeRow] : []),
        ...rest,
      ];
      return combined.slice(0, 50);
    }

    const tokens = fileQuery.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return indexedEntries.slice(0, 50).map((item) => ({ item }));

    const matches: {
      item: IndexedEntry;
      score: number;
      projectHits: Set<number>;
      baseHits: Set<number>;
      dirHits: Set<number>;
    }[] = [];

    for (let i = 0; i < indexedEntries.length; i++) {
      const item = indexedEntries[i];
      const res = scoreEntry(tokens, item);
      if (res) {
        const recencyBonus =
          item.recentRank >= 0 ? Math.max(2, 12 - item.recentRank) : 0;
        matches.push({
          item,
          score: res.score + recencyBonus,
          projectHits: res.projectHits,
          baseHits: res.baseHits,
          dirHits: res.dirHits,
        });
      }
    }

    matches.sort((a, b) => b.score - a.score);
    return matches.slice(0, 50);
  }, [open, indexedEntries, fileQuery]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [fileQuery]);

  useEffect(() => {
    const el = itemRefs.current[selectedIdx];
    if (el) {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [selectedIdx]);

  if (!open) return null;

  const choose = (entry: QuickOpenEntry) => {
    onOpenFile(entry.absPath, targetLine);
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
    } else if (e.key === "PageDown") {
      e.preventDefault();
      setSelectedIdx((i) => Math.min(i + 8, Math.max(0, filtered.length - 1)));
    } else if (e.key === "PageUp") {
      e.preventDefault();
      setSelectedIdx((i) => Math.max(i - 8, 0));
    } else if (e.key === "Enter" && filtered[selectedIdx]) {
      e.preventDefault();
      choose(filtered[selectedIdx].item.entry);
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
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder={
            distinctProjectCount > 1
              ? "Goto Anything (all projects)... vd: schema.rb, proj file, file:line"
              : "Goto Anything... (vd: schema.rb, AuditLogTracker, admin audit, file:line)"
          }
        />
        <div className="quick-open-list">
          {filtered.map((match, idx) => {
            const { item } = match;
            const gitSt = gitFileMap[item.entry.absPath];
            const colorIdx = item.projectName ? projectColorMap.get(item.projectName) ?? 0 : 0;
            return (
              <div
                key={item.entry.absPath}
                ref={(el) => {
                  itemRefs.current[idx] = el;
                }}
                className={`quick-open-item ${idx === selectedIdx ? "selected" : ""}`}
                onMouseEnter={() => setSelectedIdx(idx)}
                onClick={() => choose(item.entry)}
              >
                {item.projectName && (
                  <span
                    className={`quick-open-project proj-c${colorIdx}`}
                    title={item.projectName}
                  >
                    {renderHighlighted(item.projectName, match.projectHits)}
                  </span>
                )}
                <FileIcon name={item.base} size={14} />
                <span className={`quick-open-base ${gitSt ? `git-${gitSt}` : ""}`}>
                  {renderHighlighted(item.base, match.baseHits)}
                </span>
                {item.dir && (
                  <span className="quick-open-dir" title={item.fullText}>
                    {renderHighlighted(item.dir, match.dirHits)}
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
          {filtered.length === 0 && (
            <div className="quick-open-empty">No matching files</div>
          )}
        </div>
        <div className="quick-open-footer">
          <span>
            {entries.length.toLocaleString()} files
            {distinctProjectCount > 1 ? ` • ${distinctProjectCount} projects` : " indexed"}
            {targetLine ? ` • Jump to line ${targetLine}` : ""}
          </span>
          <span>↑↓ navigate • Enter open • :line</span>
        </div>
      </div>
    </div>
  );
};
