import React, { useState } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
import { FileIcon } from "./FileIcon";
import { isAbsolutePath, joinPath, pathBasename } from "../lib/pathUtils";

interface ChatMarkdownProps {
  text: string;
  workspaceDir: string;
  onOpenFile: (absPath: string, line?: number) => void;
}

interface ParsedFileHref {
  absPath: string;
  line?: number;
  lineLabel?: string;
}

function parseFileHref(href: string): ParsedFileHref | null {
  if (!href.startsWith("file://")) return null;
  let rest = href.slice("file://".length);
  let line: number | undefined;
  let lineLabel: string | undefined;

  const hashIdx = rest.indexOf("#");
  if (hashIdx >= 0) {
    const hash = rest.slice(hashIdx + 1);
    rest = rest.slice(0, hashIdx);
    const m = hash.match(/^L(\d+)(?:-L(\d+))?$/i);
    if (m) {
      line = parseInt(m[1], 10);
      lineLabel = m[2] ? `L${m[1]}-L${m[2]}` : `L${m[1]}`;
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

  return { absPath: rest, line, lineLabel };
}

function highlightCodeLine(line: string, lang: string): React.ReactNode {
  const lower = lang.toLowerCase();
  const isCommentLine =
    ((lower === "ruby" || lower === "rb" || lower === "bash" || lower === "sh" || lower === "zsh" || lower === "python" || lower === "py" || lower === "yaml" || lower === "yml") &&
      line.trimStart().startsWith("#")) ||
    ((lower === "js" || lower === "ts" || lower === "tsx" || lower === "jsx" || lower === "rust" || lower === "rs" || lower === "css" || lower === "scss") &&
      line.trimStart().startsWith("//"));

  if (isCommentLine) {
    return <span className="tok-comment">{line}</span>;
  }

  const tokenRegex =
    /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|:[a-zA-Z_]\w*|\b(?:def|end|class|module|return|if|elsif|else|unless|do|while|for|in|const|let|var|function|async|await|import|export|from|type|interface|pub|fn|struct|impl|match|use|true|false|nil|null|undefined|self|this)\b|\b\d+(?:_\d+)*(?:\.\d+)?\b|#.*$|\/\/.*$)/g;

  const parts: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let k = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIdx) {
      parts.push(line.slice(lastIdx, match.index));
    }
    const tok = match[0];
    let cls = "";
    if (tok.startsWith("#") || tok.startsWith("//")) cls = "tok-comment";
    else if (tok.startsWith('"') || tok.startsWith("'")) cls = "tok-string";
    else if (tok.startsWith(":")) cls = "tok-symbol";
    else if (/^\d/.test(tok)) cls = "tok-number";
    else if (tok === "true" || tok === "false" || tok === "nil" || tok === "null" || tok === "undefined") {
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

const CodeBlock: React.FC<{ lang: string; code: string }> = ({ lang, code }) => {
  const [copied, setCopied] = useState(false);
  const displayLang = lang.trim() || "text";
  const trimmedCode = code.replace(/\n$/, "");
  const lines = trimmedCode.split("\n");

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(trimmedCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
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
        <code>
          {lines.map((ln, idx) => (
            <div key={idx} className="md-code-line">
              {highlightCodeLine(ln, displayLang)}
            </div>
          ))}
        </code>
      </pre>
    </div>
  );
};

function renderInline(
  text: string,
  workspaceDir: string,
  onOpenFile: (absPath: string, line?: number) => void
): React.ReactNode[] {
  // Matches: [label](url), `inline code`, **bold**, ~~strike~~, *italic*, @[path:L10]
  const inlineRegex =
    /(\[[^\]]+\]\([^)]+\)|`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\n]+\*|@\[[^\]]+\])/g;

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
      const m = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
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
              onClick={() => onOpenFile(parsedFile.absPath, parsedFile.line)}
              title={parsedFile.absPath}
            >
              <FileIcon name={base} size={12} />
              <span className="md-file-pill-name">{label}</span>
              {parsedFile.lineLabel && !label.includes(parsedFile.lineLabel) && (
                <span className="md-file-pill-line">{parsedFile.lineLabel}</span>
              )}
            </button>
          );
        } else {
          nodes.push(
            <a
              key={key++}
              href={href}
              target="_blank"
              rel="noreferrer"
              className="md-ext-link"
            >
              <span>{label}</span>
              <ExternalLink size={10} />
            </a>
          );
        }
      }
    } else if (tok.startsWith("@[")) {
      const inner = tok.slice(2, -1);
      const colonMatch = inner.match(/^(.+?):L(\d+)(?:-L(\d+))?$/);
      const rawPath = colonMatch ? colonMatch[1] : inner;
      const line = colonMatch ? parseInt(colonMatch[2], 10) : undefined;
      const absPath = isAbsolutePath(rawPath)
        ? rawPath
        : workspaceDir
          ? joinPath(workspaceDir, rawPath)
          : rawPath;
      const base = pathBasename(absPath) || rawPath;
      nodes.push(
        <button
          key={key++}
          type="button"
          className="md-file-pill"
          onClick={() => onOpenFile(absPath, line)}
          title={absPath}
        >
          <FileIcon name={base} size={12} />
          <span className="md-file-pill-name">{base}</span>
          {line && <span className="md-file-pill-line">L{line}</span>}
        </button>
      );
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
          {renderInline(tok.slice(2, -2), workspaceDir, onOpenFile)}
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

export const ChatMarkdown: React.FC<ChatMarkdownProps> = React.memo(({
  text,
  workspaceDir,
  onOpenFile,
}) => {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block ```lang
    if (line.trimStart().startsWith("```")) {
      const lang = line.trimStart().slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // consume closing ```
      blocks.push(<CodeBlock key={blockKey++} lang={lang} code={codeLines.join("\n")} />);
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      blocks.push(<hr key={blockKey++} className="md-hr" />);
      i++;
      continue;
    }

    // Heading (# .. ######) — allow empty heading text (e.g. "## " while streaming)
    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = Math.min(headingMatch[1].length, 4);
      const headingBody = headingMatch[2];
      const content = headingBody
        ? renderInline(headingBody, workspaceDir, onOpenFile)
        : "\u00A0";
      blocks.push(
        <div key={blockKey++} className={`md-heading md-h${level}`}>
          {content}
        </div>
      );
      i++;
      continue;
    }

    // GFM Table (header | separator | rows)
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])
    ) {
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
                  <th key={hi}>{renderInline(h, workspaceDir, onOpenFile)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci}>{renderInline(r[ci] || "", workspaceDir, onOpenFile)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Blockquote
    if (line.trimStart().startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trimStart().startsWith(">")) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote key={blockKey++} className="md-blockquote">
          {quoteLines.map((ql, qi) => (
            <div key={qi}>{renderInline(ql, workspaceDir, onOpenFile)}</div>
          ))}
        </blockquote>
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
        i++;
      }
      blocks.push(
        <ul key={blockKey++} className="md-list md-ul">
          {items.map((it, idx) => (
            <li key={idx}>{renderInline(it, workspaceDir, onOpenFile)}</li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      blocks.push(
        <ol key={blockKey++} className="md-list md-ol">
          {items.map((it, idx) => (
            <li key={idx}>{renderInline(it, workspaceDir, onOpenFile)}</li>
          ))}
        </ol>
      );
      continue;
    }

    // Normal paragraph (group consecutive plain lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trimStart().startsWith("```") &&
      !lines[i].trimStart().startsWith(">") &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*([-*_])\1{2,}\s*$/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    // Hard guard: guarantee forward progress so a malformed/partial line can never infinite-loop
    if (paraLines.length === 0) {
      paraLines.push(lines[i]);
      i++;
    }
    blocks.push(
      <p key={blockKey++} className="md-p">
        {paraLines.map((pl, pi) => (
          <React.Fragment key={pi}>
            {pi > 0 && <br />}
            {renderInline(pl, workspaceDir, onOpenFile)}
          </React.Fragment>
        ))}
      </p>
    );
  }

  return <div className="md-root">{blocks}</div>;
});
