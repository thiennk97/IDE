import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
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
  activeProjectName?: string;
  openTabPaths: string[];
  recentPaths?: string[];
  activeTabPath: string | null;
  gitFileMap: Record<string, GitDecorStatus>;
  onClose: () => void;
  onOpenFile: (absPath: string, line?: number) => void;
}

interface StaticIndexedEntry {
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
  absLower: string;
  projectOffset: number;
  dirOffset: number;
  baseOffset: number;
}

interface ParsedToken {
  cleanTok: string;
  tokLower: string;
  tokNoGitPrefix: string;
  tokCompact: string;
  hasSlash: boolean;
  hasUpper: boolean;
}

interface MatchRow {
  item: StaticIndexedEntry;
  isOpen: boolean;
  recentRank: number;
  projectHits?: Set<number>;
  baseHits?: Set<number>;
  dirHits?: Set<number>;
}

const MAX_RESULTS = 50;

// WeakMap caches keyed by QuickOpenEntry object identity:
// - Reopening Cmd+P is 0ms (reuses cached StaticIndexedEntry)
// - New files or git checkout create new QuickOpenEntry objects -> indexed automatically
// - Deleted files are garbage-collected automatically
const singleProjectIndexCache = new WeakMap<QuickOpenEntry, StaticIndexedEntry>();
const multiProjectIndexCache = new WeakMap<QuickOpenEntry, StaticIndexedEntry>();

function getOrBuildStaticIndex(
  entry: QuickOpenEntry,
  showProject: boolean
): StaticIndexedEntry {
  const cache = showProject ? multiProjectIndexCache : singleProjectIndexCache;
  const cached = cache.get(entry);
  if (cached) return cached;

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

  const built: StaticIndexedEntry = {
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
    absLower: entry.absPath.replace(/\\/g, "/").toLowerCase(),
    projectOffset,
    dirOffset,
    baseOffset,
  };
  cache.set(entry, built);
  return built;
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

  s = s.replace(/^[`"'(\[]+/, "").replace(/[`"'),;\]]+$/, "").trim();
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, "");
    try {
      s = decodeURIComponent(s);
    } catch {
      // ignore malformed URI encoding
    }
  }

  let targetLine: number | undefined;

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
    const parenMatch = s.match(/^(.*?)\((\d+)(?:,\s*\d+)?\)$/);
    if (parenMatch && parenMatch[1].trim()) {
      s = parenMatch[1].trim();
      const parsed = parseInt(parenMatch[2], 10);
      if (Number.isFinite(parsed) && parsed > 0) targetLine = parsed;
    }
  }

  s = s.replace(/\\/g, "/").replace(/^\.\//, "");
  return { fileQuery: s, targetLine };
}

function isWordBoundary(str: string, idx: number): boolean {
  if (idx === 0) return true;
  const prev = str.charCodeAt(idx - 1);
  // '/' (47), '\' (92), '_' (95), '-' (45), '.' (46), ' ' (32)
  if (
    prev === 47 ||
    prev === 92 ||
    prev === 95 ||
    prev === 45 ||
    prev === 46 ||
    prev === 32
  ) {
    return true;
  }
  const cur = str.charCodeAt(idx);
  // camelCase transition: a-z (97..122) -> A-Z (65..90)
  if (prev >= 97 && prev <= 122 && cur >= 65 && cur <= 90) {
    return true;
  }
  return false;
}

function stripSeparators(s: string): string {
  return s.replace(/[_\-.\\/ ]+/g, "");
}

function precomputeTokens(fileQuery: string): ParsedToken[] {
  const rawParts = fileQuery.split(/\s+/);
  const out: ParsedToken[] = [];
  for (let i = 0; i < rawParts.length; i++) {
    const part = rawParts[i];
    if (!part) continue;
    const cleanTok = part.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!cleanTok) continue;
    const tokLower = cleanTok.toLowerCase();
    out.push({
      cleanTok,
      tokLower,
      tokNoGitPrefix: tokLower.replace(/^[ab]\//, ""),
      tokCompact: stripSeparators(tokLower),
      hasSlash: cleanTok.includes("/"),
      hasUpper: cleanTok !== tokLower,
    });
  }
  return out;
}

