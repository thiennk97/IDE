export const isMac: boolean =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");

export const MOD_SYMBOL = isMac ? "⌘" : "Ctrl+";
export const MOD_LABEL = isMac ? "Cmd" : "Ctrl";
export const SHIFT_SYMBOL = isMac ? "⇧" : "Shift+";
export const REVEAL_IN_OS_LABEL = isMac ? "Reveal in Finder" : "Show in Explorer";
export const OS_FILE_MANAGER_NAME = isMac ? "Finder" : "Explorer";

export function pathSepFor(p: string): "\\" | "/" {
  if (p.includes("\\") || /^[a-zA-Z]:/.test(p)) return "\\";
  return "/";
}

export function stripTrailingSep(p: string): string {
  if (!p) return "";
  if (p === "/" || /^[a-zA-Z]:[\\/]?$/.test(p)) return p;
  return p.replace(/[\\/]+$/, "");
}

export function splitPathSegments(p: string): string[] {
  return p.split(/[\\/]+/).filter(Boolean);
}

export function pathBasename(p: string): string {
  const trimmed = stripTrailingSep(p);
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

export function pathDirname(p: string): string {
  const trimmed = stripTrailingSep(p);
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (idx < 0) return "";
  if (idx === 0) return "/";
  if (idx === 2 && /^[a-zA-Z]:/.test(trimmed)) return trimmed.slice(0, 3);
  return trimmed.slice(0, idx);
}

export function joinPath(base: string, ...segments: string[]): string {
  const sep = pathSepFor(base);
  let acc = stripTrailingSep(base);
  for (const raw of segments) {
    const clean = raw.replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep);
    if (!clean) continue;
    if (!acc) {
      acc = clean;
    } else if (acc.endsWith("/") || acc.endsWith("\\")) {
      acc = `${acc}${clean}`;
    } else {
      acc = `${acc}${sep}${clean}`;
    }
  }
  return acc;
}

export function isAbsolutePath(p: string): boolean {
  return /^([a-zA-Z]:[\\/]|\/|\\\\)/.test(p);
}

export const IMAGE_FILE_REGEX = /\.(png|jpe?g|webp|gif|bmp|ico|avif|svg|tiff?|heic)$/i;
export function isImageFilePath(path: string): boolean {
  return IMAGE_FILE_REGEX.test(path.trim());
}

export function normalizeForCompare(p: string): string {
  const unified = stripTrailingSep(p).replace(/\\/g, "/");
  return /^[a-zA-Z]:/.test(unified) ? unified.toLowerCase() : unified;
}

export function isSamePath(a: string, b: string): boolean {
  if (!a || !b) return false;
  return normalizeForCompare(a) === normalizeForCompare(b);
}

export function isSubpathOf(child: string, parent: string): boolean {
  if (!child || !parent) return false;
  const c = normalizeForCompare(child);
  const p = normalizeForCompare(parent);
  if (!p) return false;
  if (p.endsWith("/")) return c.startsWith(p) && c.length > p.length;
  return c.startsWith(`${p}/`);
}

export function isSameOrSubpathOf(child: string, parent: string): boolean {
  if (!child || !parent) return false;
  const c = normalizeForCompare(child);
  const p = normalizeForCompare(parent);
  return c === p || isSubpathOf(child, parent);
}

export function relativePathFrom(absPath: string, root: string): string {
  const cleanRoot = stripTrailingSep(root);
  if (!cleanRoot) return absPath;
  if (normalizeForCompare(absPath) === normalizeForCompare(cleanRoot)) return "";
  if (isSubpathOf(absPath, cleanRoot)) {
    const sliced = absPath.slice(cleanRoot.length).replace(/^[\\/]+/, "");
    return sliced;
  }
  return absPath;
}

