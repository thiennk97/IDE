import { isSafeExternalUrl, splitTrailingUrlPunctuation } from "./pathUtils";
import { openExternalUrl } from "./tauri";

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&amp;/gi, "&");
}

function cleanProseText(text: string): string {
  return decodeHtmlEntities(text).replace(/\\([\\`*_{}[\]()#+\-.!<>|])/g, "$1");
}

function parseFileUri(uri: string): { path: string; line: number } | null {
  if (!/^file:\/\//i.test(uri)) return null;
  const [rawBeforeHash, rawHash = ""] = uri.split("#");
  let rest = rawBeforeHash.replace(/^file:\/\//i, "");
  try {
    rest = decodeURIComponent(rest);
  } catch {
    rest = rest
      .replace(/%3A/gi, ":")
      .replace(/%20/gi, " ")
      .replace(/%23/gi, "#")
      .replace(/%25/gi, "%");
  }
  if (/^\/[a-zA-Z]:/.test(rest)) {
    rest = rest.slice(1).replace(/\//g, "\\");
  }
  const lineMatch = rawHash.match(/^L?(\d+)/i);
  const line = lineMatch ? Math.max(1, parseInt(lineMatch[1], 10)) : 1;
  return { path: rest, line };
}

function appendInlineMarkdown(
  parent: HTMLElement,
  rawText: string,
  onNavigate?: (path: string, line: number) => void
) {
  const sanitized = rawText
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(?:p|div|span|small|sup|sub|b|i|em|strong|ul|ol|li)\b[^>]*>/gi, "");

  const tokenRegex =
    /(`{1,3})([^`\n]+?)\1|\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|https?:\/\/[^\s<>"`]+/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;

  const appendPlain = (slice: string) => {
    if (!slice) return;
    const cleaned = cleanProseText(slice);
    const parts = cleaned.split("\n");
    parts.forEach((part, idx) => {
      if (idx > 0) parent.appendChild(document.createElement("br"));
      if (part) parent.appendChild(document.createTextNode(part));
    });
  };

  while ((match = tokenRegex.exec(sanitized)) !== null) {
    if (match.index > lastIndex) {
      appendPlain(sanitized.slice(lastIndex, match.index));
    }

    if (match[2] !== undefined) {
      const code = document.createElement("code");
      code.className = "cm-hover-inline-code";
      code.textContent = decodeHtmlEntities(match[2].trim());
      parent.appendChild(code);
    } else if (match[3] !== undefined && match[4] !== undefined) {
      const label = cleanProseText(match[3]);
      const href = match[4].trim();
      const fileLoc = parseFileUri(href);
      if (fileLoc && onNavigate) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "cm-hover-link";
        btn.textContent = label;
        btn.title = `${fileLoc.path}:${fileLoc.line}`;
        btn.addEventListener("mousedown", (e) => {
          e.preventDefault();
          e.stopPropagation();
          onNavigate(fileLoc.path, fileLoc.line);
        });
        parent.appendChild(btn);
      } else if (isSafeExternalUrl(href)) {
        const a = document.createElement("a");
        a.className = "cm-hover-link";
        a.href = href;
        a.title = href;
        a.textContent = label;
        a.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          void openExternalUrl(href).catch(() => {});
        });
        parent.appendChild(a);
      } else {
        const span = document.createElement("span");
        span.className = "cm-hover-ref";
        span.textContent = label;
        parent.appendChild(span);
      }
    } else if (match[5] !== undefined || match[6] !== undefined) {
      const strong = document.createElement("strong");
      appendInlineMarkdown(strong, match[5] ?? match[6], onNavigate);
      parent.appendChild(strong);
    } else if (match[7] !== undefined) {
      const em = document.createElement("em");
      appendInlineMarkdown(em, match[7], onNavigate);
      parent.appendChild(em);
    } else if (/^https?:\/\//i.test(match[0])) {
      const { url, trailing } = splitTrailingUrlPunctuation(match[0]);
      if (isSafeExternalUrl(url)) {
        const a = document.createElement("a");
        a.className = "cm-hover-link";
        a.href = url;
        a.title = url;
        a.textContent = url;
        a.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          void openExternalUrl(url).catch(() => {});
        });
        parent.appendChild(a);
      } else {
        appendPlain(url);
      }
      if (trailing) {
        appendPlain(trailing);
      }
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < sanitized.length) {
    appendPlain(sanitized.slice(lastIndex));
  }
}