/**
 * Zero-allocation linear subsequence check for instant rejection of non-matching files.
 */
function isSubsequence(qLower: string, targetLower: string): boolean {
  const qLen = qLower.length;
  const tLen = targetLower.length;
  if (qLen > tLen) return false;
  let qi = 0;
  for (let ti = 0; ti < tLen && qi < qLen; ti++) {
    if (targetLower.charCodeAt(ti) === qLower.charCodeAt(qi)) {
      qi++;
    }
  }
  return qi === qLen;
}

/**
 * Zero-allocation boundary-aware score only (used during the full-workspace scan).
 */
function scoreTokenFast(
  rawToken: string,
  qLower: string,
  hasUpper: boolean,
  target: string,
  targetLower: string
): number {
  const qLen = qLower.length;
  const tLen = targetLower.length;
  if (qLen === 0) return 1;
  if (qLen > tLen) return -Infinity;

  // Fast-path exact contiguous substring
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
    let score = 140 + qLen * 18;
    if (bestSubIdx === 0) score += 90;
    else if (isWordBoundary(target, bestSubIdx)) score += 65;
    if (qLen === tLen) score += 200;
    score -= bestSubIdx * 0.4 + tLen * 0.15;
    return score;
  }

  // Instant reject before boundary lookahead
  if (!isSubsequence(qLower, targetLower)) return -Infinity;

  let ti = 0;
  let prevPicked = -1;
  let score = 0;
  let streak = 0;

  for (let qi = 0; qi < qLen; qi++) {
    const qc = qLower.charCodeAt(qi);
    const isUpperHint =
      hasUpper && rawToken.charCodeAt(qi) >= 65 && rawToken.charCodeAt(qi) <= 90;

    let picked = -1;
    let firstMatch = -1;
    for (let j = ti; j < tLen; j++) {
      if (targetLower.charCodeAt(j) === qc) {
        if (firstMatch === -1) firstMatch = j;
        if (streak > 0 && j === ti && !isUpperHint) {
          picked = j;
          break;
        }
        if (isWordBoundary(target, j)) {
          let remQi = qi + 1;
          for (let k = j + 1; k < tLen && remQi < qLen; k++) {
            if (targetLower.charCodeAt(k) === qLower.charCodeAt(remQi)) remQi++;
          }
          if (remQi === qLen) {
            picked = j;
            break;
          }
        }
      }
    }

    if (picked === -1) picked = firstMatch;
    if (picked === -1) return -Infinity;

    const consecutive = prevPicked >= 0 && picked === prevPicked + 1;
    if (consecutive) {
      streak++;
      score += 14 + Math.min(streak, 6) * 5;
    } else {
      streak = 1;
      score += 8;
      if (prevPicked >= 0) {
        const gap = picked - prevPicked - 1;
        score -= Math.min(gap * 0.6, 12);
      }
    }

    if (isWordBoundary(target, picked)) {
      score += isUpperHint ? 34 : 24;
    }
    if (picked === 0) {
      score += 22;
    }

    prevPicked = picked;
    ti = picked + 1;
  }

  return score - tLen * 0.15;
}

/**
 * Zero-allocation entry scorer for the full scan. Returns -Infinity if no match.
 */