export function pathToFileUrl(p: string): string {
  const forward = p.replace(/\\/g, "/");
  const encoded = encodeURI(forward).replace(/#/g, "%23");
  return forward.startsWith("/") ? `file://${encoded}` : `file:///${encoded}`;
}

export function commonAncestorDir(paths: string[]): string {
  const cleaned = paths.map((p) => stripTrailingSep(p)).filter(Boolean);
  if (cleaned.length === 0) return "";
  if (cleaned.length === 1) return cleaned[0];

  const isWin = cleaned[0].includes("\\") || /^[a-zA-Z]:/.test(cleaned[0]);
  const sep = isWin ? "\\" : "/";
  const split = cleaned.map((p) => {
    const norm = p.replace(/\\/g, "/");
    return norm.split("/").filter((seg, i) => seg.length > 0 || i === 0);
  });

  const minLen = Math.min(...split.map((s) => s.length));
  const common: string[] = [];
  for (let i = 0; i < minLen; i++) {
    const seg = split[0][i];
    const match = split.every((s) =>
      isWin ? s[i].toLowerCase() === seg.toLowerCase() : s[i] === seg
    );
    if (!match) break;
    common.push(seg);
  }

  if (common.length === 0) return cleaned[0];
  if (!isWin) {
    if (common.length === 1 && common[0] === "") return cleaned[0];
    return common.join("/");
  }
  if (common.length === 1 && /^[a-zA-Z]:$/.test(common[0])) return cleaned[0];
  return common.join(sep);
}

const KNOWN_EXTENSIONLESS_FILES = new Set([
  "dockerfile",
  "makefile",
  "gemfile",
  "rakefile",
  "procfile",
  "capfile",
  "podfile",
  "vagrantfile",
  "brewfile",
  "cmakelists.txt",
]);

export function isLikelyFileRef(rawPath: string, hasLineRange: boolean): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed !== rawPath || /[\r\n,]/.test(trimmed)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || /^(mailto|data):/i.test(trimmed)) return false;
  if (hasLineRange) return true;
  if (trimmed.startsWith("/") || trimmed.startsWith("~/") || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return true;
  }
  if (trimmed.includes("/") || trimmed.includes("\\")) return true;
  if (KNOWN_EXTENSIONLESS_FILES.has(trimmed.toLowerCase())) return true;
  return /^[^\s]+\.[a-z0-9]{1,10}$/i.test(trimmed);
}

export function resolveFileRefPath(
  rawPath: string,
  workspaceDir: string,
  openProjects?: string[]
): string {
  if (isAbsolutePath(rawPath) || rawPath.startsWith("~/")) {
    return rawPath;
  }
  if (openProjects && openProjects.length > 0) {
    const segMatch = rawPath.match(/^([^\\/]+)[\\/](.+)$/);
    if (segMatch) {
      const matchedProj = openProjects.find((proj) => pathBasename(proj) === segMatch[1]);
      if (matchedProj) {
        return joinPath(matchedProj, segMatch[2]);
      }
    }
  }
  return workspaceDir ? joinPath(workspaceDir, rawPath) : rawPath;
}

export function isSafeExternalUrl(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return false;
  return /^(?:https?:\/\/|mailto:).+/i.test(trimmed);
}

const TRAILING_URL_PUNCT = new Set([".", ",", ";", ":", "!", "?", "]", ">", '"', "'"]);

export function splitTrailingUrlPunctuation(rawUrl: string): {
  url: string;
  trailing: string;
} {
  let url = rawUrl;
  let trailing = "";
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (TRAILING_URL_PUNCT.has(last)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (last === ")") {
      let openCount = 0;
      let closeCount = 0;
      for (let i = 0; i < url.length; i++) {
        if (url[i] === "(") openCount++;
        else if (url[i] === ")") closeCount++;
      }
      if (closeCount > openCount) {
        trailing = last + trailing;
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return { url, trailing };
}

/**
 * Convert a Tauri `onDragDropEvent` position into CSS viewport pixels.
 * On macOS (`wry` WKWebView), `NSDraggingInfo.draggingLocation` is already in
 * AppKit logical points (CSS px). On Windows (`wry` WebView2), `ScreenToClient`
 * emits physical pixels that must be divided by `devicePixelRatio`.
 */
export function dragDropPositionToCss(
  pos: { x: number; y: number },
  options?: { isMacPlatform?: boolean; dpr?: number }
): { x: number; y: number } {
  const mac = options?.isMacPlatform ?? isMac;
  if (mac) {
    return { x: pos.x, y: pos.y };
  }
  const dpr = options?.dpr ?? (typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);
  const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  return { x: pos.x / scale, y: pos.y / scale };
}
