import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
import { FileIcon } from "./FileIcon";
import {
  isLikelyFileRef,
  isSafeExternalUrl,
  pathBasename,
  resolveFileRefPath,
  splitTrailingUrlPunctuation,
} from "../lib/pathUtils";
import { openExternalUrl } from "../lib/tauri";

interface ChatMarkdownProps {
  text: string;
  workspaceDir: string;
  openProjects?: string[];
  onOpenFile: (absPath: string, line?: number, endLine?: number) => void;
}

interface ParsedFileHref {
  absPath: string;
  line?: number;
  endLine?: number;
  lineLabel?: string;
}

// Hoisted RegExps (reset lastIndex before each scan; never recompiled per line!)
const CODE_TOKEN_REGEX =
  /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|:[a-zA-Z_]\w*|\b(?:def|end|class|module|return|if|elsif|else|unless|do|while|for|in|const|let|var|function|async|await|import|export|from|type|interface|pub|fn|struct|impl|match|use|true|false|nil|null|undefined|self|this)\b|\b\d+(?:_\d+)*(?:\.\d+)?\b|#.*$|\/\/.*$)/g;

const INLINE_MD_SOURCE =
  "(\\[[^\\]]+\\]\\((?:[^()\\s]|\\([^()\\s]*\\))+\\)|`[^`]+`|\\*\\*[^*]+\\*\\*|~~[^~]+~~|\\*[^*\\n]+\\*|@\\[[^\\]]+\\]|https?:\\/\\/[^\\s<>\"`]+)";

// Hoisted per-recursion-depth RegExp instances so renderInline never allocates a new RegExp per line.
const INLINE_MD_REGEX_BY_DEPTH = [
  new RegExp(INLINE_MD_SOURCE, "g"),
  new RegExp(INLINE_MD_SOURCE, "g"),
  new RegExp(INLINE_MD_SOURCE, "g"),
];

const HASH_COMMENT_LANGS = new Set([
  "ruby",
  "rb",
  "bash",
  "sh",
  "zsh",
  "python",
  "py",
  "yaml",
  "yml",
]);
const SLASH_COMMENT_LANGS = new Set(["js", "ts", "tsx", "jsx", "rust", "rs", "css", "scss"]);

function parseFileHref(href: string): ParsedFileHref | null {
  if (!href.startsWith("file://")) return null;
  let rest = href.slice("file://".length);
  let line: number | undefined;
  let endLine: number | undefined;
  let lineLabel: string | undefined;

  const hashIdx = rest.indexOf("#");
  if (hashIdx >= 0) {
    const hash = rest.slice(hashIdx + 1);
    rest = rest.slice(0, hashIdx);
    const m = hash.match(/^L(\d+)(?:-L?(\d+))?$/i);
    if (m) {
      line = parseInt(m[1], 10);
      endLine = m[2] ? parseInt(m[2], 10) : undefined;
      lineLabel = endLine && endLine > line ? `L${line}-L${endLine}` : `L${line}`;
    }
  }

  try {
    rest = decodeURIComponent(rest);
  } catch {
    // keep raw path if malformed
  }

  // Handle file:///C:/... on Windows
  if (/^\/[a-zA-Z]:\//.test(rest)) {
    rest = rest.slice(1);
  }

  return { absPath: rest, line, endLine, lineLabel };
}

function highlightCodeLine(line: string, langLower: string): React.ReactNode {
  const trimmedStart = line.trimStart();
  const isCommentLine =
    (HASH_COMMENT_LANGS.has(langLower) && trimmedStart.startsWith("#")) ||
    (SLASH_COMMENT_LANGS.has(langLower) && trimmedStart.startsWith("//"));

  if (isCommentLine) {
    return <span className="tok-comment">{line}</span>;
  }

  CODE_TOKEN_REGEX.lastIndex = 0;
  const parts: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let k = 0;

  while ((match = CODE_TOKEN_REGEX.exec(line)) !== null) {
    if (match.index > lastIdx) {
      parts.push(line.slice(lastIdx, match.index));
    }
    const tok = match[0];
    let cls = "";
    if (tok.startsWith("#") || tok.startsWith("//")) cls = "tok-comment";
    else if (tok.startsWith('"') || tok.startsWith("'")) cls = "tok-string";
    else if (tok.startsWith(":")) cls = "tok-symbol";
    else if (tok.charCodeAt(0) >= 48 && tok.charCodeAt(0) <= 57) cls = "tok-number";
    else if (
      tok === "true" ||
      tok === "false" ||
      tok === "nil" ||
      tok === "null" ||
      tok === "undefined"
    ) {
      cls = "tok-bool";
    } else {
      cls = "tok-keyword";
    }

    parts.push(
      <span key={k++} className={cls}>
        {tok}
      </span>
    );
    lastIdx = match.index + tok.length;
  }

  if (lastIdx < line.length) {
    parts.push(line.slice(lastIdx));
  }
  return parts.length > 0 ? parts : " ";
}

