import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Edit3,
  FilePlus,
  Files,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Link2,
  Palette,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Trash2,
  UserCircle2,
  Wrench,
  X,
} from "lucide-react";
import {
  acpFetchQuota,
  createDir,
  createFile,
  defaultWorkspaceDir,
  deletePath,
  depsCheck,
  depsInstall,
  getFileMtime,
  getGitStatus,
  gitChangedFiles,
  gitFileDiff,
  gitFileGutter,
  gitLineBlame,
  listWorkspaceFiles,
  lspDidChange,
  lspDidOpen,
  lspDidSave,
  lspStart,
  lspStopAll,
  onDepsInstallLog,
  onLspDiagnostics,
  pickWorkspaceFolder,
  readFileImage,
  readFileText,
  renamePath,
  revealInFinder,
  searchWorkspace,
  writeFileText,
  type AccountQuotaResponse,
  type AgentProvider,
  type DepStatus,
  type FileEntry,
  type GitBlameInfo,
  type GitChangedFile,
  type GitLineHunk,
  type GitStatusSummary,
  type LspDiagnostic,
  type SearchOptions,
  type SearchResponse,
  type SymbolDefinition,
} from "./lib/tauri";
import {
  MOD_LABEL,
  MOD_SYMBOL,
  REVEAL_IN_OS_LABEL,
  SHIFT_SYMBOL,
  isMac,
  isSameOrSubpathOf,
  isSubpathOf,
  joinPath,
  pathBasename,
  pathDirname,
  pathToFileUrl,
  relativePathFrom,
  stripTrailingSep,
} from "./lib/pathUtils";
import {
  EDITOR_THEMES,
  detectLanguageLabel,
  detectLspLanguage,
  isEditorThemeName,
  type EditorThemeName,
} from "./lib/languages";
import { FileTree, type GitDecorStatus } from "./components/FileTree";
import { FileIcon } from "./components/FileIcon";
import { SearchPanel } from "./components/SearchPanel";
import { FindResultsView } from "./components/FindResultsView";
import { GitPanel } from "./components/GitPanel";
import { DiffViewer } from "./components/DiffViewer";
import { QuickOpenModal } from "./components/QuickOpenModal";
import { AccountModal } from "./components/AccountModal";
import { SetupModal } from "./components/SetupModal";
import { DefinitionPickerModal } from "./components/DefinitionPickerModal";
import { EditorPane, type CursorSelectionInfo } from "./components/EditorPane";
import {
  AgentPanel,
  type LineContextRef,
  type ModelQuotaSummary,
} from "./components/AgentPanel";
import { ImageViewer } from "./components/ImageViewer";

const IMAGE_FILE_REGEX = /\.(png|jpe?g|webp|gif|bmp|ico|avif|svg|tiff?|heic)$/i;
function isImageFilePath(path: string): boolean {
  return IMAGE_FILE_REGEX.test(path);
}

interface OpenTab {
  path: string;
  name: string;
  content: string;
  savedContent: string;
  mtime: number;
  version: number;
  docVersion: number;
  isImageTab?: boolean;
  imageDataUrl?: string;
  imageMimeType?: string;
  imageSizeBytes?: number;
}

interface DiffViewState {
  relPath: string;
  absPath: string;
  staged: boolean;
  diffText: string;
}

interface FindResultsTabState {
  response: SearchResponse;
  includeGlob?: string;
}

