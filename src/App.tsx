import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { check as checkAppUpdate, type Update } from "@tauri-apps/plugin-updater";
import { relaunch as relaunchApp } from "@tauri-apps/plugin-process";
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpCircle,
  ArrowUpToLine,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Columns2,
  Copy,
  CopyMinus,
  Cpu,
  Edit3,
  Eye,
  FilePlus,
  Files,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Link2,
  LocateFixed,
  MoreHorizontal,
  Palette,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Save,
  Search,
  Settings,
  Sparkles,
  Table2,
  TerminalSquare,
  Trash2,
  UserCircle2,
  X,
} from "lucide-react";
import {
  acpFetchQuota,
  confirmDialog,
  copyPathsToDir,
  createDir,
  createFile,
  defaultWorkspaceDir,
  deletePath,
  depsCheck,
  depsInstall,
  getFileMeta,
  getFileMtime,
  getGitStatus,
  gitChangedFiles,
  gitFileDiff,
  gitFileGutter,
  gitLineBlame,
  gitShowCommitDiff,
  listWorkspaceFiles,
  lspDidChange,
  lspDidOpen,
  lspDidSave,
  lspListConfigs,
  lspStart,
  lspStopAll,
  onDepsInstallLog,
  onLspDiagnostics,
  onWorkspaceFsChanged,
  packagesList,
  pickSaveFilePath,
  pickWorkspaceFolder,
  readFileText,
  renamePath,
  revealInFinder,
  searchWorkspace,
  settingsLoad,
  settingsSave,
  watchWorkspaceDirs,
  writeFileText,
  type AccountQuotaResponse,
  type CustomLspConfig,
  type PackagesBundle,
  type AgentProvider,
  type DepStatus,
  type FileEntry,
  type GitBlameInfo,
  type GitChangedFile,
  type GitLineHunk,
  type GitStatusSummary,
  type LspDiagnostic,
  type MediaFileKind,
  type SearchOptions,
  type SearchResponse,
  type SymbolDefinition,
} from "./lib/tauri";
import {
  MOD_LABEL,
  MOD_SYMBOL,
  REVEAL_IN_OS_LABEL,
  SHIFT_SYMBOL,
  commonAncestorDir,
  dragDropPositionToCss,
  isImageFilePath,
  isMac,
  isSameOrSubpathOf,
  isSamePath,
  isSubpathOf,
  joinPath,
  pathBasename,
  pathDirname,
  pathToFileUrl,
  relativePathFrom,
  stripTrailingSep,
} from "./lib/pathUtils";
import {
  detectLanguageLabel,
  detectLspTargets,
  getAllEditorThemes,
  getCustomThemeById,
  isEditorThemeName,
  registerCustomThemes,
  type EditorThemeName,
} from "./lib/languages";
import {
  applyCustomThemeCssVars,
  applyUserCustomCss,
  parseCustomThemePackage,
  type ParsedCustomTheme,
} from "./lib/customThemes";
import {
  DEFAULT_ICON_PACK_ID,
  registerCustomIconPacks,
  setActiveIconPackId,
} from "./lib/iconPacks";
import { FileTree, type FileRevealRequest, type GitDecorStatus } from "./components/FileTree";
import { FileIcon } from "./components/FileIcon";
import { SearchPanel } from "./components/SearchPanel";
import { FindResultsView } from "./components/FindResultsView";
import { GitPanel } from "./components/GitPanel";
import { QuickOpenModal, type QuickOpenEntry } from "./components/QuickOpenModal";
import type { AvailableUpdateInfo, UpdateStatus } from "./components/UpdateModal";
import { DefinitionPickerModal } from "./components/DefinitionPickerModal";
import {
  EditorPane,
  evictEditorSnapshotsWhere,
  flushAllPendingEditorChanges,
  runActiveEditorFoldAction,
  type CursorSelectionInfo,
  type EditorJumpTarget,
  type SearchHighlightSpec,
} from "./components/EditorPane";
import {
  AgentPanel,
  type LineContextRef,
  type ModelQuotaSummary,
} from "./components/AgentPanel";
import { CommandPaletteModal, type PaletteCommand } from "./components/CommandPaletteModal";
import {
  DEFAULT_IDE_SETTINGS,
  type IdeSettings,
  type SettingsTab,
} from "./lib/ideSettings";
import { ChatMarkdown } from "./components/ChatMarkdown";
import { ErrorBoundary } from "./components/ErrorBoundary";

const DiffViewer = lazy(() =>
  import("./components/DiffViewer").then((m) => ({ default: m.DiffViewer }))
);
const AccountModal = lazy(() =>
  import("./components/AccountModal").then((m) => ({ default: m.AccountModal }))
);
const UpdateModal = lazy(() =>
  import("./components/UpdateModal").then((m) => ({ default: m.UpdateModal }))
);
const ImageViewer = lazy(() =>
  import("./components/ImageViewer").then((m) => ({ default: m.ImageViewer }))
);
const MediaViewer = lazy(() =>
  import("./components/MediaViewer").then((m) => ({ default: m.MediaViewer }))
);
const TerminalPanel = lazy(() =>
  import("./components/TerminalPanel").then((m) => ({ default: m.TerminalPanel }))
);
const SettingsModal = lazy(() =>
  import("./components/SettingsModal").then((m) => ({ default: m.SettingsModal }))
);
const CsvViewer = lazy(() =>
  import("./components/CsvViewer").then((m) => ({ default: m.CsvViewer }))
);

const IDE_SETTINGS_KEY = "matchbox.ideSettings.v1";
const RECENT_FILES_KEY = "matchbox.recentFiles.v1";

const EMPTY_GIT_MAP: Record<string, GitDecorStatus> = {};
const EMPTY_DIR_SET = new Set<string>();
const EMPTY_DIAGNOSTICS: LspDiagnostic[] = [];
const EMPTY_HUNKS: GitLineHunk[] = [];
const EMPTY_GIT_STATUS: GitStatusSummary = { branch: "", changedCount: 0 };
const NOOP_CURSOR = () => {};
const EMPTY_COMMANDS: PaletteCommand[] = [];

interface ProjectGitState {
  status: GitStatusSummary;
  changed: GitChangedFile[];
  fileMap: Record<string, GitDecorStatus>;
  dirtyDirs: Set<string>;
}