const CodeLine: React.FC<{ line: string; langLower: string }> = React.memo(({ line, langLower }) => (
  <div className="md-code-line">{highlightCodeLine(line, langLower)}</div>
));

const CodeBlock: React.FC<{ lang: string; code: string }> = React.memo(({ lang, code }) => {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const displayLang = lang.trim() || "text";
  const trimmedCode = useMemo(() => code.replace(/\n$/, ""), [code]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Split into memoized CodeLine rows so streaming appends only tokenize the newly updated tail line
  // and clicking "Copy" is O(1).
  const lowerLang = displayLang.toLowerCase();
  const lines = useMemo(() => trimmedCode.split("\n"), [trimmedCode]);
  const renderedLines = useMemo(
    () => lines.map((ln, idx) => <CodeLine key={idx} line={ln} langLower={lowerLang} />),
    [lines, lowerLang]
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(trimmedCode);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="md-code-card">
      <div className="md-code-header">
        <span className="md-code-lang">{displayLang}</span>
        <button type="button" className="md-copy-btn" onClick={handleCopy}>
          {copied ? <Check size={11} /> : <Copy size={11} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre className="md-code-pre">
        <code>{renderedLines}</code>
      </pre>
    </div>
  );
});

function renderInline(
  text: string,
  workspaceDir: string,
  onOpenFile: (absPath: string, line?: number, endLine?: number) => void,
  depth = 0,
  openProjects?: string[]
): React.ReactNode[] {
  const inlineRegex =
    INLINE_MD_REGEX_BY_DEPTH[depth] ?? new RegExp(INLINE_MD_SOURCE, "g");
  inlineRegex.lastIndex = 0;

  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = inlineRegex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(<React.Fragment key={key++}>{text.slice(lastIdx, match.index)}</React.Fragment>);
    }
    const tok = match[0];

    if (tok.startsWith("[")) {
      const m = tok.match(/^\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)$/);
      if (m) {
        const label = m[1];
        const href = m[2];
        const parsedFile = parseFileHref(href);
        if (parsedFile) {
          const base = pathBasename(parsedFile.absPath) || label;
          nodes.push(
            <button
              key={key++}
              type="button"
              className="md-file-pill"
              onClick={() => onOpenFile(parsedFile.absPath, parsedFile.line, parsedFile.endLine)}
            >
              <FileIcon name={base} size={12} />
              <span className="md-file-pill-name">{label}</span>
              {parsedFile.lineLabel && !label.includes(parsedFile.lineLabel) && (
                <span className="md-file-pill-line">{parsedFile.lineLabel}</span>
              )}
            </button>
          );
        } else if (isSafeExternalUrl(href)) {
          nodes.push(
            <a
              key={key++}
              href={href}
              className="md-ext-link"
              title={href}
              onClick={(e) => {
                e.preventDefault();
                void openExternalUrl(href).catch(() => {});
              }}
            >
              <span>{label}</span>
              <ExternalLink size={10} />
            </a>
          );
        } else {
          nodes.push(<span key={key++}>{label}</span>);
        }
      }
    } else if (/^https?:\/\//i.test(tok)) {
      const { url, trailing } = splitTrailingUrlPunctuation(tok);
      if (isSafeExternalUrl(url)) {
        nodes.push(
          <a
            key={key++}
            href={url}
            className="md-ext-link"
            title={url}
            onClick={(e) => {
              e.preventDefault();
              void openExternalUrl(url).catch(() => {});
            }}
          >
            <span>{url}</span>
            <ExternalLink size={10} />
          </a>
        );
      } else {
        nodes.push(<React.Fragment key={key++}>{url}</React.Fragment>);
      }
      if (trailing) {
        nodes.push(<React.Fragment key={key++}>{trailing}</React.Fragment>);
      }
    } else if (tok.startsWith("@[")) {
      const inner = tok.slice(2, -1);
      const colonMatch = inner.match(/^(.+?):L(\d+)(?:-L?(\d+))?$/i);
      const rawPath = colonMatch ? colonMatch[1] : inner;
      if (!isLikelyFileRef(rawPath, Boolean(colonMatch))) {
        nodes.push(<React.Fragment key={key++}>{tok}</React.Fragment>);
      } else {
        const line = colonMatch ? parseInt(colonMatch[2], 10) : undefined;
        const endLine = colonMatch && colonMatch[3] ? parseInt(colonMatch[3], 10) : undefined;
        const lineLabel =
          line !== undefined
            ? endLine !== undefined && endLine > line
              ? `L${line}-L${endLine}`
              : `L${line}`
            : undefined;
        const absPath = resolveFileRefPath(rawPath, workspaceDir, openProjects);
        const base = pathBasename(absPath) || rawPath;
        nodes.push(
          <button
            key={key++}
            type="button"
            className="md-file-pill"
            onClick={() => onOpenFile(absPath, line, endLine)}
          >
            <FileIcon name={base} size={12} />
            <span className="md-file-pill-name">{base}</span>
            {lineLabel && <span className="md-file-pill-line">{lineLabel}</span>}
          </button>
        );
      }
    } else if (tok.startsWith("`")) {
      const codeText = tok.slice(1, -1);
      nodes.push(
        <code key={key++} className="md-inline-code">
          {codeText}
        </code>
      );
    } else if (tok.startsWith("**")) {
      nodes.push(
        <strong key={key++} className="md-strong">
          {depth < 2
            ? renderInline(tok.slice(2, -2), workspaceDir, onOpenFile, depth + 1, openProjects)
            : tok.slice(2, -2)}
        </strong>
      );
    } else if (tok.startsWith("~~")) {
      nodes.push(
        <del key={key++} className="md-del">
          {tok.slice(2, -2)}
        </del>
      );
    } else if (tok.startsWith("*")) {
      nodes.push(
        <em key={key++} className="md-em">
          {tok.slice(1, -1)}
        </em>
      );
    }

    lastIdx = match.index + tok.length;
  }

  if (lastIdx < text.length) {
    nodes.push(<React.Fragment key={key++}>{text.slice(lastIdx)}</React.Fragment>);
  }
  return nodes;
}