const PROJECTS_STORAGE_KEY = "matchbox_ide_projects_v2";
const ACTIVE_PROJECT_KEY = "matchbox_ide_active_project_v2";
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
      const raw = localStorage.getItem(PROJECTS_STORAGE_KEY);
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
    return localStorage.getItem(ACTIVE_PROJECT_KEY) || "";
  });

  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [themeName, setThemeName] = useState<EditorThemeName>(() => {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    return isEditorThemeName(saved) ? saved : "mariana";
  });
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const themeMenuRef = useRef<HTMLDivElement>(null);
  const [fontSize, setFontSize] = useState<number>(() => {
    const saved = Number(localStorage.getItem(FONT_SIZE_KEY));
    return Number.isFinite(saved) && saved >= 10 && saved <= 22 ? saved : 14;
  });

  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const [gitStatus, setGitStatus] = useState<GitStatusSummary>({
    branch: "",
    changedCount: 0,
  });
  const [gitChangedList, setGitChangedList] = useState<GitChangedFile[]>([]);

  const [leftTab, setLeftTab] = useState<"files" | "search" | "git">("files");
  const [showLeft, setShowLeft] = useState(true);
  const [showRight, setShowRight] = useState(true);
  const [leftWidth, setLeftWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem(LEFT_WIDTH_KEY));
    return Number.isFinite(saved) && saved >= 180 && saved <= 520 ? saved : 275;
  });
  const [rightWidth, setRightWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem(RIGHT_WIDTH_KEY));
    return Number.isFinite(saved) && saved >= 280 && saved <= 900 ? saved : 430;
  });
  const [resizingSide, setResizingSide] = useState<"left" | "right" | null>(null);
  const [quickOpenVisible, setQuickOpenVisible] = useState(false);
  const [searchFocusSeq, setSearchFocusSeq] = useState(0);
  const [searchPresetWhere, setSearchPresetWhere] = useState<{
    glob: string;
    seq: number;
  } | null>(null);
  const [treeRefreshSeq, setTreeRefreshSeq] = useState(0);
  const [gitRefreshSeq, setGitRefreshSeq] = useState(0);

  // Sidebar Context Menu & File Action Prompt Modal
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    entry: FileEntry;
    rootPath: string;
    isProjectRoot?: boolean;
  } | null>(null);
  const [filePrompt, setFilePrompt] = useState<{
    mode: "new_file" | "new_folder" | "rename";
    targetDir: string;
    oldPath?: string;
    initialValue: string;
  } | null>(null);
  const [filePromptValue, setFilePromptValue] = useState("");

  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeTabPath, setActiveTabPath] = useState<string | null>(null);
  const [diffView, setDiffView] = useState<DiffViewState | null>(null);
  const [findResultsTab, setFindResultsTab] = useState<FindResultsTabState | null>(null);
  const [showingFindResults, setShowingFindResults] = useState(false);
  const [jumpTarget, setJumpTarget] = useState<{ line: number; seq: number } | null>(null);
  const [cursorInfo, setCursorInfo] = useState<CursorSelectionInfo>({
    line: 1,
    col: 1,
    startLine: 1,
    endLine: 1,
    selectedText: "",
  });

  // Git gutter & blame
  const [gitHunks, setGitHunks] = useState<GitLineHunk[]>([]);
  const [lineBlame, setLineBlame] = useState<GitBlameInfo | null>(null);

  // LSP state
  const [lspServers, setLspServers] = useState<
    Record<string, { name: string; status: "starting" | "ready" | "error"; error?: string }>
  >({});
  const [diagnosticsMap, setDiagnosticsMap] = useState<Record<string, LspDiagnostic[]>>({});
  const lspOpenedRef = useRef<Set<string>>(new Set());
  const lspStartingRef = useRef<Set<string>>(new Set());
  const lspChangeTimerRef = useRef<number | null>(null);
  const autoSaveRef = useRef<() => void>(() => {});

  // ACP / Codex / Claude state
  const [agentProvider, setAgentProvider] = useState<AgentProvider>(() => {
    const saved = localStorage.getItem(AGENT_PROVIDER_KEY);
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
  const [setupModalOpen, setSetupModalOpen] = useState(false);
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

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((curr) => (curr === msg ? null : curr));
    }, 2400);
  }, []);

  useEffect(() => {
    localStorage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(projects));
  }, [projects]);

  useEffect(() => {
    localStorage.setItem(ACTIVE_PROJECT_KEY, workspaceDir);
  }, [workspaceDir]);

  useEffect(() => {
    localStorage.setItem(THEME_STORAGE_KEY, themeName);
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
    localStorage.setItem(FONT_SIZE_KEY, String(fontSize));
  }, [fontSize]);

  useEffect(() => {
    localStorage.setItem(LEFT_WIDTH_KEY, String(leftWidth));
  }, [leftWidth]);

  useEffect(() => {
    localStorage.setItem(RIGHT_WIDTH_KEY, String(rightWidth));
  }, [rightWidth]);

  useEffect(() => {
    localStorage.setItem(AGENT_PROVIDER_KEY, agentProvider);
    setAccountQuota(null);
  }, [agentProvider]);

  // Smooth horizontal drag resize for left sidebar and right Antigravity chat panel
  useEffect(() => {
    if (!resizingSide) return;
    const onMouseMove = (e: MouseEvent) => {
      if (resizingSide === "left") {
        const next = Math.max(180, Math.min(520, e.clientX));
        setLeftWidth(next);
      } else {
        const next = Math.max(280, Math.min(window.innerWidth - 360, window.innerWidth - e.clientX));
        setRightWidth(next);
      }
    };
    const onMouseUp = () => setResizingSide(null);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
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

  const refreshWorkspaceMeta = useCallback(async (dir: string) => {
    if (!dir) {
      setWorkspaceFiles([]);
      setGitStatus({ branch: "", changedCount: 0 });
      setGitChangedList([]);
      return;
    }
    try {
      const [files, git, changed] = await Promise.all([
        listWorkspaceFiles(dir),
        getGitStatus(dir),
        gitChangedFiles(dir),
      ]);
      setWorkspaceFiles(files);
      setGitStatus(git);
      setGitChangedList(changed);
    } catch {
      // ignore non-git or transient errors
    }
  }, []);

  useEffect(() => {
    void refreshWorkspaceMeta(workspaceDir);
  }, [workspaceDir, gitRefreshSeq, refreshWorkspaceMeta]);

  const { fileMap: gitFileMap, dirtyDirs: gitDirtyDirs } = useMemo(
    () => buildGitDecorations(workspaceDir, gitChangedList),
    [workspaceDir, gitChangedList]
  );

  // Listen to LSP publishDiagnostics events
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    onLspDiagnostics((payload) => {
      setDiagnosticsMap((prev) => ({
        ...prev,
        [payload.path]: payload.diagnostics,
      }));
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  const ensureLspForFile = useCallback(
    async (filePath: string, content: string, docVersion: number) => {
      if (!workspaceDir) return;
      const lspLang = detectLspLanguage(filePath);
      if (!lspLang) return;

      const key = lspLang.serverKey;
      const current = lspServers[key];

      if (!current && !lspStartingRef.current.has(key)) {
        lspStartingRef.current.add(key);
        setLspServers((prev) => ({
          ...prev,
          [key]: { name: key === "ruby" ? "ruby-lsp" : "ts-lsp", status: "starting" },
        }));
        try {
          const st = await lspStart(workspaceDir, key);
          setLspServers((prev) => ({
            ...prev,
            [key]: { name: st.serverName, status: "ready" },
          }));
          if (!lspOpenedRef.current.has(filePath)) {
            lspOpenedRef.current.add(filePath);
            await lspDidOpen(key, filePath, lspLang.languageId, content, docVersion);
          }
        } catch (err) {
          setLspServers((prev) => ({
            ...prev,
            [key]: { name: key, status: "error", error: String(err) },
          }));
        } finally {
          lspStartingRef.current.delete(key);
        }
        return;
      }

      if (current?.status === "ready" && !lspOpenedRef.current.has(filePath)) {
        lspOpenedRef.current.add(filePath);
        try {
          await lspDidOpen(key, filePath, lspLang.languageId, content, docVersion);
        } catch {
          // ignore
        }
      }
    },
    [workspaceDir, lspServers]
  );

  const switchActiveProject = useCallback(
    (dir: string) => {
      if (dir === workspaceDir) return;
      void lspStopAll();
      lspOpenedRef.current.clear();
      lspStartingRef.current.clear();
      setLspServers({});
      setDiagnosticsMap({});
      setDiffView(null);
      setWorkspaceDir(dir);
      setGitRefreshSeq((n) => n + 1);
    },
    [workspaceDir]
  );

  const addProjectFolder = async () => {
    const startDir = workspaceDir || (await defaultWorkspaceDir());
    const picked = await pickWorkspaceFolder(startDir);
    if (!picked) return;
    setProjects((prev) => (prev.includes(picked) ? prev : [...prev, picked]));
    setCollapsedProjects((prev) => ({ ...prev, [picked]: false }));
    switchActiveProject(picked);
    setTreeRefreshSeq((n) => n + 1);
  };

  const removeProjectFolder = (dir: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const nextProjects = projects.filter((p) => p !== dir);
    setProjects(nextProjects);
    setTabs((prev) => prev.filter((t) => !isSubpathOf(t.path, dir)));
    if (activeTabPath && isSubpathOf(activeTabPath, dir)) {
      setActiveTabPath(null);
    }
    if (workspaceDir === dir) {
      const nextDir = nextProjects[0] || "";
      switchActiveProject(nextDir);
    }
  };

  const openFile = useCallback(
    async (absPath: string, line?: number, ownerProject?: string, forceText = false) => {
      if (activeTabPath && activeTabPath !== absPath) {
        autoSaveRef.current();
      }
      setDiffView(null);
      setShowingFindResults(false);
      if (ownerProject && ownerProject !== workspaceDir) {
        switchActiveProject(ownerProject);
      }

      const existing = tabs.find((t) => t.path === absPath);
      if (existing && !(forceText && existing.isImageTab)) {
        setActiveTabPath(absPath);
        if (!existing.isImageTab) {
          if (line) setJumpTarget({ line, seq: Date.now() });
          void ensureLspForFile(absPath, existing.content, existing.docVersion);
        }
        return;
      }

      try {
        const name = pathBasename(absPath) || absPath;
        if (!forceText && isImageFilePath(absPath)) {
          const img = await readFileImage(absPath);
          const newTab: OpenTab = {
            path: absPath,
            name,
            content: "",
            savedContent: "",
            mtime: img.mtime,
            version: 1,
            docVersion: 1,
            isImageTab: true,
            imageDataUrl: img.dataUrl,
            imageMimeType: img.mimeType,
            imageSizeBytes: img.sizeBytes,
          };
          setTabs((prev) => {
            const filtered = prev.filter((t) => t.path !== absPath);
            return [...filtered, newTab];
          });
          setActiveTabPath(absPath);
          return;
        }

        const res = await readFileText(absPath);
        const newTab: OpenTab = {
          path: absPath,
          name,
          content: res.content,
          savedContent: res.content,
          mtime: res.mtime,
          version: 1,
          docVersion: 1,
        };
        setTabs((prev) => {
          const filtered = prev.filter((t) => t.path !== absPath);
          return [...filtered, newTab];
        });
        setActiveTabPath(absPath);
        if (line) setJumpTarget({ line, seq: Date.now() });
        void ensureLspForFile(absPath, res.content, 1);
      } catch (err) {
        showToast(String(err));
      }
    },
    [tabs, workspaceDir, showToast, ensureLspForFile, switchActiveProject]
  );

  const closeTab = useCallback(
    (path: string, e?: React.MouseEvent) => {
      e?.stopPropagation();
      setTabs((prev) => {
        const idx = prev.findIndex((t) => t.path === path);
        const next = prev.filter((t) => t.path !== path);
        if (activeTabPath === path) {
          const fallback = next[Math.max(0, idx - 1)]?.path ?? null;
          setActiveTabPath(fallback);
        }
        return next;
      });
    },
    [activeTabPath]
  );

  const activeTab = tabs.find((t) => t.path === activeTabPath) || null;

  // Refresh Git gutter when active tab or git state changes
  const refreshActiveGutter = useCallback(async () => {
    if (!workspaceDir || !activeTabPath) {
      setGitHunks([]);
      return;
    }
    try {
      const hunks = await gitFileGutter(workspaceDir, activeTabPath);
      setGitHunks(hunks);
    } catch {
      setGitHunks([]);
    }
  }, [workspaceDir, activeTabPath]);

  useEffect(() => {
    void refreshActiveGutter();
  }, [refreshActiveGutter, gitRefreshSeq]);

  // Debounced Git Blame for current cursor line
  useEffect(() => {
    if (!workspaceDir || !activeTabPath || !cursorInfo.line) {
      setLineBlame(null);
      return;
    }
    const timer = window.setTimeout(() => {
      gitLineBlame(workspaceDir, activeTabPath, cursorInfo.line)
        .then(setLineBlame)
        .catch(() => setLineBlame(null));
    }, 280);
    return () => window.clearTimeout(timer);
  }, [workspaceDir, activeTabPath, cursorInfo.line, gitRefreshSeq]);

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
      if (payload.stage === "start") {
        setActiveInstallDepId(payload.id);
      }
      setDepsLogs((prev) => [...prev.slice(-140), `[${payload.id}] ${payload.line}`]);
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });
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
      const hasRunFirstAuto = localStorage.getItem(FIRST_RUN_DEPS_AUTO_KEY) === "1";

      if (missingRequired.length > 0) {
        // Always auto-install missing required tools + any installable optional tools on first run
        localStorage.setItem(FIRST_RUN_DEPS_AUTO_KEY, "1");
        setSetupModalOpen(true);
        const toInstall = (hasRunFirstAuto ? missingRequired : missingAllInstallable).map(
          (d) => d.id
        );
        await runDepsInstall(toInstall);
      } else if (!hasRunFirstAuto && missingAllInstallable.length > 0) {
        // First time launching on a fresh machine: auto-install remaining tools so everything works out-of-the-box
        localStorage.setItem(FIRST_RUN_DEPS_AUTO_KEY, "1");
        setSetupModalOpen(true);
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
    setQuotaLoading(true);
    try {
      const q = await acpFetchQuota(agentProvider);
      setAccountQuota(q);
    } catch {
      // ignore offline or unauthenticated errors
    } finally {
      setQuotaLoading(false);
    }
  }, [agentProvider]);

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

  // Dismiss sidebar context menu on outside click or Esc
  useEffect(() => {
    if (!contextMenu) return;
    const onDismiss = () => setContextMenu(null);
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    window.addEventListener("mousedown", onDismiss);
    window.addEventListener("keydown", onEsc);
    return () => {
      window.removeEventListener("mousedown", onDismiss);
      window.removeEventListener("keydown", onEsc);
    };
  }, [contextMenu]);

  const openContextMenu = useCallback(
    (e: React.MouseEvent, entry: FileEntry, rootPath: string, isProjectRoot = false) => {
      e.preventDefault();
      e.stopPropagation();
      const menuW = 220;
      const menuH = 310;
      const x = Math.min(e.clientX, window.innerWidth - menuW - 8);
      const y = Math.min(e.clientY, window.innerHeight - menuH - 8);
      setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), entry, rootPath, isProjectRoot });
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
        setGitRefreshSeq((n) => n + 1);
        setFilePrompt(null);
        await openFile(fullPath);
        showToast(`Created ${name}`);
      } else if (filePrompt.mode === "new_folder") {
        const fullPath = joinPath(filePrompt.targetDir, name);
        await createDir(fullPath);
        setTreeRefreshSeq((n) => n + 1);
        setFilePrompt(null);
        showToast(`Created folder ${name}`);
      } else if (filePrompt.mode === "rename" && filePrompt.oldPath) {
        const oldPath = filePrompt.oldPath;
        const newPath = joinPath(filePrompt.targetDir, name);
        if (oldPath !== newPath) {
          await renamePath(oldPath, newPath);
          setTabs((prev) =>
            prev.map((t) => {
              if (t.path === oldPath) {
                return { ...t, path: newPath, name: pathBasename(newPath) || name };
              }
              if (isSubpathOf(t.path, oldPath)) {
                const updated = `${newPath}${t.path.slice(oldPath.length)}`;
                return { ...t, path: updated };
              }
              return t;
            })
          );
          if (activeTabPath === oldPath) {
            setActiveTabPath(newPath);
          } else if (activeTabPath && isSubpathOf(activeTabPath, oldPath)) {
            setActiveTabPath(`${newPath}${activeTabPath.slice(oldPath.length)}`);
          }
          setTreeRefreshSeq((n) => n + 1);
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
    if (!window.confirm(`Permanently delete ${label}?`)) return;
    try {
      await deletePath(entry.path);
      setTabs((prev) => prev.filter((t) => !isSameOrSubpathOf(t.path, entry.path)));
      if (activeTabPath && isSameOrSubpathOf(activeTabPath, entry.path)) {
        setActiveTabPath(null);
      }
      setTreeRefreshSeq((n) => n + 1);
      setGitRefreshSeq((n) => n + 1);
      showToast(`Deleted ${entry.name}`);
    } catch (err) {
      showToast(String(err));
    }
  };

  useEffect(() => {
    if (!activeTab || activeTab.isImageTab) return;
    void ensureLspForFile(activeTab.path, activeTab.content, activeTab.docVersion);
  }, [activeTab?.path, activeTab?.isImageTab, lspServers, ensureLspForFile]);

  // Auto-expand the containing project group in the left sidebar when switching active file
  useEffect(() => {
    if (!activeTabPath) return;
    const ownerProj = projects.find((p) => isSubpathOf(activeTabPath, p));
    if (ownerProj) {
      setCollapsedProjects((prev) => (prev[ownerProj] ? { ...prev, [ownerProj]: false } : prev));
    }
  }, [activeTabPath, projects]);

  const saveTabByPath = useCallback(
    async (targetPath: string, silent = false) => {
      const tab = tabs.find((t) => t.path === targetPath);
      if (!tab || tab.isImageTab || tab.content === tab.savedContent) return;
      const contentSnapshot = tab.content;
      try {
        const newMtime = await writeFileText(tab.path, contentSnapshot);
        setTabs((prev) =>
          prev.map((t) =>
            t.path === tab.path
              ? {
                  ...t,
                  savedContent: t.content === contentSnapshot ? contentSnapshot : t.savedContent,
                  mtime: newMtime,
                }
              : t
          )
        );
        if (!silent) showToast(`Saved ${tab.name}`);
        setGitRefreshSeq((n) => n + 1);

        const lspLang = detectLspLanguage(tab.path);
        if (lspLang && lspServers[lspLang.serverKey]?.status === "ready") {
          void lspDidSave(lspLang.serverKey, tab.path);
        }
      } catch (err) {
        if (!silent) showToast(String(err));
      }
    },
    [tabs, showToast, lspServers]
  );

  const saveActiveFile = useCallback(async () => {
    if (!activeTabPath) return;
    await saveTabByPath(activeTabPath, false);
  }, [activeTabPath, saveTabByPath]);

  const autoSaveActiveFile = useCallback(() => {
    if (!activeTabPath) return;
    void saveTabByPath(activeTabPath, true);
  }, [activeTabPath, saveTabByPath]);
  autoSaveRef.current = autoSaveActiveFile;

  // Auto-save active file whenever app window loses focus (Sublime save_on_focus_lost)
  useEffect(() => {
    const onWindowBlur = () => autoSaveActiveFile();
    window.addEventListener("blur", onWindowBlur);
    return () => window.removeEventListener("blur", onWindowBlur);
  }, [autoSaveActiveFile]);

  const handleEditorChange = useCallback(
    (nextContent: string) => {
      if (!activeTabPath) return;
      let nextDocVersion = 1;
      setTabs((prev) =>
        prev.map((t) => {
          if (t.path !== activeTabPath) return t;
          nextDocVersion = t.docVersion + 1;
          return { ...t, content: nextContent, docVersion: nextDocVersion };
        })
      );

      const lspLang = detectLspLanguage(activeTabPath);
      if (lspLang && lspServers[lspLang.serverKey]?.status === "ready") {
        if (lspChangeTimerRef.current) {
          window.clearTimeout(lspChangeTimerRef.current);
        }
        const pathSnapshot = activeTabPath;
        const verSnapshot = nextDocVersion;
        lspChangeTimerRef.current = window.setTimeout(() => {
          void lspDidChange(lspLang.serverKey, pathSnapshot, nextContent, verSnapshot);
        }, 220);
      }
    },
    [activeTabPath, lspServers]
  );

  const openGitDiff = async (relPath: string, absPath: string, staged: boolean) => {
    if (!workspaceDir) return;
    try {
      const diffText = await gitFileDiff(workspaceDir, relPath, staged);
      setShowingFindResults(false);
      setDiffView({ relPath, absPath, staged, diffText });
    } catch (err) {
      showToast(String(err));
    }
  };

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
        setFindResultsTab({ response: res, includeGlob: opts.includeGlob });
        setShowingFindResults(true);
      } catch (err) {
        showToast(String(err));
      }
    },
    [workspaceDir, showToast]
  );

  const syncOpenTabsFromDisk = useCallback(async () => {
    void refreshAccountQuota();
    if (workspaceDir) {
      setTreeRefreshSeq((n) => n + 1);
      setGitRefreshSeq((n) => n + 1);
    }

    const updatedTabs = await Promise.all(
      tabs.map(async (tab) => {
        const isDirty = tab.content !== tab.savedContent;
        if (isDirty) return tab;
        try {
          const mtime = await getFileMtime(tab.path);
          if (mtime > tab.mtime) {
            if (tab.isImageTab) {
              const freshImg = await readFileImage(tab.path);
              return {
                ...tab,
                imageDataUrl: freshImg.dataUrl,
                imageMimeType: freshImg.mimeType,
                imageSizeBytes: freshImg.sizeBytes,
                mtime: freshImg.mtime,
                version: tab.version + 1,
              };
            }
            const fresh = await readFileText(tab.path);
            const nextDocVer = tab.docVersion + 1;
            const lspLang = detectLspLanguage(tab.path);
            if (lspLang && lspServers[lspLang.serverKey]?.status === "ready") {
              void lspDidChange(lspLang.serverKey, tab.path, fresh.content, nextDocVer);
            }
            return {
              ...tab,
              content: fresh.content,
              savedContent: fresh.content,
              mtime: fresh.mtime,
              version: tab.version + 1,
              docVersion: nextDocVer,
            };
          }
        } catch {
          // ignore
        }
        return tab;
      })
    );

    setTabs(updatedTabs);
  }, [tabs, workspaceDir, lspServers]);

  const handleInlineAgentPrompt = useCallback(
    (instruction: string, selection: CursorSelectionInfo) => {
      if (!activeTabPath) return;
      setShowRight(true);
      const range =
        selection.startLine === selection.endLine
          ? `L${selection.startLine}`
          : `L${selection.startLine}-L${selection.endLine}`;
      const prompt = `@[${activeTabPath}:${range}] ${instruction}`;
      setQueuedInlinePrompt({ text: prompt, seq: Date.now() });
    },
    [activeTabPath]
  );

  const navigateWithHistory = useCallback(
    (targetPath: string, targetLine?: number) => {
      if (activeTabPath) {
        navBackRef.current.push({ path: activeTabPath, line: cursorInfo.line });
        if (navBackRef.current.length > 50) navBackRef.current.shift();
        navForwardRef.current = [];
      }
      void openFile(targetPath, targetLine);
    },
    [activeTabPath, cursorInfo.line, openFile]
  );

  const navigateWithHistoryRef = useRef(navigateWithHistory);
  navigateWithHistoryRef.current = navigateWithHistory;
  const stableOpenFileFromAgent = useCallback((p: string, line?: number) => {
    navigateWithHistoryRef.current(p, line);
  }, []);
  const handleOpenAccountModal = useCallback(() => setAccountModalOpen(true), []);
  const handleAgentConnectionChange = useCallback((connected: boolean, label: string) => {
    setAcpConnected(connected);
    setAcpStatusLabel(label);
  }, []);

  const navigateBack = useCallback(() => {
    const prev = navBackRef.current.pop();
    if (!prev) return;
    if (activeTabPath) {
      navForwardRef.current.push({ path: activeTabPath, line: cursorInfo.line });
    }
    void openFile(prev.path, prev.line);
  }, [activeTabPath, cursorInfo.line, openFile]);

  const navigateForward = useCallback(() => {
    const next = navForwardRef.current.pop();
    if (!next) return;
    if (activeTabPath) {
      navBackRef.current.push({ path: activeTabPath, line: cursorInfo.line });
    }
    void openFile(next.path, next.line);
  }, [activeTabPath, cursorInfo.line, openFile]);

  // Global Sublime-inspired shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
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
      if (key === "p" && !e.shiftKey) {
        e.preventDefault();
        if (workspaceDir) setQuickOpenVisible(true);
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
        if (activeTabPath) {
          const lineRange =
            cursorInfo.startLine === cursorInfo.endLine
              ? `L${cursorInfo.startLine}`
              : `L${cursorInfo.startLine}-L${cursorInfo.endLine}`;
          setQueuedContextRef({
            id: `ref-${Date.now()}`,
            path: activeTabPath,
            lineRange,
            seq: Date.now(),
          });
        }
      } else if (key === "l" && e.altKey) {
        e.preventDefault();
        setShowRight((v) => !v);
      } else if (key === "w" && !e.shiftKey) {
        if (showingFindResults) {
          e.preventDefault();
          setFindResultsTab(null);
          setShowingFindResults(false);
        } else if (diffView) {
          e.preventDefault();
          setDiffView(null);
        } else if (activeTabPath) {
          e.preventDefault();
          closeTab(activeTabPath);
        }
      } else if (key === "s" && !e.shiftKey) {
        e.preventDefault();
        void saveActiveFile();
      } else if (key === "=" || key === "+") {
        e.preventDefault();
        setFontSize((s) => Math.min(22, s + 1));
      } else if (key === "-") {
        e.preventDefault();
        setFontSize((s) => Math.max(10, s - 1));
      } else if (key === "0") {
        e.preventDefault();
        setFontSize(14);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    workspaceDir,
    activeTabPath,
    cursorInfo.startLine,
    cursorInfo.endLine,
    showingFindResults,
    diffView,
    closeTab,
    saveActiveFile,
    navigateBack,
    navigateForward,
  ]);

  const workspaceName = pathBasename(workspaceDir) || "No Project";
  const activeDiagnostics = activeTabPath ? diagnosticsMap[activeTabPath] || [] : [];
  const activeLspLang = activeTabPath ? detectLspLanguage(activeTabPath) : null;
  const activeLspState = activeLspLang ? lspServers[activeLspLang.serverKey] : null;
  const errorCount = activeDiagnostics.filter((d) => d.severity === "error").length;
  const warnCount = activeDiagnostics.filter((d) => d.severity === "warning").length;

  return (
    <div className="ide-shell" data-theme={themeName}>
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <img src="/mb-logo-app.png" alt="MatchBoxIDE" className="brand-logo" />
            <span className="brand-name">MatchBoxIDE</span>
          </div>
          <button className="workspace-btn" onClick={addProjectFolder} title="Add Project Folder">
            <FolderPlus size={13} />
            <span>{workspaceDir ? workspaceName : "Add Project"}</span>
          </button>
          <button
            className="topbar-btn"
            onClick={() => workspaceDir && setQuickOpenVisible(true)}
            disabled={!workspaceDir}
            title={`Goto Anything (${MOD_LABEL}+P)`}
          >
            <Search size={13} />
            <span>Goto Anything</span>
            <kbd>{MOD_SYMBOL}P</kbd>
          </button>
        </div>

        <div className="topbar-right">
          {activeTab && activeTab.content !== activeTab.savedContent && (
            <button className="topbar-btn accent" onClick={saveActiveFile} title={`Save (${MOD_LABEL}+S)`}>
              <Save size={13} />
              <span>Save</span>
            </button>
          )}
          <button
            className={`topbar-btn setup-trigger-btn ${missingDepsCount > 0 ? "has-missing" : ""}`}
            onClick={() => {
              setSetupModalOpen(true);
              void refreshDeps();
            }}
            title={
              depsInstalling
                ? "Đang tự động cài đặt công cụ..."
                : missingDepsCount > 0
                  ? `Còn thiếu ${missingDepsCount} công cụ — nhấn để tự động cài`
                  : "Kiểm tra & thiết lập công cụ (rg, agy, codex, LSP)"
            }
          >
            <Wrench size={13} className={depsInstalling ? "spin accent-icon" : missingDepsCount > 0 ? "accent-icon" : "muted-icon"} />
            <span>{depsInstalling ? "Installing..." : "Setup"}</span>
            {missingDepsCount > 0 && !depsInstalling && (
              <span className="setup-missing-badge">{missingDepsCount}</span>
            )}
          </button>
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
        </div>
      </header>

      <main className="ide-main">
        {showLeft && (
          <>
            <aside className="left-sidebar" style={{ width: `${leftWidth}px` }}>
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
                onClick={addProjectFolder}
                title="Add Project Folder"
              >
                <FolderPlus size={13} />
              </button>
              <button
                className="icon-btn"
                onClick={() => {
                  setTreeRefreshSeq((n) => n + 1);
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
                    projects.map((projDir) => {
                      const projName = pathBasename(projDir) || projDir;
                      const isActiveProject = projDir === workspaceDir;
                      const isCollapsed = !!collapsedProjects[projDir];
                      return (
                        <div
                          key={projDir}
                          className={`project-group ${isActiveProject ? "active-project" : ""}`}
                        >
                          <div
                            className="project-header"
                            onClick={() => {
                              switchActiveProject(projDir);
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
                            {isActiveProject && gitStatus.changedCount > 0 && (
                              <span className="project-git-count">{gitStatus.changedCount}</span>
                            )}
                            <button
                              className="project-remove-btn"
                              onClick={(e) => removeProjectFolder(projDir, e)}
                              title="Remove folder from sidebar"
                            >
                              <X size={12} />
                            </button>
                          </div>
                          {!isCollapsed && (
                            <FileTree
                              rootPath={projDir}
                              activeFilePath={activeTabPath}
                              gitFileMap={isActiveProject ? gitFileMap : {}}
                              gitDirtyDirs={isActiveProject ? gitDirtyDirs : new Set()}
                              onSelectFile={(p) => openFile(p, undefined, projDir)}
                              onContextMenuEntry={(e, entry, root) =>
                                openContextMenu(e, entry, root, false)
                              }
                              refreshTrigger={treeRefreshSeq}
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
                  onSelectMatch={(p, line) => openFile(p, line)}
                  onOpenFindResultsTab={openFindResultsTab}
                />
              )}
              {leftTab === "git" && (
                <GitPanel
                  rootPath={workspaceDir}
                  refreshTrigger={gitRefreshSeq}
                  onSelectDiff={openGitDiff}
                  onOpenFile={(p) => openFile(p)}
                  onGitMutated={(msg) => {
                    if (msg) showToast(msg);
                    void syncOpenTabsFromDisk();
                  }}
                />
              )}
            </div>
            </aside>
            <div
              className={`pane-resizer ${resizingSide === "left" ? "dragging" : ""}`}
              onMouseDown={() => setResizingSide("left")}
              onDoubleClick={() => setLeftWidth(252)}
              title="Kéo để chỉnh độ rộng Sidebar (Double-click để reset)"
            />
          </>
        )}

        <section className="center-pane">
          <div className="tabs-bar">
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
              const isDirty = tab.content !== tab.savedContent;
              const isActive = !diffView && !showingFindResults && tab.path === activeTabPath;
              const tabGitStatus = gitFileMap[tab.path];
              return (
                <div
                  key={tab.path}
                  className={`editor-tab ${isActive ? "active" : ""} ${isDirty ? "dirty" : ""}`}
                  onClick={() => {
                    if (activeTabPath && activeTabPath !== tab.path) {
                      autoSaveActiveFile();
                    }
                    setDiffView(null);
                    setShowingFindResults(false);
                    setActiveTabPath(tab.path);
                  }}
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

          <div className="editor-container">
            {diffView ? (
              <DiffViewer
                relPath={diffView.relPath}
                absPath={diffView.absPath}
                staged={diffView.staged}
                diffText={diffView.diffText}
                onOpenFile={(p) => openFile(p)}
                onClose={() => setDiffView(null)}
              />
            ) : showingFindResults && findResultsTab ? (
              <FindResultsView
                response={findResultsTab.response}
                includeGlob={findResultsTab.includeGlob}
                onJumpToMatch={(p, line) => openFile(p, line)}
                onClose={() => {
                  setFindResultsTab(null);
                  setShowingFindResults(false);
                }}
              />
            ) : activeTab ? (
              activeTab.isImageTab && activeTab.imageDataUrl ? (
                <ImageViewer
                  path={activeTab.path}
                  name={activeTab.name}
                  dataUrl={activeTab.imageDataUrl}
                  mimeType={activeTab.imageMimeType || "image/png"}
                  sizeBytes={activeTab.imageSizeBytes || 0}
                  onRevealInFinder={(p) => void revealInFinder(p)}
                  onAttachToAgent={(p) => {
                    setShowRight(true);
                    setQueuedAttachPath({ path: p, seq: Date.now() });
                  }}
                  onOpenAsText={(p) => void openFile(p, undefined, undefined, true)}
                />
              ) : (
                <EditorPane
                  workspaceDir={workspaceDir}
                  filePath={activeTab.path}
                  content={activeTab.content}
                  version={activeTab.version}
                  themeName={themeName}
                  fontSize={fontSize}
                  jumpTarget={jumpTarget}
                  gitHunks={gitHunks}
                  diagnostics={activeDiagnostics}
                  lspReady={activeLspState?.status === "ready"}
                  onChange={handleEditorChange}
                  onSave={saveActiveFile}
                  onBlurSave={autoSaveActiveFile}
                  onCursorChange={setCursorInfo}
                  onInlineAgentPrompt={handleInlineAgentPrompt}
                  onNavigateToLocation={(p, line) => navigateWithHistory(p, line)}
                  onShowDefinitions={(symbol, defs) => setDefPicker({ symbol, defs })}
                  onNotify={showToast}
                />
              )
            ) : (
              <div className="welcome-view">
                <img src="/mb-logo-app.png" alt="MatchBoxIDE" className="welcome-logo-img" />
                <div className="welcome-logo">MatchBoxIDE</div>
                <p className="welcome-sub">Sublime Adaptive + Git + LSP + Antigravity ACP</p>
                <div className="shortcut-grid">
                  <div><kbd>{MOD_SYMBOL}P</kbd> Goto Anything (file / file:line)</div>
                  <div><kbd>{MOD_SYMBOL}{SHIFT_SYMBOL}F</kbd> Find in Workspace (Ripgrep)</div>
                  <div><kbd>{MOD_SYMBOL}{SHIFT_SYMBOL}G</kbd> Git Source Control & Diff</div>
                  <div><kbd>{MOD_SYMBOL}I</kbd> Inline Antigravity Edit</div>
                  <div><kbd>F12</kbd> / <kbd>{MOD_SYMBOL}Click</kbd> Go to Definition (LSP)</div>
                  <div><kbd>{MOD_SYMBOL}+</kbd> / <kbd>{MOD_SYMBOL}-</kbd> Zoom Font Size</div>
                </div>
                <button className="welcome-btn" onClick={addProjectFolder}>
                  <FolderOpen size={14} /> Add Project Folder
                </button>
              </div>
            )}
          </div>
        </section>

        <div
          className={`pane-resizer ${resizingSide === "right" ? "dragging" : ""}`}
          style={{ display: showRight ? undefined : "none" }}
          onMouseDown={() => setResizingSide("right")}
          onDoubleClick={() => setRightWidth(430)}
          title="Kéo để mở rộng khung chat Agent (Double-click để reset)"
        />
        <aside
          className="right-sidebar"
          style={{ width: `${rightWidth}px`, display: showRight ? undefined : "none" }}
        >
          <AgentPanel
            workspaceDir={workspaceDir}
            provider={agentProvider}
            onProviderChange={setAgentProvider}
            queuedInlinePrompt={queuedInlinePrompt}
            queuedContextRef={queuedContextRef}
            queuedAttachPath={queuedAttachPath}
            reconnectTrigger={acpReconnectSeq}
            onOpenAccount={handleOpenAccountModal}
            onOpenFile={stableOpenFileFromAgent}
            onAgentTurnComplete={syncOpenTabsFromDisk}
            onConnectionChange={handleAgentConnectionChange}
            onModelQuotaChange={setModelQuota}
          />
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
          {activeLspState && (
            <span
              className={`status-item lsp-status ${activeLspState.status}`}
              title={activeLspState.error || `LSP: ${activeLspState.name} (${activeLspState.status})`}
            >
              <Cpu size={11} />
              <span>
                {activeLspState.name}
                {activeLspState.status === "starting" ? "..." : activeLspState.status === "error" ? " (off)" : ""}
              </span>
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
          {lineBlame && (
            <span
              className="status-blame"
              title={`${lineBlame.hash} • ${lineBlame.author} (${lineBlame.date}) ${lineBlame.summary}`}
            >
              {lineBlame.author}, {lineBlame.date}
              {lineBlame.summary ? ` — ${lineBlame.summary}` : ""}
            </span>
          )}
        </div>

        <div className="status-right">
          {toast && <span className="status-toast">{toast}</span>}
          {activeTab && (
            <>
              <span className="status-item">
                Ln {cursorInfo.line}, Col {cursorInfo.col}
              </span>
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
              <span>{EDITOR_THEMES.find((t) => t.id === themeName)?.label || "Mariana"}</span>
            </button>

            {themeMenuOpen && (
              <div className="theme-popover">
                <div className="theme-popover-header">Color Theme</div>
                <div className="theme-popover-list">
                  {EDITOR_THEMES.map((opt) => {
                    const isSelected = opt.id === themeName;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        className={`theme-option ${isSelected ? "selected" : ""}`}
                        onClick={() => {
                          setThemeName(opt.id);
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

      <QuickOpenModal
        open={quickOpenVisible}
        files={workspaceFiles}
        rootPath={workspaceDir}
        gitFileMap={gitFileMap}
        onClose={() => setQuickOpenVisible(false)}
        onOpenFile={(p, line) => navigateWithHistory(p, line)}
      />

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

      <SetupModal
        open={setupModalOpen}
        deps={depsList}
        loading={depsLoading}
        installing={depsInstalling}
        activeDepId={activeInstallDepId}
        logs={depsLogs}
        onClose={() => setSetupModalOpen(false)}
        onRefresh={() => void refreshDeps()}
        onInstallIds={(ids) => void runDepsInstall(ids)}
      />

      <DefinitionPickerModal
        symbol={defPicker?.symbol || null}
        definitions={defPicker?.defs || []}
        onClose={() => setDefPicker(null)}
        onSelect={(p, line) => navigateWithHistory(p, line)}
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