const FENCE_OPEN_RE = /^\s*(?:(`{3,})([^`]*)|(~{3,})([^~]*))$/;
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const HEADING_RE = /^\s*#{1,6}\s+(.*)$/;
const LIST_RE = /^\s*[-*+]\s+(.*)$/;

export function renderLspHoverDom(
  rawMarkdown: string,
  onNavigate?: (path: string, line: number) => void
): HTMLDivElement {
  const root = document.createElement("div");
  root.className = "cm-lsp-hover";

  const normalized = rawMarkdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!normalized) return root;

  const lines = normalized.split("\n");
  let i = 0;

  const pushHr = () => {
    const last = root.lastElementChild;
    if (!last || last.tagName === "HR") return;
    const hr = document.createElement("hr");
    hr.className = "cm-hover-hr";
    root.appendChild(hr);
  };

  while (i < lines.length) {
    const line = lines[i];

    // Skip empty lines
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block (```lang ... ``` or ~~~lang ... ~~~)
    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const fenceDelim = fenceMatch[1] || fenceMatch[3];
      const fenceChar = fenceDelim[0];
      const fenceLen = fenceDelim.length;
      const closeRe = new RegExp(`^\\s*${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
      i++;
      const codeLines: string[] = [];
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // consume closing fence

      // Trim leading/trailing blank lines inside code block
      while (codeLines.length > 0 && !codeLines[0].trim()) codeLines.shift();
      while (codeLines.length > 0 && !codeLines[codeLines.length - 1].trim()) codeLines.pop();

      if (codeLines.length > 0) {
        const pre = document.createElement("pre");
        pre.className = "cm-hover-code";
        const code = document.createElement("code");
        code.textContent = codeLines.join("\n");
        pre.appendChild(code);
        root.appendChild(pre);
      }
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(line)) {
      pushHr();
      i++;
      continue;
    }

    // Heading (# .. ######)
    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      const headingText = headingMatch[1].trim();
      if (headingText) {
        const heading = document.createElement("div");
        heading.className = "cm-hover-heading";
        appendInlineMarkdown(heading, headingText, onNavigate);
        root.appendChild(heading);
      }
      i++;
      continue;
    }

    // Bullet list item
    const listMatch = line.match(LIST_RE);
    if (listMatch) {
      const listText = listMatch[1].trim();
      if (listText) {
        const item = document.createElement("div");
        item.className = "cm-hover-list-item";
        const bullet = document.createElement("span");
        bullet.className = "cm-hover-bullet";
        bullet.textContent = "•";
        const body = document.createElement("span");
        body.className = "cm-hover-list-body";
        appendInlineMarkdown(body, listText, onNavigate);
        item.appendChild(bullet);
        item.appendChild(body);
        root.appendChild(item);
      }
      i++;
      continue;
    }

    // Paragraph (group consecutive prose lines until blank line or block boundary)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (
        !cur.trim() ||
        FENCE_OPEN_RE.test(cur) ||
        HR_RE.test(cur) ||
        HEADING_RE.test(cur) ||
        LIST_RE.test(cur)
      ) {
        break;
      }
      paraLines.push(cur.trim());
      i++;
    }

    // Hard progress guard so malformed lines can never cause an infinite loop
    if (paraLines.length === 0) {
      paraLines.push(lines[i].trim());
      i++;
    }

    if (paraLines.length > 0) {
      const p = document.createElement("p");
      p.className = "cm-hover-p";
      paraLines.forEach((pl, idx) => {
        if (idx > 0) p.appendChild(document.createElement("br"));
        appendInlineMarkdown(p, pl, onNavigate);
      });
      root.appendChild(p);
    }
  }

  // Remove trailing HR if any
  while (root.lastElementChild?.tagName === "HR") {
    root.removeChild(root.lastElementChild);
  }

  return root;
}