function isGfmTableSeparator(line: string): boolean {
  if (!line.includes("|")) return false;
  const trimmed = line.trim();
  return /^\|?[\s:-]+\|[\s|:-]*$/.test(trimmed);
}

interface FenceInfo {
  char: "`" | "~";
  len: number;
  lang: string;
}

function parseOpeningFence(line: string): FenceInfo | null {
  const m = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  const ch = m[1][0] as "`" | "~";
  const info = m[2].trim();
  if (ch === "`" && info.includes("`")) return null;
  return { char: ch, len: m[1].length, lang: info };
}

function isClosingFence(line: string, fence: FenceInfo): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fence.len) return false;
  for (let idx = 0; idx < trimmed.length; idx++) {
    if (trimmed[idx] !== fence.char) return false;
  }
  return true;
}

const MarkdownBlock: React.FC<{
  raw: string;
  workspaceDir: string;
  openProjects?: string[];
  onOpenFile: (absPath: string, line?: number, endLine?: number) => void;
}> = React.memo(({ raw, workspaceDir, openProjects, onOpenFile }) => {
  const lines = raw.split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block (supports 3+ backticks/tildes and nested fences per CommonMark)
    const openFence = parseOpeningFence(line);
    if (openFence) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !isClosingFence(lines[i], openFence)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(<CodeBlock key={blockKey++} lang={openFence.lang} code={codeLines.join("\n")} />);
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      blocks.push(<hr key={blockKey++} className="md-hr" />);
      i++;
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = Math.min(headingMatch[1].length, 4);
      const headingBody = headingMatch[2];
      const content = headingBody
        ? renderInline(headingBody, workspaceDir, onOpenFile, 0, openProjects)
        : "\u00A0";
      blocks.push(
        <div key={blockKey++} className={`md-heading md-h${level}`}>
          {content}
        </div>
      );
      i++;
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && isGfmTableSeparator(lines[i + 1])) {
      const parseRow = (row: string) =>
        row
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());

      const headers = parseRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
        rows.push(parseRow(lines[i]));
        i++;
      }

      blocks.push(
        <div key={blockKey++} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((h, hi) => (
                  <th key={hi}>{renderInline(h, workspaceDir, onOpenFile, 0, openProjects)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci}>
                      {renderInline(r[ci] || "", workspaceDir, onOpenFile, 0, openProjects)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    if (line.trimStart().startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trimStart().startsWith(">")) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote key={blockKey++} className="md-blockquote">
          {quoteLines.map((ql, qi) => (
            <div key={qi}>{renderInline(ql, workspaceDir, onOpenFile, 0, openProjects)}</div>
          ))}
        </blockquote>
      );
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
        i++;
      }
      blocks.push(
        <ul key={blockKey++} className="md-list md-ul">
          {items.map((it, idx) => (
            <li key={idx}>{renderInline(it, workspaceDir, onOpenFile, 0, openProjects)}</li>
          ))}
        </ul>
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      blocks.push(
        <ol key={blockKey++} className="md-list md-ol">
          {items.map((it, idx) => (
            <li key={idx}>{renderInline(it, workspaceDir, onOpenFile, 0, openProjects)}</li>
          ))}
        </ol>
      );
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !parseOpeningFence(lines[i]) &&
      !lines[i].trimStart().startsWith(">") &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*([-*_])\1{2,}\s*$/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    if (paraLines.length === 0) {
      paraLines.push(lines[i]);
      i++;
    }
    blocks.push(
      <p key={blockKey++} className="md-p">
        {paraLines.map((pl, pi) => (
          <React.Fragment key={pi}>
            {pi > 0 && <br />}
            {renderInline(pl, workspaceDir, onOpenFile, 0, openProjects)}
          </React.Fragment>
        ))}
      </p>
    );
  }

  return <>{blocks}</>;
});

