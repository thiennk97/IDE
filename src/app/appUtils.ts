import type { GitChangedFile, GitLineHunk, GitStatusSummary, LspDiagnostic, MediaFileKind, SearchResponse } from "../lib/tauri";
import { pathDirname, stripTrailingSep } from "../lib/pathUtils";
import type { GitDecorStatus } from "../components/FileTree";
import type { PaletteCommand } from "../components/CommandPaletteModal";
import type { CursorSelectionInfo } from "../components/EditorPane";

export const IDE_SETTINGS_KEY = "matchbox.ideSettings.v1";
export const RECENT_FILES_KEY = "matchbox.recentFiles.v1";

export const EMPTY_GIT_MAP: Record<string, GitDecorStatus> = {};
export const EMPTY_DIR_SET = new Set<string>();
export const EMPTY_DIAGNOSTICS: LspDiagnostic[] = [];
export const EMPTY_HUNKS: GitLineHunk[] = [];
export const EMPTY_GIT_STATUS: GitStatusSummary = { branch: "", changedCount: 0 };
export const NOOP_CURSOR = () => {};
export const EMPTY_COMMANDS: PaletteCommand[] = [];

export const PROJECTS_STORAGE_KEY = "matchbox_ide_projects_v2";
export const ACTIVE_PROJECT_KEY = "matchbox_ide_active_project_v2";
export const OPEN_TABS_SESSION_KEY = "matchbox_ide_open_tabs_v1";
export const THEME_STORAGE_KEY = "matchbox_ide_theme";
export const FONT_SIZE_KEY = "matchbox_ide_font_size";
export const LEFT_WIDTH_KEY = "matchbox_ide_left_width";
export const RIGHT_WIDTH_KEY = "matchbox_ide_right_width";
export const AGENT_PROVIDER_KEY = "matchbox_ide_agent_provider";
export const FIRST_RUN_DEPS_AUTO_KEY = "matchbox_ide_first_run_deps_v1";

export interface ProjectGitState {
  status: GitStatusSummary;
  changed: GitChangedFile[];
  fileMap: Record<string, GitDecorStatus>;
  dirtyDirs: Set<string>;
}

export function sameGitHunks(a: GitLineHunk[] | undefined, b: GitLineHunk[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.line !== y.line ||
      x.kind !== y.kind ||
      x.hunkStart !== y.hunkStart ||
      x.hunkEnd !== y.hunkEnd ||
      x.oldCount !== y.oldCount ||
      x.newCount !== y.newCount ||
      x.baseHasTrailingNewline !== y.baseHasTrailingNewline
    ) {
      return false;
    }
  }
  return true;
}

export const INITIAL_CURSOR_INFO: CursorSelectionInfo = {
  line: 1,
  col: 1,
  startLine: 1,
  endLine: 1,
  selectedText: "",
};

export interface CursorStore {
  get: () => CursorSelectionInfo;
  set: (info: CursorSelectionInfo) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createCursorStore(): CursorStore {
  let current = INITIAL_CURSOR_INFO;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set: (next) => {
      if (
        current.line === next.line &&
        current.col === next.col &&
        current.startLine === next.startLine &&
        current.endLine === next.endLine &&
        current.selectedText === next.selectedText
      ) {
        return;
      }
      current = next;
      listeners.forEach((l) => l());
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function safeGetStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function safeSetStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

export function inferImageMimeType(path: string, fallbackMime?: string): string {
  if (fallbackMime && fallbackMime !== "application/octet-stream") return fallbackMime;
  const ext = path.split(".").pop()?.toLowerCase() || "";
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "bmp":
      return "image/bmp";
    case "ico":
      return "image/x-icon";
    case "avif":
      return "image/avif";
    case "svg":
      return "image/svg+xml";
    case "tif":
    case "tiff":
      return "image/tiff";
    case "heic":
      return "image/heic";
    default:
      return "image/png";
  }
}

export function isMarkdownPath(p: string): boolean {
  return /\.(md|mdx|markdown)$/i.test(p);
}

export function isCsvPath(p: string): boolean {
  return /\.(csv|tsv)$/i.test(p);
}

export const MEDIA_OR_BINARY_REGEX =
  /\.(pdf|mp4|m4v|webm|mov|ogv|mkv|avi|mp3|wav|ogg|opus|m4a|aac|flac|ttf|otf|woff2?|docx?|xlsx?|pptx?|zip|rar|7z|tar|gz|exe|msi|dmg|apk|wasm|sqlite|db)$/i;

export function isMediaOrBinaryPath(path: string): boolean {
  return MEDIA_OR_BINARY_REGEX.test(path);
}

export interface OpenTab {
  path: string;
  name: string;
  content: string;
  savedContent: string;
  isDirty?: boolean;
  mtime: number;
  version: number;
  docVersion: number;
  isUntitled?: boolean;
  isImageTab?: boolean;
  imageMimeType?: string;
  imageSizeBytes?: number;
  isMediaTab?: boolean;
  mediaKind?: MediaFileKind;
  mediaMimeType?: string;
  mediaSizeBytes?: number;
}

export interface DiffViewState {
  relPath: string;
  absPath: string;
  staged: boolean;
  diffText: string;
  badgeLabel?: string;
  subtitle?: string;
  commitHash?: string;
}

export interface FindResultsTabState {
  response: SearchResponse;
  includeGlob?: string;
  caseSensitive?: boolean;
  useRegex?: boolean;
  wholeWord?: boolean;
}

export function buildGitDecorations(
  root: string,
  changed: GitChangedFile[]
): { fileMap: Record<string, GitDecorStatus>; dirtyDirs: Set<string> } {
  const fileMap: Record<string, GitDecorStatus> = {};
  const dirtyDirs = new Set<string>();
  const normRoot = stripTrailingSep(root);

  for (const f of changed) {
    let status: GitDecorStatus = "modified";
    if (f.untracked) status = "untracked";
    else if (f.worktreeStatus === "D" || f.indexStatus === "D") status = "deleted";
    else if (f.staged && !f.unstaged) status = "staged";
    else status = "modified";

    fileMap[f.absPath] = status;

    let cur = f.absPath;
    while (cur.length > normRoot.length) {
      const parent = pathDirname(cur);
      if (!parent || parent === cur || parent.length <= normRoot.length) break;
      cur = parent;
      dirtyDirs.add(cur);
    }
  }

  return { fileMap, dirtyDirs };
}