function scoreEntryFast(
  tokens: ParsedToken[],
  item: StaticIndexedEntry,
  isActive: boolean,
  isOpen: boolean,
  recentRank: number
): number {
  let totalScore = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const { cleanTok, tokLower, tokNoGitPrefix, tokCompact, hasSlash, hasUpper } = tok;
    let bestTokScore = -Infinity;

    if (hasSlash) {
      if (
        item.fullLower === tokLower ||
        (tokNoGitPrefix && tokNoGitPrefix !== tokLower && item.fullLower === tokNoGitPrefix)
      ) {
        bestTokScore = 2400;
      } else if (
        item.absLower === tokLower ||
        item.absLower.endsWith(`/${tokLower}`) ||
        (tokNoGitPrefix &&
          tokNoGitPrefix !== tokLower &&
          (item.absLower === tokNoGitPrefix || item.absLower.endsWith(`/${tokNoGitPrefix}`)))
      ) {
        bestTokScore = 2200;
      } else if (
        tokLower.endsWith(`/${item.fullLower}`) ||
        (tokNoGitPrefix && tokNoGitPrefix !== tokLower && tokNoGitPrefix.endsWith(`/${item.fullLower}`))
      ) {
        bestTokScore = 2300;
      }
    }

    if (!hasSlash && bestTokScore === -Infinity) {
      const baseScore = scoreTokenFast(cleanTok, tokLower, hasUpper, item.base, item.baseLower);
      if (baseScore > -Infinity) {
        let s = baseScore * 2.1 + 120;
        if (item.baseLower === tokLower) s += 900;
        else if (item.baseStemLower === tokLower) s += 780;
        else if (tokCompact.length >= 2 && item.baseCompact === tokCompact) s += 740;
        else if (item.baseLower.startsWith(tokLower)) s += 260;
        else if (tokCompact.length >= 2 && item.baseCompact.startsWith(tokCompact)) s += 220;
        bestTokScore = s;
      } else if (tokCompact.length >= 2) {
        const compactScore = scoreTokenFast(tokCompact, tokCompact, false, item.base, item.baseLower);
        if (compactScore > -Infinity) {
          let s = compactScore * 1.9 + 95;
          if (item.baseCompact === tokCompact) s += 720;
          else if (item.baseCompact.startsWith(tokCompact)) s += 200;
          bestTokScore = s;
        }
      }

      if (item.projectName) {
        const projScore = scoreTokenFast(
          cleanTok,
          tokLower,
          hasUpper,
          item.projectName,
          item.projectLower
        );
        if (projScore > -Infinity) {
          let s = projScore * 1.45 + 75;
          if (item.projectLower === tokLower) s += 420;
          else if (item.projectLower.startsWith(tokLower)) s += 160;
          if (s > bestTokScore) bestTokScore = s;
        }
      }
    }

    if (bestTokScore < 2000) {
      const fullScore = scoreTokenFast(cleanTok, tokLower, hasUpper, item.fullText, item.fullLower);
      if (fullScore > -Infinity) {
        const s = fullScore + (hasSlash ? 180 : 20);
        if (s > bestTokScore) bestTokScore = s;
      } else if (tokNoGitPrefix && tokNoGitPrefix !== tokLower) {
        const noGitScore = scoreTokenFast(
          tokNoGitPrefix,
          tokNoGitPrefix,
          false,
          item.fullText,
          item.fullLower
        );
        if (noGitScore > -Infinity) {
          const s = noGitScore + 160;
          if (s > bestTokScore) bestTokScore = s;
        }
      } else if (bestTokScore === -Infinity && tokCompact.length >= 2) {
        const compactFull = scoreTokenFast(
          tokCompact,
          tokCompact,
          false,
          item.fullText,
          item.fullLower
        );
        if (compactFull > -Infinity) {
          bestTokScore = compactFull;
        }
      }
    }

    if (bestTokScore === -Infinity) return -Infinity;
    totalScore += bestTokScore;
  }

  if (isActive) totalScore += 18;
  else if (isOpen) totalScore += 32;
  if (recentRank >= 0) totalScore += Math.max(2, 12 - recentRank);
  totalScore -= item.fullText.length * 0.12;

  return totalScore;
}

/**
 * Full match returning indices — ONLY called for the final <= 50 displayed rows!
 */