interface MarkdownChunkEntry {
  raw: string;
  startOffset: number;
}

/**
 * Splits normalized (\n-only) markdown into top-level fence-aware chunks while recording each
 * chunk's startOffset so incremental streaming only re-scans the trailing open region.
 */
function splitMarkdownChunksWithOffsets(normalized: string): MarkdownChunkEntry[] {
  const chunks: MarkdownChunkEntry[] = [];
  let curStart = -1;
  let curEnd = 0;
  let activeFence: FenceInfo | null = null;

  let pos = 0;
  const len = normalized.length;
  while (pos < len || (pos === 0 && len === 0)) {
    const nlIdx = normalized.indexOf("\n", pos);
    const lineEnd = nlIdx === -1 ? len : nlIdx;
    const line = normalized.slice(pos, lineEnd);

    if (!activeFence) {
      const opened = parseOpeningFence(line);
      if (opened) {
        if (curStart !== -1) {
          chunks.push({ raw: normalized.slice(curStart, curEnd), startOffset: curStart });
          curStart = -1;
        }
        activeFence = opened;
        curStart = pos;
        curEnd = lineEnd;
      } else if (line.trim() === "") {
        if (curStart !== -1) {
          chunks.push({ raw: normalized.slice(curStart, curEnd), startOffset: curStart });
          curStart = -1;
        }
      } else {
        if (curStart === -1) curStart = pos;
        curEnd = lineEnd;
      }
    } else {
      curEnd = lineEnd;
      if (isClosingFence(line, activeFence)) {
        chunks.push({ raw: normalized.slice(curStart, curEnd), startOffset: curStart });
        curStart = -1;
        activeFence = null;
      }
    }

    if (nlIdx === -1) break;
    pos = nlIdx + 1;
  }

  if (curStart !== -1) {
    chunks.push({ raw: normalized.slice(curStart, curEnd), startOffset: curStart });
  }
  return chunks;
}