function sameGitHunks(a: GitLineHunk[] | undefined, b: GitLineHunk[]): boolean {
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

const INITIAL_CURSOR_INFO: CursorSelectionInfo = {
  line: 1,
  col: 1,
  startLine: 1,
  endLine: 1,
  selectedText: "",
};

interface CursorStore {
  get: () => CursorSelectionInfo;
  set: (info: CursorSelectionInfo) => void;
  subscribe: (listener: () => void) => () => void;
}

function createCursorStore(): CursorStore {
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

const StatusCursor: React.FC<{ store: CursorStore }> = React.memo(({ store }) => {
  const cursor = useSyncExternalStore(store.subscribe, store.get, store.get);
  return (
    <span className="status-item">
      Ln {cursor.line}, Col {cursor.col}
    </span>
  );
});

const StatusLineBlame: React.FC<{
  store: CursorStore;
  projects: string[];
  workspaceDir: string;
  activeTabPath: string | null;
  activeIsBinary: boolean;
  gitRefreshSeq: number;
}> = React.memo(({ store, projects, workspaceDir, activeTabPath, activeIsBinary, gitRefreshSeq }) => {
  const cursorLine = useSyncExternalStore(
    store.subscribe,
    () => store.get().line,
    () => INITIAL_CURSOR_INFO.line
  );
  const [lineBlame, setLineBlame] = useState<GitBlameInfo | null>(null);

  useEffect(() => {
    if (!activeTabPath || activeIsBinary || !cursorLine) {
      setLineBlame(null);
      return;
    }
    const ownerRoot = projects.find((p) => isSubpathOf(activeTabPath, p)) || workspaceDir;
    if (!ownerRoot) {
      setLineBlame(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      gitLineBlame(ownerRoot, activeTabPath, cursorLine)
        .then((info) => {
          if (!cancelled) setLineBlame(info);
        })
        .catch(() => {
          if (!cancelled) setLineBlame(null);
        });
    }, 280);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [projects, workspaceDir, activeTabPath, activeIsBinary, cursorLine, gitRefreshSeq]);

  if (!lineBlame) return null;
  return (
    <span
      className="status-blame"
      title={`${lineBlame.hash} • ${lineBlame.author} (${lineBlame.date}) ${lineBlame.summary}`}
    >
      {lineBlame.author}, {lineBlame.date}
      {lineBlame.summary ? ` — ${lineBlame.summary}` : ""}
    </span>
  );
});

function safeGetStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

function inferImageMimeType(path: string, fallbackMime?: string): string {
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

function isMarkdownPath(p: string): boolean {
  return /\.(md|mdx|markdown)$/i.test(p);
}

function isCsvPath(p: string): boolean {
  return /\.(csv|tsv)$/i.test(p);
}

const MEDIA_OR_BINARY_REGEX =
  /\.(pdf|mp4|m4v|webm|mov|ogv|mkv|avi|mp3|wav|ogg|opus|m4a|aac|flac|ttf|otf|woff2?|docx?|xlsx?|pptx?|zip|rar|7z|tar|gz|exe|msi|dmg|apk|wasm|sqlite|db)$/i;
function isMediaOrBinaryPath(path: string): boolean {
  return MEDIA_OR_BINARY_REGEX.test(path);
}

interface OpenTab {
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

interface DiffViewState {
  relPath: string;
  absPath: string;
  staged: boolean;
  diffText: string;
  badgeLabel?: string;
  subtitle?: string;
  commitHash?: string;
}

interface FindResultsTabState {
  response: SearchResponse;
  includeGlob?: string;
  caseSensitive?: boolean;
  useRegex?: boolean;
  wholeWord?: boolean;
}

const PROJECTS_STORAGE_KEY = "matchbox_ide_projects_v2";
const ACTIVE_PROJECT_KEY = "matchbox_ide_active_project_v2";
const OPEN_TABS_SESSION_KEY = "matchbox_ide_open_tabs_v1";
const THEME_STORAGE_KEY = "matchbox_ide_theme";
const FONT_SIZE_KEY = "matchbox_ide_font_size";
const LEFT_WIDTH_KEY = "matchbox_ide_left_width";
const RIGHT_WIDTH_KEY = "matchbox_ide_right_width";
const AGENT_PROVIDER_KEY = "matchbox_ide_agent_provider";
const FIRST_RUN_DEPS_AUTO_KEY = "matchbox_ide_first_run_deps_v1";

function buildGitDecorations(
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

    // Mark every ancestor folder up to project root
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

export default function App() {
  const [projects, setProjects] = useState<string[]>(() => {
    try {
      const raw = safeGetStorage(PROJECTS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.filter((x) => typeof x === "string");
      }
    } catch {
      // ignore
    }
    return [];
  });

  const [workspaceDir, setWorkspaceDir] = useState<string>(() => {
    const saved = safeGetStorage(ACTIVE_PROJECT_KEY);
    if (saved && projects.includes(saved)) return saved;
    if (projects.length > 0) return projects[0];
    return saved || "";
  });

  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    for (const p of projects) {
      initial[p] = true;
    }
    return initial;
  });
  const [draggedProjectDir, setDraggedProjectDir] = useState<string | null>(null);
  const [dragOverProject, setDragOverProject] = useState<{
    dir: string;
    position: "above" | "below";
  } | null>(null);
  const [themeName, setThemeName] = useState<EditorThemeName>(() => {
    const saved = safeGetStorage(THEME_STORAGE_KEY);
    return isEditorThemeName(saved) ? saved : "mariana";
  });
  const [iconPackId, setIconPackId] = useState<string>(() => {
    const saved = safeGetStorage("matchbox_ide_icon_pack");
    setActiveIconPackId(saved || DEFAULT_ICON_PACK_ID);
    return saved || DEFAULT_ICON_PACK_ID;
  });
  const [packagesBundle, setPackagesBundle] = useState<PackagesBundle | null>(null);
  const [packagesRevision, setPackagesRevision] = useState(0);
  const packagesDirRef = useRef<string>("");
  const ideShellRef = useRef<HTMLDivElement>(null);
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const themeMenuRef = useRef<HTMLDivElement>(null);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const [fontSize, setFontSize] = useState<number>(() => {
    const saved = Number(safeGetStorage(FONT_SIZE_KEY));
    return Number.isFinite(saved) && saved >= 10 && saved <= 22 ? saved : 14;
  });

  const [workspaceFiles, setWorkspaceFiles] = useState<QuickOpenEntry[]>([]);
  const [gitByProject, setGitByProject] = useState<Record<string, ProjectGitState>>({});

  const [leftTab, setLeftTab] = useState<"files" | "search" | "git">("files");
  const [showLeft, setShowLeft] = useState(true);
  const [showRight, setShowRight] = useState(true);
  const [isWindowMaximized, setIsWindowMaximized] = useState(false);

  useEffect(() => {
    if (isMac) return;
    let disposed = false;
    let unlistenResize: (() => void) | null = null;
    const win = getCurrentWindow();
    const syncMax = () => {
      void win
        .isMaximized()
        .then((v) => {
          if (!disposed) setIsWindowMaximized(v);
        })
        .catch(() => {});
    };
    syncMax();
    void win
      .onResized(() => syncMax())
      .then((fn) => {
        if (disposed) fn();
        else unlistenResize = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlistenResize?.();
    };
  }, []);
  const [leftWidth, setLeftWidth] = useState<number>(() => {
    const saved = Number(safeGetStorage(LEFT_WIDTH_KEY));
    return Number.isFinite(saved) && saved >= 180 && saved <= 520 ? saved : 275;
  });
  const [rightWidth, setRightWidth] = useState<number>(() => {
    const saved = Number(safeGetStorage(RIGHT_WIDTH_KEY));
    return Number.isFinite(saved) && saved >= 280 && saved <= 900 ? saved : 430;
  });
  const leftWidthRef = useRef(leftWidth);
  leftWidthRef.current = leftWidth;
  const rightWidthRef = useRef(rightWidth);
  rightWidthRef.current = rightWidth;
  const [resizingSide, setResizingSide] = useState<"left" | "right" | "terminal" | null>(null);
  const [quickOpenVisible, setQuickOpenVisible] = useState(false);
  const quickOpenVisibleRef = useRef(quickOpenVisible);
  quickOpenVisibleRef.current = quickOpenVisible;
  const [editorFocusSeq, setEditorFocusSeq] = useState(0);
  const [revealRequest, setRevealRequest] = useState<FileRevealRequest | null>(null);
  const revealSeqCounterRef = useRef(0);
  const [commandPaletteVisible, setCommandPaletteVisible] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>("general");
  const [terminalEverOpened, setTerminalEverOpened] = useState(false);
  const closedTabsHistoryRef = useRef<Array<{ path: string; line?: number }>>([]);
  const [recentFilePaths, setRecentFilePaths] = useState<string[]>(() => {
    try {
      const raw = safeGetStorage(RECENT_FILES_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed.filter((p): p is string => typeof p === "string" && p.length > 0).slice(0, 25);
        }
      }
    } catch {
      // ignore
    }
    return [];
  });
  const [showTerminal, setShowTerminal] = useState(false);
  const [terminalHeight, setTerminalHeight] = useState<number>(240);
  const terminalHeightRef = useRef(terminalHeight);
  terminalHeightRef.current = terminalHeight;
  const [splitTabPath, setSplitTabPath] = useState<string | null>(null);
  const [previewModeByPath, setPreviewModeByPath] = useState<Record<string, boolean>>({});
  const previewModeByPathRef = useRef(previewModeByPath);
  previewModeByPathRef.current = previewModeByPath;
  const [newThreadSeq, setNewThreadSeq] = useState(0);

  const [extraSettings, setExtraSettings] = useState<{
    uiStyle: "classic" | "modern";
    sidebarFontSize: number;
    chatFontSize: number;
    terminalFontSize: number;
    tabSize: 2 | 4;
    wordWrap: boolean;
    rulerEnabled: boolean;
    rulerColumn: number;
    autoComplete: boolean;
    autoCompleteOnTyping: boolean;
    autoCompleteDelayMs: number;
    autoCompleteMaxRendered: number;
    autoSaveOnBlur: boolean;
    ensureNewlineAtEofOnSave: boolean;
    trimTrailingWhitespaceOnSave: boolean;
    autoApproveAgent: boolean;
  }>(() => {
    try {
      const raw = safeGetStorage(IDE_SETTINGS_KEY);
      if (raw) {
        const p = JSON.parse(raw);
        return {
          uiStyle: p.uiStyle === "classic" ? "classic" : "modern",
          sidebarFontSize:
            typeof p.sidebarFontSize === "number" &&
            p.sidebarFontSize >= 10 &&
            p.sidebarFontSize <= 18
              ? p.sidebarFontSize
              : DEFAULT_IDE_SETTINGS.sidebarFontSize,
          chatFontSize:
            typeof p.chatFontSize === "number" && p.chatFontSize >= 12 && p.chatFontSize <= 18
              ? p.chatFontSize
              : DEFAULT_IDE_SETTINGS.chatFontSize,
          terminalFontSize:
            typeof p.terminalFontSize === "number" &&
            p.terminalFontSize >= 10 &&
            p.terminalFontSize <= 22
              ? p.terminalFontSize
              : DEFAULT_IDE_SETTINGS.terminalFontSize,
          tabSize: p.tabSize === 4 ? 4 : 2,
          wordWrap: !!p.wordWrap,
          rulerEnabled: !!p.rulerEnabled,
          rulerColumn:
            typeof p.rulerColumn === "number" && p.rulerColumn >= 40 && p.rulerColumn <= 200
              ? Math.round(p.rulerColumn)
              : DEFAULT_IDE_SETTINGS.rulerColumn,
          autoComplete:
            typeof p.autoComplete === "boolean"
              ? p.autoComplete
              : DEFAULT_IDE_SETTINGS.autoComplete,
          autoCompleteOnTyping:
            typeof p.autoCompleteOnTyping === "boolean"
              ? p.autoCompleteOnTyping
              : DEFAULT_IDE_SETTINGS.autoCompleteOnTyping,
          autoCompleteDelayMs:
            typeof p.autoCompleteDelayMs === "number" &&
            p.autoCompleteDelayMs >= 0 &&
            p.autoCompleteDelayMs <= 1000
              ? Math.round(p.autoCompleteDelayMs)
              : DEFAULT_IDE_SETTINGS.autoCompleteDelayMs,
          autoCompleteMaxRendered:
            typeof p.autoCompleteMaxRendered === "number" &&
            p.autoCompleteMaxRendered >= 10 &&
            p.autoCompleteMaxRendered <= 500
              ? Math.round(p.autoCompleteMaxRendered)
              : DEFAULT_IDE_SETTINGS.autoCompleteMaxRendered,
          autoSaveOnBlur: p.autoSaveOnBlur !== false,
          ensureNewlineAtEofOnSave:
            typeof p.ensureNewlineAtEofOnSave === "boolean"
              ? p.ensureNewlineAtEofOnSave
              : DEFAULT_IDE_SETTINGS.ensureNewlineAtEofOnSave,
          trimTrailingWhitespaceOnSave: !!p.trimTrailingWhitespaceOnSave,
          autoApproveAgent: p.autoApproveAgent !== false,
        };
      }
    } catch {
      // ignore
    }
    return {
      uiStyle: DEFAULT_IDE_SETTINGS.uiStyle,
      sidebarFontSize: DEFAULT_IDE_SETTINGS.sidebarFontSize,
      chatFontSize: DEFAULT_IDE_SETTINGS.chatFontSize,
      terminalFontSize: DEFAULT_IDE_SETTINGS.terminalFontSize,
      tabSize: DEFAULT_IDE_SETTINGS.tabSize,
      wordWrap: DEFAULT_IDE_SETTINGS.wordWrap,
      rulerEnabled: DEFAULT_IDE_SETTINGS.rulerEnabled,
      rulerColumn: DEFAULT_IDE_SETTINGS.rulerColumn,
      autoComplete: DEFAULT_IDE_SETTINGS.autoComplete,
      autoCompleteOnTyping: DEFAULT_IDE_SETTINGS.autoCompleteOnTyping,
      autoCompleteDelayMs: DEFAULT_IDE_SETTINGS.autoCompleteDelayMs,
      autoCompleteMaxRendered: DEFAULT_IDE_SETTINGS.autoCompleteMaxRendered,
      autoSaveOnBlur: DEFAULT_IDE_SETTINGS.autoSaveOnBlur,
      ensureNewlineAtEofOnSave: DEFAULT_IDE_SETTINGS.ensureNewlineAtEofOnSave,
      trimTrailingWhitespaceOnSave: DEFAULT_IDE_SETTINGS.trimTrailingWhitespaceOnSave,
      autoApproveAgent: DEFAULT_IDE_SETTINGS.autoApproveAgent,
    };
  });

  const [settingsFilePath, setSettingsFilePath] = useState<string>("");
  const settingsFilePathRef = useRef<string>("");
  const settingsJsonLoadedRef = useRef(false);
  const settingsSaveTimerRef = useRef<number | null>(null);
  const [contentSyncSeq, setContentSyncSeq] = useState(0);
  const [splitContentSyncSeq, setSplitContentSyncSeq] = useState(0);

  useEffect(() => {
    safeSetStorage(IDE_SETTINGS_KEY, JSON.stringify(extraSettings));
  }, [extraSettings]);
  const [searchFocusSeq, setSearchFocusSeq] = useState(0);
  const [searchPresetWhere, setSearchPresetWhere] = useState<{
    glob: string;
    seq: number;
  } | null>(null);
  const [searchPresetQuery, setSearchPresetQuery] = useState<{
    query: string;
    seq: number;
  } | null>(null);
  const [treeRefreshSeq, setTreeRefreshSeq] = useState(0);
  const [filesRefreshSeq, setFilesRefreshSeq] = useState(0);
  const [gitRefreshSeq, setGitRefreshSeq] = useState(0);

  // Sidebar Context Menu & File Action Prompt Modal
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    entry: FileEntry;
    rootPath: string;
    isProjectRoot?: boolean;
  } | null>(null);
  const [tabContextMenu, setTabContextMenu] = useState<{
    x: number;
    y: number;
    path: string;
  } | null>(null);
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const tabElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const [tabDragGhost, setTabDragGhost] = useState<{
    path: string;
    name: string;
    isDirty: boolean;
    isActive: boolean;
    gitStatus?: GitDecorStatus;
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  const suppressTabClickRef = useRef(false);
  const [activeSearchHighlight, setActiveSearchHighlight] = useState<SearchHighlightSpec | null>(
    null
  );
  const [filePrompt, setFilePrompt] = useState<{
    mode: "new_file" | "new_folder" | "rename";
    targetDir: string;
    oldPath?: string;
    initialValue: string;
  } | null>(null);
  const [filePromptValue, setFilePromptValue] = useState("");

  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeTabPath, setActiveTabPath] = useState<string | null>(null);
  const sessionRestoredRef = useRef(false);

  useEffect(() => {
    if (showTerminal && !terminalEverOpened) {
      setTerminalEverOpened(true);
    }
  }, [showTerminal, terminalEverOpened]);

  useEffect(() => {
    if (!activeTabPath || activeTabPath.startsWith("untitled://")) return;
    setRecentFilePaths((prev) => {
      if (prev[0] === activeTabPath) return prev;
      const next = [activeTabPath, ...prev.filter((p) => p !== activeTabPath)].slice(0, 25);
      safeSetStorage(RECENT_FILES_KEY, JSON.stringify(next));
      return next;
    });
  }, [activeTabPath]);
  const [diffView, setDiffView] = useState<DiffViewState | null>(null);
  const [findResultsTab, setFindResultsTab] = useState<FindResultsTabState | null>(null);
  const [showingFindResults, setShowingFindResults] = useState(false);
  const [jumpTarget, setJumpTarget] = useState<EditorJumpTarget | null>(null);
  const jumpSeqRef = useRef(1);
  const handleConsumeJumpTarget = useCallback((seq: number) => {
    setJumpTarget((cur) => (cur && cur.seq === seq ? null : cur));
  }, []);
  const tabVersionSeqRef = useRef(1);
  const lspEpochRef = useRef(0);
  // Live text buffer per open tab path — updated on keystrokes WITHOUT triggering App re-renders!
  const tabBuffersRef = useRef<Map<string, string>>(new Map());
  const getTabLiveContent = useCallback((tab: OpenTab): string => {
    const live = tabBuffersRef.current.get(tab.path);
    return live !== undefined ? live : tab.content;
  }, []);
  const cursorStoreRef = useRef<CursorStore | null>(null);
  if (!cursorStoreRef.current) {
    cursorStoreRef.current = createCursorStore();
  }
  const cursorInfoRef = useRef<CursorSelectionInfo>(cursorStoreRef.current.get());
  const handleCursorChange = useCallback((info: CursorSelectionInfo) => {
    cursorInfoRef.current = info;
    cursorStoreRef.current?.set(info);
  }, []);

  // Per-path Git gutter cache (supports both Primary and Split panes with 0ms tab switch)
  const [gitHunksByPath, setGitHunksByPath] = useState<Record<string, GitLineHunk[]>>({});

  // LSP state (multi-server concurrent support + custom JSON LSP configs)
  const [customLspConfigs, setCustomLspConfigs] = useState<CustomLspConfig[]>([]);
  const customLspConfigsRef = useRef<CustomLspConfig[]>([]);
  customLspConfigsRef.current = customLspConfigs;
  const [lspServers, setLspServers] = useState<
    Record<string, { name: string; status: "starting" | "ready" | "error"; error?: string }>
  >({});
  const [diagnosticsMap, setDiagnosticsMap] = useState<Record<string, LspDiagnostic[]>>({});
  const diagnosticsByServerRef = useRef<Map<string, Record<string, LspDiagnostic[]>>>(new Map());
  const lspOpenedRef = useRef<Set<string>>(new Set());
  const lspStartingRef = useRef<Set<string>>(new Set());
  const docVersionsRef = useRef<Map<string, number>>(new Map());
  const lspChangeTimersRef = useRef<Map<string, number>>(new Map());
  const autoSaveRef = useRef<() => void>(() => {});

  // Latest-state refs to prevent stale closures and listener churn
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeTabPathRef = useRef(activeTabPath);
  activeTabPathRef.current = activeTabPath;
  const lspServersRef = useRef(lspServers);
  lspServersRef.current = lspServers;
  const workspaceDirRef = useRef(workspaceDir);
  workspaceDirRef.current = workspaceDir;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const leftSidebarRef = useRef<HTMLElement | null>(null);
  const leftTabRef = useRef(leftTab);
  leftTabRef.current = leftTab;
  const [sidebarDropDir, setSidebarDropDir] = useState<string | null>(null);
  const [lastDroppedDir, setLastDroppedDir] = useState<{ path: string; seq: number } | null>(null);
  const splitTabPathRef = useRef(splitTabPath);
  splitTabPathRef.current = splitTabPath;
  const showingFindResultsRef = useRef(showingFindResults);
  showingFindResultsRef.current = showingFindResults;
  const diffViewRef = useRef(diffView);
  diffViewRef.current = diffView;
  const extraSettingsRef = useRef(extraSettings);
  extraSettingsRef.current = extraSettings;

  // ACP / Codex / Claude state
  const [agentProvider, setAgentProvider] = useState<AgentProvider>(() => {
    const saved = safeGetStorage(AGENT_PROVIDER_KEY);
    return saved === "codex" || saved === "claude" ? saved : "antigravity";
  });
  const [queuedInlinePrompt, setQueuedInlinePrompt] = useState<{
    text: string;
    seq: number;
  } | null>(null);
  const [queuedContextRef, setQueuedContextRef] = useState<LineContextRef | null>(null);
  const [queuedAttachPath, setQueuedAttachPath] = useState<{ path: string; seq: number } | null>(
    null
  );
  const [acpStatusLabel, setAcpStatusLabel] = useState("Idle");
  const [acpConnected, setAcpConnected] = useState(false);
  const [modelQuota, setModelQuota] = useState<ModelQuotaSummary | null>(null);
  const [accountQuota, setAccountQuota] = useState<AccountQuotaResponse | null>(null);
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [quotaPopoverOpen, setQuotaPopoverOpen] = useState(false);
  const quotaPopoverRef = useRef<HTMLDivElement>(null);
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [appVersion, setAppVersion] = useState("0.1.0");
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>("idle");
  const [updateInfo, setUpdateInfo] = useState<AvailableUpdateInfo | null>(null);
  const [updateProgressPct, setUpdateProgressPct] = useState(0);
  const [updateDownloadedBytes, setUpdateDownloadedBytes] = useState(0);
  const [updateTotalBytes, setUpdateTotalBytes] = useState(0);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const pendingUpdateRef = useRef<Update | null>(null);
  const checkingUpdateRef = useRef(false);
  const lastUpdateCheckAtRef = useRef(0);
  const updateStatusRef = useRef<UpdateStatus>(updateStatus);
  updateStatusRef.current = updateStatus;
  const updateInfoRef = useRef<AvailableUpdateInfo | null>(updateInfo);
  updateInfoRef.current = updateInfo;
  const [depsList, setDepsList] = useState<DepStatus[]>([]);
  const [depsLoading, setDepsLoading] = useState(false);
  const [depsInstalling, setDepsInstalling] = useState(false);
  const [activeInstallDepId, setActiveInstallDepId] = useState<string | null>(null);
  const [depsLogs, setDepsLogs] = useState<string[]>([]);
  const autoSetupTriggeredRef = useRef(false);
  const [acpReconnectSeq, setAcpReconnectSeq] = useState(0);
  const [defPicker, setDefPicker] = useState<{
    symbol: string;
    defs: SymbolDefinition[];
  } | null>(null);
  const navBackRef = useRef<Array<{ path: string; line: number }>>([]);
  const navForwardRef = useRef<Array<{ path: string; line: number }>>([]);
  const [toast, setToast] = useState<string | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const showToast = useCallback((msg: string) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToast(msg);
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast((curr) => (curr === msg ? null : curr));
    }, 2400);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      for (const timerId of lspChangeTimersRef.current.values()) {
        window.clearTimeout(timerId);
      }
      lspChangeTimersRef.current.clear();
      for (const timerId of gutterTimersRef.current.values()) {
        window.clearTimeout(timerId);
      }
      gutterTimersRef.current.clear();
    };
  }, []);

  // Native Finder/Explorer drag-and-drop into the left folder sidebar
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    const resolveSidebarDropDir = (pos: { x: number; y: number } | undefined): string | null => {
      if (!pos || leftTabRef.current !== "files" || projectsRef.current.length === 0) return null;
      const sidebar = leftSidebarRef.current;
      if (!sidebar) return null;
      const { x, y } = dragDropPositionToCss(pos);
      const rect = sidebar.getBoundingClientRect();
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return null;
      const hit = document.elementFromPoint(x, y)?.closest?.("[data-drop-dir]");
      const attrDir = hit?.getAttribute("data-drop-dir");
      if (attrDir) return attrDir;
      return workspaceDirRef.current || projectsRef.current[0] || null;
    };

    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "enter" || event.payload.type === "over") {
          setSidebarDropDir(resolveSidebarDropDir(event.payload.position));
        } else if (event.payload.type === "drop") {
          const targetDir = resolveSidebarDropDir(event.payload.position);
          setSidebarDropDir(null);
          if (targetDir && event.payload.paths?.length) {
            const paths = event.payload.paths;
            void copyPathsToDir(paths, targetDir)
              .then((res) => {
                const ownerProj = projectsRef.current.find((p) =>
                  isSameOrSubpathOf(targetDir, p)
                );
                if (ownerProj) {
                  setCollapsedProjects((prev) =>
                    prev[ownerProj] ? { ...prev, [ownerProj]: false } : prev
                  );
                }
                setLastDroppedDir((prev) => ({
                  path: targetDir,
                  seq: (prev?.seq ?? 0) + 1,
                }));
                setTreeRefreshSeq((n) => n + 1);
                setFilesRefreshSeq((n) => n + 1);
                setGitRefreshSeq((n) => n + 1);
                const folderName = pathBasename(targetDir) || targetDir;
                if (res.copied.length > 0) {
                  showToast(`Đã lưu ${res.copied.length} mục vào ${folderName}`);
                } else if (res.skipped.length > 0) {
                  showToast("File đã nằm trong thư mục này");
                }
              })
              .catch((err) => {
                showToast(`Không thể lưu file: ${String(err)}`);
              });
          }
        } else {
          setSidebarDropDir(null);
        }
      })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // ignore if webview drag listener unavailable
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [showToast]);

  useEffect(() => {
    safeSetStorage(PROJECTS_STORAGE_KEY, JSON.stringify(projects));
  }, [projects]);

  useEffect(() => {
    safeSetStorage(ACTIVE_PROJECT_KEY, workspaceDir);
  }, [workspaceDir]);

  useEffect(() => {
    safeSetStorage(THEME_STORAGE_KEY, themeName);
  }, [themeName]);

  useEffect(() => {
    if (!themeMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (themeMenuRef.current && !themeMenuRef.current.contains(e.target as Node)) {
        setThemeMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [themeMenuOpen]);

  useEffect(() => {
    if (!projectMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (projectMenuRef.current && !projectMenuRef.current.contains(e.target as Node)) {
        setProjectMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setProjectMenuOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [projectMenuOpen]);

  useEffect(() => {
    safeSetStorage(FONT_SIZE_KEY, String(fontSize));
  }, [fontSize]);

  const quotaReqSeqRef = useRef(0);
  const lastQuotaFetchAtRef = useRef(0);

  useEffect(() => {
    safeSetStorage(AGENT_PROVIDER_KEY, agentProvider);
    quotaReqSeqRef.current += 1;
    setAccountQuota(null);
  }, [agentProvider]);

  const startPaneResize = useCallback(
    (side: "left" | "right" | "terminal", e: React.MouseEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      window.getSelection()?.removeAllRanges();
      document.body.classList.add(
        "pane-resizing",
        side === "terminal" ? "pane-resizing-row" : "pane-resizing-col"
      );
      setResizingSide(side);
    },
    []
  );

  // Smooth zero-rerender drag resize for left sidebar, right Agent chat panel, and bottom Terminal drawer
  useEffect(() => {
    if (!resizingSide) return;
    const shell = ideShellRef.current;
    let rafId = 0;
    let hasMoved = false;
    let latestX = 0;
    let latestY = 0;

    const applyFrame = () => {
      rafId = 0;
      if (!shell) return;
      if (resizingSide === "left") {
        const next = Math.max(180, Math.min(520, latestX));
        leftWidthRef.current = next;
        shell.style.setProperty("--left-sidebar-width", `${next}px`);
      } else if (resizingSide === "right") {
        const maxRight = Math.max(280, window.innerWidth - 360);
        const next = Math.max(280, Math.min(maxRight, window.innerWidth - latestX));
        rightWidthRef.current = next;
        shell.style.setProperty("--right-sidebar-width", `${next}px`);
      } else if (resizingSide === "terminal") {
        const maxTerm = Math.max(130, Math.floor(window.innerHeight * 0.65));
        const next = Math.max(130, Math.min(maxTerm, window.innerHeight - latestY - 24));
        terminalHeightRef.current = next;
        shell.style.setProperty("--terminal-drawer-height", `${next}px`);
      }
    };

    const onMouseMove = (e: MouseEvent) => {
      e.preventDefault();
      hasMoved = true;
      latestX = e.clientX;
      latestY = e.clientY;
      if (!rafId) {
        rafId = window.requestAnimationFrame(applyFrame);
      }
    };

    const finishResize = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (hasMoved) {
        applyFrame();
      }
      document.body.classList.remove("pane-resizing", "pane-resizing-col", "pane-resizing-row");
      if (resizingSide === "left") {
        setLeftWidth(leftWidthRef.current);
        safeSetStorage(LEFT_WIDTH_KEY, String(leftWidthRef.current));
      } else if (resizingSide === "right") {
        setRightWidth(rightWidthRef.current);
        safeSetStorage(RIGHT_WIDTH_KEY, String(rightWidthRef.current));
      } else if (resizingSide === "terminal") {
        setTerminalHeight(terminalHeightRef.current);
      }
      setResizingSide(null);
      window.dispatchEvent(new Event("matchbox-pane-resize-end"));
    };

    document.body.classList.add(
      "pane-resizing",
      resizingSide === "terminal" ? "pane-resizing-row" : "pane-resizing-col"
    );
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", finishResize);
    window.addEventListener("blur", finishResize);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      document.body.classList.remove("pane-resizing", "pane-resizing-col", "pane-resizing-row");
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", finishResize);
      window.removeEventListener("blur", finishResize);
    };
  }, [resizingSide]);

  // Keep active workspaceDir consistent with projects list
  useEffect(() => {
    if (projects.length > 0 && (!workspaceDir || !projects.includes(workspaceDir))) {
      setWorkspaceDir(projects[0]);
    } else if (projects.length === 0 && workspaceDir) {
      setWorkspaceDir("");
    }
  }, [projects, workspaceDir]);

  const allProjectDirs = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const dir of [...projects, workspaceDir]) {
      if (!dir) continue;
      const key = stripTrailingSep(dir);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(dir);
    }
    return out;
  }, [projects, workspaceDir]);
  const allProjectDirsRef = useRef<string[]>(allProjectDirs);
  allProjectDirsRef.current = allProjectDirs;

  const computeProjectLabels = useCallback((validDirs: string[]) => {
    const baseCounts = new Map<string, number>();
    for (const dir of validDirs) {
      const b = pathBasename(dir);
      baseCounts.set(b, (baseCounts.get(b) || 0) + 1);
    }
    const labels = new Map<string, string>();
    for (const dir of validDirs) {
      const b = pathBasename(dir);
      if ((baseCounts.get(b) || 0) > 1) {
        const parent = pathBasename(pathDirname(dir));
        labels.set(dir, parent ? `${parent}/${b}` : b);
      } else {
        labels.set(dir, b);
      }
    }
    return labels;
  }, []);

  const filesReqSeqRef = useRef(0);
  const rootReqSeqRef = useRef<Map<string, number>>(new Map());
  const lastFilesRefreshAtRef = useRef(0);
  const watcherActiveRef = useRef(false);
  const lastInternalSaveRef = useRef<{ path: string; at: number }>({ path: "", at: 0 });
  const workspaceFilesByRootRef = useRef<Map<string, QuickOpenEntry[]>>(new Map());
  const workspaceFilesSetRef = useRef<Set<string>>(new Set());

  const normIndexPathKey = useCallback((p: string) => {
    const clean = stripTrailingSep(p).replace(/\\/g, "/");
    return isMac ? clean : clean.toLowerCase();
  }, []);

  const commitWorkspaceFilesFromCache = useCallback(
    (validDirs: string[]) => {
      const seen = new Set<string>();
      const merged: QuickOpenEntry[] = [];
      for (const dir of validDirs) {
        const bucket = workspaceFilesByRootRef.current.get(dir);
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const item = bucket[i];
          const key = normIndexPathKey(item.absPath);
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(item);
          }
        }
      }
      workspaceFilesSetRef.current = seen;
      setWorkspaceFiles(merged);
    },
    [normIndexPathKey]
  );

  const refreshWorkspaceFiles = useCallback(
    async (dirs: string[], onlyRoots?: string[]) => {
      const validDirs = dirs.filter(Boolean);
      if (validDirs.length === 0) {
        workspaceFilesByRootRef.current.clear();
        workspaceFilesSetRef.current.clear();
        rootReqSeqRef.current.clear();
        setWorkspaceFiles([]);
        return;
      }

      const targets =
        onlyRoots && onlyRoots.length > 0
          ? validDirs.filter((d) => onlyRoots.some((r) => isSamePath(d, r)))
          : validDirs;
      if (targets.length === 0) return;

      const isScoped = Boolean(onlyRoots && onlyRoots.length > 0);
      const seq = ++filesReqSeqRef.current;
      for (const dir of targets) {
        rootReqSeqRef.current.set(dir, seq);
      }
      lastFilesRefreshAtRef.current = Date.now();

      try {
        const labels = computeProjectLabels(validDirs);

        const scanned = await Promise.all(
          targets.map(async (dir) => {
            try {
              const list = await listWorkspaceFiles(dir);
              const projName = labels.get(dir) || pathBasename(dir);
              const entries = list.map<QuickOpenEntry>((relPath) => ({
                absPath: joinPath(dir, relPath),
                relPath,
                projectName: projName,
              }));
              return { dir, entries };
            } catch {
              return { dir, entries: [] as QuickOpenEntry[] };
            }
          })
        );

        if (!isScoped) {
          const validSet = new Set(validDirs);
          for (const key of Array.from(workspaceFilesByRootRef.current.keys())) {
            if (!validSet.has(key)) {
              workspaceFilesByRootRef.current.delete(key);
              rootReqSeqRef.current.delete(key);
            }
          }
        }

        let appliedAny = false;
        for (const { dir, entries } of scanned) {
          if (rootReqSeqRef.current.get(dir) !== seq) continue;
          workspaceFilesByRootRef.current.set(dir, entries);
          appliedAny = true;
        }
        if (appliedAny) {
          commitWorkspaceFilesFromCache(allProjectDirsRef.current.filter(Boolean));
        }
      } catch {
        // ignore transient errors
      }
    },
    [computeProjectLabels, commitWorkspaceFilesFromCache]
  );

  useEffect(() => {
    void refreshWorkspaceFiles(allProjectDirs);
  }, [allProjectDirs, filesRefreshSeq, refreshWorkspaceFiles]);

  // Keep OS-level File Watcher (FSEvents on macOS / ReadDirectoryChangesW on Windows) synced with open projects
  useEffect(() => {
    let cancelled = false;
    void watchWorkspaceDirs(allProjectDirs)
      .then((count) => {
        if (!cancelled) watcherActiveRef.current = count > 0;
      })
      .catch(() => {
        if (!cancelled) watcherActiveRef.current = false;
      });
    return () => {
      cancelled = true;
    };
  }, [allProjectDirs]);

  const gitMetaReqSeqRef = useRef(0);
  const refreshGitMeta = useCallback(async (dirs: string[]) => {
    const seq = ++gitMetaReqSeqRef.current;
    const validDirs = dirs.filter(Boolean);
    if (validDirs.length === 0) {
      setGitByProject({});
      return;
    }
    try {
      const results = await Promise.all(
        validDirs.map(async (dir) => {
          try {
            const [status, changed] = await Promise.all([
              getGitStatus(dir),
              gitChangedFiles(dir),
            ]);
            const { fileMap, dirtyDirs } = buildGitDecorations(dir, changed);
            return { dir, state: { status, changed, fileMap, dirtyDirs } as ProjectGitState };
          } catch {
            return {
              dir,
              state: {
                status: EMPTY_GIT_STATUS,
                changed: [],
                fileMap: EMPTY_GIT_MAP,
                dirtyDirs: EMPTY_DIR_SET,
              } as ProjectGitState,
            };
          }
        })
      );
      if (seq !== gitMetaReqSeqRef.current) return;
      const next: Record<string, ProjectGitState> = {};
      for (const item of results) {
        next[item.dir] = item.state;
      }
      setGitByProject(next);
    } catch {
      // ignore non-git or transient errors
    }
  }, []);

  useEffect(() => {
    void refreshGitMeta(allProjectDirs);
  }, [allProjectDirs, gitRefreshSeq, refreshGitMeta]);

  const gitStatus = (workspaceDir && gitByProject[workspaceDir]?.status) || EMPTY_GIT_STATUS;
  const { mergedGitFileMap, mergedGitFileMapLower } = useMemo(() => {
    const exact: Record<string, GitDecorStatus> = {};
    const lower: Record<string, GitDecorStatus> = {};
    for (const st of Object.values(gitByProject)) {
      for (const [k, v] of Object.entries(st.fileMap)) {
        exact[k] = v;
        if (!isMac) {
          lower[k.toLowerCase()] = v;
        }
      }
    }
    return { mergedGitFileMap: exact, mergedGitFileMapLower: lower };
  }, [gitByProject]);
  const lookupGitDecor = useCallback(
    (absPath: string): GitDecorStatus | undefined =>
      mergedGitFileMap[absPath] ?? (!isMac ? mergedGitFileMapLower[absPath.toLowerCase()] : undefined),
    [mergedGitFileMap, mergedGitFileMapLower]
  );

  const refreshCustomLspConfigs = useCallback(async (dir?: string) => {
    try {
      const targetDir = dir !== undefined ? dir : workspaceDirRef.current;
      const list = await lspListConfigs(targetDir || undefined);
      setCustomLspConfigs(list);
      customLspConfigsRef.current = list;
      return list;
    } catch {
      return customLspConfigsRef.current;
    }
  }, []);

  const restartAllLspServers = useCallback(
    async (silent = false) => {
      lspEpochRef.current += 1;
      lspOpenedRef.current.clear();
      lspStartingRef.current.clear();
      diagnosticsByServerRef.current.clear();
      for (const timerId of lspChangeTimersRef.current.values()) {
        window.clearTimeout(timerId);
      }
      lspChangeTimersRef.current.clear();
      setDiagnosticsMap({});
      setLspServers({});
      await lspStopAll().catch(() => {});
      await refreshCustomLspConfigs();
      if (!silent) {
        showToast("Đã khởi động lại LSP");
      }
    },
    [refreshCustomLspConfigs, showToast]
  );

  useEffect(() => {
    void refreshCustomLspConfigs(workspaceDir);
  }, [workspaceDir, refreshCustomLspConfigs]);

  // Listen to LSP publishDiagnostics events (merge per serverKey so spellcheck + TS/Ruby coexist cleanly)
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onLspDiagnostics((payload) => {
      if (disposed) return;
      const serverKey = payload.serverKey || "__default__";
      let perFile = diagnosticsByServerRef.current.get(payload.path);
      if (!perFile) {
        perFile = {};
        diagnosticsByServerRef.current.set(payload.path, perFile);
      }
      if (payload.diagnostics.length === 0) {
        delete perFile[serverKey];
      } else {
        perFile[serverKey] = payload.diagnostics;
      }
      const merged: LspDiagnostic[] = [];
      for (const arr of Object.values(perFile)) {
        for (const d of arr) merged.push(d);
      }
      if (Object.keys(perFile).length === 0) {
        diagnosticsByServerRef.current.delete(payload.path);
      }
      setDiagnosticsMap((prev) => {
        if (merged.length === 0 && !(payload.path in prev)) return prev;
        if (merged.length === 0) {
          const next = { ...prev };
          delete next[payload.path];
          return next;
        }
        return {
          ...prev,
          [payload.path]: merged,
        };
      });
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const prunePaths = useCallback((predicate: (p: string) => boolean) => {
    for (const p of Array.from(diagnosticsByServerRef.current.keys())) {
      if (predicate(p)) diagnosticsByServerRef.current.delete(p);
    }
    setDiagnosticsMap((prev) => {
      let changed = false;
      const next: Record<string, LspDiagnostic[]> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (predicate(k)) {
          changed = true;
        } else {
          next[k] = v;
        }
      }
      return changed ? next : prev;
    });
    setPreviewModeByPath((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (predicate(k)) {
          changed = true;
        } else {
          next[k] = v;
        }
      }
      return changed ? next : prev;
    });
    for (const entryKey of Array.from(lspOpenedRef.current)) {
      const sepIdx = entryKey.indexOf("::");
      const p = sepIdx >= 0 ? entryKey.slice(sepIdx + 2) : entryKey;
      if (predicate(p)) lspOpenedRef.current.delete(entryKey);
    }
    for (const p of Array.from(docVersionsRef.current.keys())) {
      if (predicate(p)) docVersionsRef.current.delete(p);
    }
    for (const [entryKey, timerId] of Array.from(lspChangeTimersRef.current.entries())) {
      const sepIdx = entryKey.indexOf("::");
      const p = sepIdx >= 0 ? entryKey.slice(sepIdx + 2) : entryKey;
      if (predicate(p)) {
        window.clearTimeout(timerId);
        lspChangeTimersRef.current.delete(entryKey);
      }
    }
    for (const [p, timerId] of Array.from(gutterTimersRef.current.entries())) {
      if (predicate(p)) {
        window.clearTimeout(timerId);
        gutterTimersRef.current.delete(p);
      }
    }
    for (const p of Array.from(gutterReqSeqByPathRef.current.keys())) {
      if (predicate(p)) gutterReqSeqByPathRef.current.delete(p);
    }
    setGitHunksByPath((prev) => {
      let changed = false;
      const next: Record<string, GitLineHunk[]> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (predicate(k)) {
          changed = true;
        } else {
          next[k] = v;
        }
      }
      return changed ? next : prev;
    });
    for (const p of Array.from(tabBuffersRef.current.keys())) {
      if (predicate(p)) {
        tabBuffersRef.current.delete(p);
      }
    }
    evictEditorSnapshotsWhere(predicate);
  }, []);

  const ensureLspForFile = useCallback(
    async (filePath: string, content: string, docVersion: number) => {
      const dir =
        projectsRef.current.find((p) => isSubpathOf(filePath, p)) || workspaceDirRef.current;
      if (!dir) return;
      const targets = detectLspTargets(filePath, customLspConfigsRef.current);
      if (targets.length === 0) return;

      await Promise.all(
        targets.map(async (target) => {
          const key = target.serverKey;
          const openedKey = `${key}::${filePath}`;
          const current = lspServersRef.current[key];

          if (!current && !lspStartingRef.current.has(key)) {
            const epoch = lspEpochRef.current;
            lspStartingRef.current.add(key);
            setLspServers((prev) => ({
              ...prev,
              [key]: { name: target.serverName, status: "starting" },
            }));
            try {
              const st = await lspStart(dir, key);
              if (
                epoch !== lspEpochRef.current ||
                (workspaceDirRef.current !== dir &&
                  !projectsRef.current.some((p) => isSamePath(p, dir)))
              ) {
                return;
              }
              setLspServers((prev) => ({
                ...prev,
                [key]: { name: st.serverName, status: "ready" },
              }));
              if (!lspOpenedRef.current.has(openedKey)) {
                lspOpenedRef.current.add(openedKey);
                const liveText = tabBuffersRef.current.get(filePath) ?? content;
                const liveVer = docVersionsRef.current.get(filePath) ?? docVersion;
                await lspDidOpen(key, filePath, target.languageId, liveText, liveVer);
              }
            } catch (err) {
              if (epoch !== lspEpochRef.current) return;
              setLspServers((prev) => ({
                ...prev,
                [key]: { name: target.serverName, status: "error", error: String(err) },
              }));
            } finally {
              lspStartingRef.current.delete(key);
            }
            return;
          }

          if (current?.status === "ready" && !lspOpenedRef.current.has(openedKey)) {
            const pendingTimer = lspChangeTimersRef.current.get(openedKey);
            if (pendingTimer !== undefined) {
              window.clearTimeout(pendingTimer);
              lspChangeTimersRef.current.delete(openedKey);
            }
            lspOpenedRef.current.add(openedKey);
            const liveText = tabBuffersRef.current.get(filePath) ?? content;
            const liveVer = docVersionsRef.current.get(filePath) ?? docVersion;
            try {
              await lspDidOpen(key, filePath, target.languageId, liveText, liveVer);
            } catch {
              // ignore
            }
          }
        })
      );
    },
    []
  );

  const flushLspForFile = useCallback(
    async (targetPath: string, liveContent: string) => {
      const targets = detectLspTargets(targetPath, customLspConfigsRef.current);
      if (targets.length === 0) return;

      await Promise.all(
        targets.map(async (target) => {
          const key = target.serverKey;
          if (lspServersRef.current[key]?.status !== "ready") return;
          const openedKey = `${key}::${targetPath}`;
          const pendingTimer = lspChangeTimersRef.current.get(openedKey);
          if (pendingTimer !== undefined) {
            window.clearTimeout(pendingTimer);
            lspChangeTimersRef.current.delete(openedKey);
          }
          if (!lspOpenedRef.current.has(openedKey)) {
            const ver = docVersionsRef.current.get(targetPath) ?? 1;
            lspOpenedRef.current.add(openedKey);
            try {
              await lspDidOpen(key, targetPath, target.languageId, liveContent, ver);
            } catch {
              // ignore
            }
            return;
          }
          if (pendingTimer !== undefined) {
            const nextVer = (docVersionsRef.current.get(targetPath) ?? 1) + 1;
            docVersionsRef.current.set(targetPath, nextVer);
            try {
              await lspDidChange(key, targetPath, liveContent, nextVer);
            } catch {
              // ignore
            }
          }
        })
      );
    },
    []
  );

  const switchActiveProject = useCallback((dir: string) => {
    if (dir === workspaceDirRef.current) return;
    lspEpochRef.current += 1;
    void lspStopAll().catch(() => {});
    lspOpenedRef.current.clear();
    lspStartingRef.current.clear();
    docVersionsRef.current.clear();
    diagnosticsByServerRef.current.clear();
    for (const timerId of lspChangeTimersRef.current.values()) {
      window.clearTimeout(timerId);
    }
    lspChangeTimersRef.current.clear();
    setLspServers({});
    setDiagnosticsMap({});
    setDiffView(null);
    setWorkspaceDir(dir);
    setGitRefreshSeq((n) => n + 1);
  }, []);

  const selectActiveProject = useCallback(
    (dir: string) => {
      if (!dir) return;
      switchActiveProject(dir);
      setCollapsedProjects(() => {
        const next: Record<string, boolean> = {};
        for (const p of projectsRef.current) {
          next[p] = p !== dir;
        }
        next[dir] = false;
        return next;
      });
      setProjectMenuOpen(false);
    },
    [switchActiveProject]
  );

  const addProjectFolder = useCallback(async () => {
    try {
      const startDir = workspaceDirRef.current || (await defaultWorkspaceDir());
      const picked = await pickWorkspaceFolder(startDir);
      if (!picked) return;
      setProjects((prev) => (prev.includes(picked) ? prev : [...prev, picked]));
      setCollapsedProjects((prev) => ({ ...prev, [picked]: false }));
      switchActiveProject(picked);
      setTreeRefreshSeq((n) => n + 1);
      setFilesRefreshSeq((n) => n + 1);
    } catch (err) {
      showToast(String(err));
    }
  }, [switchActiveProject, showToast]);

  const removeProjectFolder = (dir: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const nextProjects = projects.filter((p) => p !== dir);
    setProjects(nextProjects);
    setTabs((prev) => prev.filter((t) => !isSubpathOf(t.path, dir)));
    prunePaths((p) => isSubpathOf(p, dir));
    if (activeTabPath && isSubpathOf(activeTabPath, dir)) {
      setActiveTabPath(null);
    }
    if (workspaceDir === dir) {
      const nextDir = nextProjects[0] || "";
      switchActiveProject(nextDir);
    }
  };

  const reorderProjects = useCallback(
    (updater: (prev: string[]) => string[]) => {
      setProjects((prev) => {
        const next = updater(prev);
        if (next !== prev) {
          safeSetStorage(PROJECTS_STORAGE_KEY, JSON.stringify(next));
        }
        return next;
      });
    },
    []
  );

  const moveProjectByOffset = useCallback(
    (projDir: string, delta: -1 | 1, e?: React.MouseEvent) => {
      e?.stopPropagation();
      reorderProjects((prev) => {
        const idx = prev.indexOf(projDir);
        if (idx === -1) return prev;
        const targetIdx = idx + delta;
        if (targetIdx < 0 || targetIdx >= prev.length) return prev;
        const next = [...prev];
        const [item] = next.splice(idx, 1);
        next.splice(targetIdx, 0, item);
        return next;
      });
    },
    [reorderProjects]
  );

  const moveProjectToTop = useCallback(
    (projDir: string) => {
      reorderProjects((prev) => {
        const idx = prev.indexOf(projDir);
        if (idx <= 0) return prev;
        const next = [...prev];
        const [item] = next.splice(idx, 1);
        next.unshift(item);
        return next;
      });
    },
    [reorderProjects]
  );

  const dropProjectAt = useCallback(
    (fromDir: string, toDir: string, position: "above" | "below") => {
      if (!fromDir || !toDir || fromDir === toDir) return;
      reorderProjects((prev) => {
        const fromIdx = prev.indexOf(fromDir);
        const toIdx = prev.indexOf(toDir);
        if (fromIdx === -1 || toIdx === -1) return prev;
        const next = [...prev];
        const [item] = next.splice(fromIdx, 1);
        let insertIdx = next.indexOf(toDir);
        if (insertIdx === -1) return prev;
        if (position === "below") insertIdx += 1;
        next.splice(insertIdx, 0, item);
        return next;
      });
    },
    [reorderProjects]
  );

  const openFile = useCallback(
    async (
      absPath: string,
      line?: number,
      ownerProject?: string,
      forceText = false,
      endLine?: number,
      col?: number
    ) => {
      if (activeTabPathRef.current && activeTabPathRef.current !== absPath) {
        flushAllPendingEditorChanges();
        autoSaveRef.current();
      }
      setDiffView(null);
      setShowingFindResults(false);
      if (ownerProject && ownerProject !== workspaceDirRef.current) {
        switchActiveProject(ownerProject);
      }

      const existing = tabsRef.current.find((t) => isSamePath(t.path, absPath));
      if (existing && !(forceText && (existing.isImageTab || existing.isMediaTab))) {
        setActiveTabPath(existing.path);
        if (!existing.isImageTab && !existing.isMediaTab) {
          if (line && line > 0) {
            setPreviewModeByPath((prev) =>
              prev[existing.path] ? { ...prev, [existing.path]: false } : prev
            );
            setJumpTarget({ path: existing.path, line, endLine, col, seq: ++jumpSeqRef.current });
          }
          setEditorFocusSeq((s) => s + 1);
          void ensureLspForFile(existing.path, getTabLiveContent(existing), existing.docVersion);
        }
        return;
      }

      try {
        const name = pathBasename(absPath) || absPath;
        if (!forceText && isImageFilePath(absPath)) {
          const meta = await getFileMeta(absPath);
          const newTab: OpenTab = {
            path: absPath,
            name,
            content: "",
            savedContent: "",
            isDirty: false,
            mtime: meta.mtime,
            version: ++tabVersionSeqRef.current,
            docVersion: 1,
            isImageTab: true,
            imageMimeType: inferImageMimeType(absPath, meta.mimeType),
            imageSizeBytes: meta.sizeBytes,
          };
          setTabs((prev) => {
            const filtered = prev.filter((t) => !isSamePath(t.path, absPath));
            return [...filtered, newTab];
          });
          setActiveTabPath(absPath);
          return;
        }

        if (!forceText && isMediaOrBinaryPath(absPath)) {
          const meta = await getFileMeta(absPath);
          const newTab: OpenTab = {
            path: absPath,
            name,
            content: "",
            savedContent: "",
            isDirty: false,
            mtime: meta.mtime,
            version: ++tabVersionSeqRef.current,
            docVersion: 1,
            isMediaTab: true,
            mediaKind: meta.kind,
            mediaMimeType: meta.mimeType,
            mediaSizeBytes: meta.sizeBytes,
          };
          setTabs((prev) => {
            const filtered = prev.filter((t) => !isSamePath(t.path, absPath));
            return [...filtered, newTab];
          });
          setActiveTabPath(absPath);
          return;
        }

        try {
          const res = await readFileText(absPath);
          const normalizedText = res.content.replace(/\r\n/g, "\n");
          docVersionsRef.current.set(absPath, 1);
          tabBuffersRef.current.set(absPath, normalizedText);
          const newTab: OpenTab = {
            path: absPath,
            name,
            content: normalizedText,
            savedContent: normalizedText,
            isDirty: false,
            mtime: res.mtime,
            version: ++tabVersionSeqRef.current,
            docVersion: 1,
          };
          setTabs((prev) => {
            const filtered = prev.filter((t) => !isSamePath(t.path, absPath));
            return [...filtered, newTab];
          });
          setActiveTabPath(absPath);
          if (line && line > 0) {
            setPreviewModeByPath((prev) =>
              prev[absPath] ? { ...prev, [absPath]: false } : prev
            );
            setJumpTarget({ path: absPath, line, endLine, col, seq: ++jumpSeqRef.current });
          }
          setEditorFocusSeq((s) => s + 1);
          void ensureLspForFile(absPath, normalizedText, 1);
        } catch (textErr) {
          // Fallback gracefully to MediaViewer for any unknown binary file
          if (!forceText && String(textErr).toLowerCase().includes("binary")) {
            const meta = await getFileMeta(absPath);
            const newTab: OpenTab = {
              path: absPath,
              name,
              content: "",
              savedContent: "",
              isDirty: false,
              mtime: meta.mtime,
              version: ++tabVersionSeqRef.current,
              docVersion: 1,
              isMediaTab: true,
              mediaKind: meta.kind,
              mediaMimeType: meta.mimeType,
              mediaSizeBytes: meta.sizeBytes,
            };
            setTabs((prev) => {
              const filtered = prev.filter((t) => !isSamePath(t.path, absPath));
              return [...filtered, newTab];
            });
            setActiveTabPath(absPath);
            return;
          }
          throw textErr;
        }
      } catch (err) {
        showToast(String(err));
      }
    },
    [showToast, ensureLspForFile, switchActiveProject, getTabLiveContent]
  );

  const recordClosedTab = useCallback((tab: OpenTab, line?: number) => {
    if (tab.isUntitled || tab.path.startsWith("untitled://")) return;
    const hist = closedTabsHistoryRef.current;
    const existingIdx = hist.findIndex((item) => item.path === tab.path);
    if (existingIdx !== -1) hist.splice(existingIdx, 1);
    hist.push({ path: tab.path, line });
    if (hist.length > 30) {
      hist.splice(0, hist.length - 30);
    }
  }, []);

  const reopenLastClosedTab = useCallback(() => {
    const openSet = new Set(tabsRef.current.map((t) => t.path));
    const hist = closedTabsHistoryRef.current;
    while (hist.length > 0) {
      const entry = hist.pop();
      if (!entry) break;
      if (openSet.has(entry.path)) continue;
      void openFile(entry.path, entry.line);
      return;
    }
  }, [openFile]);

  const closeTab = useCallback(
    (path: string, e?: React.MouseEvent) => {
      e?.stopPropagation();
      const prev = tabsRef.current;
      const idx = prev.findIndex((t) => t.path === path);
      const closing = idx >= 0 ? prev[idx] : null;
      if (closing) {
        const line = activeTabPathRef.current === path ? cursorInfoRef.current.line : undefined;
        recordClosedTab(closing, line);
      }
      const next = prev.filter((t) => t.path !== path);
      const fallback =
        activeTabPathRef.current === path
          ? next[Math.max(0, idx - 1)]?.path ?? null
          : undefined;
      setTabs((curr) => curr.filter((t) => t.path !== path));
      if (fallback !== undefined) {
        setActiveTabPath(fallback);
      }
      prunePaths((p) => p === path);
    },
    [prunePaths, recordClosedTab]
  );

  const closeTabsWhere = useCallback(
    (
      shouldClose: (tab: OpenTab, index: number, all: OpenTab[]) => boolean,
      preferredActivePath?: string | null
    ) => {
      const prev = tabsRef.current;
      const toClose = prev.filter((t, i) => shouldClose(t, i, prev));
      if (toClose.length === 0) return;
      for (const tab of toClose) {
        const line = activeTabPathRef.current === tab.path ? cursorInfoRef.current.line : undefined;
        recordClosedTab(tab, line);
      }
      const closedSet = new Set(toClose.map((t) => t.path));
      const remaining = prev.filter((t) => !closedSet.has(t.path));
      const curActive = activeTabPathRef.current;
      const oldActiveIdx = curActive ? prev.findIndex((t) => t.path === curActive) : -1;

      setTabs(remaining);
      if (preferredActivePath && remaining.some((t) => t.path === preferredActivePath)) {
        setActiveTabPath(preferredActivePath);
      } else if (curActive && closedSet.has(curActive)) {
        const nextActive =
          remaining.length === 0
            ? null
            : remaining[Math.min(Math.max(0, oldActiveIdx), remaining.length - 1)]?.path ??
              remaining[0].path;
        setActiveTabPath(nextActive);
      }
      prunePaths((p) => closedSet.has(p));
    },
    [prunePaths, recordClosedTab]
  );

  const closeOtherTabs = useCallback(
    (path: string) => {
      closeTabsWhere((t) => t.path !== path, path);
    },
    [closeTabsWhere]
  );

  const closeTabsToLeft = useCallback(
    (path: string) => {
      const idx = tabsRef.current.findIndex((t) => t.path === path);
      if (idx <= 0) return;
      closeTabsWhere((_t, i) => i < idx, activeTabPathRef.current && tabsRef.current.findIndex((t) => t.path === activeTabPathRef.current) < idx ? path : undefined);
    },
    [closeTabsWhere]
  );

  const closeTabsToRight = useCallback(
    (path: string) => {
      const idx = tabsRef.current.findIndex((t) => t.path === path);
      if (idx < 0 || idx >= tabsRef.current.length - 1) return;
      closeTabsWhere((_t, i) => i > idx, activeTabPathRef.current && tabsRef.current.findIndex((t) => t.path === activeTabPathRef.current) > idx ? path : undefined);
    },
    [closeTabsWhere]
  );

  const closeSavedTabs = useCallback(() => {
    flushAllPendingEditorChanges();
    closeTabsWhere((t) => !t.isDirty && getTabLiveContent(t) === t.savedContent);
  }, [closeTabsWhere, getTabLiveContent]);

  const closeAllTabs = useCallback(() => {
    closeTabsWhere(() => true);
  }, [closeTabsWhere]);

  // Keep active tab scrolled into view whenever opening/switching tabs
  useEffect(() => {
    const container = tabsScrollRef.current;
    if (!container) return;
    if (diffView) return;
    const raf = window.requestAnimationFrame(() => {
      if (showingFindResults) {
        container.scrollLeft = 0;
        return;
      }
      if (!activeTabPath) return;
      const tabEl = tabElsRef.current.get(activeTabPath);
      if (!tabEl) return;
      const containerRect = container.getBoundingClientRect();
      const tabRect = tabEl.getBoundingClientRect();
      const tabLeft = tabRect.left - containerRect.left + container.scrollLeft;
      const tabRight = tabLeft + tabRect.width;
      const viewLeft = container.scrollLeft;
      const viewRight = viewLeft + container.clientWidth;
      const pad = 12;
      if (tabLeft < viewLeft + pad) {
        container.scrollLeft = Math.max(0, tabLeft - pad);
      } else if (tabRight > viewRight - pad) {
        container.scrollLeft = tabRight - container.clientWidth + pad;
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [activeTabPath, tabs.length, diffView, showingFindResults]);

  // Read app version & check for updates silently on startup, periodically, and on focus
  const checkForUpdates = useCallback(async (manual = false) => {
    if (manual) {
      setUpdateModalOpen(true);
    }
    if (
      updateStatusRef.current === "downloading" ||
      updateStatusRef.current === "installing"
    ) {
      return;
    }
    if (checkingUpdateRef.current) return;
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      if (manual) {
        setUpdateStatus("error");
        setUpdateError("Không có kết nối mạng để kiểm tra cập nhật.");
      }
      return;
    }
    checkingUpdateRef.current = true;
    lastUpdateCheckAtRef.current = Date.now();
    setUpdateStatus("checking");
    setUpdateError(null);
    try {
      const update = await checkAppUpdate({
        headers: { "Cache-Control": "no-cache" },
      });
      if (update) {
        pendingUpdateRef.current = update;
        setUpdateInfo({
          version: update.version,
          date: update.date,
          body: update.body,
        });
        setUpdateStatus("available");
        // Keep update non-intrusive: only highlight the bottom-right version button
        // so the user can click it whenever they want to open the update modal.
      } else {
        pendingUpdateRef.current = null;
        setUpdateInfo(null);
        setUpdateStatus(manual ? "up-to-date" : "idle");
      }
    } catch (err) {
      if (manual) {
        setUpdateStatus("error");
        setUpdateError(`Kiểm tra cập nhật thất bại: ${String(err)}`);
      } else {
        setUpdateStatus("idle");
      }
    } finally {
      checkingUpdateRef.current = false;
    }
  }, [showToast]);

  const installPendingUpdate = useCallback(async () => {
    const update = pendingUpdateRef.current;
    if (!update) return;
    setUpdateStatus("downloading");
    setUpdateError(null);
    setUpdateProgressPct(0);
    setUpdateDownloadedBytes(0);
    setUpdateTotalBytes(0);
    try {
      let downloaded = 0;
      let total = 0;
      await update.downloadAndInstall((event) => {
        if (event.event === "Started") {
          total = event.data.contentLength || 0;
          setUpdateTotalBytes(total);
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          setUpdateDownloadedBytes(downloaded);
          if (total > 0) {
            setUpdateProgressPct(Math.min(99, Math.round((downloaded / total) * 100)));
          }
        } else if (event.event === "Finished") {
          setUpdateProgressPct(100);
          setUpdateStatus("installing");
        }
      });
      await relaunchApp();
    } catch (err) {
      setUpdateStatus("error");
      setUpdateError(`Cập nhật thất bại: ${String(err)}`);
    }
  }, []);

  useEffect(() => {
    void getVersion()
      .then((v) => setAppVersion(v))
      .catch(() => {});
    const timer = window.setTimeout(() => {
      void checkForUpdates(false);
    }, 1500);
    const interval = window.setInterval(() => {
      if (
        !updateInfoRef.current &&
        updateStatusRef.current !== "downloading" &&
        updateStatusRef.current !== "installing"
      ) {
        void checkForUpdates(false);
      }
    }, 15 * 60 * 1000);
    const onFocusOrOnline = () => {
      if (
        !updateInfoRef.current &&
        Date.now() - lastUpdateCheckAtRef.current > 5 * 60 * 1000
      ) {
        void checkForUpdates(false);
      }
    };
    window.addEventListener("focus", onFocusOrOnline);
    window.addEventListener("online", onFocusOrOnline);
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocusOrOnline);
      window.removeEventListener("online", onFocusOrOnline);
    };
  }, [checkForUpdates]);

  const activeTab = tabs.find((t) => t.path === activeTabPath) || null;
  const activeIsBinary = !activeTab || !!activeTab.isImageTab || !!activeTab.isMediaTab;

  // Refresh Git gutter live for both Primary and Split panes (0ms on tab switch, 180ms debounce on typing)
  const gutterReqSeqByPathRef = useRef<Map<string, number>>(new Map());
  const gutterTimersRef = useRef<Map<string, number>>(new Map());
  const refreshFileGutter = useCallback(
    async (targetPath: string, liveContent?: string) => {
      if (!targetPath) return;
      const tab = tabsRef.current.find((t) => t.path === targetPath);
      if (!tab || tab.isImageTab || tab.isMediaTab || tab.isUntitled) {
        setGitHunksByPath((prev) => {
          if (!(targetPath in prev)) return prev;
          const next = { ...prev };
          delete next[targetPath];
          return next;
        });
        return;
      }
      const ownerRoot =
        projectsRef.current.find((p) => isSubpathOf(targetPath, p)) || workspaceDirRef.current;
      if (!ownerRoot) return;
      const nextSeq = (gutterReqSeqByPathRef.current.get(targetPath) ?? 0) + 1;
      gutterReqSeqByPathRef.current.set(targetPath, nextSeq);
      const text = liveContent ?? tabBuffersRef.current.get(targetPath) ?? tab.content;
      try {
        const hunks = await gitFileGutter(ownerRoot, targetPath, text);
        if (gutterReqSeqByPathRef.current.get(targetPath) !== nextSeq) return;
        setGitHunksByPath((prev) => {
          if (sameGitHunks(prev[targetPath], hunks)) return prev;
          return { ...prev, [targetPath]: hunks };
        });
      } catch {
        if (gutterReqSeqByPathRef.current.get(targetPath) !== nextSeq) return;
        setGitHunksByPath((prev) => {
          if (prev[targetPath] && prev[targetPath].length === 0) return prev;
          return { ...prev, [targetPath]: EMPTY_HUNKS };
        });
      }
    },
    []
  );

  const scheduleFileGutterRefresh = useCallback(
    (targetPath: string, liveContent?: string) => {
      const prevTimer = gutterTimersRef.current.get(targetPath);
      if (prevTimer !== undefined) {
        window.clearTimeout(prevTimer);
      }
      const timerId = window.setTimeout(() => {
        gutterTimersRef.current.delete(targetPath);
        if (activeTabPathRef.current === targetPath || splitTabPathRef.current === targetPath) {
          void refreshFileGutter(targetPath, liveContent);
        }
      }, 180);
      gutterTimersRef.current.set(targetPath, timerId);
    },
    [refreshFileGutter]
  );

  useEffect(() => {
    if (activeTabPath && !activeIsBinary) {
      void refreshFileGutter(activeTabPath);
    }
    if (splitTabPath) {
      void refreshFileGutter(splitTabPath);
    }
  }, [refreshFileGutter, activeTabPath, activeIsBinary, splitTabPath, gitRefreshSeq, projects, workspaceDir]);

  // Live refresh open DiffViewer (working/staged) when git status updates
  const diffRefreshSeqRef = useRef(0);
  useEffect(() => {
    const dv = diffViewRef.current;
    if (!dv || dv.commitHash) return;
    const ownerRoot =
      projectsRef.current.find((p) => isSubpathOf(dv.absPath, p)) || workspaceDirRef.current;
    if (!ownerRoot) return;
    const seq = ++diffRefreshSeqRef.current;
    void gitFileDiff(ownerRoot, dv.relPath, dv.staged)
      .then((nextDiff) => {
        if (seq !== diffRefreshSeqRef.current) return;
        setDiffView((cur) => {
          if (
            !cur ||
            cur.commitHash ||
            cur.absPath !== dv.absPath ||
            cur.staged !== dv.staged ||
            cur.diffText === nextDiff
          ) {
            return cur;
          }
          return { ...cur, diffText: nextDiff };
        });
      })
      .catch(() => {});
  }, [gitRefreshSeq]);

  const refreshDeps = useCallback(async () => {
    setDepsLoading(true);
    try {
      const list = await depsCheck(workspaceDir || undefined);
      setDepsList(list);
      return list;
    } catch {
      return [] as DepStatus[];
    } finally {
      setDepsLoading(false);
    }
  }, [workspaceDir]);

  const runDepsInstall = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0 || depsInstalling) return;
      setDepsInstalling(true);
      setActiveInstallDepId(ids[0] ?? null);
      setDepsLogs([`Bắt đầu cài đặt tự động: ${ids.join(", ")}...`]);
      try {
        const updated = await depsInstall(ids, workspaceDir || undefined);
        setDepsList(updated);
        const installedIds = new Set(updated.filter((d) => d.installed).map((d) => d.id));
        if (
          (ids.includes("agy") && installedIds.has("agy")) ||
          (ids.includes("codex") && installedIds.has("codex")) ||
          (ids.includes("claude") && installedIds.has("claude"))
        ) {
          setAcpReconnectSeq((n) => n + 1);
        }
        if (
          (ids.includes("ruby_lsp") && installedIds.has("ruby_lsp")) ||
          (ids.includes("ts_lsp") && installedIds.has("ts_lsp"))
        ) {
          lspStartingRef.current.clear();
          lspOpenedRef.current.clear();
          setLspServers({});
        }
        const remainingFailed = updated.filter((d) => ids.includes(d.id) && !d.installed);
        if (remainingFailed.length === 0) {
          showToast("Đã cài xong đầy đủ công cụ cho MatchBoxIDE!");
        } else {
          showToast(`Còn ${remainingFailed.length} công cụ chưa cài xong — xem log trong Setup.`);
        }
      } catch (err) {
        setDepsLogs((prev) => [...prev, `[Lỗi] ${String(err)}`]);
        showToast(`Lỗi cài đặt: ${String(err)}`);
      } finally {
        setDepsInstalling(false);
        setActiveInstallDepId(null);
      }
    },
    [depsInstalling, workspaceDir, showToast]
  );

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onDepsInstallLog((payload) => {
      if (disposed) return;
      if (payload.stage === "start") {
        setActiveInstallDepId(payload.id);
      }
      setDepsLogs((prev) => [...prev.slice(-140), `[${payload.id}] ${payload.line}`]);
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Auto-check & auto-install missing tools on launch
  useEffect(() => {
    if (autoSetupTriggeredRef.current) return;
    autoSetupTriggeredRef.current = true;
    let cancelled = false;
    void (async () => {
      const list = await refreshDeps();
      if (cancelled || list.length === 0) return;
      const missingRequired = list.filter((d) => d.required && !d.installed && d.canAutoInstall);
      const missingAllInstallable = list.filter((d) => !d.installed && d.canAutoInstall);
      const hasRunFirstAuto = safeGetStorage(FIRST_RUN_DEPS_AUTO_KEY) === "1";

      if (missingRequired.length > 0) {
        // Always auto-install missing required tools + any installable optional tools on first run
        safeSetStorage(FIRST_RUN_DEPS_AUTO_KEY, "1");
        setSettingsInitialTab("setup");
        setSettingsModalOpen(true);
        const toInstall = (hasRunFirstAuto ? missingRequired : missingAllInstallable).map(
          (d) => d.id
        );
        await runDepsInstall(toInstall);
      } else if (!hasRunFirstAuto && missingAllInstallable.length > 0) {
        // First time launching on a fresh machine: auto-install remaining tools so everything works out-of-the-box
        safeSetStorage(FIRST_RUN_DEPS_AUTO_KEY, "1");
        setSettingsInitialTab("setup");
        setSettingsModalOpen(true);
        await runDepsInstall(missingAllInstallable.map((d) => d.id));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshDeps, runDepsInstall]);

  const missingDepsCount = useMemo(
    () => depsList.filter((d) => !d.installed).length,
    [depsList]
  );

  const refreshAccountQuota = useCallback(async () => {
    const seq = ++quotaReqSeqRef.current;
    lastQuotaFetchAtRef.current = Date.now();
    setQuotaLoading(true);
    try {
      const q = await acpFetchQuota(agentProvider);
      if (seq !== quotaReqSeqRef.current) return;
      setAccountQuota(q);
    } catch {
      // ignore offline or unauthenticated errors
    } finally {
      if (seq === quotaReqSeqRef.current) {
        setQuotaLoading(false);
      }
    }
  }, [agentProvider]);

  const refreshAccountQuotaRef = useRef(refreshAccountQuota);
  refreshAccountQuotaRef.current = refreshAccountQuota;

  useEffect(() => {
    if ((agentProvider === "codex" || agentProvider === "claude") && !acpConnected) return;
    void refreshAccountQuota();
  }, [refreshAccountQuota, acpReconnectSeq, agentProvider, acpConnected]);

  useEffect(() => {
    if (!quotaPopoverOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (quotaPopoverRef.current && !quotaPopoverRef.current.contains(e.target as Node)) {
        setQuotaPopoverOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [quotaPopoverOpen]);

  // Dismiss sidebar & tab context menus on outside click or Esc
  useEffect(() => {
    if (!contextMenu && !tabContextMenu) return;
    const onDismiss = () => {
      setContextMenu(null);
      setTabContextMenu(null);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setContextMenu(null);
        setTabContextMenu(null);
      }
    };
    window.addEventListener("mousedown", onDismiss);
    window.addEventListener("keydown", onEsc);
    return () => {
      window.removeEventListener("mousedown", onDismiss);
      window.removeEventListener("keydown", onEsc);
    };
  }, [contextMenu, tabContextMenu]);

  const openContextMenu = useCallback(
    (e: React.MouseEvent, entry: FileEntry, rootPath: string, isProjectRoot = false) => {
      e.preventDefault();
      e.stopPropagation();
      setTabContextMenu(null);
      const menuW = 220;
      const menuH = 310;
      const x = Math.min(e.clientX, window.innerWidth - menuW - 8);
      const y = Math.min(e.clientY, window.innerHeight - menuH - 8);
      setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), entry, rootPath, isProjectRoot });
    },
    []
  );

  const openTabContextMenu = useCallback(
    (e: React.MouseEvent, path: string, anchorRect?: DOMRect) => {
      e.preventDefault();
      e.stopPropagation();
      setContextMenu(null);
      const menuW = 225;
      const menuH = 310;
      const rawX = anchorRect ? anchorRect.right - menuW : e.clientX;
      const rawY = anchorRect ? anchorRect.bottom + 4 : e.clientY;
      const x = Math.min(rawX, window.innerWidth - menuW - 8);
      const y = Math.min(rawY, window.innerHeight - menuH - 8);
      setTabContextMenu({ x: Math.max(8, x), y: Math.max(8, y), path });
    },
    []
  );

  const parentDirOf = (p: string) => pathDirname(p) || p;

  const copyToClipboard = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(`Copied ${label}`);
    } catch {
      showToast("Copy failed");
    }
  };

  const handleFilePromptSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!filePrompt) return;
    const name = filePromptValue.trim();
    if (!name) return;

    try {
      if (filePrompt.mode === "new_file") {
        const fullPath = joinPath(filePrompt.targetDir, name);
        await createFile(fullPath);
        setTreeRefreshSeq((n) => n + 1);
        setFilesRefreshSeq((n) => n + 1);
        setGitRefreshSeq((n) => n + 1);
        setFilePrompt(null);
        await openFile(fullPath);
        showToast(`Created ${name}`);
      } else if (filePrompt.mode === "new_folder") {
        const fullPath = joinPath(filePrompt.targetDir, name);
        await createDir(fullPath);
        setTreeRefreshSeq((n) => n + 1);
        setFilesRefreshSeq((n) => n + 1);
        setFilePrompt(null);
        showToast(`Created folder ${name}`);
      } else if (filePrompt.mode === "rename" && filePrompt.oldPath) {
        const oldPath = filePrompt.oldPath;
        const newPath = joinPath(filePrompt.targetDir, name);
        if (oldPath !== newPath) {
          flushAllPendingEditorChanges();
          await renamePath(oldPath, newPath);
          // Migrate live text buffers before pruning old paths
          for (const [bufPath, bufText] of Array.from(tabBuffersRef.current.entries())) {
            if (bufPath === oldPath) {
              tabBuffersRef.current.set(newPath, bufText);
            } else if (isSubpathOf(bufPath, oldPath)) {
              tabBuffersRef.current.set(`${newPath}${bufPath.slice(oldPath.length)}`, bufText);
            }
          }
          setPreviewModeByPath((prev) => {
            let changed = false;
            const next: Record<string, boolean> = { ...prev };
            for (const [p, on] of Object.entries(prev)) {
              if (p === oldPath) {
                next[newPath] = on;
                changed = true;
              } else if (isSubpathOf(p, oldPath)) {
                next[`${newPath}${p.slice(oldPath.length)}`] = on;
                changed = true;
              }
            }
            return changed ? next : prev;
          });
          setTabs((prev) =>
            prev.map((t) => {
              if (t.path === oldPath) {
                const live = tabBuffersRef.current.get(newPath) ?? t.content;
                return {
                  ...t,
                  path: newPath,
                  name: pathBasename(newPath) || name,
                  content: live,
                  version: ++tabVersionSeqRef.current,
                };
              }
              if (isSubpathOf(t.path, oldPath)) {
                const updated = `${newPath}${t.path.slice(oldPath.length)}`;
                const live = tabBuffersRef.current.get(updated) ?? t.content;
                return {
                  ...t,
                  path: updated,
                  content: live,
                  version: ++tabVersionSeqRef.current,
                };
              }
              return t;
            })
          );
          prunePaths((p) => p === oldPath || isSubpathOf(p, oldPath));
          if (activeTabPath === oldPath) {
            setActiveTabPath(newPath);
          } else if (activeTabPath && isSubpathOf(activeTabPath, oldPath)) {
            setActiveTabPath(`${newPath}${activeTabPath.slice(oldPath.length)}`);
          }
          if (splitTabPath === oldPath) {
            setSplitTabPath(newPath);
          } else if (splitTabPath && isSubpathOf(splitTabPath, oldPath)) {
            setSplitTabPath(`${newPath}${splitTabPath.slice(oldPath.length)}`);
          }
          setTreeRefreshSeq((n) => n + 1);
          setFilesRefreshSeq((n) => n + 1);
          setGitRefreshSeq((n) => n + 1);
          showToast(`Renamed to ${name}`);
        }
        setFilePrompt(null);
      }
    } catch (err) {
      showToast(String(err));
    }
  };

  const handleDeleteEntry = async (entry: FileEntry) => {
    const label = entry.isDir ? `folder "${entry.name}" and ALL files inside` : `file "${entry.name}"`;
    const confirmed = await confirmDialog(`Permanently delete ${label}?`, {
      title: "Delete Confirmation",
      kind: "warning",
      okLabel: "Delete",
      cancelLabel: "Cancel",
    });
    if (!confirmed) return;
    try {
      await deletePath(entry.path);
      setTabs((prev) => prev.filter((t) => !isSameOrSubpathOf(t.path, entry.path)));
      prunePaths((p) => isSameOrSubpathOf(p, entry.path));
      if (activeTabPath && isSameOrSubpathOf(activeTabPath, entry.path)) {
        setActiveTabPath(null);
      }
      setTreeRefreshSeq((n) => n + 1);
      setFilesRefreshSeq((n) => n + 1);
      setGitRefreshSeq((n) => n + 1);
      showToast(`Deleted ${entry.name}`);
    } catch (err) {
      showToast(String(err));
    }
  };

  useEffect(() => {
    if (!activeTab || activeTab.isImageTab || activeTab.isMediaTab) return;
    void ensureLspForFile(activeTab.path, getTabLiveContent(activeTab), activeTab.docVersion);
  }, [
    activeTab?.path,
    activeTab?.isImageTab,
    activeTab?.isMediaTab,
    lspServers,
    customLspConfigs,
    ensureLspForFile,
    getTabLiveContent,
  ]);

  // Persist open tabs, active tab, and split tab so reopening the IDE restores the exact session
  useEffect(() => {
    if (!sessionRestoredRef.current) return;
    const paths = tabs
      .filter((t) => !t.isUntitled && !t.path.startsWith("untitled://"))
      .map((t) => t.path)
      .slice(0, 40);
    const activePath =
      activeTabPath && paths.some((p) => isSamePath(p, activeTabPath))
        ? activeTabPath
        : null;
    const splitPath =
      splitTabPath && paths.some((p) => isSamePath(p, splitTabPath))
        ? splitTabPath
        : null;
    safeSetStorage(
      OPEN_TABS_SESSION_KEY,
      JSON.stringify({ paths, activePath, splitPath })
    );
  }, [tabs, activeTabPath, splitTabPath]);

  // Restore previously open tabs & active tab on startup
  useEffect(() => {
    let cancelled = false;

    const loadRestoredTab = async (absPath: string): Promise<OpenTab | null> => {
      try {
        const name = pathBasename(absPath) || absPath;
        if (isImageFilePath(absPath)) {
          const meta = await getFileMeta(absPath);
          return {
            path: absPath,
            name,
            content: "",
            savedContent: "",
            mtime: meta.mtime,
            version: ++tabVersionSeqRef.current,
            docVersion: 1,
            isImageTab: true,
            imageMimeType: inferImageMimeType(absPath, meta.mimeType),
            imageSizeBytes: meta.sizeBytes,
          };
        }
        if (isMediaOrBinaryPath(absPath)) {
          const meta = await getFileMeta(absPath);
          return {
            path: absPath,
            name,
            content: "",
            savedContent: "",
            mtime: meta.mtime,
            version: ++tabVersionSeqRef.current,
            docVersion: 1,
            isMediaTab: true,
            mediaKind: meta.kind,
            mediaMimeType: meta.mimeType,
            mediaSizeBytes: meta.sizeBytes,
          };
        }
        try {
          const res = await readFileText(absPath);
          const normalizedText = res.content.replace(/\r\n/g, "\n");
          docVersionsRef.current.set(absPath, 1);
          tabBuffersRef.current.set(absPath, normalizedText);
          return {
            path: absPath,
            name,
            content: normalizedText,
            savedContent: normalizedText,
            isDirty: false,
            mtime: res.mtime,
            version: ++tabVersionSeqRef.current,
            docVersion: 1,
          };
        } catch (textErr) {
          if (String(textErr).toLowerCase().includes("binary")) {
            const meta = await getFileMeta(absPath);
            return {
              path: absPath,
              name,
              content: "",
              savedContent: "",
              mtime: meta.mtime,
              version: ++tabVersionSeqRef.current,
              docVersion: 1,
              isMediaTab: true,
              mediaKind: meta.kind,
              mediaMimeType: meta.mimeType,
              mediaSizeBytes: meta.sizeBytes,
            };
          }
          return null;
        }
      } catch {
        return null;
      }
    };

    const restoreSession = async () => {
      try {
        const raw = safeGetStorage(OPEN_TABS_SESSION_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw) as {
          paths?: unknown;
          activePath?: unknown;
          splitPath?: unknown;
        };
        const rawPaths = Array.isArray(parsed?.paths)
          ? parsed.paths.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          : [];
        if (rawPaths.length === 0) return;

        // Deduplicate while preserving exact saved order
        const uniquePaths: string[] = [];
        for (const p of rawPaths) {
          if (!uniquePaths.some((existing) => isSamePath(existing, p))) {
            uniquePaths.push(p);
          }
        }

        const loaded = await Promise.all(uniquePaths.slice(0, 40).map(loadRestoredTab));
        if (cancelled) return;

        const restored = loaded.filter((t): t is OpenTab => t !== null);
        if (restored.length === 0) return;

        const savedActive =
          typeof parsed.activePath === "string" ? parsed.activePath : null;
        const savedSplit =
          typeof parsed.splitPath === "string" ? parsed.splitPath : null;

        const matchedActive =
          (savedActive
            ? restored.find((t) => isSamePath(t.path, savedActive))?.path
            : undefined) ?? restored[restored.length - 1].path;
        const matchedSplit =
          savedSplit
            ? restored.find(
                (t) => isSamePath(t.path, savedSplit) && !isSamePath(t.path, matchedActive)
              )?.path ?? null
            : null;

        setTabs((prev) => {
          if (prev.length === 0) return restored;
          const extras = prev.filter(
            (existing) => !restored.some((r) => isSamePath(r.path, existing.path))
          );
          return [...restored, ...extras];
        });

        if (!activeTabPathRef.current) {
          setActiveTabPath(matchedActive);
          if (matchedSplit && !splitTabPathRef.current) {
            setSplitTabPath(matchedSplit);
          }
        }
      } catch {
        // ignore corrupted session storage
      } finally {
        if (!cancelled) {
          sessionRestoredRef.current = true;
        }
      }
    };

    void restoreSession();
    return () => {
      cancelled = true;
    };
  }, []);

  // Auto-expand the containing project group in the left sidebar when switching active file
  // (skip initial mount so all project folders start collapsed when reopening the IDE)
  const prevActiveTabForExpandRef = useRef<string | null>(activeTabPath);
  useEffect(() => {
    if (prevActiveTabForExpandRef.current === activeTabPath) return;
    prevActiveTabForExpandRef.current = activeTabPath;
    if (!activeTabPath) return;
    const ownerProj = projects.find((p) => isSubpathOf(activeTabPath, p));
    if (ownerProj) {
      setCollapsedProjects((prev) => (prev[ownerProj] ? { ...prev, [ownerProj]: false } : prev));
    }
  }, [activeTabPath, projects]);

  const applyUserSettingsJson = useCallback((raw: Record<string, unknown>) => {
    if (!raw || typeof raw !== "object") return;
    if (typeof raw.themeName === "string" && isEditorThemeName(raw.themeName)) {
      setThemeName(raw.themeName);
    }
    if (typeof raw.iconPackId === "string" && raw.iconPackId.trim()) {
      setIconPackId(raw.iconPackId.trim());
    }
    const edFont = raw.editorFontSize ?? raw.font_size;
    if (typeof edFont === "number" && edFont >= 10 && edFont <= 22) {
      setFontSize(edFont);
    }
    setExtraSettings((prev) => {
      const ensureEof =
        raw.ensure_newline_at_eof_on_save ??
        raw.insert_final_newline ??
        raw.ensureNewlineAtEofOnSave;
      const trimWs =
        raw.trim_trailing_whitespace_on_save ??
        raw.trim_trailing_whitespace ??
        raw.trimTrailingWhitespaceOnSave;
      const tabSz = raw.tabSize ?? raw.tab_size;
      const wrapVal = raw.wordWrap ?? raw.word_wrap;
      const rulerEnabledVal =
        raw.ruler_enabled ??
        raw.rulerEnabled ??
        (Array.isArray(raw.rulers) && raw.rulers.length > 0 ? true : undefined);
      const rulerColVal =
        raw.ruler_column ??
        raw.rulerColumn ??
        (Array.isArray(raw.rulers) && typeof raw.rulers[0] === "number"
          ? raw.rulers[0]
          : undefined);
      const autoCompleteVal = raw.auto_complete ?? raw.autocomplete ?? raw.autoComplete;
      const autoCompleteTypingVal =
        raw.auto_complete_on_typing ?? raw.autocomplete_on_typing ?? raw.autoCompleteOnTyping;
      const autoCompleteDelayVal =
        raw.auto_complete_delay_ms ??
        raw.auto_complete_delay ??
        raw.autocompleteDelayMs ??
        raw.autoCompleteDelayMs;
      const autoCompleteMaxVal =
        raw.auto_complete_max_rendered ??
        raw.autocompleteMaxRendered ??
        raw.autoCompleteMaxRendered;
      const sidebarSz = raw.sidebarFontSize ?? raw.sidebar_font_size;
      const uiStyleRaw = raw.uiStyle ?? raw.ui_style;
      return {
        uiStyle:
          uiStyleRaw === "modern" || uiStyleRaw === "classic"
            ? uiStyleRaw
            : prev.uiStyle,
        sidebarFontSize:
          typeof sidebarSz === "number" && sidebarSz >= 10 && sidebarSz <= 18
            ? sidebarSz
            : prev.sidebarFontSize,
        chatFontSize:
          typeof raw.chatFontSize === "number" &&
          raw.chatFontSize >= 12 &&
          raw.chatFontSize <= 18
            ? raw.chatFontSize
            : prev.chatFontSize,
        terminalFontSize:
          typeof raw.terminalFontSize === "number" &&
          raw.terminalFontSize >= 10 &&
          raw.terminalFontSize <= 22
            ? raw.terminalFontSize
            : prev.terminalFontSize,
        tabSize: tabSz === 4 ? 4 : tabSz === 2 ? 2 : prev.tabSize,
        wordWrap: typeof wrapVal === "boolean" ? wrapVal : prev.wordWrap,
        rulerEnabled:
          typeof rulerEnabledVal === "boolean" ? rulerEnabledVal : prev.rulerEnabled,
        rulerColumn:
          typeof rulerColVal === "number" && rulerColVal >= 40 && rulerColVal <= 200
            ? Math.round(rulerColVal)
            : prev.rulerColumn,
        autoComplete:
          typeof autoCompleteVal === "boolean" ? autoCompleteVal : prev.autoComplete,
        autoCompleteOnTyping:
          typeof autoCompleteTypingVal === "boolean"
            ? autoCompleteTypingVal
            : prev.autoCompleteOnTyping,
        autoCompleteDelayMs:
          typeof autoCompleteDelayVal === "number" &&
          autoCompleteDelayVal >= 0 &&
          autoCompleteDelayVal <= 1000
            ? Math.round(autoCompleteDelayVal)
            : prev.autoCompleteDelayMs,
        autoCompleteMaxRendered:
          typeof autoCompleteMaxVal === "number" &&
          autoCompleteMaxVal >= 10 &&
          autoCompleteMaxVal <= 500
            ? Math.round(autoCompleteMaxVal)
            : prev.autoCompleteMaxRendered,
        autoSaveOnBlur:
          typeof raw.autoSaveOnBlur === "boolean" ? raw.autoSaveOnBlur : prev.autoSaveOnBlur,
        ensureNewlineAtEofOnSave:
          typeof ensureEof === "boolean" ? ensureEof : prev.ensureNewlineAtEofOnSave,
        trimTrailingWhitespaceOnSave:
          typeof trimWs === "boolean" ? trimWs : prev.trimTrailingWhitespaceOnSave,
        autoApproveAgent:
          typeof raw.autoApproveAgent === "boolean"
            ? raw.autoApproveAgent
            : prev.autoApproveAgent,
      };
    });
  }, []);

  const reloadUserSettingsFile = useCallback(
    async (notify = false) => {
      try {
        const res = await settingsLoad();
        settingsFilePathRef.current = res.path;
        setSettingsFilePath(res.path);
        applyUserSettingsJson(res.settings);
        settingsJsonLoadedRef.current = true;
        if (notify) showToast("Đã tải lại settings.json");
      } catch {
        // ignore if unavailable
      }
    },
    [applyUserSettingsJson, showToast]
  );

  useEffect(() => {
    void reloadUserSettingsFile(false);
  }, [reloadUserSettingsFile]);

  const untitledSeqRef = useRef(0);
  const createUntitledTab = useCallback(() => {
    autoSaveRef.current?.();
    const nextNum = ++untitledSeqRef.current;
    const name = `Untitled-${nextNum}`;
    const virtualPath = `untitled://${name}`;
    const draftTab: OpenTab = {
      path: virtualPath,
      name,
      content: "",
      savedContent: "",
      isDirty: false,
      mtime: 0,
      version: ++tabVersionSeqRef.current,
      docVersion: 1,
      isUntitled: true,
    };
    tabBuffersRef.current.set(virtualPath, "");
    setTabs((prev) => [...prev, draftTab]);
    setActiveTabPath(virtualPath);
    setDiffView(null);
    setShowingFindResults(false);
  }, []);

  const saveTabByPath = useCallback(
    async (targetPath: string, silent = false) => {
      flushAllPendingEditorChanges();
      const tab = tabsRef.current.find((t) => t.path === targetPath);
      if (!tab || tab.isImageTab || tab.isMediaTab) return;
      if (tab.isUntitled) {
        if (silent) return;
        const defaultSavePath = workspaceDirRef.current
          ? joinPath(workspaceDirRef.current, `${tab.name}.txt`)
          : `${tab.name}.txt`;
        const chosenPath = await pickSaveFilePath(defaultSavePath);
        if (!chosenPath) return;

        const contentSnapshot = getTabLiveContent(tab);
        const cfg = extraSettingsRef.current;
        let formatted = contentSnapshot;
        if (formatted.length > 0) {
          if (cfg.trimTrailingWhitespaceOnSave) {
            formatted = formatted
              .split("\n")
              .map((ln) => ln.replace(/[ \t]+$/g, ""))
              .join("\n");
          }
          if (cfg.ensureNewlineAtEofOnSave && !formatted.endsWith("\n")) {
            formatted = `${formatted}\n`;
          }
        }
        const didFormat = formatted !== contentSnapshot;

        try {
          lastInternalSaveRef.current = { path: chosenPath, at: Date.now() };
          const newMtime = await writeFileText(chosenPath, formatted);
          lastInternalSaveRef.current = { path: chosenPath, at: Date.now() };
          const newName = pathBasename(chosenPath) || tab.name;
          const latestBuf = tabBuffersRef.current.get(tab.path) ?? contentSnapshot;
          const nextBuf = didFormat && latestBuf === contentSnapshot ? formatted : latestBuf;
          tabBuffersRef.current.delete(tab.path);
          tabBuffersRef.current.set(chosenPath, nextBuf);
          const editorsVisible =
            !diffViewRef.current &&
            !showingFindResultsRef.current &&
            !(activeTabPathRef.current && previewModeByPathRef.current[activeTabPathRef.current]);
          const isActivePrimary = editorsVisible && activeTabPathRef.current === tab.path;
          const isActiveSplit = editorsVisible && splitTabPathRef.current === tab.path;
          const isDisplayed = isActivePrimary || isActiveSplit;
          setTabs((prev) => {
            const withoutDup = prev.filter(
              (t) => t.path === tab.path || !isSamePath(t.path, chosenPath)
            );
            return withoutDup.map((t) =>
              t.path === tab.path
                ? {
                    ...t,
                    path: chosenPath,
                    name: newName,
                    isUntitled: false,
                    content: nextBuf,
                    savedContent:
                      latestBuf === contentSnapshot || latestBuf === formatted
                        ? formatted
                        : t.savedContent,
                    isDirty: nextBuf !== formatted,
                    version:
                      didFormat && !isDisplayed && latestBuf === contentSnapshot
                        ? ++tabVersionSeqRef.current
                        : t.version,
                    mtime: newMtime,
                  }
                : t
            );
          });
          if (activeTabPathRef.current === tab.path) {
            setActiveTabPath(chosenPath);
            if (isActivePrimary && didFormat && latestBuf === contentSnapshot) {
              setContentSyncSeq((n) => n + 1);
            }
          }
          if (isActiveSplit && didFormat && latestBuf === contentSnapshot) {
            setSplitContentSyncSeq((n) => n + 1);
          }
          setSplitTabPath((cur) => (cur === tab.path ? chosenPath : cur));
          showToast(`Saved ${newName}`);
          setTreeRefreshSeq((n) => n + 1);
          setGitRefreshSeq((n) => n + 1);
        } catch (err) {
          showToast(String(err));
        }
        return;
      }
      const contentSnapshot = getTabLiveContent(tab);
      if (contentSnapshot === tab.savedContent) return;

      // Conflict guard: never silently overwrite a file modified on disk (e.g. by a background Agent thread)
      try {
        const diskMtime = await getFileMtime(tab.path);
        if (tab.mtime > 0 && diskMtime > 0 && diskMtime !== tab.mtime) {
          if (silent) {
            showToast(
              `File ${tab.name} vừa thay đổi trên đĩa — tạm dừng Auto-Save để tránh ghi đè (${MOD_LABEL}+S để lưu hoặc tải lại)`
            );
            return;
          }
          const okOverwrite = await confirmDialog(
            `File "${tab.name}" đã thay đổi trên đĩa sau lần tải cuối. Ghi đè bản trong Editor xuống đĩa?`,
            {
              title: "File Changed on Disk",
              kind: "warning",
              okLabel: "Overwrite",
              cancelLabel: "Cancel",
            }
          );
          if (!okOverwrite) return;
        }
      } catch {
        // ignore stat errors and continue save
      }

      const cfg = extraSettingsRef.current;
      let formatted = contentSnapshot;
      if (formatted.length > 0) {
        if (cfg.trimTrailingWhitespaceOnSave) {
          formatted = formatted
            .split("\n")
            .map((ln) => ln.replace(/[ \t]+$/g, ""))
            .join("\n");
        }
        if (cfg.ensureNewlineAtEofOnSave && !formatted.endsWith("\n")) {
          formatted = `${formatted}\n`;
        }
      }
      const didFormat = formatted !== contentSnapshot;

      try {
        lastInternalSaveRef.current = { path: tab.path, at: Date.now() };
        const newMtime = await writeFileText(tab.path, formatted);
        lastInternalSaveRef.current = { path: tab.path, at: Date.now() };
        const latestBuf = tabBuffersRef.current.get(tab.path) ?? contentSnapshot;
        const nextBuf = didFormat && latestBuf === contentSnapshot ? formatted : latestBuf;
        tabBuffersRef.current.set(tab.path, nextBuf);
        const editorsVisible =
          !diffViewRef.current &&
          !showingFindResultsRef.current &&
          !(activeTabPathRef.current && previewModeByPathRef.current[activeTabPathRef.current]);
        const isActivePrimary = editorsVisible && activeTabPathRef.current === tab.path;
        const isActiveSplit = editorsVisible && splitTabPathRef.current === tab.path;
        const isDisplayed = isActivePrimary || isActiveSplit;
        setTabs((prev) =>
          prev.map((t) =>
            t.path === tab.path
              ? {
                  ...t,
                  content: nextBuf,
                  savedContent:
                    latestBuf === contentSnapshot || latestBuf === formatted
                      ? formatted
                      : t.savedContent,
                  isDirty: nextBuf !== formatted,
                  version:
                    didFormat && !isDisplayed && latestBuf === contentSnapshot
                      ? ++tabVersionSeqRef.current
                      : t.version,
                  mtime: newMtime,
                }
              : t
          )
        );
        if (didFormat && latestBuf === contentSnapshot) {
          if (isActivePrimary) setContentSyncSeq((n) => n + 1);
          if (isActiveSplit) setSplitContentSyncSeq((n) => n + 1);
        }
        if (!silent) showToast(`Saved ${tab.name}`);
        setGitRefreshSeq((n) => n + 1);
        const normSavedPath = tab.path.replace(/\\/g, "/");
        if (normSavedPath.includes("/packages/lsp/") || normSavedPath.includes("/.matchbox/lsp/")) {
          if (packagesDirRef.current && isSubpathOf(tab.path, packagesDirRef.current)) {
            void reloadPackages();
          }
          void restartAllLspServers(true);
        } else if (packagesDirRef.current && isSubpathOf(tab.path, packagesDirRef.current)) {
          void reloadPackages();
          void refreshCustomLspConfigs();
        }
        if (settingsFilePathRef.current && isSamePath(tab.path, settingsFilePathRef.current)) {
          void reloadUserSettingsFile(true);
        }

        for (const target of detectLspTargets(tab.path, customLspConfigsRef.current)) {
          if (lspServersRef.current[target.serverKey]?.status === "ready") {
            void lspDidSave(target.serverKey, tab.path);
          }
        }
      } catch (err) {
        if (!silent) showToast(String(err));
      }
    },
    [showToast, reloadUserSettingsFile, getTabLiveContent, restartAllLspServers, refreshCustomLspConfigs]
  );

  const saveActiveFile = useCallback(async () => {
    const curPath = activeTabPathRef.current;
    if (!curPath) return;
    await saveTabByPath(curPath, false);
  }, [saveTabByPath]);

  const autoSaveActiveFile = useCallback(() => {
    const curPath = activeTabPathRef.current;
    if (!curPath || !extraSettingsRef.current.autoSaveOnBlur) return;
    void saveTabByPath(curPath, true);
  }, [saveTabByPath]);
  autoSaveRef.current = autoSaveActiveFile;

  // Auto-save active file whenever app window loses focus (Sublime save_on_focus_lost)
  useEffect(() => {
    const onWindowBlur = () => autoSaveActiveFile();
    window.addEventListener("blur", onWindowBlur);
    return () => window.removeEventListener("blur", onWindowBlur);
  }, [autoSaveActiveFile]);

  const handleTabContentChange = useCallback(
    (targetPath: string, nextContent: string, sourcePane?: "primary" | "split") => {
      // Ignore late flushes from tabs that were just closed so closed buffers/LSP timers never leak
      const curTab = tabsRef.current.find((t) => t.path === targetPath);
      if (!curTab) return;

      const nextDocVersion = (docVersionsRef.current.get(targetPath) ?? 1) + 1;
      docVersionsRef.current.set(targetPath, nextDocVersion);
      tabBuffersRef.current.set(targetPath, nextContent);

      // Keep same-file split pane synchronized live
      if (sourcePane === "primary" && splitTabPathRef.current === targetPath) {
        setSplitContentSyncSeq((n) => n + 1);
      } else if (sourcePane === "split" && activeTabPathRef.current === targetPath) {
        setContentSyncSeq((n) => n + 1);
      }

      // Only trigger a React state update when dirty state flips or when Preview is active for this file
      const nextDirty = nextContent !== curTab.savedContent;
      const prevDirty = Boolean(curTab.isDirty);
      const isPreviewOpen = Boolean(previewModeByPathRef.current[targetPath]);
      if (nextDirty !== prevDirty || isPreviewOpen) {
        setTabs((prev) =>
          prev.map((t) =>
            t.path === targetPath
              ? {
                  ...t,
                  ...(isPreviewOpen ? { content: nextContent } : {}),
                  isDirty: nextDirty,
                  docVersion: nextDocVersion,
                }
              : t
          )
        );
      }

      if (
        activeTabPathRef.current === targetPath ||
        splitTabPathRef.current === targetPath
      ) {
        scheduleFileGutterRefresh(targetPath, nextContent);
      }

      const targets = detectLspTargets(targetPath, customLspConfigsRef.current);
      for (const target of targets) {
        const serverKey = target.serverKey;
        if (lspServersRef.current[serverKey]?.status !== "ready") continue;
        const openedKey = `${serverKey}::${targetPath}`;
        const prevTimer = lspChangeTimersRef.current.get(openedKey);
        if (prevTimer !== undefined) {
          window.clearTimeout(prevTimer);
        }
        const pathSnapshot = targetPath;
        const verSnapshot = nextDocVersion;
        const languageId = target.languageId;
        const timerId = window.setTimeout(() => {
          lspChangeTimersRef.current.delete(openedKey);
          if (!lspOpenedRef.current.has(openedKey)) {
            lspOpenedRef.current.add(openedKey);
            void lspDidOpen(serverKey, pathSnapshot, languageId, nextContent, verSnapshot);
          } else {
            void lspDidChange(serverKey, pathSnapshot, nextContent, verSnapshot);
          }
        }, 220);
        lspChangeTimersRef.current.set(openedKey, timerId);
      }
    },
    [scheduleFileGutterRefresh]
  );

  const handleEditorChange = useCallback(
    (nextContent: string, targetFilePath?: string) => {
      const curPath = targetFilePath ?? activeTabPathRef.current;
      if (!curPath) return;
      handleTabContentChange(curPath, nextContent, "primary");
    },
    [handleTabContentChange]
  );

  const handleSplitEditorChange = useCallback(
    (nextVal: string, targetFilePath?: string) => {
      const p = targetFilePath ?? splitTabPathRef.current;
      if (p) handleTabContentChange(p, nextVal, "split");
    },
    [handleTabContentChange]
  );

  const handleSplitEditorSave = useCallback(() => {
    const p = splitTabPathRef.current;
    if (p) void saveTabByPath(p, false);
  }, [saveTabByPath]);

  const handleSplitEditorBlurSave = useCallback(() => {
    const p = splitTabPathRef.current;
    if (p && extraSettingsRef.current.autoSaveOnBlur) {
      void saveTabByPath(p, true);
    }
  }, [saveTabByPath]);

  const toggleSplitEditor = useCallback(() => {
    if (splitTabPathRef.current) {
      setSplitTabPath(null);
      return;
    }
    const curTabs = tabsRef.current;
    const curActive = activeTabPathRef.current;
    const candidate = curTabs.find(
      (t) => !isSamePath(t.path, curActive || "") && !t.isImageTab && !t.isMediaTab
    );
    if (candidate) {
      setSplitTabPath(candidate.path);
    } else {
      showToast("Mở ít nhất 2 file code khác nhau để chia đôi màn hình");
    }
  }, [showToast]);

  // Keep split pane valid and prevent displaying the exact same file in both panes
  const prevActiveForSplitRef = useRef<string | null>(activeTabPath);
  useEffect(() => {
    const prevActive = prevActiveForSplitRef.current;
    prevActiveForSplitRef.current = activeTabPath;
    if (!splitTabPath) return;
    if (!tabs.some((t) => t.path === splitTabPath)) {
      setSplitTabPath(null);
      return;
    }
    if (activeTabPath && isSamePath(activeTabPath, splitTabPath)) {
      if (
        prevActive &&
        !isSamePath(prevActive, activeTabPath) &&
        tabs.some((t) => t.path === prevActive && !t.isImageTab && !t.isMediaTab)
      ) {
        setSplitTabPath(prevActive);
      } else {
        setSplitTabPath(null);
      }
    }
  }, [splitTabPath, activeTabPath, tabs]);

  const openGitDiff = useCallback(
    async (relPath: string, absPath: string, staged: boolean) => {
      const root = workspaceDirRef.current;
      if (!root) return;
      try {
        const diffText = await gitFileDiff(root, relPath, staged);
        setShowingFindResults(false);
        setDiffView({ relPath, absPath, staged, diffText });
      } catch (err) {
        showToast(String(err));
      }
    },
    [showToast]
  );

  const handleFileTreeSelectFile = useCallback(
    (p: string, projDir?: string) => {
      setRevealRequest(null);
      void openFile(p, undefined, projDir);
    },
    [openFile]
  );

  const handleFileTreeContextMenu = useCallback(
    (e: React.MouseEvent, entry: FileEntry, root: string) => {
      openContextMenu(e, entry, root, false);
    },
    [openContextMenu]
  );

  const handleGitOpenFile = useCallback(
    (p: string) => {
      void openFile(p);
    },
    [openFile]
  );

  const handleClearSearchHighlight = useCallback(() => {
    setActiveSearchHighlight(null);
  }, []);

  const handleCloseTerminal = useCallback(() => {
    setShowTerminal(false);
  }, []);

  const handleStartTerminalResize = useCallback(
    (e: React.MouseEvent) => {
      startPaneResize("terminal", e);
    },
    [startPaneResize]
  );

  const handleEditorShowFileDiff = useCallback(
    async (absPath: string) => {
      const ownerRoot = projectsRef.current.find((p) => isSubpathOf(absPath, p)) || workspaceDirRef.current;
      if (!ownerRoot) return;
      const relPath = relativePathFrom(absPath, ownerRoot);
      try {
        const unstagedDiff = await gitFileDiff(ownerRoot, relPath, false);
        if (unstagedDiff.trim()) {
          setShowingFindResults(false);
          setDiffView({ relPath, absPath, staged: false, diffText: unstagedDiff });
          return;
        }
        const stagedDiff = await gitFileDiff(ownerRoot, relPath, true);
        if (stagedDiff.trim()) {
          setShowingFindResults(false);
          setDiffView({ relPath, absPath, staged: true, diffText: stagedDiff });
          return;
        }
        const openTab = tabsRef.current.find((t) => isSamePath(t.path, absPath));
        if (openTab && (openTab.isDirty || getTabLiveContent(openTab) !== openTab.savedContent)) {
          showToast("Thay đổi đang nằm trong Editor chưa lưu — bấm Save để xem Git Diff");
        } else {
          showToast("File chưa có thay đổi nào so với HEAD");
        }
      } catch (err) {
        showToast(String(err));
      }
    },
    [showToast, getTabLiveContent]
  );

  const handleEditorShowCommitDiff = useCallback(
    async (
      absPath: string,
      commitHash: string,
      opts?: { fileOnly?: boolean; subtitle?: string }
    ) => {
      const ownerRoot = projectsRef.current.find((p) => isSubpathOf(absPath, p)) || workspaceDirRef.current;
      if (!ownerRoot) return;
      const relPath = relativePathFrom(absPath, ownerRoot);
      const shortHash = commitHash.slice(0, 7);
      try {
        const diffText = await gitShowCommitDiff(
          ownerRoot,
          commitHash,
          opts?.fileOnly ? absPath : undefined
        );
        setShowingFindResults(false);
        setDiffView({
          relPath: opts?.fileOnly ? relPath : `${pathBasename(ownerRoot)} (Full Commit)`,
          absPath,
          staged: false,
          diffText,
          badgeLabel: `COMMIT ${shortHash}`,
          subtitle: opts?.subtitle,
          commitHash,
        });
      } catch (err) {
        showToast(String(err));
      }
    },
    [showToast]
  );

  const handleEditorSendToChat = useCallback(
    (targetPath: string, startLine: number, endLine: number) => {
      setShowRight(true);
      const lineRange = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
      setQueuedContextRef({
        id: `ref-${Date.now()}`,
        path: targetPath,
        lineRange,
        seq: Date.now(),
      });
    },
    []
  );

  const handleEditorFindInProject = useCallback((queryText: string) => {
    setShowLeft(true);
    setLeftTab("search");
    setSearchPresetQuery({ query: queryText, seq: Date.now() });
  }, []);

  const openFindResultsTab = useCallback(
    async (opts: Omit<SearchOptions, "root">) => {
      if (!workspaceDir) return;
      try {
        const res = await searchWorkspace({
          root: workspaceDir,
          ...opts,
        });
        if (res.cancelled) return;
        setDiffView(null);
        setFindResultsTab({
          response: res,
          includeGlob: opts.includeGlob,
          caseSensitive: !!opts.caseSensitive,
          useRegex: !!opts.useRegex,
          wholeWord: !!opts.wholeWord,
        });
        setActiveSearchHighlight({
          query: opts.query,
          caseSensitive: !!opts.caseSensitive,
          useRegex: !!opts.useRegex,
          wholeWord: !!opts.wholeWord,
        });
        setShowingFindResults(true);
      } catch (err) {
        showToast(String(err));
      }
    },
    [workspaceDir, showToast]
  );

  const handleSelectSearchMatch = useCallback(
    (p: string, line: number, highlight?: SearchHighlightSpec) => {
      if (highlight) setActiveSearchHighlight(highlight);
      void openFile(p, line);
    },
    [openFile]
  );

  // Tactile Chrome/Sublime-style tab drag: floating lifted tab + live swap as you drag across neighbors
  const startTabDrag = useCallback(
    (
      e: React.MouseEvent<HTMLDivElement>,
      tab: OpenTab,
      isActive: boolean,
      gitStatus?: GitDecorStatus
    ) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement).closest(".tab-close")) return;
      if (tabsRef.current.length < 2) return;

      const tabPath = tab.path;
      const tabEl = e.currentTarget;
      const startRect = tabEl.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const pointerOffsetX = startX - startRect.left;
      const isDirty = Boolean(tab.isDirty);

      let isDragging = false;
      let latestClientX = startX;
      let lastSwapAt = 0;
      let autoScrollRaf: number | null = null;

      const computeClampedLeft = (clientX: number) => {
        const scrollEl = tabsScrollRef.current;
        const rawLeft = clientX - pointerOffsetX;
        if (!scrollEl) return rawLeft;
        const barRect = scrollEl.getBoundingClientRect();
        const minLeft = barRect.left - 12;
        const maxLeft = Math.max(minLeft, barRect.right - startRect.width + 12);
        return Math.max(minLeft, Math.min(rawLeft, maxLeft));
      };

      const maybeLiveSwap = (clientX: number) => {
        const now = performance.now();
        if (now - lastSwapAt < 45) return;

        const currentTabs = tabsRef.current;
        const fromIdx = currentTabs.findIndex((t) => t.path === tabPath);
        if (fromIdx === -1) return;

        const ghostLeft = computeClampedLeft(clientX);
        const ghostCenterX = ghostLeft + startRect.width / 2;

        // Check immediate left neighbor first
        if (fromIdx > 0) {
          const leftTab = currentTabs[fromIdx - 1];
          const leftEl = tabElsRef.current.get(leftTab.path);
          if (leftEl) {
            const r = leftEl.getBoundingClientRect();
            if (ghostCenterX < r.left + r.width * 0.55) {
              const next = [...currentTabs];
              const [moved] = next.splice(fromIdx, 1);
              next.splice(fromIdx - 1, 0, moved);
              tabsRef.current = next;
              setTabs(next);
              lastSwapAt = now;
              return;
            }
          }
        }

        // Check immediate right neighbor
        if (fromIdx < currentTabs.length - 1) {
          const rightTab = currentTabs[fromIdx + 1];
          const rightEl = tabElsRef.current.get(rightTab.path);
          if (rightEl) {
            const r = rightEl.getBoundingClientRect();
            if (ghostCenterX > r.left + r.width * 0.45) {
              const next = [...currentTabs];
              const [moved] = next.splice(fromIdx, 1);
              next.splice(fromIdx + 1, 0, moved);
              tabsRef.current = next;
              setTabs(next);
              lastSwapAt = now;
              return;
            }
          }
        }
      };

      const stepAutoScroll = () => {
        if (!isDragging) return;
        const scrollEl = tabsScrollRef.current;
        if (scrollEl) {
          const barRect = scrollEl.getBoundingClientRect();
          if (latestClientX < barRect.left + 36) {
            scrollEl.scrollLeft -= 10;
            maybeLiveSwap(latestClientX);
          } else if (latestClientX > barRect.right - 36) {
            scrollEl.scrollLeft += 10;
            maybeLiveSwap(latestClientX);
          }
        }
        autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
      };

      const onMouseMove = (ev: MouseEvent) => {
        latestClientX = ev.clientX;
        if (!isDragging) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
          isDragging = true;
          document.body.classList.add("tab-dragging");
          setTabDragGhost({
            path: tabPath,
            name: tab.name,
            isDirty,
            isActive,
            gitStatus,
            left: computeClampedLeft(ev.clientX),
            top: startRect.top,
            width: startRect.width,
            height: startRect.height,
          });
          autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
        } else {
          const nextLeft = computeClampedLeft(ev.clientX);
          setTabDragGhost((prev) => (prev ? { ...prev, left: nextLeft } : null));
        }

        maybeLiveSwap(ev.clientX);
      };

      const onMouseUp = () => {
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
        if (autoScrollRaf !== null) {
          window.cancelAnimationFrame(autoScrollRaf);
          autoScrollRaf = null;
        }
        document.body.classList.remove("tab-dragging");

        if (isDragging) {
          suppressTabClickRef.current = true;
          window.setTimeout(() => {
            suppressTabClickRef.current = false;
          }, 80);
        }

        setTabDragGhost(null);
      };

      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", onMouseUp);
    },
    []
  );

  const allProjectsCollapsed =
    projects.length > 0 && projects.every((dir) => !!collapsedProjects[dir]);

  const toggleCollapseOrRevealActive = useCallback(() => {
    setLeftTab("files");
    const dirs = projectsRef.current;
    if (dirs.length === 0) return;

    setCollapsedProjects((prev) => {
      const areAllCollapsed = dirs.every((dir) => !!prev[dir]);
      const next: Record<string, boolean> = { ...prev };

      if (!areAllCollapsed) {
        // Collapse all projects down to root folders
        for (const dir of dirs) {
          next[dir] = true;
        }
        return next;
      }

      // Already all collapsed: expand ONLY the project containing the currently active file
      const activePath = activeTabPathRef.current;
      const targetProj =
        (activePath ? dirs.find((dir) => isSubpathOf(activePath, dir)) : undefined) ||
        (workspaceDirRef.current && dirs.includes(workspaceDirRef.current)
          ? workspaceDirRef.current
          : dirs[0]);

      for (const dir of dirs) {
        next[dir] = dir !== targetProj;
      }
      if (targetProj) {
        switchActiveProject(targetProj);
      }
      return next;
    });
  }, [switchActiveProject]);

  const syncOpenTabsFromDisk = useCallback(
    async (
      forceReload = false,
      opts?: { fromFocus?: boolean; fromWatcher?: boolean; onlyPaths?: string[] }
    ) => {
      const now = Date.now();
      if (!opts?.fromWatcher) {
        if (!opts?.fromFocus || now - lastQuotaFetchAtRef.current >= 15_000) {
          void refreshAccountQuotaRef.current();
        }
        if (workspaceDirRef.current) {
          // Avoid redundant FileTree reloads on window focus when the OS watcher already tracks changes live
          if (forceReload || !opts?.fromFocus || !watcherActiveRef.current) {
            setTreeRefreshSeq((n) => n + 1);
          }
          setGitRefreshSeq((n) => n + 1);
          const filesCooldown = watcherActiveRef.current ? 60_000 : 15_000;
          if (!opts?.fromFocus || now - lastFilesRefreshAtRef.current >= filesCooldown) {
            setFilesRefreshSeq((n) => n + 1);
          }
        }
      }

      flushAllPendingEditorChanges();
      const rawSnapshotTabs = tabsRef.current;
      const snapshotTabs =
        opts?.onlyPaths && opts.onlyPaths.length > 0
          ? rawSnapshotTabs.filter((tab) =>
              opts.onlyPaths!.some((p) => isSamePath(tab.path, p))
            )
          : rawSnapshotTabs;
      if (snapshotTabs.length === 0) return;

      const updates = new Map<string, Partial<OpenTab>>();
      const lspNotifications: Array<{ serverKey: string; path: string; content: string }> = [];

      await Promise.all(
        snapshotTabs.map(async (tab) => {
          if (tab.isUntitled) return;
          const liveContent = getTabLiveContent(tab);
          const isDirty = Boolean(tab.isDirty) || liveContent !== tab.savedContent;
          if (isDirty && !forceReload) return;
          try {
            const mtime = await getFileMtime(tab.path);
            if (forceReload || mtime !== tab.mtime) {
              if (tab.isImageTab) {
                const freshMeta = await getFileMeta(tab.path);
                updates.set(tab.path, {
                  imageMimeType: inferImageMimeType(tab.path, freshMeta.mimeType),
                  imageSizeBytes: freshMeta.sizeBytes,
                  mtime: freshMeta.mtime,
                  version: ++tabVersionSeqRef.current,
                });
                return;
              }
              if (tab.isMediaTab) {
                const freshMeta = await getFileMeta(tab.path);
                updates.set(tab.path, {
                  mediaKind: freshMeta.kind,
                  mediaMimeType: freshMeta.mimeType,
                  mediaSizeBytes: freshMeta.sizeBytes,
                  mtime: freshMeta.mtime,
                  version: ++tabVersionSeqRef.current,
                });
                return;
              }
              const fresh = await readFileText(tab.path);
              const normalizedFresh = fresh.content.replace(/\r\n/g, "\n");
              if (normalizedFresh === liveContent && normalizedFresh === tab.savedContent) {
                if (mtime !== tab.mtime) {
                  updates.set(tab.path, { mtime: fresh.mtime });
                }
                return;
              }
              for (const target of detectLspTargets(tab.path, customLspConfigsRef.current)) {
                if (lspServersRef.current[target.serverKey]?.status === "ready") {
                  lspNotifications.push({
                    serverKey: target.serverKey,
                    path: tab.path,
                    content: normalizedFresh,
                  });
                }
              }
              updates.set(tab.path, {
                content: normalizedFresh,
                savedContent: normalizedFresh,
                isDirty: false,
                mtime: fresh.mtime,
                version: ++tabVersionSeqRef.current,
              });
            }
          } catch {
            // ignore
          }
        })
      );

      if (updates.size === 0) return;

      flushAllPendingEditorChanges();
      const currentTabs = tabsRef.current;
      const isCurDirty = (t: OpenTab) =>
        Boolean(t.isDirty) || getTabLiveContent(t) !== t.savedContent;
      const lspToSend: Array<{
        serverKey: string;
        path: string;
        content: string;
        docVersion: number;
      }> = [];

      for (const note of lspNotifications) {
        const cur = currentTabs.find((t) => t.path === note.path);
        if (!cur) continue;
        if (!forceReload && isCurDirty(cur)) continue;
        const nextDocVer = (docVersionsRef.current.get(note.path) ?? cur.docVersion) + 1;
        docVersionsRef.current.set(note.path, nextDocVer);
        const existingPatch = updates.get(note.path);
        if (existingPatch) {
          existingPatch.docVersion = nextDocVer;
        }
        lspToSend.push({ ...note, docVersion: nextDocVer });
      }

      const eligiblePaths = new Set<string>();
      for (const [path, patch] of updates.entries()) {
        const cur = currentTabs.find((t) => t.path === path);
        if (!cur) continue;
        if (!forceReload && isCurDirty(cur)) continue;
        eligiblePaths.add(path);
      }

      for (const [path, patch] of updates.entries()) {
        if (!eligiblePaths.has(path)) continue;
        if (patch.content !== undefined) {
          const cur = currentTabs.find((t) => t.path === path);
          if (cur) {
            tabBuffersRef.current.set(path, patch.content);
            if (patch.docVersion === undefined) {
              const nextDocVer = (docVersionsRef.current.get(path) ?? cur.docVersion) + 1;
              docVersionsRef.current.set(path, nextDocVer);
              patch.docVersion = nextDocVer;
            }
          }
        }
      }

      if (eligiblePaths.size === 0) return;

      setTabs((prev) =>
        prev.map((t) => {
          if (!eligiblePaths.has(t.path)) return t;
          const patch = updates.get(t.path);
          if (!patch) return t;
          return { ...t, ...patch };
        })
      );
      setGitRefreshSeq((n) => n + 1);

      for (const note of lspToSend) {
        if (!eligiblePaths.has(note.path)) continue;
        void lspDidChange(note.serverKey, note.path, note.content, note.docVersion);
      }
    },
    [getTabLiveContent]
  );

  const handleGitMutated = useCallback(
    (msg?: string) => {
      if (msg) showToast(msg);
      setFilesRefreshSeq((n) => n + 1);
      void syncOpenTabsFromDisk(true);
    },
    [showToast, syncOpenTabsFromDisk]
  );

  const handleAgentTurnComplete = useCallback(() => {
    if (!watcherActiveRef.current) {
      setFilesRefreshSeq((n) => n + 1);
    }
    void syncOpenTabsFromDisk(false, { fromFocus: watcherActiveRef.current });
  }, [syncOpenTabsFromDisk]);

  const handleRollbackComplete = useCallback(
    async (absPaths: string[]) => {
      if (absPaths.length > 0) {
        const deletedPaths: string[] = [];
        const existingPaths: string[] = [];
        await Promise.all(
          absPaths.map(async (p) => {
            try {
              const m = await getFileMtime(p);
              if (m === 0) deletedPaths.push(p);
              else existingPaths.push(p);
            } catch {
              existingPaths.push(p);
            }
          })
        );
        if (deletedPaths.length > 0) {
          closeTabsWhere((t) => deletedPaths.some((dp) => isSamePath(t.path, dp)));
        }
        if (existingPaths.length > 0) {
          await syncOpenTabsFromDisk(true, { fromWatcher: true, onlyPaths: existingPaths });
        }
      }
      setTreeRefreshSeq((n) => n + 1);
      setFilesRefreshSeq((n) => n + 1);
      setGitRefreshSeq((n) => n + 1);
    },
    [closeTabsWhere, syncOpenTabsFromDisk]
  );

  // Real-time OS File Watcher events: O(1) in-memory patching, scoped single-project rescan, zero-rescan atomic saves
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void onWorkspaceFsChanged((ev) => {
      if (disposed) return;

      const validDirs = allProjectDirsRef.current.filter(Boolean);
      const labels = computeProjectLabels(validDirs);
      let indexChanged = false;
      let genuinelyAddedOrRemoved = false;

      // 1. Remove deleted files or entire deleted subtrees in-memory
      if (ev.removedPaths.length > 0) {
        for (const [rootDir, bucket] of workspaceFilesByRootRef.current.entries()) {
          const nextBucket = bucket.filter(
            (entry) =>
              !ev.removedPaths.some(
                (rp) => isSamePath(entry.absPath, rp) || isSubpathOf(entry.absPath, rp)
              )
          );
          if (nextBucket.length !== bucket.length) {
            workspaceFilesByRootRef.current.set(rootDir, nextBucket);
            indexChanged = true;
            genuinelyAddedOrRemoved = true;
          }
        }
      }

      // 2. Upsert newly created files in-memory; also catch FSEvents coalesced Modify(Data) on brand-new files
      const atomicSavedExistingPaths: string[] = [];
      const sortedDirs = [...validDirs].sort((a, b) => b.length - a.length);
      const clonedRoots = new Set<string>();
      const tryInsertNewFile = (absPath: string): boolean => {
        const key = normIndexPathKey(absPath);
        if (workspaceFilesSetRef.current.has(key)) {
          return false;
        }
        const owner = sortedDirs.find((dir) => isSubpathOf(absPath, dir));
        if (!owner) return false;
        const relPath = relativePathFrom(absPath, owner);
        const projName = labels.get(owner) || pathBasename(owner);
        let bucket = workspaceFilesByRootRef.current.get(owner);
        if (!bucket) {
          bucket = [];
          workspaceFilesByRootRef.current.set(owner, bucket);
          clonedRoots.add(owner);
        } else if (!clonedRoots.has(owner)) {
          bucket = bucket.slice();
          workspaceFilesByRootRef.current.set(owner, bucket);
          clonedRoots.add(owner);
        }
        bucket.push({ absPath, relPath, projectName: projName });
        workspaceFilesSetRef.current.add(key);
        indexChanged = true;
        genuinelyAddedOrRemoved = true;
        return true;
      };

      for (const absPath of ev.upsertFiles) {
        const inserted = tryInsertNewFile(absPath);
        if (!inserted || tabsRef.current.some((t) => isSamePath(t.path, absPath))) {
          atomicSavedExistingPaths.push(absPath);
        }
      }
      for (const absPath of ev.contentPaths) {
        tryInsertNewFile(absPath);
      }

      if (indexChanged) {
        commitWorkspaceFilesFromCache(validDirs);
      }

      // 3. Scoped WalkParallel rescan ONLY for affected project root(s) (bulk git checkout / folder move / .gitignore edit)
      if (ev.rescanRoots.length > 0) {
        void refreshWorkspaceFiles(validDirs, ev.rescanRoots);
      }

      const shouldRefreshTree =
        ev.treeChanged || genuinelyAddedOrRemoved || ev.rescanRoots.length > 0;
      const allContentPaths =
        atomicSavedExistingPaths.length > 0
          ? [...ev.contentPaths, ...atomicSavedExistingPaths]
          : ev.contentPaths;

      // Suppress redundant work for our own recent Cmd+S saves
      if (!shouldRefreshTree && !ev.gitChanged && allContentPaths.length > 0) {
        const recentSave = lastInternalSaveRef.current;
        const isOwnRecentSave =
          recentSave.path &&
          Date.now() - recentSave.at < 1000 &&
          allContentPaths.every((p) => isSamePath(p, recentSave.path));
        if (isOwnRecentSave) return;
      }

      if (shouldRefreshTree) {
        setTreeRefreshSeq((n) => n + 1);
      }
      if (shouldRefreshTree || ev.gitChanged || allContentPaths.length > 0) {
        setGitRefreshSeq((n) => n + 1);
      }

      // Live reload clean open tabs: check all tabs on branch/bulk switch/content overflow, or ONLY matching tab(s) on file edit
      if (ev.gitChanged || ev.rescanRoots.length > 0 || ev.contentOverflow) {
        void syncOpenTabsFromDisk(false, { fromWatcher: true });
      } else if (allContentPaths.length > 0) {
        void syncOpenTabsFromDisk(false, { fromWatcher: true, onlyPaths: allContentPaths });
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [
    computeProjectLabels,
    commitWorkspaceFilesFromCache,
    normIndexPathKey,
    refreshWorkspaceFiles,
    syncOpenTabsFromDisk,
  ]);

  // Refresh open tabs & git status when window regains focus (catches git checkout/restore from terminal)
  useEffect(() => {
    const onWindowFocus = () => {
      void syncOpenTabsFromDisk(false, { fromFocus: true });
    };
    window.addEventListener("focus", onWindowFocus);
    return () => window.removeEventListener("focus", onWindowFocus);
  }, [syncOpenTabsFromDisk]);

  const handleInlineAgentPrompt = useCallback(
    (instruction: string, selection: CursorSelectionInfo) => {
      const curPath = activeTabPathRef.current;
      if (!curPath) return;
      setShowRight(true);
      const range =
        selection.startLine === selection.endLine
          ? `L${selection.startLine}`
          : `L${selection.startLine}-L${selection.endLine}`;
      const prompt = `@[${curPath}:${range}] ${instruction}`;
      setQueuedInlinePrompt({ text: prompt, seq: Date.now() });
    },
    []
  );

  const navigateWithHistory = useCallback(
    (targetPath: string, targetLine?: number, targetEndLine?: number, targetCol?: number) => {
      const curPath = activeTabPathRef.current;
      if (curPath) {
        navBackRef.current.push({ path: curPath, line: cursorInfoRef.current.line });
        if (navBackRef.current.length > 50) navBackRef.current.shift();
        navForwardRef.current = [];
      }
      void openFile(targetPath, targetLine, undefined, false, targetEndLine, targetCol);
    },
    [openFile]
  );

  const navigateWithHistoryRef = useRef(navigateWithHistory);
  navigateWithHistoryRef.current = navigateWithHistory;
  const stableOpenFileFromAgent = useCallback(
    (p: string, line?: number, endLine?: number, col?: number) => {
      navigateWithHistoryRef.current(p, line, endLine, col);
    },
    []
  );
  const handleCloseQuickOpen = useCallback(() => {
    setQuickOpenVisible(false);
    setEditorFocusSeq((s) => s + 1);
  }, []);
  const revealTabInSidebar = useCallback((tabPath: string) => {
    if (!tabPath || tabPath.startsWith("untitled://")) return;
    setShowLeft(true);
    setLeftTab("files");
    const ownerProj = projectsRef.current.find((p) => isSubpathOf(tabPath, p));
    if (ownerProj) {
      setCollapsedProjects((prev) => (prev[ownerProj] ? { ...prev, [ownerProj]: false } : prev));
    }
    const nextSeq = ++revealSeqCounterRef.current;
    setRevealRequest({ path: tabPath, seq: nextSeq });
  }, []);
  const handleOpenAccountModal = useCallback(() => setAccountModalOpen(true), []);
  const handleAgentConnectionChange = useCallback((connected: boolean, label: string) => {
    setAcpConnected(connected);
    setAcpStatusLabel(label);
  }, []);
  const handleShowDefinitions = useCallback((symbol: string, defs: SymbolDefinition[]) => {
    setDefPicker({ symbol, defs });
  }, []);
  const handleRevealInFinder = useCallback(
    (p: string) => {
      void revealInFinder(p).catch((err) => showToast(String(err)));
    },
    [showToast]
  );
  const handleAttachToAgent = useCallback((p: string) => {
    setShowRight(true);
    setQueuedAttachPath({ path: p, seq: Date.now() });
  }, []);
  const handleOpenImageAsText = useCallback(
    (p: string) => {
      void openFile(p, undefined, undefined, true);
    },
    [openFile]
  );

  const navigateBack = useCallback(() => {
    const prev = navBackRef.current.pop();
    if (!prev) return;
    const curPath = activeTabPathRef.current;
    if (curPath) {
      navForwardRef.current.push({ path: curPath, line: cursorInfoRef.current.line });
    }
    void openFile(prev.path, prev.line);
  }, [openFile]);

  const navigateForward = useCallback(() => {
    const next = navForwardRef.current.pop();
    if (!next) return;
    const curPath = activeTabPathRef.current;
    if (curPath) {
      navBackRef.current.push({ path: curPath, line: cursorInfoRef.current.line });
    }
    void openFile(next.path, next.line);
  }, [openFile]);

  // Global Sublime-inspired shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const inTerminal =
        e.target instanceof Element && !!e.target.closest(".terminal-drawer, .xterm");

      // Toggle Terminal Drawer works everywhere (including inside Terminal): Cmd+` / Ctrl+`
      if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === "`" || e.code === "Backquote")) {
        e.preventDefault();
        setShowTerminal((v) => !v);
        return;
      }

      // When focused inside the Terminal, let all shell/TUI shortcuts (Ctrl+W/B/P/N/L/S/R/C/D/Z/K/U/J/-, Alt+Arrows, etc.)
      // pass straight through to the PTY so vim, nano, git commit --amend, less, tmux, zsh work natively.
      if (inTerminal) {
        const key = e.key.toLowerCase();
        if (isMac) {
          if (!e.metaKey || e.ctrlKey || e.altKey) return;
          if (key === "p" && e.shiftKey) {
            e.preventDefault();
            setCommandPaletteVisible((v) => !v);
          } else if (key === "p" && !e.shiftKey) {
            e.preventDefault();
            if (quickOpenVisibleRef.current) {
              setQuickOpenVisible(false);
              setEditorFocusSeq((s) => s + 1);
            } else if (projectsRef.current.length > 0 || workspaceDirRef.current) {
              setQuickOpenVisible(true);
              const fallbackCooldown = watcherActiveRef.current ? 60_000 : 4_000;
              if (Date.now() - lastFilesRefreshAtRef.current >= fallbackCooldown) {
                setFilesRefreshSeq((n) => n + 1);
              }
            }
          } else if (e.key === "," && !e.shiftKey) {
            e.preventDefault();
            setSettingsModalOpen((v) => !v);
          } else if (e.key === "\\" && !e.shiftKey) {
            e.preventDefault();
            toggleSplitEditor();
          } else if (key === "f" && e.shiftKey) {
            e.preventDefault();
            setShowLeft(true);
            setLeftTab("search");
            setSearchFocusSeq((n) => n + 1);
          } else if (key === "g" && e.shiftKey) {
            e.preventDefault();
            setShowLeft(true);
            setLeftTab("git");
            setGitRefreshSeq((n) => n + 1);
          } else if (key === "b" && !e.shiftKey) {
            e.preventDefault();
            setShowLeft((v) => !v);
          }
          return;
        } else {
          if (!e.ctrlKey || e.altKey) return;
          if (key === "p" && e.shiftKey) {
            e.preventDefault();
            setCommandPaletteVisible((v) => !v);
          } else if (key === "f" && e.shiftKey) {
            e.preventDefault();
            setShowLeft(true);
            setLeftTab("search");
            setSearchFocusSeq((n) => n + 1);
          } else if (key === "g" && e.shiftKey) {
            e.preventDefault();
            setShowLeft(true);
            setLeftTab("git");
            setGitRefreshSeq((n) => n + 1);
          } else if (e.key === "," && !e.shiftKey) {
            e.preventDefault();
            setSettingsModalOpen((v) => !v);
          }
          return;
        }
      }

      // Navigate Back & Forward: Ctrl+- / Ctrl+Shift+- on macOS; Alt+Left / Alt+Right on Windows/Linux
      if (isMac && e.ctrlKey && !e.metaKey && (e.key === "-" || e.key === "_")) {
        e.preventDefault();
        if (e.shiftKey) navigateForward();
        else navigateBack();
        return;
      }
      if (!isMac && e.altKey && !e.ctrlKey && !e.metaKey) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          navigateBack();
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          navigateForward();
          return;
        }
      }

      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;

      const key = e.key.toLowerCase();
      if (key === "p" && e.shiftKey) {
        e.preventDefault();
        setCommandPaletteVisible((v) => !v);
      } else if (key === "p" && !e.shiftKey) {
        e.preventDefault();
        if (quickOpenVisibleRef.current) {
          setQuickOpenVisible(false);
          setEditorFocusSeq((s) => s + 1);
        } else if (projectsRef.current.length > 0 || workspaceDirRef.current) {
          setQuickOpenVisible(true);
          const fallbackCooldown = watcherActiveRef.current ? 60_000 : 4_000;
          if (Date.now() - lastFilesRefreshAtRef.current >= fallbackCooldown) {
            setFilesRefreshSeq((n) => n + 1);
          }
        }
      } else if (e.key === "," && !e.shiftKey) {
        e.preventDefault();
        setSettingsModalOpen((v) => !v);
      } else if (e.key === "\\" && !e.shiftKey) {
        e.preventDefault();
        toggleSplitEditor();
      } else if (key === "f" && e.shiftKey) {
        e.preventDefault();
        setShowLeft(true);
        setLeftTab("search");
        setSearchFocusSeq((n) => n + 1);
      } else if (key === "g" && e.shiftKey) {
        e.preventDefault();
        setShowLeft(true);
        setLeftTab("git");
        setGitRefreshSeq((n) => n + 1);
      } else if (key === "b" && !e.shiftKey) {
        e.preventDefault();
        setShowLeft((v) => !v);
      } else if (key === "l" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setShowRight(true);
        const curPath = activeTabPathRef.current;
        if (curPath) {
          const curCursor = cursorInfoRef.current;
          const lineRange =
            curCursor.startLine === curCursor.endLine
              ? `L${curCursor.startLine}`
              : `L${curCursor.startLine}-L${curCursor.endLine}`;
          setQueuedContextRef({
            id: `ref-${Date.now()}`,
            path: curPath,
            lineRange,
            seq: Date.now(),
          });
        }
      } else if (key === "l" && e.altKey) {
        e.preventDefault();
        setShowRight((v) => !v);
      } else if (key === "w" && !e.shiftKey) {
        if (showingFindResultsRef.current) {
          e.preventDefault();
          setFindResultsTab(null);
          setShowingFindResults(false);
        } else if (diffViewRef.current) {
          e.preventDefault();
          setDiffView(null);
        } else if (activeTabPathRef.current) {
          e.preventDefault();
          closeTab(activeTabPathRef.current);
        }
      } else if (key === "t" && e.shiftKey && !e.altKey) {
        e.preventDefault();
        reopenLastClosedTab();
      } else if (key === "n" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        createUntitledTab();
      } else if (key === "s" && !e.shiftKey) {
        e.preventDefault();
        void saveActiveFile();
      } else if (key === "=" || key === "+") {
        e.preventDefault();
        patchIdeSettingsRef.current({
          editorFontSize: Math.min(22, ideSettingsRef.current.editorFontSize + 1),
        });
      } else if (key === "-") {
        e.preventDefault();
        patchIdeSettingsRef.current({
          editorFontSize: Math.max(10, ideSettingsRef.current.editorFontSize - 1),
        });
      } else if (key === "0") {
        e.preventDefault();
        patchIdeSettingsRef.current({ editorFontSize: 14 });
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeTab, reopenLastClosedTab, createUntitledTab, saveActiveFile, navigateBack, navigateForward, toggleSplitEditor]);

  // Native macOS menu bar events (Cmd+Z/Shift+Z for non-CodeMirror inputs, Cmd+S, Cmd+W)
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<string>("menu-action", (event) => {
      const action = event.payload;
      if (action === "undo" || action === "redo") {
        const active = document.activeElement;
        if (active && active.closest(".cm-editor, .terminal-drawer, .xterm")) return;
        try {
          document.execCommand(action);
        } catch {
          // ignore
        }
      } else if (action === "new-file") {
        createUntitledTab();
      } else if (action === "save") {
        void saveActiveFile();
      } else if (action === "close-tab") {
        if (showingFindResultsRef.current) {
          setFindResultsTab(null);
          setShowingFindResults(false);
        } else if (diffViewRef.current) {
          setDiffView(null);
        } else if (activeTabPathRef.current) {
          closeTab(activeTabPathRef.current);
        }
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [closeTab, createUntitledTab, saveActiveFile]);

  const applyPackagesBundle = useCallback(
    (bundle: PackagesBundle) => {
      packagesDirRef.current = bundle.packagesDir;
      setPackagesBundle(bundle);
      const parsedThemes: ParsedCustomTheme[] = [];
      for (const pkg of bundle.themes) {
        const parsed = parseCustomThemePackage(pkg);
        if (parsed) parsedThemes.push(parsed);
      }
      registerCustomThemes(parsedThemes);
      registerCustomIconPacks(bundle.iconPacks);
      applyUserCustomCss(bundle.userCss);
      setPackagesRevision((n) => n + 1);
      void refreshCustomLspConfigs();
    },
    [refreshCustomLspConfigs]
  );

  const reloadPackages = useCallback(async () => {
    try {
      const bundle = await packagesList();
      applyPackagesBundle(bundle);
      void refreshCustomLspConfigs();
      return bundle;
    } catch {
      return null;
    }
  }, [applyPackagesBundle, refreshCustomLspConfigs]);

  useEffect(() => {
    void reloadPackages();
  }, [reloadPackages]);

  useEffect(() => {
    safeSetStorage("matchbox_ide_icon_pack", iconPackId);
    setActiveIconPackId(iconPackId);
  }, [iconPackId]);

  useEffect(() => {
    const custom = getCustomThemeById(themeName);
    applyCustomThemeCssVars(ideShellRef.current, custom);
    applyCustomThemeCssVars(document.documentElement, custom);
  }, [themeName, packagesRevision]);

  const allThemes = useMemo(() => {
    void packagesRevision;
    return getAllEditorThemes();
  }, [packagesRevision]);

  const ideSettings: IdeSettings = useMemo(
    () => ({
      themeName,
      iconPackId,
      editorFontSize: fontSize,
      ...extraSettings,
    }),
    [themeName, iconPackId, fontSize, extraSettings]
  );
  const ideSettingsRef = useRef<IdeSettings>(ideSettings);
  ideSettingsRef.current = ideSettings;

  const handleIdeSettingsChange = useCallback((next: IdeSettings) => {
    setThemeName(next.themeName);
    setIconPackId(next.iconPackId || DEFAULT_ICON_PACK_ID);
    setFontSize(next.editorFontSize);
    setExtraSettings({
      uiStyle: next.uiStyle === "modern" ? "modern" : "classic",
      sidebarFontSize: next.sidebarFontSize,
      chatFontSize: next.chatFontSize,
      terminalFontSize: next.terminalFontSize,
      tabSize: next.tabSize,
      wordWrap: next.wordWrap,
      rulerEnabled: !!next.rulerEnabled,
      rulerColumn:
        typeof next.rulerColumn === "number" && next.rulerColumn >= 40 && next.rulerColumn <= 200
          ? Math.round(next.rulerColumn)
          : DEFAULT_IDE_SETTINGS.rulerColumn,
      autoComplete: next.autoComplete,
      autoCompleteOnTyping: next.autoCompleteOnTyping,
      autoCompleteDelayMs: next.autoCompleteDelayMs,
      autoCompleteMaxRendered: next.autoCompleteMaxRendered,
      autoSaveOnBlur: next.autoSaveOnBlur,
      ensureNewlineAtEofOnSave: next.ensureNewlineAtEofOnSave,
      trimTrailingWhitespaceOnSave: next.trimTrailingWhitespaceOnSave,
      autoApproveAgent: next.autoApproveAgent,
    });
    if (settingsJsonLoadedRef.current) {
      if (settingsSaveTimerRef.current !== null) {
        window.clearTimeout(settingsSaveTimerRef.current);
      }
      const payload = {
        themeName: next.themeName,
        iconPackId: next.iconPackId || DEFAULT_ICON_PACK_ID,
        uiStyle: next.uiStyle === "classic" ? "classic" : "modern",
        editorFontSize: next.editorFontSize,
        sidebarFontSize: next.sidebarFontSize,
        chatFontSize: next.chatFontSize,
        terminalFontSize: next.terminalFontSize,
        tabSize: next.tabSize,
        wordWrap: next.wordWrap,
        ruler_enabled: !!next.rulerEnabled,
        ruler_column:
          typeof next.rulerColumn === "number" && next.rulerColumn >= 40 && next.rulerColumn <= 200
            ? Math.round(next.rulerColumn)
            : DEFAULT_IDE_SETTINGS.rulerColumn,
        auto_complete: next.autoComplete,
        auto_complete_on_typing: next.autoCompleteOnTyping,
        auto_complete_delay_ms: next.autoCompleteDelayMs,
        auto_complete_max_rendered: next.autoCompleteMaxRendered,
        autoSaveOnBlur: next.autoSaveOnBlur,
        ensure_newline_at_eof_on_save: next.ensureNewlineAtEofOnSave,
        trim_trailing_whitespace_on_save: next.trimTrailingWhitespaceOnSave,
        autoApproveAgent: next.autoApproveAgent,
      };
      settingsSaveTimerRef.current = window.setTimeout(() => {
        settingsSaveTimerRef.current = null;
        void settingsSave(payload).catch(() => {});
      }, 250);
    }
  }, []);

  const handleResetSettings = useCallback(() => {
    handleIdeSettingsChange(DEFAULT_IDE_SETTINGS);
    showToast("Đã khôi phục cài đặt mặc định");
  }, [handleIdeSettingsChange, showToast]);

  const patchIdeSettings = useCallback(
    (partial: Partial<IdeSettings>) => {
      handleIdeSettingsChange({ ...ideSettingsRef.current, ...partial });
    },
    [handleIdeSettingsChange]
  );
  const patchIdeSettingsRef = useRef(patchIdeSettings);
  patchIdeSettingsRef.current = patchIdeSettings;

  const splitTab = useMemo(
    () => (splitTabPath ? tabs.find((t) => t.path === splitTabPath) || null : null),
    [splitTabPath, tabs]
  );

  useEffect(() => {
    if (!splitTab || splitTab.isImageTab || splitTab.isMediaTab) return;
    void ensureLspForFile(splitTab.path, getTabLiveContent(splitTab), splitTab.docVersion);
  }, [
    splitTab?.path,
    splitTab?.isImageTab,
    splitTab?.isMediaTab,
    lspServers,
    customLspConfigs,
    ensureLspForFile,
    getTabLiveContent,
  ]);

  const openTabPaths = useMemo(() => tabs.map((t) => t.path), [tabs]);

  const quickOpenEntries = useMemo<QuickOpenEntry[]>(() => {
    if (!quickOpenVisible) return [];
    // Scope Cmd+P to the currently selected active project (workspaceDir)
    const activeBucket = workspaceDir
      ? workspaceFilesByRootRef.current.get(workspaceDir)
      : undefined;
    const baseEntries = activeBucket
      ? activeBucket
      : workspaceDir
        ? workspaceFiles.filter((e) => isSubpathOf(e.absPath, workspaceDir))
        : workspaceFiles;

    if (tabs.length === 0) return baseEntries;
    const seen = new Set<string>();
    for (let i = 0; i < baseEntries.length; i++) {
      seen.add(baseEntries[i].absPath);
    }
    const extras: QuickOpenEntry[] = [];
    for (const tab of tabs) {
      if (workspaceDir && !isSubpathOf(tab.path, workspaceDir)) continue;
      if (seen.has(tab.path)) continue;
      seen.add(tab.path);
      const relPath = workspaceDir ? relativePathFrom(tab.path, workspaceDir) : tab.name;
      extras.push({
        absPath: tab.path,
        relPath,
        projectName: workspaceDir ? pathBasename(workspaceDir) : undefined,
      });
    }
    return extras.length > 0 ? [...extras, ...baseEntries] : baseEntries;
  }, [quickOpenVisible, workspaceDir, workspaceFiles, tabs]);

  const activeIsMarkdown = !!activeTab && !activeTab.isImageTab && !activeTab.isMediaTab && isMarkdownPath(activeTab.path);
  const activeIsCsv = !!activeTab && !activeTab.isImageTab && !activeTab.isMediaTab && isCsvPath(activeTab.path);
  const activePreviewOn = !!(activeTab && previewModeByPath[activeTab.path]);

  const paletteCommands: PaletteCommand[] = useMemo(() => {
    if (!commandPaletteVisible) return EMPTY_COMMANDS;
    const base: PaletteCommand[] = [
      {
        id: "goto-file",
        category: "File",
        label: "Goto Anything (Mở nhanh file)",
        shortcut: `${MOD_SYMBOL}P`,
        keywords: "open file quick",
        action: () => (projects.length > 0 || workspaceDir) && setQuickOpenVisible(true),
      },
      {
        id: "add-project",
        category: "File",
        label: "Add Project Folder",
        keywords: "workspace folder",
        action: () => void addProjectFolder(),
      },
      {
        id: "save-file",
        category: "File",
        label: "Save Active File",
        shortcut: `${MOD_SYMBOL}S`,
        action: () => void saveActiveFile(),
      },
      {
        id: "reopen-closed-tab",
        category: "Tab",
        label: "Reopen Closed Tab (Mở lại tab vừa đóng)",
        shortcut: `${MOD_SYMBOL}⇧T`,
        keywords: "reopen undo close tab history",
        action: () => reopenLastClosedTab(),
      },
      {
        id: "close-other-tabs",
        category: "Tab",
        label: "Close Other Tabs",
        keywords: "tab close others",
        action: () => {
          if (activeTabPathRef.current) closeOtherTabs(activeTabPathRef.current);
        },
      },
      {
        id: "close-tabs-left",
        category: "Tab",
        label: "Close Tabs to the Left",
        keywords: "tab close left",
        action: () => {
          if (activeTabPathRef.current) closeTabsToLeft(activeTabPathRef.current);
        },
      },
      {
        id: "close-tabs-right",
        category: "Tab",
        label: "Close Tabs to the Right",
        keywords: "tab close right",
        action: () => {
          if (activeTabPathRef.current) closeTabsToRight(activeTabPathRef.current);
        },
      },
      {
        id: "close-saved-tabs",
        category: "Tab",
        label: "Close Saved Tabs",
        keywords: "tab close clean saved",
        action: () => closeSavedTabs(),
      },
      {
        id: "close-all-tabs",
        category: "Tab",
        label: "Close All Tabs",
        keywords: "tab close all clear",
        action: () => closeAllTabs(),
      },
      {
        id: "toggle-terminal",
        category: "View",
        label: showTerminal ? "Hide Integrated Terminal" : "Show Integrated Terminal",
        shortcut: `${MOD_SYMBOL}\``,
        keywords: "shell bash powershell console",
        action: () => setShowTerminal((v) => !v),
      },
      {
        id: "toggle-split",
        category: "View",
        label: splitTabPath ? "Close Split Editor" : "Split Editor Side-by-Side",
        shortcut: `${MOD_SYMBOL}\\`,
        keywords: "columns pane two",
        action: () => toggleSplitEditor(),
      },
      {
        id: "toggle-word-wrap",
        category: "Editor",
        label: extraSettings.wordWrap ? "Disable Word Wrap" : "Enable Word Wrap",
        keywords: "wrap lines",
        action: () =>
          patchIdeSettingsRef.current({ wordWrap: !ideSettingsRef.current.wordWrap }),
      },
      {
        id: "toggle-ruler",
        category: "Editor",
        label: extraSettings.rulerEnabled
          ? `Hide Editor Ruler (${extraSettings.rulerColumn})`
          : `Show Editor Ruler (${extraSettings.rulerColumn})`,
        keywords: "ruler column guide line length",
        action: () =>
          patchIdeSettingsRef.current({ rulerEnabled: !ideSettingsRef.current.rulerEnabled }),
      },
      {
        id: "fold-toggle",
        category: "Editor",
        label: "Toggle Fold Block (Thu gọn / Mở khối code)",
        shortcut: isMac ? "⌘⌥[" : "Ctrl+Shift+[",
        keywords: "fold collapse expand block code",
        action: () => {
          runActiveEditorFoldAction("toggle");
        },
      },
      {
        id: "fold-all",
        category: "Editor",
        label: "Fold All Blocks (Thu gọn toàn bộ)",
        shortcut: isMac ? "⌘⌥⇧[" : "Ctrl+Alt+[",
        keywords: "fold collapse all",
        action: () => {
          runActiveEditorFoldAction("fold-all");
        },
      },
      {
        id: "unfold-all",
        category: "Editor",
        label: "Unfold All Blocks (Mở toàn bộ)",
        shortcut: isMac ? "⌘⌥⇧]" : "Ctrl+Alt+]",
        keywords: "unfold expand all",
        action: () => {
          runActiveEditorFoldAction("unfold-all");
        },
      },
      {
        id: "fold-level-1",
        category: "Editor",
        label: "Fold Level 1 (Thu gọn khối cấp 1)",
        keywords: "fold collapse level 1",
        action: () => {
          runActiveEditorFoldAction("fold-level-1");
        },
      },
      {
        id: "fold-level-2",
        category: "Editor",
        label: "Fold Level 2 (Thu gọn method / describe)",
        keywords: "fold collapse level 2",
        action: () => {
          runActiveEditorFoldAction("fold-level-2");
        },
      },
      {
        id: "fold-level-3",
        category: "Editor",
        label: "Fold Level 3 (Thu gọn khối lồng cấp 3)",
        keywords: "fold collapse level 3",
        action: () => {
          runActiveEditorFoldAction("fold-level-3");
        },
      },
      {
        id: "toggle-left",
        category: "View",
        label: showLeft ? "Hide Left Sidebar" : "Show Left Sidebar",
        shortcut: `${MOD_SYMBOL}B`,
        action: () => setShowLeft((v) => !v),
      },
      {
        id: "toggle-right",
        category: "View",
        label: showRight ? "Hide Agent Panel" : "Show Agent Panel",
        shortcut: `${MOD_SYMBOL}L`,
        action: () => setShowRight((v) => !v),
      },
      {
        id: "find-workspace",
        category: "Search",
        label: "Find in Workspace (Ripgrep)",
        shortcut: `${MOD_SYMBOL}${SHIFT_SYMBOL}F`,
        action: () => {
          setShowLeft(true);
          setLeftTab("search");
          setSearchFocusSeq((n) => n + 1);
        },
      },
      {
        id: "open-git",
        category: "Git",
        label: "Open Git Source Control",
        shortcut: `${MOD_SYMBOL}${SHIFT_SYMBOL}G`,
        action: () => {
          setShowLeft(true);
          setLeftTab("git");
          setGitRefreshSeq((n) => n + 1);
        },
      },
      {
        id: "new-agent-thread",
        category: "Agent",
        label: "New Parallel Agent Thread",
        keywords: "chat session parallel",
        action: () => {
          setShowRight(true);
          setNewThreadSeq((n) => n + 1);
        },
      },
      {
        id: "provider-antigravity",
        category: "Agent",
        label: "Switch Agent Provider → Antigravity",
        action: () => {
          setShowRight(true);
          setAgentProvider("antigravity");
        },
      },
      {
        id: "provider-codex",
        category: "Agent",
        label: "Switch Agent Provider → OpenAI Codex",
        action: () => {
          setShowRight(true);
          setAgentProvider("codex");
        },
      },
      {
        id: "provider-claude",
        category: "Agent",
        label: "Switch Agent Provider → Claude Code",
        action: () => {
          setShowRight(true);
          setAgentProvider("claude");
        },
      },
      {
        id: "open-settings",
        category: "Preferences",
        label: "Open Settings (Cài đặt IDE & Chat)",
        shortcut: `${MOD_SYMBOL},`,
        keywords: "font wrap tab approve",
        action: () => {
          setSettingsInitialTab("general");
          setSettingsModalOpen(true);
        },
      },
      {
        id: "check-updates",
        category: "Preferences",
        label: "Check for Updates (Kiểm tra phiên bản mới)",
        keywords: "update upgrade version release",
        action: () => void checkForUpdates(true),
      },
      {
        id: "open-setup",
        category: "Tools",
        label: "Open Tool Setup (rg, agy, codex, claude, LSP)",
        action: () => {
          setSettingsInitialTab("setup");
          setSettingsModalOpen(true);
          void refreshDeps();
        },
      },
      {
        id: "open-account",
        category: "Tools",
        label: "Open Account & Quota",
        action: () => setAccountModalOpen(true),
      },
      {
        id: "reload-lsp",
        category: "Tools",
        label: "Restart LSP Language Servers",
        action: () => {
          void restartAllLspServers(false);
        },
      },
      {
        id: "zoom-in",
        category: "View",
        label: "Zoom In Editor Font",
        shortcut: `${MOD_SYMBOL}+`,
        action: () =>
          patchIdeSettingsRef.current({
            editorFontSize: Math.min(22, ideSettingsRef.current.editorFontSize + 1),
          }),
      },
      {
        id: "zoom-out",
        category: "View",
        label: "Zoom Out Editor Font",
        shortcut: `${MOD_SYMBOL}-`,
        action: () =>
          patchIdeSettingsRef.current({
            editorFontSize: Math.max(10, ideSettingsRef.current.editorFontSize - 1),
          }),
      },
    ];

    if (activeTab && (activeIsMarkdown || activeIsCsv)) {
      base.unshift({
        id: "toggle-doc-preview",
        category: "View",
        label: activePreviewOn
          ? `Switch ${activeTab.name} to Raw Code`
          : activeIsMarkdown
            ? `Open Markdown Preview (${activeTab.name})`
            : `Open Table Preview (${activeTab.name})`,
        keywords: "markdown csv table preview",
        action: () => {
          flushAllPendingEditorChanges();
          setPreviewModeByPath((prev) => ({
            ...prev,
            [activeTab.path]: !prev[activeTab.path],
          }));
        },
      });
    }

    for (const t of allThemes) {
      base.push({
        id: `theme-${t.id}`,
        category: "Theme",
        label: `Color Theme: ${t.label}`,
        keywords: "color dark light appearance",
        action: () => patchIdeSettingsRef.current({ themeName: t.id }),
      });
    }
    return base;
  }, [
    commandPaletteVisible,
    workspaceDir,
    showTerminal,
    splitTabPath,
    reopenLastClosedTab,
    closeOtherTabs,
    closeTabsToLeft,
    closeTabsToRight,
    closeSavedTabs,
    closeAllTabs,
    extraSettings.wordWrap,
    extraSettings.rulerEnabled,
    extraSettings.rulerColumn,
    showLeft,
    showRight,
    activeTab,
    activeIsMarkdown,
    activeIsCsv,
    activePreviewOn,
    addProjectFolder,
    saveActiveFile,
    toggleSplitEditor,
    refreshDeps,
    showToast,
  ]);

  const workspaceName = pathBasename(workspaceDir) || "No Project";
  const agentWorkspaceDir = useMemo(() => commonAncestorDir(projects), [projects]);
  const activeDiagnostics = activeTabPath ? diagnosticsMap[activeTabPath] || EMPTY_DIAGNOSTICS : EMPTY_DIAGNOSTICS;
  const activeLspTargets = useMemo(
    () => (activeTabPath && !activeIsBinary ? detectLspTargets(activeTabPath, customLspConfigs) : []),
    [activeTabPath, activeIsBinary, customLspConfigs]
  );
  const activeLspReadyKeys = useMemo(
    () =>
      activeLspTargets
        .filter((t) => lspServers[t.serverKey]?.status === "ready")
        .map((t) => t.serverKey),
    [activeLspTargets, lspServers]
  );
  const activeLspStates = activeLspTargets
    .map((t) => ({ key: t.serverKey, ...lspServers[t.serverKey] }))
    .filter(
      (
        x
      ): x is {
        key: string;
        name: string;
        status: "starting" | "ready" | "error";
        error?: string;
      } => Boolean(x.name && x.status)
    );
  const activeLspSummary = useMemo(() => {
    if (activeLspStates.length === 0) return null;
    const anyReady = activeLspStates.some((s) => s.status === "ready");
    const anyStarting = activeLspStates.some((s) => s.status === "starting");
    const status: "starting" | "ready" | "error" = anyReady
      ? "ready"
      : anyStarting
        ? "starting"
        : "error";
    const label = activeLspStates
      .map(
        (s) =>
          `${s.name}${s.status === "starting" ? "..." : s.status === "error" ? " (off)" : ""}`
      )
      .join(" + ");
    const tooltip = activeLspStates
      .map((s) => (s.error ? `${s.name}: ${s.error}` : `${s.name}: ${s.status}`))
      .join("\n");
    return { status, label, tooltip };
  }, [activeLspStates]);
  const splitLspReadyKeys = useMemo(() => {
    if (!splitTab || splitTab.isImageTab || splitTab.isMediaTab) return [];
    return detectLspTargets(splitTab.path, customLspConfigs)
      .filter((t) => lspServers[t.serverKey]?.status === "ready")
      .map((t) => t.serverKey);
  }, [splitTab?.path, splitTab?.isImageTab, splitTab?.isMediaTab, customLspConfigs, lspServers]);
  const errorCount = activeDiagnostics.filter((d) => d.severity === "error").length;
  const warnCount = activeDiagnostics.filter((d) => d.severity === "warning").length;

  return (
    <div
      ref={ideShellRef}
      className="ide-shell"
      data-theme={themeName}
      data-ui-style={extraSettings.uiStyle}
      style={
        {
          "--chat-font-size": `${extraSettings.chatFontSize}px`,
          "--sidebar-font-size": `${extraSettings.sidebarFontSize}px`,
          "--sidebar-row-height": `${Math.round(extraSettings.sidebarFontSize * 1.85 + 2)}px`,
          "--left-sidebar-width": `${leftWidth}px`,
          "--right-sidebar-width": `${rightWidth}px`,
          "--terminal-drawer-height": `${terminalHeight}px`,
        } as React.CSSProperties
      }
    >
      <header
        className={`topbar ${isMac ? "topbar-mac-overlay" : "topbar-win-frameless"}`}
        data-tauri-drag-region
      >
        <div className="topbar-left" data-tauri-drag-region>
          <div className="brand" data-tauri-drag-region>
            <img src="/mb-logo-app.png" alt="MatchBoxIDE" className="brand-logo" />
            <span className="brand-name">MatchBoxIDE</span>
          </div>
          <div className="workspace-switcher" ref={projectMenuRef}>
            <button
              type="button"
              className={`workspace-btn ${projectMenuOpen ? "open" : ""}`}
              onClick={() => {
                if (projects.length === 0) {
                  void addProjectFolder();
                } else {
                  setProjectMenuOpen((v) => !v);
                }
              }}
              title={
                workspaceDir
                  ? `Active Project: ${workspaceDir} (click để đổi dự án focus)`
                  : "Add Project Folder"
              }
            >
              <FolderOpen size={13} />
              <span className="workspace-btn-label">
                {workspaceDir ? workspaceName : "Add Project"}
              </span>
              {projects.length > 0 && <ChevronDown size={11} className="workspace-btn-caret" />}
            </button>

            {projectMenuOpen && (
              <div className="workspace-popover">
                <div className="workspace-popover-header">Active Project</div>
                <div className="workspace-popover-list">
                  {projects.map((projDir) => {
                    const name = pathBasename(projDir) || projDir;
                    const isSelected = projDir === workspaceDir;
                    return (
                      <button
                        key={projDir}
                        type="button"
                        className={`workspace-option ${isSelected ? "selected" : ""}`}
                        onClick={() => selectActiveProject(projDir)}
                        title={projDir}
                      >
                        <FolderOpen size={13} className="workspace-option-icon" />
                        <span className="workspace-option-name">{name}</span>
                        {isSelected && <Check size={12} className="workspace-option-check" />}
                      </button>
                    );
                  })}
                </div>
                <div className="workspace-popover-sep" />
                <button
                  type="button"
                  className="workspace-option add-project-opt"
                  onClick={() => {
                    setProjectMenuOpen(false);
                    void addProjectFolder();
                  }}
                >
                  <FolderPlus size={13} />
                  <span className="workspace-option-name">Add Project Folder...</span>
                </button>
              </div>
            )}
          </div>
        </div>

        <div
          className="topbar-drag-spacer"
          data-tauri-drag-region
          onDoubleClick={() => {
            if (!isMac) void getCurrentWindow().toggleMaximize().catch(() => {});
          }}
        />

        <div className="topbar-right">
          {activeTab && activeTab.isDirty && (
            <button className="topbar-btn accent" onClick={saveActiveFile} title={`Save (${MOD_LABEL}+S)`}>
              <Save size={13} />
              <span>Save</span>
            </button>
          )}
          <button
            className="topbar-btn account-trigger-btn"
            onClick={() => setAccountModalOpen(true)}
            title={
              agentProvider === "codex"
                ? "Quản lý / Đăng nhập tài khoản OpenAI Codex"
                : agentProvider === "claude"
                  ? "Quản lý / Đăng nhập tài khoản Anthropic Claude"
                  : "Quản lý / Đổi tài khoản Google Antigravity"
            }
          >
            <UserCircle2 size={13} className={acpConnected ? "accent-icon" : "muted-icon"} />
            <span>
              {modelQuota?.tierName ||
                (agentProvider === "codex"
                  ? "Codex"
                  : agentProvider === "claude"
                    ? "Claude"
                    : "Account")}
            </span>
          </button>
          <button
            className={`icon-btn ${showTerminal ? "active" : ""}`}
            onClick={() => setShowTerminal((v) => !v)}
            title={`Toggle Integrated Terminal (${MOD_LABEL}+\`)`}
          >
            <TerminalSquare size={15} />
          </button>
          <button
            className="icon-btn"
            onClick={() => {
              setSettingsInitialTab("general");
              setSettingsModalOpen(true);
            }}
            title={
              depsInstalling
                ? `Cài đặt MatchBoxIDE (${MOD_LABEL}+,) — đang cài công cụ...`
                : missingDepsCount > 0
                  ? `Cài đặt MatchBoxIDE (${MOD_LABEL}+,) — còn thiếu ${missingDepsCount} công cụ trong tab Setup`
                  : `Cài đặt MatchBoxIDE (${MOD_LABEL}+,)`
            }
            style={{ position: "relative" }}
          >
            <Settings size={15} />
            {(missingDepsCount > 0 || depsInstalling) && (
              <span
                style={{
                  position: "absolute",
                  top: 3,
                  right: 3,
                  width: 6,
                  height: 6,
                  borderRadius: "50%",
                  background: depsInstalling ? "var(--accent)" : "var(--yellow, #fac863)",
                }}
              />
            )}
          </button>
          <button
            className={`icon-btn ${showLeft ? "active" : ""}`}
            onClick={() => setShowLeft((v) => !v)}
            title={`Toggle Sidebar (${MOD_LABEL}+B)`}
          >
            <PanelLeft size={15} />
          </button>
          <button
            className={`icon-btn ${showRight ? "active" : ""}`}
            onClick={() => setShowRight((v) => !v)}
            title={`Toggle Antigravity Agent (${MOD_LABEL}+L)`}
          >
            <PanelRight size={15} />
          </button>
          {!isMac && (
            <div className="win-window-controls" aria-label="Window controls">
              <button
                type="button"
                className="win-ctrl-btn"
                onClick={() => void getCurrentWindow().minimize().catch(() => {})}
                title="Minimize"
                aria-label="Minimize"
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <path d="M1 5.5h8" stroke="currentColor" strokeWidth="1" />
                </svg>
              </button>
              <button
                type="button"
                className="win-ctrl-btn"
                onClick={() => void getCurrentWindow().toggleMaximize().catch(() => {})}
                title={isWindowMaximized ? "Restore" : "Maximize"}
                aria-label={isWindowMaximized ? "Restore" : "Maximize"}
              >
                {isWindowMaximized ? (
                  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                    <path
                      d="M3 2.5V1.5h5.5V7H7.5M1.5 3.5h5.5V9H1.5z"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1"
                    />
                  </svg>
                ) : (
                  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                    <rect
                      x="1.5"
                      y="1.5"
                      width="7"
                      height="7"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1"
                    />
                  </svg>
                )}
              </button>
              <button
                type="button"
                className="win-ctrl-btn close"
                onClick={() => void getCurrentWindow().close().catch(() => {})}
                title="Close"
                aria-label="Close"
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <path
                    d="M1.5 1.5l7 7M8.5 1.5l-7 7"
                    stroke="currentColor"
                    strokeWidth="1.1"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            </div>
          )}
        </div>
      </header>

      <main className="ide-main">
        {showLeft && (
          <>
            <aside
              ref={leftSidebarRef}
              className={`left-sidebar${sidebarDropDir ? " drag-over-files" : ""}`}
              style={{ width: "var(--left-sidebar-width)" }}
            >
            <div className="sidebar-tabs">
              <button
                className={`sidebar-tab ${leftTab === "files" ? "active" : ""}`}
                onClick={() => setLeftTab("files")}
              >
                <Files size={13} />
                <span>Folders</span>
              </button>
              <button
                className={`sidebar-tab ${leftTab === "search" ? "active" : ""}`}
                onClick={() => {
                  setLeftTab("search");
                  setSearchFocusSeq((n) => n + 1);
                }}
              >
                <Search size={13} />
                <span>Search</span>
              </button>
              <button
                className={`sidebar-tab ${leftTab === "git" ? "active" : ""}`}
                onClick={() => {
                  setLeftTab("git");
                  setGitRefreshSeq((n) => n + 1);
                }}
              >
                <GitBranch size={13} />
                <span>Git</span>
                {gitStatus.changedCount > 0 && (
                  <span className="sidebar-badge">{gitStatus.changedCount}</span>
                )}
              </button>
              <button
                className="icon-btn ml-auto"
                onClick={toggleCollapseOrRevealActive}
                disabled={projects.length === 0}
                title={
                  allProjectsCollapsed
                    ? "Định vị & mở đúng dự án chứa file đang xem"
                    : "Thu gọn toàn bộ dự án về thư mục root"
                }
              >
                {allProjectsCollapsed ? <LocateFixed size={13} /> : <CopyMinus size={13} />}
              </button>
              <button
                className="icon-btn"
                onClick={addProjectFolder}
                title="Add Project Folder"
              >
                <FolderPlus size={13} />
              </button>
              <button
                className="icon-btn"
                onClick={() => {
                  setTreeRefreshSeq((n) => n + 1);
                  setFilesRefreshSeq((n) => n + 1);
                  setGitRefreshSeq((n) => n + 1);
                }}
                title="Refresh Workspace"
              >
                <RefreshCw size={12} />
              </button>
            </div>

            <div className="sidebar-body">
              {leftTab === "files" && (
                <div className="projects-sidebar">
                  {projects.length === 0 ? (
                    <div className="empty-projects">
                      <p>Chưa thêm dự án nào vào Sidebar.</p>
                      <button className="add-project-cta" onClick={addProjectFolder}>
                        <FolderPlus size={13} />
                        <span>Add Project Folder</span>
                      </button>
                    </div>
                  ) : (
                    projects.map((projDir, projIdx) => {
                      const projName = pathBasename(projDir) || projDir;
                      const isActiveProject = projDir === workspaceDir;
                      const projGit = gitByProject[projDir];
                      const isCollapsed = !!collapsedProjects[projDir];
                      const isDragging = draggedProjectDir === projDir;
                      const dragPos =
                        dragOverProject && dragOverProject.dir === projDir
                          ? dragOverProject.position
                          : null;
                      return (
                        <div
                          key={projDir}
                          data-drop-dir={projDir}
                          className={`project-group${isActiveProject ? " active-project" : ""}${
                            isDragging ? " dragging" : ""
                          }${dragPos === "above" ? " drag-over-above" : ""}${
                            dragPos === "below" ? " drag-over-below" : ""
                          }${
                            sidebarDropDir && isSamePath(sidebarDropDir, projDir)
                              ? " drop-target"
                              : ""
                          }`}
                        >
                          <div
                            className="project-header"
                            data-drop-dir={projDir}
                            draggable={projects.length > 1}
                            onDragStart={(e) => {
                              setDraggedProjectDir(projDir);
                              e.dataTransfer.effectAllowed = "move";
                              try {
                                e.dataTransfer.setData("text/plain", projDir);
                              } catch {
                                // ignore WebView restrictions
                              }
                            }}
                            onDragOver={(e) => {
                              if (!draggedProjectDir || draggedProjectDir === projDir) return;
                              e.preventDefault();
                              e.dataTransfer.dropEffect = "move";
                              const rect = e.currentTarget.getBoundingClientRect();
                              const position: "above" | "below" =
                                e.clientY < rect.top + rect.height / 2 ? "above" : "below";
                              setDragOverProject((prev) =>
                                prev && prev.dir === projDir && prev.position === position
                                  ? prev
                                  : { dir: projDir, position }
                              );
                            }}
                            onDragLeave={(e) => {
                              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                                setDragOverProject((prev) =>
                                  prev && prev.dir === projDir ? null : prev
                                );
                              }
                            }}
                            onDrop={(e) => {
                              e.preventDefault();
                              const fromDir =
                                draggedProjectDir || e.dataTransfer.getData("text/plain");
                              const rect = e.currentTarget.getBoundingClientRect();
                              const position: "above" | "below" =
                                e.clientY < rect.top + rect.height / 2 ? "above" : "below";
                              if (fromDir && fromDir !== projDir) {
                                dropProjectAt(fromDir, projDir, position);
                              }
                              setDraggedProjectDir(null);
                              setDragOverProject(null);
                            }}
                            onDragEnd={() => {
                              setDraggedProjectDir(null);
                              setDragOverProject(null);
                            }}
                            onClick={() => {
                              setCollapsedProjects((prev) => ({
                                ...prev,
                                [projDir]: !prev[projDir],
                              }));
                            }}
                            onContextMenu={(e) =>
                              openContextMenu(
                                e,
                                { name: projName, path: projDir, isDir: true },
                                projDir,
                                true
                              )
                            }
                            title={projDir}
                          >
                            <span className="tree-chevron">
                              {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                            </span>
                            <span className="project-name">{projName}</span>
                            {projGit && projGit.status.changedCount > 0 && (
                              <span className="project-git-count">{projGit.status.changedCount}</span>
                            )}
                            {projects.length > 1 && (
                              <span className="project-reorder-actions">
                                <button
                                  type="button"
                                  className="project-move-btn"
                                  disabled={projIdx === 0}
                                  onClick={(e) => moveProjectByOffset(projDir, -1, e)}
                                  title="Di chuyển dự án lên trên"
                                >
                                  <ArrowUp size={12} />
                                </button>
                                <button
                                  type="button"
                                  className="project-move-btn"
                                  disabled={projIdx === projects.length - 1}
                                  onClick={(e) => moveProjectByOffset(projDir, 1, e)}
                                  title="Di chuyển dự án xuống dưới"
                                >
                                  <ArrowDown size={12} />
                                </button>
                              </span>
                            )}
                            <button
                              className="project-remove-btn"
                              onClick={(e) => removeProjectFolder(projDir, e)}
                              title="Remove folder from sidebar"
                            >
                              <X size={15} />
                            </button>
                          </div>
                          {!isCollapsed && (
                            <FileTree
                              rootPath={projDir}
                              activeFilePath={activeTabPath}
                              revealRequest={
                                revealRequest && isSubpathOf(revealRequest.path, projDir)
                                  ? revealRequest
                                  : null
                              }
                              gitFileMap={projGit?.fileMap ?? EMPTY_GIT_MAP}
                              gitDirtyDirs={projGit?.dirtyDirs ?? EMPTY_DIR_SET}
                              onSelectFile={handleFileTreeSelectFile}
                              onContextMenuEntry={handleFileTreeContextMenu}
                              refreshTrigger={treeRefreshSeq}
                              dropTargetDir={sidebarDropDir}
                              lastDroppedDir={lastDroppedDir}
                            />
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              )}
              {leftTab === "search" && (
                <SearchPanel
                  rootPath={workspaceDir}
                  focusTrigger={searchFocusSeq}
                  presetWhere={searchPresetWhere}
                  presetQuery={searchPresetQuery}
                  onSelectMatch={handleSelectSearchMatch}
                  onSearchHighlightChange={setActiveSearchHighlight}
                  onOpenFindResultsTab={openFindResultsTab}
                />
              )}
              {leftTab === "git" && (
                <GitPanel
                  rootPath={workspaceDir}
                  refreshTrigger={gitRefreshSeq}
                  onSelectDiff={openGitDiff}
                  onOpenFile={handleGitOpenFile}
                  onGitMutated={handleGitMutated}
                />
              )}
            </div>
            {leftTab === "files" && sidebarDropDir && (
              <div className="sidebar-drop-banner">
                Thả để lưu vào: <strong>{pathBasename(sidebarDropDir) || sidebarDropDir}</strong>
              </div>
            )}
            </aside>
            <div
              className={`pane-resizer ${resizingSide === "left" ? "dragging" : ""}`}
              onMouseDown={(e) => startPaneResize("left", e)}
              onDoubleClick={() => {
                leftWidthRef.current = 252;
                setLeftWidth(252);
                safeSetStorage(LEFT_WIDTH_KEY, "252");
              }}
              title="Kéo để chỉnh độ rộng Sidebar (Double-click để reset)"
            />
          </>
        )}

        <section className="center-pane">
          <div className="tabs-bar">
            <div
              className="tabs-scroll"
              ref={tabsScrollRef}
              onWheel={(e) => {
                if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && tabsScrollRef.current) {
                  tabsScrollRef.current.scrollLeft += e.deltaY;
                }
              }}
            >
              {findResultsTab && (
                <div
                  className={`editor-tab find-results-tab ${showingFindResults && !diffView ? "active" : ""}`}
                  onClick={() => {
                    setDiffView(null);
                    setShowingFindResults(true);
                  }}
                  title={`Find Results: ${findResultsTab.response.query}`}
                >
                  <Search size={12} className="accent-icon" />
                  <span className="tab-name">Find Results</span>
                  <button
                    className="tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      setFindResultsTab(null);
                      setShowingFindResults(false);
                    }}
                    title="Close Find Results"
                  >
                    <X size={12} />
                  </button>
                </div>
              )}
              {tabs.map((tab) => {
                const isDirty = Boolean(tab.isDirty);
                const isActive = !diffView && !showingFindResults && tab.path === activeTabPath;
                const tabGitStatus = lookupGitDecor(tab.path);
                const isDragging = tabDragGhost?.path === tab.path;
                return (
                  <div
                    key={tab.path}
                    ref={(el) => {
                      if (el) tabElsRef.current.set(tab.path, el);
                      else tabElsRef.current.delete(tab.path);
                    }}
                    className={`editor-tab ${isActive ? "active" : ""} ${isDirty ? "dirty" : ""} ${isDragging ? "dragging-slot" : ""}`}
                    onMouseDown={(e) => startTabDrag(e, tab, isActive, tabGitStatus)}
                    onClick={() => {
                      if (suppressTabClickRef.current) return;
                      if (activeTabPath && activeTabPath !== tab.path) {
                        autoSaveActiveFile();
                      }
                      setDiffView(null);
                      setShowingFindResults(false);
                      setActiveTabPath(tab.path);
                      if (!tab.isUntitled) {
                        revealTabInSidebar(tab.path);
                      }
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        closeTab(tab.path, e);
                      }
                    }}
                    onContextMenu={(e) => openTabContextMenu(e, tab.path)}
                    title={tab.path}
                  >
                    <FileIcon name={tab.name} size={15} />
                    <span className={`tab-name ${tabGitStatus ? `git-${tabGitStatus}` : ""}`}>
                      {tab.name}
                    </span>
                    <button
                      className="tab-close"
                      onClick={(e) => closeTab(tab.path, e)}
                      title={isDirty ? "Unsaved changes (click to close)" : `Close (${MOD_LABEL}+W)`}
                    >
                      {isDirty && <span className="dirty-dot" />}
                      <X size={11} className="tab-close-x" />
                    </button>
                  </div>
                );
              })}
            </div>
            {tabDragGhost && (
              <div
                className={`editor-tab tab-drag-ghost ${tabDragGhost.isActive ? "active" : ""} ${tabDragGhost.isDirty ? "dirty" : ""}`}
                style={{
                  left: `${tabDragGhost.left}px`,
                  top: `${tabDragGhost.top}px`,
                  width: `${tabDragGhost.width}px`,
                  height: `${tabDragGhost.height}px`,
                }}
                aria-hidden="true"
              >
                <FileIcon name={tabDragGhost.name} size={15} />
                <span
                  className={`tab-name ${tabDragGhost.gitStatus ? `git-${tabDragGhost.gitStatus}` : ""}`}
                >
                  {tabDragGhost.name}
                </span>
                {tabDragGhost.isDirty && <span className="dirty-dot" />}
              </div>
            )}
            {tabs.length > 0 && (
              <div className="tabbar-actions">
                {activeTab && !diffView && !showingFindResults && (activeIsMarkdown || activeIsCsv) && (
                  <button
                    type="button"
                    className={`tabbar-action-btn ${activePreviewOn ? "active" : ""}`}
                    onClick={() => {
                      flushAllPendingEditorChanges();
                      setPreviewModeByPath((prev) => ({
                        ...prev,
                        [activeTab.path]: !prev[activeTab.path],
                      }));
                    }}
                    title={
                      activePreviewOn
                        ? "Quay lại chế độ mã nguồn"
                        : activeIsMarkdown
                          ? "Xem trước Markdown"
                          : "Xem dạng bảng CSV/TSV"
                    }
                  >
                    {activePreviewOn ? (
                      <>
                        <Code2 size={12} />
                        <span>Code</span>
                      </>
                    ) : activeIsMarkdown ? (
                      <>
                        <Eye size={12} />
                        <span>Preview</span>
                      </>
                    ) : (
                      <>
                        <Table2 size={12} />
                        <span>Table</span>
                      </>
                    )}
                  </button>
                )}
                {activeTab && !diffView && !showingFindResults && !activeTab.isImageTab && !activeTab.isMediaTab && (
                  <button
                    type="button"
                    className={`tabbar-action-btn ${splitTabPath ? "active" : ""}`}
                    onClick={toggleSplitEditor}
                    title={`Chia đôi màn hình soạn thảo (${MOD_LABEL}+\\)`}
                  >
                    <Columns2 size={12} />
                    <span>{splitTabPath ? "1 Pane" : "Split"}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="tabbar-action-btn tabbar-menu-btn"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    const targetPath = activeTab?.path || tabs[tabs.length - 1]?.path;
                    if (!targetPath) return;
                    if (tabContextMenu) {
                      setTabContextMenu(null);
                      return;
                    }
                    openTabContextMenu(e, targetPath, e.currentTarget.getBoundingClientRect());
                  }}
                  title="Quản lý tab (Đóng các tab khác, bên trái, bên phải, tất cả...)"
                >
                  <MoreHorizontal size={13} />
                </button>
              </div>
            )}
          </div>

          <div className="editor-container">
            <ErrorBoundary name="Editor">
            <Suspense fallback={null}>
            {diffView ? (
              <DiffViewer
                relPath={diffView.relPath}
                absPath={diffView.absPath}
                staged={diffView.staged}
                diffText={diffView.diffText}
                badgeLabel={diffView.badgeLabel}
                subtitle={diffView.subtitle}
                commitHash={diffView.commitHash}
                onOpenFile={(p) => openFile(p)}
                onClose={() => setDiffView(null)}
              />
            ) : showingFindResults && findResultsTab ? (
              <FindResultsView
                response={findResultsTab.response}
                includeGlob={findResultsTab.includeGlob}
                onJumpToMatch={(p, line) => {
                  setActiveSearchHighlight({
                    query: findResultsTab.response.query,
                    caseSensitive: !!findResultsTab.caseSensitive,
                    useRegex: !!findResultsTab.useRegex,
                    wholeWord: !!findResultsTab.wholeWord,
                  });
                  void openFile(p, line);
                }}
                onClose={() => {
                  setFindResultsTab(null);
                  setShowingFindResults(false);
                }}
              />
            ) : activeTab ? (
              activeTab.isImageTab ? (
                <ImageViewer
                  path={activeTab.path}
                  name={activeTab.name}
                  mimeType={activeTab.imageMimeType || "image/png"}
                  sizeBytes={activeTab.imageSizeBytes || 0}
                  version={activeTab.version}
                  onRevealInFinder={handleRevealInFinder}
                  onAttachToAgent={handleAttachToAgent}
                  onOpenAsText={handleOpenImageAsText}
                />
              ) : activeTab.isMediaTab ? (
                <MediaViewer
                  path={activeTab.path}
                  name={activeTab.name}
                  kind={activeTab.mediaKind || "binary"}
                  mimeType={activeTab.mediaMimeType || "application/octet-stream"}
                  sizeBytes={activeTab.mediaSizeBytes || 0}
                  version={activeTab.version}
                  onRevealInFinder={handleRevealInFinder}
                  onAttachToAgent={handleAttachToAgent}
                />
              ) : activePreviewOn && activeIsMarkdown ? (
                <div className="doc-preview-pane">
                  <div className="doc-preview-inner">
                    <ChatMarkdown
                      text={getTabLiveContent(activeTab)}
                      workspaceDir={
                        projects.find((p) => isSubpathOf(activeTab.path, p)) || workspaceDir
                      }
                      openProjects={projects}
                      onOpenFile={stableOpenFileFromAgent}
                    />
                  </div>
                </div>
              ) : activePreviewOn && activeIsCsv ? (
                <CsvViewer content={getTabLiveContent(activeTab)} fileName={activeTab.name} />
              ) : (
                <div className={`editor-split-wrap ${splitTab ? "split" : ""}`}>
                  <div className="editor-split-pane">
                    <EditorPane
                      paneId="primary"
                      workspaceDir={
                        projects.find((p) => isSubpathOf(activeTab.path, p)) || workspaceDir
                      }
                      filePath={activeTab.path}
                      content={getTabLiveContent(activeTab)}
                      version={activeTab.version}
                      contentSyncSeq={contentSyncSeq}
                      themeName={themeName}
                      themeRevision={packagesRevision}
                      fontSize={fontSize}
                      tabSize={extraSettings.tabSize}
                      wordWrap={extraSettings.wordWrap}
                      rulerEnabled={extraSettings.rulerEnabled}
                      rulerColumn={extraSettings.rulerColumn}
                      autoComplete={extraSettings.autoComplete}
                      autoCompleteOnTyping={extraSettings.autoCompleteOnTyping}
                      autoCompleteDelayMs={extraSettings.autoCompleteDelayMs}
                      autoCompleteMaxRendered={extraSettings.autoCompleteMaxRendered}
                      jumpTarget={jumpTarget}
                      focusSeq={editorFocusSeq}
                      searchHighlight={activeSearchHighlight}
                      gitHunks={gitHunksByPath[activeTab.path] || EMPTY_HUNKS}
                      diagnostics={activeDiagnostics}
                      lspReady={activeLspReadyKeys.length > 0}
                      lspServerKeys={activeLspReadyKeys}
                      onChange={handleEditorChange}
                      onSave={saveActiveFile}
                      onBlurSave={autoSaveActiveFile}
                      onCursorChange={handleCursorChange}
                      onInlineAgentPrompt={handleInlineAgentPrompt}
                      onNavigateToLocation={stableOpenFileFromAgent}
                      onShowDefinitions={handleShowDefinitions}
                      onFlushLsp={flushLspForFile}
                      onConsumeJumpTarget={handleConsumeJumpTarget}
                      onNotify={showToast}
                      onClearSearchHighlight={handleClearSearchHighlight}
                      onSendToChat={handleEditorSendToChat}
                      onFindInProject={handleEditorFindInProject}
                      onShowFileDiff={handleEditorShowFileDiff}
                      onShowCommitDiff={handleEditorShowCommitDiff}
                    />
                  </div>
                  {splitTab && (
                    <div className="editor-split-pane secondary">
                      <div className="split-pane-header">
                        <FileIcon name={splitTab.name} size={13} />
                        <select
                          className="split-pane-select"
                          value={splitTab.path}
                          onChange={(e) => setSplitTabPath(e.target.value)}
                        >
                          {tabs
                            .filter(
                              (t) =>
                                !t.isImageTab &&
                                !t.isMediaTab &&
                                !isSamePath(t.path, activeTab.path)
                            )
                            .map((t) => (
                              <option key={t.path} value={t.path}>
                                {t.name}
                              </option>
                            ))}
                        </select>
                        <button
                          type="button"
                          className="icon-btn"
                          onClick={() => setSplitTabPath(null)}
                          title="Đóng khung chia đôi"
                        >
                          <X size={12} />
                        </button>
                      </div>
                      <div className="split-pane-body">
                        <EditorPane
                          paneId="split"
                          workspaceDir={
                            projects.find((p) => isSubpathOf(splitTab.path, p)) || workspaceDir
                          }
                          filePath={splitTab.path}
                          content={getTabLiveContent(splitTab)}
                          version={splitTab.version}
                          contentSyncSeq={splitContentSyncSeq}
                          themeName={themeName}
                          themeRevision={packagesRevision}
                          fontSize={fontSize}
                          tabSize={extraSettings.tabSize}
                          wordWrap={extraSettings.wordWrap}
                          rulerEnabled={extraSettings.rulerEnabled}
                          rulerColumn={extraSettings.rulerColumn}
                          autoComplete={extraSettings.autoComplete}
                          autoCompleteOnTyping={extraSettings.autoCompleteOnTyping}
                          autoCompleteDelayMs={extraSettings.autoCompleteDelayMs}
                          autoCompleteMaxRendered={extraSettings.autoCompleteMaxRendered}
                          jumpTarget={null}
                          searchHighlight={activeSearchHighlight}
                          gitHunks={gitHunksByPath[splitTab.path] || EMPTY_HUNKS}
                          diagnostics={diagnosticsMap[splitTab.path] || EMPTY_DIAGNOSTICS}
                          lspReady={splitLspReadyKeys.length > 0}
                          lspServerKeys={splitLspReadyKeys}
                          onChange={handleSplitEditorChange}
                          onSave={handleSplitEditorSave}
                          onBlurSave={handleSplitEditorBlurSave}
                          onCursorChange={NOOP_CURSOR}
                          onInlineAgentPrompt={handleInlineAgentPrompt}
                          onNavigateToLocation={stableOpenFileFromAgent}
                          onShowDefinitions={handleShowDefinitions}
                          onFlushLsp={flushLspForFile}
                          onNotify={showToast}
                          onSendToChat={handleEditorSendToChat}
                          onFindInProject={handleEditorFindInProject}
                          onShowFileDiff={handleEditorShowFileDiff}
                          onShowCommitDiff={handleEditorShowCommitDiff}
                        />
                      </div>
                    </div>
                  )}
                </div>
              )
            ) : (
              <div className="welcome-view">
                <img src="/mb-logo-app.png" alt="MatchBoxIDE" className="welcome-logo-img" />
                <div className="welcome-logo">MatchBoxIDE</div>
                <p className="welcome-sub">Sublime Adaptive + Git + LSP + Antigravity ACP</p>
                <div className="shortcut-grid">
                  <div><kbd>{MOD_SYMBOL}P</kbd> Goto Anything (file / file:line)</div>
                  <div><kbd>{MOD_SYMBOL}{SHIFT_SYMBOL}P</kbd> Command Palette</div>
                  <div><kbd>{MOD_SYMBOL}{SHIFT_SYMBOL}F</kbd> Find in Workspace (Ripgrep)</div>
                  <div><kbd>{MOD_SYMBOL}{SHIFT_SYMBOL}G</kbd> Git Source Control & Diff</div>
                  <div><kbd>{MOD_SYMBOL}`</kbd> Toggle Integrated Terminal</div>
                  <div><kbd>{MOD_SYMBOL}\</kbd> Split Editor Side-by-Side</div>
                  <div><kbd>{MOD_SYMBOL}I</kbd> Inline Antigravity Edit</div>
                  <div><kbd>F12</kbd> / <kbd>{MOD_SYMBOL}Click</kbd> Go to Definition (LSP)</div>
                </div>
                <button className="welcome-btn" onClick={addProjectFolder}>
                  <FolderOpen size={14} /> Add Project Folder
                </button>
              </div>
            )}
            </Suspense>
            </ErrorBoundary>
          </div>

          <ErrorBoundary name="Terminal">
            {terminalEverOpened && (
              <Suspense fallback={null}>
                <TerminalPanel
                  open={showTerminal}
                  workspaceDir={workspaceDir}
                  height={terminalHeight}
                  fontSize={extraSettings.terminalFontSize}
                  uiStyle={extraSettings.uiStyle}
                  themeName={themeName}
                  onClose={handleCloseTerminal}
                  onStartResize={handleStartTerminalResize}
                />
              </Suspense>
            )}
          </ErrorBoundary>
        </section>

        <div
          className={`pane-resizer ${resizingSide === "right" ? "dragging" : ""}`}
          style={{ display: showRight ? undefined : "none" }}
          onMouseDown={(e) => startPaneResize("right", e)}
          onDoubleClick={() => {
            rightWidthRef.current = 430;
            setRightWidth(430);
            safeSetStorage(RIGHT_WIDTH_KEY, "430");
          }}
          title="Kéo để mở rộng khung chat Agent (Double-click để reset)"
        />
        <aside
          className="right-sidebar"
          style={{ width: "var(--right-sidebar-width)", display: showRight ? undefined : "none" }}
        >
          <ErrorBoundary name="Agent">
            <AgentPanel
              workspaceDir={agentWorkspaceDir}
              activeProjectDir={workspaceDir}
              openProjects={projects}
              provider={agentProvider}
              isVisible={showRight}
              autoApprove={extraSettings.autoApproveAgent}
              newThreadTrigger={newThreadSeq}
              onProviderChange={setAgentProvider}
              queuedInlinePrompt={queuedInlinePrompt}
              queuedContextRef={queuedContextRef}
              queuedAttachPath={queuedAttachPath}
              reconnectTrigger={acpReconnectSeq}
              onOpenAccount={handleOpenAccountModal}
              onOpenFile={stableOpenFileFromAgent}
              onAgentTurnComplete={handleAgentTurnComplete}
              onRollbackComplete={handleRollbackComplete}
              onConnectionChange={handleAgentConnectionChange}
              onModelQuotaChange={setModelQuota}
            />
          </ErrorBoundary>
        </aside>
      </main>

      <footer className="statusbar">
        <div className="status-left">
          {gitStatus.branch && (
            <button
              className="status-btn"
              onClick={() => {
                setShowLeft(true);
                setLeftTab("git");
                setGitRefreshSeq((n) => n + 1);
              }}
              title={`Open Git Panel (${MOD_LABEL}+Shift+G)`}
            >
              <GitBranch size={12} />
              <span>{gitStatus.branch}</span>
              {gitStatus.changedCount > 0 && (
                <span className="status-badge">{gitStatus.changedCount}</span>
              )}
            </button>
          )}
          {(() => {
            const selectedModelId = modelQuota?.modelId || "";
            const isThirdPartyModel =
              selectedModelId.startsWith("claude-") || selectedModelId.startsWith("gpt-");
            const activeGroup =
              accountQuota?.groups.find((g) => {
                const n = g.name.toLowerCase();
                return isThirdPartyModel ? n.includes("claude") || n.includes("gpt") : n.includes("gemini");
              }) || accountQuota?.groups[0];

            const bucket5h = activeGroup?.buckets.find((b) => b.window === "5h");
            const bucketWeekly = activeGroup?.buckets.find((b) => b.window === "weekly");
            const pct5h = bucket5h?.remainingPercent;
            const pctWeekly = bucketWeekly?.remainingPercent;
            const barClass = (pct?: number | null) =>
              pct == null ? "ok" : pct <= 15 ? "danger" : pct <= 35 ? "warn" : "ok";

            const formatResetShort = (iso?: string | null) => {
              if (!iso) return "";
              const diffMs = new Date(iso).getTime() - Date.now();
              if (!Number.isFinite(diffMs) || diffMs <= 0) return "refreshing soon";
              const mins = Math.round(diffMs / 60000);
              if (mins < 60) return `resets in ${mins}m`;
              const hrs = Math.floor(mins / 60);
              const remM = mins % 60;
              if (hrs < 24) return `resets in ${hrs}h ${remM}m`;
              const days = Math.floor(hrs / 24);
              const remH = hrs % 24;
              return `resets in ${days}d ${remH}h`;
            };

            return (
              <div className="quota-status-wrap" ref={quotaPopoverRef}>
                <button
                  type="button"
                  className="status-quota"
                  onClick={() => {
                    setQuotaPopoverOpen((v) => !v);
                    if (!quotaPopoverOpen) void refreshAccountQuota();
                  }}
                  title="Click để xem chi tiết Quota 5-hour & Weekly giống Antigravity"
                >
                  <Sparkles size={11} className={acpConnected ? "accent-icon" : "muted-icon"} />
                  <span className="quota-model">
                    {modelQuota?.modelName || acpStatusLabel}
                  </span>
                  {pct5h != null && (
                    <span className="quota-metric">
                      <span className="quota-label">5h</span>
                      <span className="quota-bar">
                        <span
                          className={`quota-bar-fill ${barClass(pct5h)}`}
                          style={{ width: `${pct5h}%` }}
                        />
                      </span>
                      <span className={`quota-pct ${barClass(pct5h)}`}>{pct5h}%</span>
                    </span>
                  )}
                  {pctWeekly != null && (
                    <span className="quota-metric">
                      <span className="quota-label">Wk</span>
                      <span className="quota-bar">
                        <span
                          className={`quota-bar-fill ${barClass(pctWeekly)}`}
                          style={{ width: `${pctWeekly}%` }}
                        />
                      </span>
                      <span className={`quota-pct ${barClass(pctWeekly)}`}>{pctWeekly}%</span>
                    </span>
                  )}
                </button>

                {quotaPopoverOpen && (
                  <div className="quota-popover">
                    <div className="quota-popover-header">
                      <span>
                        Quota (
                        {modelQuota?.tierName ||
                          (agentProvider === "codex"
                            ? "Codex"
                            : agentProvider === "claude"
                              ? "Claude"
                              : "Antigravity")}
                        )
                      </span>
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => void refreshAccountQuota()}
                        title="Refresh Quota"
                      >
                        <RefreshCw size={11} className={quotaLoading ? "spin" : ""} />
                      </button>
                    </div>
                    <div className="quota-popover-body">
                      {!accountQuota || accountQuota.groups.length === 0 ? (
                        <div className="tree-muted">
                          {quotaLoading
                            ? "Đang tải quota..."
                            : accountQuota?.description || "Không có dữ liệu quota."}
                        </div>
                      ) : (
                        accountQuota.groups.map((grp) => {
                          const isCurrent = grp.name === activeGroup?.name;
                          return (
                            <div
                              key={grp.name}
                              className={`quota-group-card ${isCurrent ? "active-group" : ""}`}
                            >
                              <div className="quota-group-title">
                                <span>{grp.name}</span>
                                {isCurrent && <span className="quota-active-tag">Active</span>}
                              </div>
                              {grp.buckets.map((b) => {
                                const p = b.remainingPercent ?? 0;
                                const cls = barClass(b.remainingPercent);
                                const resetLabel = formatResetShort(b.resetTime);
                                return (
                                  <div key={b.id} className="quota-bucket-row">
                                    <div className="quota-bucket-top">
                                      <span className="quota-bucket-name">
                                        {b.window === "5h"
                                          ? "5-Hour Limit"
                                          : b.window === "weekly"
                                            ? "Weekly Limit"
                                            : b.name}
                                      </span>
                                      <span className={`quota-pct ${cls}`}>
                                        {b.remainingPercent != null ? `${p}%` : "N/A"}
                                      </span>
                                    </div>
                                    <div className="quota-popover-bar">
                                      <div
                                        className={`quota-bar-fill ${cls}`}
                                        style={{ width: `${p}%` }}
                                      />
                                    </div>
                                    {resetLabel && (
                                      <div className="quota-bucket-reset">{resetLabel}</div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
          {activeLspSummary && (
            <span
              className={`status-item lsp-status ${activeLspSummary.status}`}
              title={activeLspSummary.tooltip}
            >
              <Cpu size={11} />
              <span>{activeLspSummary.label}</span>
            </span>
          )}
          {(errorCount > 0 || warnCount > 0) && (
            <span className="status-item">
              {errorCount > 0 && (
                <span className="diag-count error">
                  <AlertCircle size={11} /> {errorCount}
                </span>
              )}
              {warnCount > 0 && (
                <span className="diag-count warn">
                  <AlertTriangle size={11} /> {warnCount}
                </span>
              )}
            </span>
          )}
          <StatusLineBlame
            store={cursorStoreRef.current}
            projects={projects}
            workspaceDir={workspaceDir}
            activeTabPath={activeTabPath}
            activeIsBinary={activeIsBinary}
            gitRefreshSeq={gitRefreshSeq}
          />
        </div>

        <div className="status-right">
          {toast && <span className="status-toast">{toast}</span>}
          <button
            type="button"
            className={`status-btn status-version-btn ${updateInfo ? "has-update" : ""}`}
            onClick={() => {
              if (updateInfo) setUpdateModalOpen(true);
              else void checkForUpdates(true);
            }}
            title={
              updateInfo
                ? `Có bản cập nhật v${updateInfo.version} — nhấn để cập nhật`
                : `MatchBoxIDE v${appVersion} — nhấn để kiểm tra cập nhật`
            }
          >
            {updateInfo && <ArrowUpCircle size={11} />}
            <span>{updateInfo ? `v${appVersion} → v${updateInfo.version}` : `v${appVersion}`}</span>
          </button>
          {activeTab && (
            <>
              <StatusCursor store={cursorStoreRef.current} />
              <span className="status-item">{detectLanguageLabel(activeTab.path)}</span>
            </>
          )}
          <div className="theme-picker-wrap" ref={themeMenuRef}>
            <button
              className={`status-btn theme-btn ${themeMenuOpen ? "open" : ""}`}
              onClick={() => setThemeMenuOpen((v) => !v)}
              title="Switch Color Theme"
            >
              <Palette size={11} />
              <span>{allThemes.find((t) => t.id === themeName)?.label || "Mariana"}</span>
            </button>

            {themeMenuOpen && (
              <div className="theme-popover">
                <div className="theme-popover-header">Color Theme</div>
                <div className="theme-popover-list">
                  {allThemes.map((opt) => {
                    const isSelected = opt.id === themeName;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        className={`theme-option ${isSelected ? "selected" : ""}`}
                        onClick={() => {
                          patchIdeSettings({ themeName: opt.id });
                          setThemeMenuOpen(false);
                        }}
                      >
                        <span className="theme-swatches" aria-hidden="true">
                          {opt.swatches.map((hex, i) => (
                            <span
                              key={i}
                              className="theme-swatch-dot"
                              style={{ backgroundColor: hex }}
                            />
                          ))}
                        </span>
                        <span className="theme-option-name">{opt.label}</span>
                        {opt.custom && <span className="theme-custom-tag">PKG</span>}
                        {isSelected && <Check size={12} className="theme-option-check" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      </footer>

      {quickOpenVisible && (
        <QuickOpenModal
          open={quickOpenVisible}
          entries={quickOpenEntries}
          projectCount={1}
          activeProjectName={workspaceDir ? workspaceName : undefined}
          openTabPaths={openTabPaths}
          recentPaths={recentFilePaths}
          activeTabPath={activeTabPath}
          gitFileMap={mergedGitFileMap}
          onClose={handleCloseQuickOpen}
          onOpenFile={stableOpenFileFromAgent}
        />
      )}

      {commandPaletteVisible && (
        <CommandPaletteModal
          open={commandPaletteVisible}
          commands={paletteCommands}
          onClose={() => setCommandPaletteVisible(false)}
        />
      )}

      {settingsModalOpen && (
        <Suspense fallback={null}>
          <SettingsModal
            open={settingsModalOpen}
            initialTab={settingsInitialTab}
            settings={ideSettings}
            settingsFilePath={settingsFilePath}
            workspaceDir={workspaceDir}
            packagesBundle={packagesBundle}
            packagesRevision={packagesRevision}
            setupDeps={depsList}
            setupLoading={depsLoading}
            setupInstalling={depsInstalling}
            setupActiveDepId={activeInstallDepId}
            setupLogs={depsLogs}
            onSetupRefresh={() => void refreshDeps()}
            onSetupInstallIds={(ids) => void runDepsInstall(ids)}
            onPackagesUpdated={applyPackagesBundle}
            onReloadPackages={reloadPackages}
            onLspPackagesChanged={() => void restartAllLspServers(true)}
            onOpenFile={(p) => {
              setSettingsModalOpen(false);
              void openFile(p);
            }}
            onChange={handleIdeSettingsChange}
            onReset={handleResetSettings}
            onRestartAgent={() => setAcpReconnectSeq((n) => n + 1)}
            onNotify={showToast}
            onClose={() => setSettingsModalOpen(false)}
          />
        </Suspense>
      )}

      {accountModalOpen && (
        <Suspense fallback={null}>
          <AccountModal
            open={accountModalOpen}
            provider={agentProvider}
            onProviderChange={setAgentProvider}
            connected={acpConnected}
            acpStatusLabel={acpStatusLabel}
            modelQuota={modelQuota}
            onClose={() => setAccountModalOpen(false)}
            onAccountChanged={() => setAcpReconnectSeq((n) => n + 1)}
          />
        </Suspense>
      )}

      {updateModalOpen && (
        <Suspense fallback={null}>
          <UpdateModal
            open={updateModalOpen}
            currentVersion={appVersion}
            status={updateStatus}
            updateInfo={updateInfo}
            progressPct={updateProgressPct}
            downloadedBytes={updateDownloadedBytes}
            totalBytes={updateTotalBytes}
            errorMsg={updateError}
            onCheckNow={() => void checkForUpdates(true)}
            onInstallNow={() => void installPendingUpdate()}
            onClose={() => setUpdateModalOpen(false)}
          />
        </Suspense>
      )}

      <DefinitionPickerModal
        symbol={defPicker?.symbol || null}
        definitions={defPicker?.defs || []}
        onClose={() => setDefPicker(null)}
        onSelect={stableOpenFileFromAgent}
      />

      {contextMenu && (() => {
        const { entry, rootPath, isProjectRoot } = contextMenu;
        const targetDir = entry.isDir ? entry.path : parentDirOf(entry.path);
        const relPath = relativePathFrom(entry.path, rootPath);

        return (
          <div
            className="context-menu"
            style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button
              className="context-menu-item"
              onClick={() => {
                setContextMenu(null);
                setFilePromptValue("");
                setFilePrompt({ mode: "new_file", targetDir, initialValue: "" });
              }}
            >
              <FilePlus size={13} />
              <span>New File...</span>
            </button>
            <button
              className="context-menu-item"
              onClick={() => {
                setContextMenu(null);
                setFilePromptValue("");
                setFilePrompt({ mode: "new_folder", targetDir, initialValue: "" });
              }}
            >
              <FolderPlus size={13} />
              <span>New Folder...</span>
            </button>
            {entry.isDir && (
              <button
                className="context-menu-item"
                onClick={() => {
                  setContextMenu(null);
                  switchActiveProject(rootPath);
                  setShowLeft(true);
                  setLeftTab("search");
                  setSearchPresetWhere({
                    glob: relPath ? `${relPath.replace(/\\/g, "/")}/**` : "",
                    seq: Date.now(),
                  });
                }}
              >
                <Search size={13} />
                <span>Find in Folder...</span>
              </button>
            )}

            <div className="context-menu-sep" />

            {isProjectRoot && projects.length > 1 && (() => {
              const pIdx = projects.indexOf(rootPath);
              if (pIdx === -1) return null;
              return (
                <>
                  <button
                    className="context-menu-item"
                    disabled={pIdx === 0}
                    onClick={() => {
                      setContextMenu(null);
                      moveProjectToTop(rootPath);
                    }}
                  >
                    <ArrowUpToLine size={13} />
                    <span>Move Project to Top</span>
                  </button>
                  <button
                    className="context-menu-item"
                    disabled={pIdx === 0}
                    onClick={() => {
                      setContextMenu(null);
                      moveProjectByOffset(rootPath, -1);
                    }}
                  >
                    <ArrowUp size={13} />
                    <span>Move Project Up</span>
                  </button>
                  <button
                    className="context-menu-item"
                    disabled={pIdx === projects.length - 1}
                    onClick={() => {
                      setContextMenu(null);
                      moveProjectByOffset(rootPath, 1);
                    }}
                  >
                    <ArrowDown size={13} />
                    <span>Move Project Down</span>
                  </button>
                  <div className="context-menu-sep" />
                </>
              );
            })()}

            {!isProjectRoot && (
              <>
                <button
                  className="context-menu-item"
                  onClick={() => {
                    setContextMenu(null);
                    setFilePromptValue(entry.name);
                    setFilePrompt({
                      mode: "rename",
                      targetDir: parentDirOf(entry.path),
                      oldPath: entry.path,
                      initialValue: entry.name,
                    });
                  }}
                >
                  <Edit3 size={13} />
                  <span>Rename...</span>
                </button>
                <button
                  className="context-menu-item danger"
                  onClick={() => {
                    setContextMenu(null);
                    void handleDeleteEntry(entry);
                  }}
                >
                  <Trash2 size={13} />
                  <span>Delete</span>
                </button>
                <div className="context-menu-sep" />
              </>
            )}

            <button
              className="context-menu-item"
              onClick={() => {
                setContextMenu(null);
                void copyToClipboard(entry.path, "Path");
              }}
            >
              <Copy size={13} />
              <span>Copy Path</span>
            </button>
            {relPath && (
              <button
                className="context-menu-item"
                onClick={() => {
                  setContextMenu(null);
                  void copyToClipboard(relPath, "Relative Path");
                }}
              >
                <Copy size={13} />
                <span>Copy Relative Path</span>
              </button>
            )}
            <button
              className="context-menu-item"
              onClick={() => {
                setContextMenu(null);
                void copyToClipboard(pathToFileUrl(entry.path), "File URL");
              }}
            >
              <Link2 size={13} />
              <span>Copy File URL</span>
            </button>

            <div className="context-menu-sep" />

            <button
              className="context-menu-item"
              onClick={() => {
                setContextMenu(null);
                void revealInFinder(entry.path).catch((err) => showToast(String(err)));
              }}
            >
              <FolderOpen size={13} />
              <span>{REVEAL_IN_OS_LABEL}</span>
            </button>

            {!entry.isDir && (
              <button
                className="context-menu-item"
                onClick={() => {
                  setContextMenu(null);
                  setShowRight(true);
                  setQueuedContextRef({
                    id: `ctx-${Date.now()}`,
                    path: entry.path,
                    lineRange: "L1",
                    seq: Date.now(),
                  });
                }}
              >
                <Sparkles size={13} className="accent-icon" />
                <span>Attach to Antigravity</span>
              </button>
            )}
          </div>
        );
      })()}

      {tabContextMenu && (() => {
        const targetIdx = tabs.findIndex((t) => t.path === tabContextMenu.path);
        const targetTab = targetIdx >= 0 ? tabs[targetIdx] : null;
        if (!targetTab) return null;
        const hasOthers = tabs.length > 1;
        const hasLeft = targetIdx > 0;
        const hasRight = targetIdx < tabs.length - 1;
        const hasSaved = tabs.some((t) => !t.isDirty);
        const ownerRoot =
          projects.find((p) => isSubpathOf(targetTab.path, p)) || workspaceDir || "";
        const relPath = ownerRoot ? relativePathFrom(targetTab.path, ownerRoot) : targetTab.path;

        return (
          <div
            className="context-menu"
            style={{ left: `${tabContextMenu.x}px`, top: `${tabContextMenu.y}px` }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button
              className="context-menu-item"
              onClick={() => {
                setTabContextMenu(null);
                closeTab(targetTab.path);
              }}
            >
              <X size={13} />
              <span>Close</span>
              <span className="context-menu-shortcut">{MOD_SYMBOL}W</span>
            </button>
            <button
              className="context-menu-item"
              disabled={!hasOthers}
              onClick={() => {
                setTabContextMenu(null);
                closeOtherTabs(targetTab.path);
              }}
            >
              <X size={13} />
              <span>Close Others</span>
            </button>
            <button
              className="context-menu-item"
              disabled={!hasLeft}
              onClick={() => {
                setTabContextMenu(null);
                closeTabsToLeft(targetTab.path);
              }}
            >
              <X size={13} />
              <span>Close to the Left</span>
            </button>
            <button
              className="context-menu-item"
              disabled={!hasRight}
              onClick={() => {
                setTabContextMenu(null);
                closeTabsToRight(targetTab.path);
              }}
            >
              <X size={13} />
              <span>Close to the Right</span>
            </button>
            <button
              className="context-menu-item"
              disabled={!hasSaved}
              onClick={() => {
                setTabContextMenu(null);
                closeSavedTabs();
              }}
            >
              <Check size={13} />
              <span>Close Saved</span>
            </button>
            <button
              className="context-menu-item danger"
              onClick={() => {
                setTabContextMenu(null);
                closeAllTabs();
              }}
            >
              <Trash2 size={13} />
              <span>Close All</span>
            </button>

            <div className="context-menu-sep" />

            {!targetTab.isUntitled && (
              <button
                className="context-menu-item"
                onClick={() => {
                  setTabContextMenu(null);
                  void syncOpenTabsFromDisk(true, { onlyPaths: [targetTab.path] });
                }}
              >
                <RefreshCw size={13} />
                <span>Reload from Disk</span>
              </button>
            )}

            <button
              className="context-menu-item"
              onClick={() => {
                setTabContextMenu(null);
                void copyToClipboard(targetTab.path, "path");
              }}
            >
              <Copy size={13} />
              <span>Copy Path</span>
            </button>
            <button
              className="context-menu-item"
              onClick={() => {
                setTabContextMenu(null);
                void copyToClipboard(relPath, "relative path");
              }}
            >
              <Link2 size={13} />
              <span>Copy Relative Path</span>
            </button>
            <button
              className="context-menu-item"
              onClick={() => {
                setTabContextMenu(null);
                void revealInFinder(targetTab.path);
              }}
            >
              <FolderOpen size={13} />
              <span>{REVEAL_IN_OS_LABEL}</span>
            </button>
          </div>
        );
      })()}

      {filePrompt && (
        <div className="modal-backdrop" onClick={() => setFilePrompt(null)}>
          <form
            className="file-prompt-modal"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleFilePromptSubmit}
          >
            <div className="file-prompt-title">
              {filePrompt.mode === "new_file"
                ? "New File"
                : filePrompt.mode === "new_folder"
                  ? "New Folder"
                  : "Rename"}
            </div>
            <div className="file-prompt-dir">{filePrompt.targetDir}</div>
            <input
              type="text"
              className="file-prompt-input"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              value={filePromptValue}
              onChange={(e) => setFilePromptValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setFilePrompt(null);
                }
              }}
              placeholder={
                filePrompt.mode === "new_file"
                  ? "e.g. my_service.rb or sub/my_file.ts"
                  : filePrompt.mode === "new_folder"
                    ? "Folder name"
                    : "New name"
              }
              autoFocus
            />
            <div className="file-prompt-actions">
              <button
                type="button"
                className="account-btn"
                onClick={() => setFilePrompt(null)}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="account-btn primary"
                disabled={!filePromptValue.trim()}
              >
                Confirm
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