function matchTokenWithIndices(
  rawToken: string,
  qLower: string,
  hasUpper: boolean,
  target: string,
  targetLower: string
): { score: number; indices: number[] } | null {
  const qLen = qLower.length;
  const tLen = targetLower.length;
  if (qLen === 0) return { score: 1, indices: [] };
  if (qLen > tLen) return null;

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

  if (!isSubsequence(qLower, targetLower)) return null;

  const indices: number[] = [];
  let ti = 0;
  let score = 0;
  let streak = 0;

  for (let qi = 0; qi < qLen; qi++) {
    const qc = qLower.charCodeAt(qi);
    const isUpperHint =
      hasUpper && rawToken.charCodeAt(qi) >= 65 && rawToken.charCodeAt(qi) <= 90;

    let picked = -1;
    let firstMatch = -1;
    for (let j = ti; j < tLen; j++) {
      if (targetLower.charCodeAt(j) === qc) {
        if (firstMatch === -1) firstMatch = j;
        if (streak > 0 && j === ti && !isUpperHint) {
          picked = j;
          break;
        }
        if (isWordBoundary(target, j)) {
          let remQi = qi + 1;
          for (let k = j + 1; k < tLen && remQi < qLen; k++) {
            if (targetLower.charCodeAt(k) === qLower.charCodeAt(remQi)) remQi++;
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

  return { score: score - tLen * 0.15, indices };
}

function computeEntryHighlights(
  tokens: ParsedToken[],
  item: StaticIndexedEntry
): { projectHits: Set<number>; baseHits: Set<number>; dirHits: Set<number> } {
  const projectHits = new Set<number>();
  const baseHits = new Set<number>();
  const dirHits = new Set<number>();

  for (let i = 0; i < tokens.length; i++) {
    const { cleanTok, tokLower, tokNoGitPrefix, tokCompact, hasSlash, hasUpper } = tokens[i];
    let bestTokScore = -Infinity;
    let tokProjectIndices: number[] | null = null;
    let tokBaseIndices: number[] | null = null;
    let tokFullIndices: number[] | null = null;

    if (hasSlash) {
      const candidates = tokNoGitPrefix !== tokLower ? [tokLower, tokNoGitPrefix] : [tokLower];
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
          tokFullIndices =
            idx >= 0
              ? Array.from({ length: cand.length }, (_, k) => idx + k)
              : Array.from({ length: item.fullText.length }, (_, k) => k);
          break;
        }
        if (cand.endsWith(`/${item.fullLower}`)) {
          bestTokScore = 2300;
          tokFullIndices = Array.from({ length: item.fullText.length }, (_, k) => k);
          break;
        }
      }
    }

    if (!hasSlash && bestTokScore === -Infinity) {
      const baseRes = matchTokenWithIndices(cleanTok, tokLower, hasUpper, item.base, item.baseLower);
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
        const compactRes = matchTokenWithIndices(
          tokCompact,
          tokCompact,
          false,
          item.base,
          item.baseLower
        );
        if (compactRes) {
          let s = compactRes.score * 1.9 + 95;
          if (item.baseCompact === tokCompact) s += 720;
          else if (item.baseCompact.startsWith(tokCompact)) s += 200;
          bestTokScore = s;
          tokBaseIndices = compactRes.indices;
        }
      }

      if (item.projectName) {
        const projRes = matchTokenWithIndices(
          cleanTok,
          tokLower,
          hasUpper,
          item.projectName,
          item.projectLower
        );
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

    if (bestTokScore < 2000) {
      const fullRes = matchTokenWithIndices(
        cleanTok,
        tokLower,
        hasUpper,
        item.fullText,
        item.fullLower
      );
      if (fullRes) {
        const s = fullRes.score + (hasSlash ? 180 : 20);
        if (s > bestTokScore) {
          bestTokScore = s;
          tokProjectIndices = null;
          tokBaseIndices = null;
          tokFullIndices = fullRes.indices;
        }
      } else if (tokNoGitPrefix && tokNoGitPrefix !== tokLower) {
        const noGitRes = matchTokenWithIndices(
          tokNoGitPrefix,
          tokNoGitPrefix,
          false,
          item.fullText,
          item.fullLower
        );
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
        const compactFull = matchTokenWithIndices(
          tokCompact,
          tokCompact,
          false,
          item.fullText,
          item.fullLower
        );
        if (compactFull) {
          tokFullIndices = compactFull.indices;
        }
      }
    }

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

  return { projectHits, baseHits, dirHits };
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

export const QuickOpenModal: React.FC<QuickOpenModalProps> = React.memo(({
  open,
  entries,
  projectCount,
  activeProjectName,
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

  // Static index cached via WeakMap per QuickOpenEntry — decoupled from open tabs & recents
  const { indexedEntries, projectColorMap, distinctProjectCount } = useMemo(() => {
    const distinctCount = projectCount || 1;
    const showProject = distinctCount > 1;
    const colorMap = new Map<string, number>();
    let colorSeq = 0;

    const indexed = new Array<StaticIndexedEntry>(entries.length);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (showProject && e.projectName && !colorMap.has(e.projectName)) {
        colorMap.set(e.projectName, colorSeq % 6);
        colorSeq++;
      }
      indexed[i] = getOrBuildStaticIndex(e, showProject);
    }

    return {
      indexedEntries: indexed,
      projectColorMap: colorMap,
      distinctProjectCount: Math.max(distinctCount, colorMap.size),
    };
  }, [entries, projectCount]);

  // Lightweight O(1) lookup structures for dynamic tab/recency state
  const openSet = useMemo(() => new Set(openTabPaths), [openTabPaths]);
  const recentRankMap = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < recentPaths.length; i++) {
      if (!map.has(recentPaths[i])) map.set(recentPaths[i], i);
    }
    return map;
  }, [recentPaths]);

  const { fileQuery, targetLine } = useMemo(() => parseQuickOpenInput(input), [input]);
  const deferredFileQuery = useDeferredValue(fileQuery);

  const filtered = useMemo<MatchRow[]>(() => {
    if (!open) return [];
    if (!deferredFileQuery) {
      const recentNonActive: MatchRow[] = [];
      const openOther: MatchRow[] = [];
      let activeRow: MatchRow | null = null;
      const rest: MatchRow[] = [];

      for (let i = 0; i < indexedEntries.length; i++) {
        const it = indexedEntries[i];
        const abs = it.entry.absPath;
        const isActive = abs === activeTabPath;
        const isOpen = openSet.has(abs);
        const recentRank = recentRankMap.get(abs) ?? -1;

        if (isActive) {
          activeRow = { item: it, isOpen, recentRank };
        } else if (recentRank >= 0) {
          recentNonActive.push({ item: it, isOpen, recentRank });
        } else if (isOpen) {
          openOther.push({ item: it, isOpen, recentRank });
        } else if (rest.length < MAX_RESULTS) {
          rest.push({ item: it, isOpen: false, recentRank: -1 });
        }
      }
      recentNonActive.sort((a, b) => a.recentRank - b.recentRank);
      const combined = [
        ...recentNonActive,
        ...openOther,
        ...(activeRow ? [activeRow] : []),
        ...rest,
      ];
      return combined.slice(0, MAX_RESULTS);
    }

    const tokens = precomputeTokens(deferredFileQuery);
    if (tokens.length === 0) {
      return indexedEntries.slice(0, MAX_RESULTS).map((item) => ({
        item,
        isOpen: openSet.has(item.entry.absPath),
        recentRank: recentRankMap.get(item.entry.absPath) ?? -1,
      }));
    }

    // Keep only the top MAX_RESULTS candidates in descending score order (zero full-array sort)
    const top: { item: StaticIndexedEntry; score: number; isOpen: boolean; recentRank: number }[] = [];

    for (let i = 0; i < indexedEntries.length; i++) {
      const item = indexedEntries[i];
      const abs = item.entry.absPath;
      const isActive = abs === activeTabPath;
      const isOpen = openSet.has(abs);
      const recentRank = recentRankMap.get(abs) ?? -1;

      const score = scoreEntryFast(tokens, item, isActive, isOpen, recentRank);
      if (score === -Infinity) continue;

      const len = top.length;
      if (len === MAX_RESULTS && score <= top[len - 1].score) continue;

      // Binary search insertion point in descending top array (length <= 50)
      let lo = 0;
      let hi = len;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (top[mid].score < score) hi = mid;
        else lo = mid + 1;
      }

      top.splice(lo, 0, { item, score, isOpen, recentRank });
      if (top.length > MAX_RESULTS) top.pop();
    }

    // Compute highlight Sets ONLY for the final <= 50 winners
    return top.map(({ item, isOpen, recentRank }) => {
      const { projectHits, baseHits, dirHits } = computeEntryHighlights(tokens, item);
      return { item, isOpen, recentRank, projectHits, baseHits, dirHits };
    });
  }, [open, indexedEntries, deferredFileQuery, openSet, recentRankMap, activeTabPath]);

  const effectiveSelectedIdx =
    filtered.length > 0 ? Math.min(selectedIdx, filtered.length - 1) : 0;

  useEffect(() => {
    setSelectedIdx(0);
  }, [deferredFileQuery]);

  useEffect(() => {
    const el = itemRefs.current[effectiveSelectedIdx];
    if (el) {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [effectiveSelectedIdx]);

  if (!open) return null;

  const choose = (entry: QuickOpenEntry) => {
    onOpenFile(entry.absPath, targetLine);
    onClose();
  };

  const resolveTopSyncMatch = (): QuickOpenEntry | null => {
    if (!fileQuery) {
      let bestRecent: StaticIndexedEntry | null = null;
      let bestRecentRank = Infinity;
      let firstOpen: StaticIndexedEntry | null = null;
      let activeItem: StaticIndexedEntry | null = null;
      for (let i = 0; i < indexedEntries.length; i++) {
        const it = indexedEntries[i];
        const abs = it.entry.absPath;
        if (abs === activeTabPath) {
          activeItem = it;
          continue;
        }
        const rank = recentRankMap.get(abs) ?? -1;
        if (rank >= 0 && rank < bestRecentRank) {
          bestRecentRank = rank;
          bestRecent = it;
        } else if (!firstOpen && openSet.has(abs)) {
          firstOpen = it;
        }
      }
      return (bestRecent ?? firstOpen ?? activeItem ?? indexedEntries[0])?.entry ?? null;
    }

    const tokens = precomputeTokens(fileQuery);
    if (tokens.length === 0) {
      return indexedEntries[0]?.entry ?? null;
    }

    let bestItem: StaticIndexedEntry | null = null;
    let bestScore = -Infinity;
    for (let i = 0; i < indexedEntries.length; i++) {
      const item = indexedEntries[i];
      const abs = item.entry.absPath;
      const score = scoreEntryFast(
        tokens,
        item,
        abs === activeTabPath,
        openSet.has(abs),
        recentRankMap.get(abs) ?? -1
      );
      if (score > bestScore) {
        bestScore = score;
        bestItem = item;
      }
    }
    return bestItem ? bestItem.entry : null;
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
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (deferredFileQuery !== fileQuery) {
        const syncEntry = resolveTopSyncMatch();
        if (syncEntry) choose(syncEntry);
        return;
      }
      const target = filtered[effectiveSelectedIdx];
      if (target) {
        choose(target.item.entry);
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
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder={
            activeProjectName
              ? `Goto Anything (${activeProjectName})... vd: schema.rb, AuditLogTracker, file:line`
              : distinctProjectCount > 1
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
                className={`quick-open-item ${idx === effectiveSelectedIdx ? "selected" : ""}`}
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
                {match.isOpen ? (
                  <span className="quick-open-tag">Open</span>
                ) : match.recentRank >= 0 ? (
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
            {activeProjectName
              ? ` in ${activeProjectName}`
              : distinctProjectCount > 1
                ? ` • ${distinctProjectCount} projects`
                : " indexed"}
            {targetLine ? ` • Jump to line ${targetLine}` : ""}
          </span>
          <span>↑↓ navigate • Enter open • :line</span>
        </div>
      </div>
    </div>
  );
});
