import {
  isImageFilePath,
  isLikelyFileRef,
  isSamePath,
  pathBasename,
  resolveFileRefPath,
} from "./pathUtils";

export interface ExtractedChatImage {
  label: string;
  absPath: string;
}

const CLAUDE_ATTACHED_IMAGES_HEADER =
  "Attached image file(s) (please use the Read tool to view them):";
const LINE_RANGE_SUFFIX_RE = /^(.+?):L(\d+)(?:-L?(\d+))?$/i;

function pushUniqueImage(
  list: ExtractedChatImage[],
  rawPath: string,
  workspaceDir: string,
  openProjects?: string[]
) {
  const absPath = resolveFileRefPath(rawPath, workspaceDir, openProjects);
  if (!absPath) return;
  if (list.some((item) => isSamePath(item.absPath, absPath))) return;
  list.push({
    label: pathBasename(absPath) || rawPath,
    absPath,
  });
}

function isPlainImageRef(inner: string): boolean {
  if (LINE_RANGE_SUFFIX_RE.test(inner)) return false;
  return isLikelyFileRef(inner, false) && isImageFilePath(inner);
}

function stripClaudeImageHeaderBlocks(
  text: string,
  workspaceDir: string,
  openProjects: string[] | undefined,
  images: ExtractedChatImage[]
): string {
  if (!text.includes(CLAUDE_ATTACHED_IMAGES_HEADER)) return text;

  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    if (lines[i].trim() === CLAUDE_ATTACHED_IMAGES_HEADER) {
      let j = i + 1;
      const foundPaths: string[] = [];
      while (j < lines.length) {
        const bulletMatch = lines[j].match(/^\s*-\s+(.+?)\s*$/);
        if (!bulletMatch) break;
        const candidate = bulletMatch[1].trim();
        if (isImageFilePath(candidate)) {
          foundPaths.push(candidate);
          j += 1;
        } else {
          break;
        }
      }

      if (foundPaths.length > 0) {
        for (const p of foundPaths) {
          pushUniqueImage(images, p, workspaceDir, openProjects);
        }
        // Skip blank lines immediately following the stripped header block
        while (j < lines.length && lines[j].trim() === "") {
          j += 1;
        }
        // Also collapse a trailing blank line immediately before the block when nothing follows
        if (j >= lines.length) {
          while (out.length > 0 && out[out.length - 1].trim() === "") {
            out.pop();
          }
        }
        i = j;
        continue;
      }
    }

    out.push(lines[i]);
    i += 1;
  }

  return out.join("\n");
}

export function extractUserMessageImages(
  text: string,
  workspaceDir: string,
  openProjects?: string[]
): { cleanedText: string; images: ExtractedChatImage[] } {
  if (!text) {
    return { cleanedText: "", images: [] };
  }

  const images: ExtractedChatImage[] = [];

  // 1. Parse and strip Claude's injected image header block(s)
  const afterClaude = stripClaudeImageHeaderBlocks(text, workspaceDir, openProjects, images);

  // 2. Parse leading @[...] prefix tokens (Gemini ACP / Codex replay format)
  let pos = 0;
  let strippedAnyLeading = false;
  const keptLeadingTokens: Array<{ ws: string; token: string }> = [];
  let trailingWsBeforeBody = "";

  while (pos < afterClaude.length) {
    const wsMatch = afterClaude.slice(pos).match(/^\s+/);
    const ws = wsMatch ? wsMatch[0] : "";
    const tokenStart = pos + ws.length;
    if (!afterClaude.startsWith("@[", tokenStart)) {
      trailingWsBeforeBody = ws;
      pos = tokenStart;
      break;
    }
    const closeIdx = afterClaude.indexOf("]", tokenStart + 2);
    if (closeIdx < 0) {
      trailingWsBeforeBody = ws;
      pos = tokenStart;
      break;
    }
    const inner = afterClaude.slice(tokenStart + 2, closeIdx);
    const fullToken = afterClaude.slice(tokenStart, closeIdx + 1);
    if (isPlainImageRef(inner)) {
      pushUniqueImage(images, inner, workspaceDir, openProjects);
      strippedAnyLeading = true;
    } else {
      keptLeadingTokens.push({ ws, token: fullToken });
    }
    pos = closeIdx + 1;
  }

  let cleanedText: string;
  if (!strippedAnyLeading) {
    cleanedText = afterClaude;
  } else {
    const body = afterClaude.slice(pos);
    const prefixParts: string[] = [];
    for (let k = 0; k < keptLeadingTokens.length; k++) {
      const entry = keptLeadingTokens[k];
      prefixParts.push(k === 0 ? entry.token : `${entry.ws || " "}${entry.token}`);
    }
    const prefix = prefixParts.join("");
    if (!prefix) {
      cleanedText = body.replace(/^\s+/, "");
    } else if (!body) {
      cleanedText = prefix;
    } else {
      cleanedText = `${prefix}${trailingWsBeforeBody || "\n"}${body}`;
    }
  }

  // 3. Scan inline @[...] image refs inside remaining body without stripping them
  if (cleanedText.includes("@[")) {
    const inlineRe = /@\[([^\]]+)\]/g;
    let m: RegExpExecArray | null;
    while ((m = inlineRe.exec(cleanedText)) !== null) {
      const inner = m[1];
      if (isPlainImageRef(inner)) {
        pushUniqueImage(images, inner, workspaceDir, openProjects);
      }
    }
  }

  return { cleanedText, images };
}