/**
 * Splits markdown into top-level fence-aware chunks separated by blank lines so completed
 * paragraphs & code blocks remain memoized while only the trailing streaming chunk re-renders.
 */
export function splitMarkdownChunks(text: string): string[] {
  const normalized = text.replace(/\r\n/g, "\n");
  return splitMarkdownChunksWithOffsets(normalized).map((c) => c.raw);
}

export interface IncrementalMarkdownCache {
  rawText: string;
  normalizedLen: number;
  cutOffset: number;
  tailNormalized: string;
  stableChunks: string[];
}

export function splitMarkdownChunksIncremental(
  text: string,
  cache: IncrementalMarkdownCache | null
): { chunks: string[]; nextCache: IncrementalMarkdownCache } {
  const canAppend =
    cache !== null &&
    cache.stableChunks.length > 0 &&
    text.length >= cache.rawText.length &&
    text.startsWith(cache.rawText) &&
    !cache.rawText.endsWith("\r");

  if (canAppend && cache) {
    if (text.length === cache.rawText.length) {
      const tailEntries = splitMarkdownChunksWithOffsets(cache.tailNormalized);
      return {
        chunks: [...cache.stableChunks, ...tailEntries.map((e) => e.raw)],
        nextCache: cache,
      };
    }
    const deltaNorm = text.slice(cache.rawText.length).replace(/\r\n/g, "\n");
    const nextTail = cache.tailNormalized + deltaNorm;
    const tailEntries = splitMarkdownChunksWithOffsets(nextTail);
    const chunks = [...cache.stableChunks, ...tailEntries.map((e) => e.raw)];
    if (tailEntries.length >= 3) {
      const newlyFinalized = tailEntries.slice(0, -2);
      const advanceBy = tailEntries[tailEntries.length - 2].startOffset;
      return {
        chunks,
        nextCache: {
          rawText: text,
          normalizedLen: cache.normalizedLen + deltaNorm.length,
          cutOffset: cache.cutOffset + advanceBy,
          tailNormalized: nextTail.slice(advanceBy),
          stableChunks: [...cache.stableChunks, ...newlyFinalized.map((e) => e.raw)],
        },
      };
    }
    return {
      chunks,
      nextCache: {
        rawText: text,
        normalizedLen: cache.normalizedLen + deltaNorm.length,
        cutOffset: cache.cutOffset,
        tailNormalized: nextTail,
        stableChunks: cache.stableChunks,
      },
    };
  }

  const normalized = text.replace(/\r\n/g, "\n");
  const entries = splitMarkdownChunksWithOffsets(normalized);
  const chunks = entries.map((e) => e.raw);
  if (entries.length >= 3) {
    const stableEntries = entries.slice(0, -2);
    const cutOffset = entries[entries.length - 2].startOffset;
    return {
      chunks,
      nextCache: {
        rawText: text,
        normalizedLen: normalized.length,
        cutOffset,
        tailNormalized: normalized.slice(cutOffset),
        stableChunks: stableEntries.map((e) => e.raw),
      },
    };
  }
  return {
    chunks,
    nextCache: {
      rawText: text,
      normalizedLen: normalized.length,
      cutOffset: 0,
      tailNormalized: normalized,
      stableChunks: [],
    },
  };
}

export const ChatMarkdown: React.FC<ChatMarkdownProps> = React.memo(
  ({ text, workspaceDir, openProjects, onOpenFile }) => {
    const cacheRef = useRef<IncrementalMarkdownCache | null>(null);
    const chunks = useMemo(() => {
      const res = splitMarkdownChunksIncremental(text, cacheRef.current);
      cacheRef.current = res.nextCache;
      return res.chunks;
    }, [text]);
    return (
      <div className="md-root">
        {chunks.map((chunk, idx) => (
          <MarkdownBlock
            key={idx}
            raw={chunk}
            workspaceDir={workspaceDir}
            openProjects={openProjects}
            onOpenFile={onOpenFile}
          />
        ))}
      </div>
    );
  }
);
