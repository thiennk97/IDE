import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Download,
  Edit3,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  GitBranch,
  Image,
  Keyboard,
  Palette,
  Plug,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Save,
  Settings,
  Sparkles,
  Trash2,
  Type,
  Upload,
  Wrench,
  X,
} from "lucide-react";
import { getAllEditorThemes } from "../lib/languages";
import { DEFAULT_ICON_PACK_ID, getAllIconPacks } from "../lib/iconPacks";
import {
  DEFAULT_IDE_SETTINGS,
  type IdeSettings,
  type SettingsTab,
} from "../lib/ideSettings";
import {
  FEATURE_GUIDE_GROUPS,
  type FeatureGuideGroupId,
} from "../lib/featureGuide";
import { SetupPanel } from "./SetupModal";
import {
  confirmDialog,
  mcpListServers,
  mcpSaveAndSync,
  packagesCreateSampleIconPack,
  packagesCreateSampleLsp,
  packagesCreateSampleTheme,
  packagesDelete,
  packagesImportIconPack,
  packagesImportLsp,
  packagesImportTheme,
  packagesOpenDir,
  pickPackageFile,
  pluginInstall,
  pluginSetEnabled,
  pluginsList,
  type DepStatus,
  type PackagesBundle,
  type PluginInfo,
  type UnifiedMcpServer,
} from "../lib/tauri";

export { DEFAULT_IDE_SETTINGS, type IdeSettings, type SettingsTab };

interface McpPreset {
  key: string;
  label: string;
  badge: string;
  description: string;
  server: UnifiedMcpServer;
  envHints?: Record<string, string>;
}

const MCP_PRESETS: McpPreset[] = [
  {
    key: "backlog",
    label: "Backlog",
    badge: "Nulab",
    description: "Quản lý Issue, Wiki, Project trên Nulab Backlog",
    server: {
      id: "backlog",
      transport: "stdio",
      command: "npx",
      args: ["-y", "backlog-mcp-server"],
      env: {
        BACKLOG_DOMAIN: "your-space.backlog.com",
        BACKLOG_API_KEY: "",
      },
      url: null,
      headers: {},
      enabled: true,
      targets: { antigravity: true, claude: true, codex: true },
      description: "Nulab Backlog MCP Server",
    },
    envHints: {
      BACKLOG_DOMAIN: "your-space.backlog.com hoặc your-space.backlog.jp (không có https://)",
      BACKLOG_API_KEY: "API Key lấy từ Personal Settings > API trên Backlog",
    },
  },
  {
    key: "gitlab",
    label: "GitLab",
    badge: "MR / Issue",
    description: "Đọc/tạo Merge Request, Issue, Pipeline, Repo GitLab",
    server: {
      id: "gitlab",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@zereight/mcp-gitlab"],
      env: {
        GITLAB_PERSONAL_ACCESS_TOKEN: "",
        GITLAB_API_URL: "https://gitlab.com/api/v4",
      },
      url: null,
      headers: {},
      enabled: true,
      targets: { antigravity: true, claude: true, codex: true },
      description: "GitLab MCP Server (Cloud & Self-hosted)",
    },
    envHints: {
      GITLAB_PERSONAL_ACCESS_TOKEN: "glpat-... (cấp quyền api hoặc read_api)",
      GITLAB_API_URL: "https://gitlab.com/api/v4 hoặc URL GitLab công ty",
    },
  },
  {
    key: "context7",
    label: "Context7",
    badge: "Docs",
    description: "Tra cứu tài liệu mới nhất cho mọi thư viện/framework",
    server: {
      id: "context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      env: {},
      url: null,
      headers: {},
      enabled: true,
      targets: { antigravity: true, claude: true, codex: true },
      description: "Upstash Context7 Live Docs",
    },
  },
  {
    key: "chrome-devtools",
    label: "Chrome DevTools",
    badge: "Browser",
    description: "Debug DOM, Console, Network & tự động hóa Chrome",
    server: {
      id: "chrome-devtools",
      transport: "stdio",
      command: "npx",
      args: ["-y", "chrome-devtools-mcp@latest"],
      env: {},
      url: null,
      headers: {},
      enabled: true,
      targets: { antigravity: true, claude: true, codex: true },
      description: "Chrome DevTools MCP",
    },
  },
  {
    key: "playwright",
    label: "Playwright",
    badge: "E2E",
    description: "Điều khiển trình duyệt & test E2E tự động",
    server: {
      id: "playwright",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@playwright/mcp@latest"],
      env: {},
      url: null,
      headers: {},
      enabled: true,
      targets: { antigravity: true, claude: true, codex: true },
      description: "Playwright Browser MCP",
    },
  },
  {
    key: "github",
    label: "GitHub",
    badge: "Repo / PR",
    description: "Thao tác PR, Issue, Code search trên GitHub",
    server: {
      id: "github",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: {
        GITHUB_PERSONAL_ACCESS_TOKEN: "",
      },
      url: null,
      headers: {},
      enabled: true,
      targets: { antigravity: true, claude: true, codex: true },
      description: "GitHub MCP Server",
    },
    envHints: {
      GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_... Personal Access Token",
    },
  },
];

let nextKvPairId = 1;
function createKvPairId(): string {
  return `kv-${nextKvPairId++}`;
}

interface KeyValuePair {
  id: string;
  key: string;
  value: string;
}

interface EditorDraft {
  originalId: string | null;
  id: string;
  transport: "stdio" | "http";
  command: string;
  argsText: string;
  url: string;
  envPairs: KeyValuePair[];
  headerPairs: KeyValuePair[];
  enabled: boolean;
  targets: {
    antigravity: boolean;
    claude: boolean;
    codex: boolean;
  };
  description: string;
  envHints?: Record<string, string>;
}

function isSecretKey(key: string): boolean {
  return /token|key|secret|pass|auth/i.test(key);
}

function draftFromServer(s: UnifiedMcpServer, originalId: string | null, envHints?: Record<string, string>): EditorDraft {
  return {
    originalId,
    id: s.id,
    transport: s.transport === "http" ? "http" : "stdio",
    command: s.command || "npx",
    argsText: (s.args || []).join(" "),
    url: s.url || "",
    envPairs: Object.entries(s.env || {}).map(([key, value]) => ({
      id: createKvPairId(),
      key,
      value,
    })),
    headerPairs: Object.entries(s.headers || {}).map(([key, value]) => ({
      id: createKvPairId(),
      key,
      value,
    })),
    enabled: s.enabled,
    targets: { ...s.targets },
    description: s.description || "",
    envHints,
  };
}

function createBlankDraft(): EditorDraft {
  return {
    originalId: null,
    id: "",
    transport: "stdio",
    command: "npx",
    argsText: "-y ",
    url: "",
    envPairs: [],
    headerPairs: [],
    enabled: true,
    targets: { antigravity: true, claude: true, codex: true },
    description: "",
  };
}

function parseArgsString(raw: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTab;
  settings: IdeSettings;
  settingsFilePath?: string;
  workspaceDir?: string;
  packagesBundle?: PackagesBundle | null;
  packagesRevision?: number;
  setupDeps?: DepStatus[];
  setupLoading?: boolean;
  setupInstalling?: boolean;
  setupActiveDepId?: string | null;
  setupLogs?: string[];
  onSetupRefresh?: () => void;
  onSetupInstallIds?: (ids: string[]) => void;
  onPackagesUpdated?: (bundle: PackagesBundle) => void;
  onReloadPackages?: () => Promise<PackagesBundle | null>;
  onLspPackagesChanged?: () => void;
  onOpenFile?: (absPath: string) => void;
  onChange: (next: IdeSettings) => void;
  onReset: () => void;
  onRestartAgent?: () => void;
  onNotify?: (msg: string) => void;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  initialTab = "general",
  settings,
  settingsFilePath,
  workspaceDir,
  packagesBundle,
  packagesRevision = 0,
  setupDeps = [],
  setupLoading = false,
  setupInstalling = false,
  setupActiveDepId = null,
  setupLogs = [],
  onSetupRefresh,
  onSetupInstallIds,
  onPackagesUpdated,
  onReloadPackages,
  onLspPackagesChanged,
  onOpenFile,
  onChange,
  onReset,
  onRestartAgent,
  onNotify,
  onClose,
}) => {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [rulerColDraft, setRulerColDraft] = useState<string>(String(settings.rulerColumn));
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({
    ui: true,
    fonts: true,
    editor: false,
    files: false,
    agent: false,
  });
  const toggleGroup = (key: string) =>
    setOpenGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  const allGroupsOpen = Object.values(openGroups).every(Boolean);
  const toggleAllGroups = () => {
    const next = !allGroupsOpen;
    setOpenGroups({ ui: next, fonts: next, editor: next, files: next, agent: next });
  };
  const [openGuideGroups, setOpenGuideGroups] = useState<Record<FeatureGuideGroupId, boolean>>({
    agent: true,
    media_dnd: false,
    editor_lsp: false,
    git_terminal: false,
    extensions: false,
    shortcuts: false,
  });
  const toggleGuideGroup = (id: FeatureGuideGroupId) =>
    setOpenGuideGroups((prev) => ({ ...prev, [id]: !prev[id] }));
  const allGuideGroupsOpen = FEATURE_GUIDE_GROUPS.every((g) => openGuideGroups[g.id]);
  const toggleAllGuideGroups = () => {
    const next = !allGuideGroupsOpen;
    setOpenGuideGroups({
      agent: next,
      media_dnd: next,
      editor_lsp: next,
      git_terminal: next,
      extensions: next,
      shortcuts: next,
    });
  };
  const renderGuideGroupIcon = (id: FeatureGuideGroupId) => {
    switch (id) {
      case "agent":
        return <Sparkles size={13} className="settings-group-icon" />;
      case "media_dnd":
        return <Image size={13} className="settings-group-icon" />;
      case "editor_lsp":
        return <Code2 size={13} className="settings-group-icon" />;
      case "git_terminal":
        return <GitBranch size={13} className="settings-group-icon" />;
      case "extensions":
        return <Puzzle size={13} className="settings-group-icon" />;
      case "shortcuts":
        return <Keyboard size={13} className="settings-group-icon" />;
    }
  };
  const missingSetupCount = setupDeps.filter((d) => !d.installed).length;

  useEffect(() => {
    setRulerColDraft(String(settings.rulerColumn));
  }, [settings.rulerColumn]);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
    }
  }, [open, initialTab]);
  const [pkgBusy, setPkgBusy] = useState(false);
  const [pkgMsg, setPkgMsg] = useState<string | null>(null);
  const [pkgError, setPkgError] = useState<string | null>(null);

  void packagesRevision;
  const allThemes = getAllEditorThemes();
  const allIconPacks = getAllIconPacks();
  const customThemes = allThemes.filter((t) => t.custom);
  const customIconPacks = allIconPacks.filter((p) => !p.builtin);

  // MCP state
  const [mcpServers, setMcpServers] = useState<UnifiedMcpServer[]>([]);
  const [mcpLoading, setMcpLoading] = useState(false);
  const [mcpSaving, setMcpSaving] = useState(false);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [mcpBanner, setMcpBanner] = useState<string | null>(null);
  const [needsRestart, setNeedsRestart] = useState(false);
  const [draft, setDraft] = useState<EditorDraft | null>(null);
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});

  // Plugins state
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [pluginsLoading, setPluginsLoading] = useState(false);
  const [pluginsError, setPluginsError] = useState<string | null>(null);
  const [installInput, setInstallInput] = useState("");
  const [installingPlugin, setInstallingPlugin] = useState(false);
  const [pluginStatusMsg, setPluginStatusMsg] = useState<string | null>(null);
  const [togglingPluginIds, setTogglingPluginIds] = useState<Record<string, boolean>>({});

  const mountedRef = useRef(true);
  const mcpLoadReqIdRef = useRef(0);
  const pluginsLoadReqIdRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      mcpLoadReqIdRef.current += 1;
      pluginsLoadReqIdRef.current += 1;
    };
  }, []);

  const loadMcp = useCallback(async () => {
    const reqId = ++mcpLoadReqIdRef.current;
    setMcpLoading(true);
    setMcpError(null);
    try {
      const list = await mcpListServers();
      if (!mountedRef.current || reqId !== mcpLoadReqIdRef.current) return;
      setMcpServers(list);
    } catch (err) {
      if (!mountedRef.current || reqId !== mcpLoadReqIdRef.current) return;
      setMcpError(String(err));
    } finally {
      if (mountedRef.current && reqId === mcpLoadReqIdRef.current) {
        setMcpLoading(false);
      }
    }
  }, []);

  const loadPlugins = useCallback(async () => {
    const reqId = ++pluginsLoadReqIdRef.current;
    setPluginsLoading(true);
    setPluginsError(null);
    try {
      const list = await pluginsList(workspaceDir);
      if (!mountedRef.current || reqId !== pluginsLoadReqIdRef.current) return;
      setPlugins(list);
    } catch (err) {
      if (!mountedRef.current || reqId !== pluginsLoadReqIdRef.current) return;
      setPluginsError(String(err));
    } finally {
      if (mountedRef.current && reqId === pluginsLoadReqIdRef.current) {
        setPluginsLoading(false);
      }
    }
  }, [workspaceDir]);

  useEffect(() => {
    if (!open) return;
    if (activeTab === "mcp") {
      void loadMcp();
    } else if (activeTab === "plugins") {
      void loadPlugins();
    }
    return () => {
      mcpLoadReqIdRef.current += 1;
      pluginsLoadReqIdRef.current += 1;
    };
  }, [open, activeTab, loadMcp, loadPlugins]);

  if (!open) return null;

  const patch = <K extends keyof IdeSettings>(key: K, value: IdeSettings[K]) => {
    onChange({ ...settings, [key]: value });
  };

  const persistServers = async (nextList: UnifiedMcpServer[], label?: string): Promise<boolean> => {
    setMcpSaving(true);
    setMcpError(null);
    setMcpBanner(null);
    try {
      const res = await mcpSaveAndSync(nextList);
      if (!mountedRef.current) return true;
      setMcpServers(res.servers);
      setNeedsRestart(true);
      const syncedLabel = res.syncedProviders.join(", ");
      const msg = label
        ? `${label} — Đã đồng bộ sang: ${syncedLabel}`
        : `Đã đồng bộ sang: ${syncedLabel}`;
      setMcpBanner(
        res.warnings.length > 0 ? `${msg} (${res.warnings.join("; ")})` : msg
      );
      onNotify?.(msg);
      return true;
    } catch (err) {
      if (mountedRef.current) {
        setMcpError(String(err));
      }
      return false;
    } finally {
      if (mountedRef.current) {
        setMcpSaving(false);
      }
    }
  };

  const handleToggleServer = (id: string) => {
    const next = mcpServers.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s));
    void persistServers(next, `Cập nhật ${id}`);
  };

  const handleToggleTarget = (id: string, target: "antigravity" | "claude" | "codex") => {
    const next = mcpServers.map((s) =>
      s.id === id ? { ...s, targets: { ...s.targets, [target]: !s.targets[target] } } : s
    );
    void persistServers(next, `Cập nhật đồng bộ ${id}`);
  };

  const handleDeleteServer = (id: string) => {
    const next = mcpServers.filter((s) => s.id !== id);
    void persistServers(next, `Đã xóa ${id}`);
  };

  const handleOpenPreset = (preset: McpPreset) => {
    const existing = mcpServers.find((s) => s.id === preset.server.id);
    if (existing) {
      setDraft(draftFromServer(existing, existing.id, preset.envHints));
    } else {
      setDraft(draftFromServer(preset.server, null, preset.envHints));
    }
    setRevealedSecrets({});
  };

  const handleSaveDraft = async () => {
    if (!draft || mcpSaving) return;
    const cleanId = draft.id.trim().replace(/\s+/g, "-");
    if (!cleanId) {
      setMcpError("Vui lòng nhập tên định danh (ID) cho MCP server.");
      return;
    }
    if (draft.transport === "stdio" && !draft.command.trim()) {
      setMcpError("Vui lòng nhập lệnh thực thi (VD: npx, uvx, node).");
      return;
    }
    if (draft.transport === "http" && !draft.url.trim()) {
      setMcpError("Vui lòng nhập URL của MCP server.");
      return;
    }

    const env: Record<string, string> = {};
    for (const pair of draft.envPairs) {
      const k = pair.key.trim();
      if (k) env[k] = pair.value.trim();
    }
    const headers: Record<string, string> = {};
    for (const pair of draft.headerPairs) {
      const k = pair.key.trim();
      if (k) headers[k] = pair.value.trim();
    }

    const nextServer: UnifiedMcpServer = {
      id: cleanId,
      transport: draft.transport,
      command: draft.transport === "stdio" ? draft.command.trim() : null,
      args: draft.transport === "stdio" ? parseArgsString(draft.argsText) : [],
      env: draft.transport === "stdio" ? env : {},
      url: draft.transport === "http" ? draft.url.trim() : null,
      headers: draft.transport === "http" ? headers : {},
      enabled: draft.enabled,
      targets: { ...draft.targets },
      description: draft.description.trim() || null,
    };

    const filtered = mcpServers.filter(
      (s) => s.id !== cleanId && (draft.originalId ? s.id !== draft.originalId : true)
    );
    const nextList = [...filtered, nextServer];
    const ok = await persistServers(nextList, `Đã lưu MCP "${cleanId}"`);
    if (ok && mountedRef.current) {
      setDraft(null);
    }
  };

  const handleTogglePlugin = async (plugin: PluginInfo) => {
    const toggleKey = `${plugin.scope}-${plugin.id}`;
    if (togglingPluginIds[toggleKey]) return;
    setTogglingPluginIds((prev) => ({ ...prev, [toggleKey]: true }));
    setPluginsError(null);
    setPluginStatusMsg(null);
    try {
      const updated = await pluginSetEnabled(plugin.id, !plugin.enabled, workspaceDir);
      if (!mountedRef.current) return;
      setPlugins(updated);
      setNeedsRestart(true);
      const label = `${!plugin.enabled ? "Đã bật" : "Đã tắt"} plugin "${plugin.name}"`;
      setPluginStatusMsg(label);
      onNotify?.(label);
    } catch (err) {
      if (mountedRef.current) {
        setPluginsError(String(err));
      }
    } finally {
      if (mountedRef.current) {
        setTogglingPluginIds((prev) => {
          const next = { ...prev };
          delete next[toggleKey];
          return next;
        });
      }
    }
  };

  const handleInstallPlugin = async (e: React.FormEvent) => {
    e.preventDefault();
    const src = installInput.trim();
    if (!src) return;
    setInstallingPlugin(true);
    setPluginsError(null);
    setPluginStatusMsg(null);
    try {
      const out = await pluginInstall(src, workspaceDir);
      setInstallInput("");
      setPluginStatusMsg(out);
      setNeedsRestart(true);
      await loadPlugins();
      onNotify?.(`Đã cài plugin: ${src}`);
    } catch (err) {
      setPluginsError(String(err));
    } finally {
      setInstallingPlugin(false);
    }
  };

  const handleApplyRestart = () => {
    setNeedsRestart(false);
    onRestartAgent?.();
    onNotify?.("Đang khởi động lại Agent để nạp cấu hình MCP/Plugin mới...");
  };

  const handleImportTheme = async () => {
    setPkgError(null);
    setPkgMsg(null);
    try {
      const picked = await pickPackageFile("Chọn file Theme (.json hoặc .sublime-color-scheme)", [
        "json",
        "sublime-color-scheme",
      ]);
      if (!picked) return;
      setPkgBusy(true);
      const updated = await packagesImportTheme(picked);
      onPackagesUpdated?.(updated);
      setPkgMsg("Đã import theme thành công!");
      onNotify?.("Đã import theme mới");
    } catch (err) {
      setPkgError(String(err));
    } finally {
      setPkgBusy(false);
    }
  };

  const handleImportIconPack = async () => {
    setPkgError(null);
    setPkgMsg(null);
    try {
      const picked = await pickPackageFile("Chọn file Icon Pack (.json)", ["json"]);
      if (!picked) return;
      setPkgBusy(true);
      const updated = await packagesImportIconPack(picked);
      onPackagesUpdated?.(updated);
      setPkgMsg("Đã import Icon Pack thành công!");
      onNotify?.("Đã import Icon Pack mới");
    } catch (err) {
      setPkgError(String(err));
    } finally {
      setPkgBusy(false);
    }
  };

  const handleCreateSampleTheme = async () => {
    setPkgError(null);
    setPkgMsg(null);
    setPkgBusy(true);
    try {
      const filePath = await packagesCreateSampleTheme();
      await onReloadPackages?.();
      patch("themeName", "custom:catppuccin-mocha");
      onNotify?.("Đã tạo & áp dụng theme mẫu Catppuccin Mocha");
      onOpenFile?.(filePath);
    } catch (err) {
      setPkgError(String(err));
    } finally {
      setPkgBusy(false);
    }
  };

  const handleCreateSampleIconPack = async () => {
    setPkgError(null);
    setPkgMsg(null);
    setPkgBusy(true);
    try {
      const filePath = await packagesCreateSampleIconPack();
      await onReloadPackages?.();
      patch("iconPackId", "custom:sublime-custom-icons");
      onNotify?.("Đã tạo & áp dụng Icon Pack mẫu");
      onOpenFile?.(filePath);
    } catch (err) {
      setPkgError(String(err));
    } finally {
      setPkgBusy(false);
    }
  };

  const handleImportLsp = async () => {
    setPkgError(null);
    setPkgMsg(null);
    try {
      const picked = await pickPackageFile("Chọn file cấu hình LSP (.json)", ["json"]);
      if (!picked) return;
      setPkgBusy(true);
      const updated = await packagesImportLsp(picked);
      onPackagesUpdated?.(updated);
      onLspPackagesChanged?.();
      setPkgMsg("Đã import cấu hình LSP thành công!");
      onNotify?.("Đã import LSP mới");
    } catch (err) {
      setPkgError(String(err));
    } finally {
      setPkgBusy(false);
    }
  };

  const handleCreateSampleLsp = async () => {
    setPkgError(null);
    setPkgMsg(null);
    setPkgBusy(true);
    try {
      const filePath = await packagesCreateSampleLsp("typos-lsp");
      await onReloadPackages?.();
      onLspPackagesChanged?.();
      setPkgMsg(
        "Đã tạo mẫu typos-lsp.json! Cài binary bằng `brew install typos-lsp` (hoặc `cargo install typos-lsp`) là tự động gạch chân chính tả."
      );
      onNotify?.("Đã tạo cấu hình typos-lsp.json");
      onOpenFile?.(filePath);
    } catch (err) {
      setPkgError(String(err));
    } finally {
      setPkgBusy(false);
    }
  };

  const handleDeletePackage = async (
    kind: "theme" | "icon_pack" | "lsp",
    id: string,
    fileName?: string
  ) => {
    if (!fileName) return;
    const confirmed = await confirmDialog(`Xóa file package "${fileName}"?`, {
      title: "Xóa Package",
      kind: "warning",
      okLabel: "Xóa",
      cancelLabel: "Hủy",
    });
    if (!confirmed) return;
    setPkgError(null);
    setPkgMsg(null);
    setPkgBusy(true);
    try {
      const updated = await packagesDelete(kind, fileName);
      onPackagesUpdated?.(updated);
      if (kind === "theme" && settings.themeName === id) {
        patch("themeName", "mariana");
      }
      if (kind === "icon_pack" && settings.iconPackId === id) {
        patch("iconPackId", DEFAULT_ICON_PACK_ID);
      }
      if (kind === "lsp") {
        onLspPackagesChanged?.();
      }
      setPkgMsg(`Đã xóa ${fileName}`);
    } catch (err) {
      setPkgError(String(err));
    } finally {
      setPkgBusy(false);
    }
  };

  const handleOpenPackagesDir = async () => {
    try {
      await packagesOpenDir();
    } catch (err) {
      setPkgError(String(err));
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="settings-modal wide" onClick={(e) => e.stopPropagation()}>
        <div className="setup-modal-header">
          <div className="setup-modal-title">
            <Settings size={15} className="accent-icon" />
            <span>Cài đặt MatchBoxIDE</span>
          </div>
          <div className="setup-modal-header-actions">
            {activeTab === "general" && (
              <button
                type="button"
                className="icon-btn"
                onClick={onReset}
                title="Khôi phục mặc định"
              >
                <RotateCcw size={13} />
              </button>
            )}
            <button type="button" className="icon-btn" onClick={onClose} title="Đóng">
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="settings-tabs-bar">
          <button
            type="button"
            className={`settings-tab-btn ${activeTab === "general" ? "active" : ""}`}
            onClick={() => setActiveTab("general")}
          >
            <Settings size={13} />
            <span>Chung & Editor</span>
          </button>
          <button
            type="button"
            className={`settings-tab-btn ${activeTab === "packages" ? "active" : ""}`}
            onClick={() => setActiveTab("packages")}
          >
            <Palette size={13} />
            <span>Themes & Icons</span>
            {customThemes.length + customIconPacks.length > 0 && (
              <span className="settings-tab-badge">
                {customThemes.length + customIconPacks.length}
              </span>
            )}
          </button>
          <button
            type="button"
            className={`settings-tab-btn ${activeTab === "mcp" ? "active" : ""}`}
            onClick={() => setActiveTab("mcp")}
          >
            <Plug size={13} />
            <span>MCP Servers</span>
            {mcpServers.length > 0 && (
              <span className="settings-tab-badge">
                {mcpServers.filter((s) => s.enabled).length}
              </span>
            )}
          </button>
          <button
            type="button"
            className={`settings-tab-btn ${activeTab === "plugins" ? "active" : ""}`}
            onClick={() => setActiveTab("plugins")}
          >
            <Puzzle size={13} />
            <span>Plugins</span>
            {plugins.length > 0 && (
              <span className="settings-tab-badge">
                {plugins.filter((p) => p.enabled).length}
              </span>
            )}
          </button>
          <button
            type="button"
            className={`settings-tab-btn ${activeTab === "setup" ? "active" : ""}`}
            onClick={() => {
              setActiveTab("setup");
              onSetupRefresh?.();
            }}
          >
            {setupInstalling ? (
              <img
                src="/mb-logo-app.png"
                alt=""
                className="mb-logo-loading"
                style={{ width: 13, height: 13 }}
              />
            ) : (
              <Wrench size={13} />
            )}
            <span>Setup</span>
            {missingSetupCount > 0 && !setupInstalling && (
              <span className="settings-tab-badge">{missingSetupCount}</span>
            )}
          </button>
          <button
            type="button"
            className={`settings-tab-btn ${activeTab === "guide" ? "active" : ""}`}
            onClick={() => setActiveTab("guide")}
          >
            <BookOpen size={13} />
            <span>Hướng dẫn</span>
          </button>
        </div>

        {needsRestart && onRestartAgent && (
          <div className="mcp-restart-bar">
            <span>Đã đồng bộ cấu hình mới. Khởi động lại Agent để áp dụng ngay (không cần build lại app).</span>
            <button
              type="button"
              className="mcp-restart-btn"
              onClick={handleApplyRestart}
            >
              <RefreshCw size={12} />
              <span>Áp dụng ngay</span>
            </button>
          </div>
        )}

        <div className="settings-modal-body">
          {activeTab === "general" && (
            <div className="settings-accordion-list">
              <div className="settings-groups-toolbar">
                <span className="settings-groups-hint">Bấm tiêu đề cụm để mở rộng hoặc thu gọn</span>
                <button
                  type="button"
                  className="settings-groups-toggle-all"
                  onClick={toggleAllGroups}
                >
                  {allGroupsOpen ? "Thu gọn tất cả" : "Mở tất cả"}
                </button>
              </div>

              {/* 1. Giao diện (UI) */}
              <section className={`settings-group-card ${openGroups.ui ? "open" : ""}`}>
                <button
                  type="button"
                  className="settings-group-header"
                  onClick={() => toggleGroup("ui")}
                >
                  {openGroups.ui ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <Palette size={13} className="settings-group-icon" />
                  <span className="settings-group-title">Giao diện</span>
                  <span className="settings-group-summary">
                    {settings.uiStyle === "classic" ? "Classic" : "Modern"}
                  </span>
                </button>
                {openGroups.ui && (
                  <div className="settings-group-body">
                    <div className="settings-row">
                      <div className="settings-info">
                        <div className="settings-label">Phong cách giao diện (UI Style)</div>
                        <div className="settings-desc">
                          Modern (mặc định) dùng kính mờ, viền mảnh & pill hiện đại; Classic giữ phong cách Sublime cũ
                        </div>
                      </div>
                      <div className="settings-segmented">
                        <button
                          type="button"
                          className={settings.uiStyle !== "classic" ? "active" : ""}
                          onClick={() => patch("uiStyle", "modern")}
                        >
                          Modern
                        </button>
                        <button
                          type="button"
                          className={settings.uiStyle === "classic" ? "active" : ""}
                          onClick={() => patch("uiStyle", "classic")}
                        >
                          Classic
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </section>

              {/* 2. Cỡ chữ (Font Size) */}
              <section className={`settings-group-card ${openGroups.fonts ? "open" : ""}`}>
                <button
                  type="button"
                  className="settings-group-header"
                  onClick={() => toggleGroup("fonts")}
                >
                  {openGroups.fonts ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <Type size={13} className="settings-group-icon" />
                  <span className="settings-group-title">Cỡ chữ (Font Size)</span>
                  <span className="settings-group-summary">
                    Editor {settings.editorFontSize}px • Sidebar {settings.sidebarFontSize}px • Chat {settings.chatFontSize}px • Term {settings.terminalFontSize}px
                  </span>
                </button>
                {openGroups.fonts && (
                  <div className="settings-group-body">
                    <div className="settings-row">
                      <div className="settings-info">
                        <div className="settings-label">Cỡ chữ Editor ({settings.editorFontSize}px)</div>
                        <div className="settings-desc">Kích thước chữ trong khung soạn thảo code (10–22px)</div>
                      </div>
                      <input
                        type="range"
                        min={10}
                        max={22}
                        step={1}
                        value={settings.editorFontSize}
                        onChange={(e) => patch("editorFontSize", Number(e.target.value))}
                        className="settings-range"
                      />
                    </div>

                    <div className="settings-row">
                      <div className="settings-info">
                        <div className="settings-label">Cỡ chữ cây thư mục ({settings.sidebarFontSize}px)</div>
                        <div className="settings-desc">Kích thước chữ tên file & thư mục ở sidebar trái (10–18px)</div>
                      </div>
                      <input
                        type="range"
                        min={10}
                        max={18}
                        step={0.5}
                        value={settings.sidebarFontSize}
                        onChange={(e) => patch("sidebarFontSize", Number(e.target.value))}
                        className="settings-range"
                      />
                    </div>

                    <div className="settings-row">
                      <div className="settings-info">
                        <div className="settings-label">Cỡ chữ Chat Agent ({settings.chatFontSize}px)</div>
                        <div className="settings-desc">Kích thước chữ tin nhắn User, Assistant và Markdown (12–18px)</div>
                      </div>
                      <input
                        type="range"
                        min={12}
                        max={18}
                        step={0.5}
                        value={settings.chatFontSize}
                        onChange={(e) => patch("chatFontSize", Number(e.target.value))}
                        className="settings-range"
                      />
                    </div>

                    <div className="settings-row">
                      <div className="settings-info">
                        <div className="settings-label">Cỡ chữ Terminal ({settings.terminalFontSize}px)</div>
                        <div className="settings-desc">Kích thước chữ trong khung Terminal tích hợp (10–22px)</div>
                      </div>
                      <input
                        type="range"
                        min={10}
                        max={22}
                        step={1}
                        value={settings.terminalFontSize}
                        onChange={(e) => patch("terminalFontSize", Number(e.target.value))}
                        className="settings-range"
                      />
                    </div>
                  </div>
                )}
              </section>

              {/* 3. Soạn thảo (Editor & Ruler) */}
              <section className={`settings-group-card ${openGroups.editor ? "open" : ""}`}>
                <button
                  type="button"
                  className="settings-group-header"
                  onClick={() => toggleGroup("editor")}
                >
                  {openGroups.editor ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <Code2 size={13} className="settings-group-icon" />
                  <span className="settings-group-title">Soạn thảo (Editor & Ruler)</span>
                  <span className="settings-group-summary">
                    Tab {settings.tabSize}
                    {settings.wordWrap ? " • Wrap" : ""}
                    {settings.rulerEnabled ? ` • Ruler ${settings.rulerColumn}` : ""}
                  </span>
                </button>
                {openGroups.editor && (
                  <div className="settings-group-body">
                    <div className="settings-row">
                      <div className="settings-info">
                        <div className="settings-label">Kích thước Tab (Spaces)</div>
                        <div className="settings-desc">Số khoảng trắng cho mỗi mức thụt lề</div>
                      </div>
                      <div className="settings-segmented">
                        <button
                          type="button"
                          className={settings.tabSize === 2 ? "active" : ""}
                          onClick={() => patch("tabSize", 2)}
                        >
                          2 spaces
                        </button>
                        <button
                          type="button"
                          className={settings.tabSize === 4 ? "active" : ""}
                          onClick={() => patch("tabSize", 4)}
                        >
                          4 spaces
                        </button>
                      </div>
                    </div>

                    <label className="settings-row clickable">
                      <div className="settings-info">
                        <div className="settings-label">Tự xuống dòng (Word Wrap)</div>
                        <div className="settings-desc">Tự ngắt dòng dài cho vừa khung editor</div>
                      </div>
                      <input
                        type="checkbox"
                        checked={settings.wordWrap}
                        onChange={(e) => patch("wordWrap", e.target.checked)}
                        className="settings-toggle"
                      />
                    </label>

                    <label className="settings-row clickable">
                      <div className="settings-info">
                        <div className="settings-label">Đường kẻ giới hạn cột (Editor Ruler)</div>
                        <div className="settings-desc">
                          <code>ruler_enabled</code> — hiển thị đường kẻ dọc đánh dấu độ dài dòng trong editor
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={settings.rulerEnabled}
                        onChange={(e) => patch("rulerEnabled", e.target.checked)}
                        className="settings-toggle"
                      />
                    </label>

                    <div className={`settings-row ${!settings.rulerEnabled ? "disabled-row" : ""}`}>
                      <div className="settings-info">
                        <div className="settings-label">Vị trí cột Ruler ({settings.rulerColumn} ký tự)</div>
                        <div className="settings-desc">
                          <code>ruler_column</code> — chọn nhanh 80 / 100 / 120 hoặc nhập số cột (40–200)
                        </div>
                      </div>
                      <div className="settings-ruler-controls">
                        <div className="settings-segmented">
                          {[80, 100, 120].map((col) => (
                            <button
                              key={col}
                              type="button"
                              disabled={!settings.rulerEnabled}
                              className={settings.rulerColumn === col ? "active" : ""}
                              onClick={() => patch("rulerColumn", col)}
                            >
                              {col}
                            </button>
                          ))}
                        </div>
                        <input
                          type="number"
                          min={40}
                          max={200}
                          step={1}
                          disabled={!settings.rulerEnabled}
                          className="settings-number-input"
                          value={rulerColDraft}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setRulerColDraft(raw);
                            const val = Number(raw);
                            if (raw.trim() !== "" && Number.isFinite(val) && val >= 40 && val <= 200) {
                              patch("rulerColumn", Math.round(val));
                            }
                          }}
                          onBlur={() => {
                            const val = Number(rulerColDraft);
                            const next =
                              rulerColDraft.trim() !== "" && Number.isFinite(val)
                                ? Math.max(40, Math.min(200, Math.round(val)))
                                : settings.rulerColumn;
                            setRulerColDraft(String(next));
                            if (next !== settings.rulerColumn) {
                              patch("rulerColumn", next);
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              (e.currentTarget as HTMLInputElement).blur();
                            }
                          }}
                        />
                      </div>
                    </div>

                    <label className="settings-row clickable">
                      <div className="settings-info">
                        <div className="settings-label">Tiên đoán từ / Gợi ý code (Autocomplete)</div>
                        <div className="settings-desc">
                          <code>auto_complete</code> — bật/tắt popup gợi ý code khi gõ hoặc bấm Ctrl+Space
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={settings.autoComplete}
                        onChange={(e) => patch("autoComplete", e.target.checked)}
                        className="settings-toggle"
                      />
                    </label>

                    <label className="settings-row clickable">
                      <div className="settings-info">
                        <div className="settings-label">Tự bật gợi ý ngay khi đang gõ</div>
                        <div className="settings-desc">
                          <code>auto_complete_on_typing</code> — tắt nếu chỉ muốn gợi ý khi bấm Ctrl+Space
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={settings.autoCompleteOnTyping}
                        disabled={!settings.autoComplete}
                        onChange={(e) => patch("autoCompleteOnTyping", e.target.checked)}
                        className="settings-toggle"
                      />
                    </label>
                  </div>
                )}
              </section>

              {/* 4. Lưu & File */}
              <section className={`settings-group-card ${openGroups.files ? "open" : ""}`}>
                <button
                  type="button"
                  className="settings-group-header"
                  onClick={() => toggleGroup("files")}
                >
                  {openGroups.files ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <FileText size={13} className="settings-group-icon" />
                  <span className="settings-group-title">File & Tự động lưu</span>
                  <span className="settings-group-summary">
                    {settings.autoSaveOnBlur ? "Auto-save" : "Thủ công"}
                    {settings.ensureNewlineAtEofOnSave ? " • EOF LF" : ""}
                    {settings.trimTrailingWhitespaceOnSave ? " • Trim" : ""}
                  </span>
                </button>
                {openGroups.files && (
                  <div className="settings-group-body">
                    <label className="settings-row clickable">
                      <div className="settings-info">
                        <div className="settings-label">Tự động lưu khi chuyển tab / rời editor</div>
                        <div className="settings-desc">
                          Tự lưu file chưa lưu để Agent luôn đọc đúng bản mới nhất
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={settings.autoSaveOnBlur}
                        onChange={(e) => patch("autoSaveOnBlur", e.target.checked)}
                        className="settings-toggle"
                      />
                    </label>

                    <label className="settings-row clickable">
                      <div className="settings-info">
                        <div className="settings-label">Tự thêm dòng trống cuối file khi lưu</div>
                        <div className="settings-desc">
                          <code>ensure_newline_at_eof_on_save</code> — luôn đảm bảo 1 dòng trống (LF) ở cuối file
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={settings.ensureNewlineAtEofOnSave}
                        onChange={(e) => patch("ensureNewlineAtEofOnSave", e.target.checked)}
                        className="settings-toggle"
                      />
                    </label>

                    <label className="settings-row clickable">
                      <div className="settings-info">
                        <div className="settings-label">Xoá khoảng trắng thừa cuối dòng khi lưu</div>
                        <div className="settings-desc">
                          <code>trim_trailing_whitespace_on_save</code> — loại bỏ space/tab thừa ở cuối mỗi dòng
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={settings.trimTrailingWhitespaceOnSave}
                        onChange={(e) => patch("trimTrailingWhitespaceOnSave", e.target.checked)}
                        className="settings-toggle"
                      />
                    </label>

                    {settingsFilePath && onOpenFile && (
                      <div className="settings-row">
                        <div className="settings-info">
                          <div className="settings-label">File cấu hình JSON</div>
                          <div className="settings-desc">
                            <code>{settingsFilePath}</code> — chỉnh trực tiếp & lưu để áp dụng ngay
                          </div>
                        </div>
                        <button
                          type="button"
                          className="mcp-btn secondary"
                          onClick={() => onOpenFile(settingsFilePath)}
                        >
                          <Edit3 size={12} />
                          <span>Mở settings.json</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </section>

              {/* 5. Agent AI */}
              <section className={`settings-group-card ${openGroups.agent ? "open" : ""}`}>
                <button
                  type="button"
                  className="settings-group-header"
                  onClick={() => toggleGroup("agent")}
                >
                  {openGroups.agent ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <Sparkles size={13} className="settings-group-icon" />
                  <span className="settings-group-title">Agent AI</span>
                  <span className="settings-group-summary">
                    {settings.autoApproveAgent ? "Auto-Approve" : "Hỏi xác nhận"}
                  </span>
                </button>
                {openGroups.agent && (
                  <div className="settings-group-body">
                    <label className="settings-row clickable">
                      <div className="settings-info">
                        <div className="settings-label">Tự động duyệt quyền Agent (Auto-Approve)</div>
                        <div className="settings-desc">
                          Cho phép Agent tự chạy lệnh & sửa file không cần hỏi từng bước
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={settings.autoApproveAgent}
                        onChange={(e) => patch("autoApproveAgent", e.target.checked)}
                        className="settings-toggle"
                      />
                    </label>
                  </div>
                )}
              </section>
            </div>
          )}

          {activeTab === "packages" && (
            <div className="mcp-tab-content">
              <div className="pkg-toolbar">
                <div className="pkg-toolbar-path" title={packagesBundle?.packagesDir || "~/.matchbox-ide/packages"}>
                  <FolderOpen size={13} />
                  <code>{packagesBundle?.packagesDir || "~/.matchbox-ide/packages"}</code>
                </div>
                <div className="pkg-toolbar-actions">
                  <button
                    type="button"
                    className="mcp-btn secondary"
                    onClick={() => void handleOpenPackagesDir()}
                    title="Mở thư mục Packages trong Finder / Explorer"
                  >
                    <FolderOpen size={12} />
                    <span>Mở thư mục</span>
                  </button>
                  <button
                    type="button"
                    className="mcp-btn secondary"
                    disabled={pkgBusy}
                    onClick={async () => {
                      setPkgBusy(true);
                      await onReloadPackages?.();
                      setPkgBusy(false);
                      setPkgMsg("Đã quét lại Packages!");
                    }}
                    title="Quét lại thư mục Packages"
                  >
                    <RefreshCw size={12} className={pkgBusy ? "spin" : ""} />
                    <span>Tải lại</span>
                  </button>
                </div>
              </div>

              <div className="settings-desc" style={{ marginBottom: 8 }}>
                Phong cách Sublime Packages: chỉ cần thả hoặc bảo Agent tạo file vào{" "}
                <code>themes/</code>, <code>icons/</code>, <code>mcp/</code>, <code>plugins/</code> hoặc{" "}
                <code>user.css</code> (lưu file là áp dụng ngay, không cần build lại app).
              </div>

              {pkgError && <div className="mcp-alert error">{pkgError}</div>}
              {pkgMsg && <div className="mcp-alert success">{pkgMsg}</div>}

              <section className="settings-section">
                <div className="pkg-section-head">
                  <div className="settings-section-title" style={{ marginBottom: 0 }}>
                    Color Themes ({allThemes.length})
                  </div>
                  <div className="pkg-toolbar-actions">
                    <button
                      type="button"
                      className="mcp-btn secondary"
                      disabled={pkgBusy}
                      onClick={() => void handleCreateSampleTheme()}
                    >
                      <Sparkles size={12} />
                      <span>Tạo Theme mẫu</span>
                    </button>
                    <button
                      type="button"
                      className="mcp-btn primary"
                      disabled={pkgBusy}
                      onClick={() => void handleImportTheme()}
                    >
                      <Upload size={12} />
                      <span>Import Theme (.json / .sublime-color-scheme)</span>
                    </button>
                  </div>
                </div>

                <div className="mcp-server-list">
                  {allThemes.map((t) => {
                    const isActive = settings.themeName === t.id;
                    return (
                      <div key={t.id} className={`mcp-server-card ${isActive ? "pkg-active-card" : ""}`}>
                        <div className="mcp-server-head">
                          <div className="mcp-server-title-row">
                            <span className="theme-swatches" aria-hidden="true">
                              {t.swatches.map((hex, i) => (
                                <span
                                  key={i}
                                  className="theme-swatch-dot"
                                  style={{ backgroundColor: hex }}
                                />
                              ))}
                            </span>
                            <span className="mcp-server-id">{t.label}</span>
                            <span className="mcp-transport-pill">
                              {t.custom ? "Package" : "Built-in"}
                            </span>
                          </div>
                          <div className="pkg-toolbar-actions">
                            {t.custom && t.path && (
                              <button
                                type="button"
                                className="mcp-btn secondary"
                                onClick={() => onOpenFile?.(t.path!)}
                                title="Mở file JSON để chỉnh màu trực tiếp"
                              >
                                <Edit3 size={11} />
                                <span>Sửa</span>
                              </button>
                            )}
                            {t.custom && (
                              <button
                                type="button"
                                className="mcp-btn danger"
                                onClick={() => void handleDeletePackage("theme", t.id, t.fileName)}
                                title="Xóa theme này"
                              >
                                <Trash2 size={11} />
                              </button>
                            )}
                            <button
                              type="button"
                              className={`mcp-btn ${isActive ? "secondary" : "primary"}`}
                              disabled={isActive}
                              onClick={() => patch("themeName", t.id)}
                            >
                              {isActive ? (
                                <>
                                  <Check size={11} />
                                  <span>Đang dùng</span>
                                </>
                              ) : (
                                <span>Áp dụng</span>
                              )}
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              <section className="settings-section">
                <div className="pkg-section-head">
                  <div className="settings-section-title" style={{ marginBottom: 0 }}>
                    File & Folder Icon Packs ({allIconPacks.length})
                  </div>
                  <div className="pkg-toolbar-actions">
                    <button
                      type="button"
                      className="mcp-btn secondary"
                      disabled={pkgBusy}
                      onClick={() => void handleCreateSampleIconPack()}
                    >
                      <Sparkles size={12} />
                      <span>Tạo Icon Pack mẫu</span>
                    </button>
                    <button
                      type="button"
                      className="mcp-btn primary"
                      disabled={pkgBusy}
                      onClick={() => void handleImportIconPack()}
                    >
                      <Upload size={12} />
                      <span>Import Icon Pack (.json)</span>
                    </button>
                  </div>
                </div>

                <div className="mcp-server-list">
                  {allIconPacks.map((pack) => {
                    const isActive = (settings.iconPackId || DEFAULT_ICON_PACK_ID) === pack.id;
                    return (
                      <div key={pack.id} className={`mcp-server-card ${isActive ? "pkg-active-card" : ""}`}>
                        <div className="mcp-server-head">
                          <div className="mcp-server-title-row">
                            <span className="mcp-server-id">{pack.name}</span>
                            <span className="mcp-transport-pill">
                              {pack.builtin ? "Built-in" : "Package"}
                            </span>
                          </div>
                          <div className="pkg-toolbar-actions">
                            {!pack.builtin && pack.path && (
                              <button
                                type="button"
                                className="mcp-btn secondary"
                                onClick={() => onOpenFile?.(pack.path!)}
                                title="Mở file JSON để chỉnh icon trực tiếp"
                              >
                                <Edit3 size={11} />
                                <span>Sửa</span>
                              </button>
                            )}
                            {!pack.builtin && (
                              <button
                                type="button"
                                className="mcp-btn danger"
                                onClick={() =>
                                  void handleDeletePackage("icon_pack", pack.id, pack.fileName)
                                }
                                title="Xóa icon pack này"
                              >
                                <Trash2 size={11} />
                              </button>
                            )}
                            <button
                              type="button"
                              className={`mcp-btn ${isActive ? "secondary" : "primary"}`}
                              disabled={isActive}
                              onClick={() => patch("iconPackId", pack.id)}
                            >
                              {isActive ? (
                                <>
                                  <Check size={11} />
                                  <span>Đang dùng</span>
                                </>
                              ) : (
                                <span>Áp dụng</span>
                              )}
                            </button>
                          </div>
                        </div>
                        <div className="settings-desc">{pack.description}</div>
                      </div>
                    );
                  })}
                </div>
              </section>

              <section className="settings-section">
                <div className="pkg-section-head">
                  <div className="settings-section-title" style={{ marginBottom: 0 }}>
                    Custom LSP Servers ({packagesBundle?.lspConfigs?.length ?? 0})
                  </div>
                  <div className="pkg-toolbar-actions">
                    <button
                      type="button"
                      className="mcp-btn secondary"
                      disabled={pkgBusy}
                      onClick={() => void handleCreateSampleLsp()}
                    >
                      <Sparkles size={12} />
                      <span>Tạo mẫu typos-lsp</span>
                    </button>
                    <button
                      type="button"
                      className="mcp-btn primary"
                      disabled={pkgBusy}
                      onClick={() => void handleImportLsp()}
                    >
                      <Upload size={12} />
                      <span>Import LSP (.json)</span>
                    </button>
                  </div>
                </div>
                <div className="settings-desc" style={{ marginBottom: 8 }}>
                  Thả file JSON vào <code>packages/lsp/*.json</code> (hoặc <code>.matchbox/lsp/</code> theo project)
                  để chạy song song nhiều LSP trên cùng 1 file — vd <code>typos-lsp</code> (check chính tả),{" "}
                  <code>cspell-lsp</code>, <code>pyright</code>, <code>rust-analyzer</code>, <code>gopls</code>.
                </div>

                {!packagesBundle?.lspConfigs?.length ? (
                  <div className="mcp-empty">
                    Chưa có custom LSP nào. Bấm <strong>Tạo mẫu typos-lsp</strong> để bật check chính tả qua JSON.
                  </div>
                ) : (
                  <div className="mcp-server-list">
                    {packagesBundle.lspConfigs.map((cfg) => {
                      let displayName = cfg.fileName;
                      let cmdSummary = "";
                      let extSummary = "";
                      let enabled = true;
                      try {
                        const parsed = JSON.parse(cfg.rawJson) as unknown;
                        const entries: Array<{ id?: string; obj: Record<string, unknown> }> = [];
                        if (Array.isArray(parsed)) {
                          for (const item of parsed) {
                            if (item && typeof item === "object" && !Array.isArray(item)) {
                              entries.push({ obj: item as Record<string, unknown> });
                            }
                          }
                        } else if (parsed && typeof parsed === "object") {
                          const root = parsed as Record<string, unknown>;
                          const mapContainer = (root.lspServers || root.servers) as
                            | Record<string, unknown>
                            | undefined;
                          if (
                            mapContainer &&
                            typeof mapContainer === "object" &&
                            !Array.isArray(mapContainer)
                          ) {
                            for (const [k, v] of Object.entries(mapContainer)) {
                              if (v && typeof v === "object" && !Array.isArray(v)) {
                                entries.push({ id: k, obj: v as Record<string, unknown> });
                              }
                            }
                          } else {
                            entries.push({ obj: root });
                          }
                        }
                        if (entries.length === 1) {
                          const { id: entryId, obj } = entries[0];
                          if (typeof obj.name === "string" && obj.name.trim()) {
                            displayName = obj.name.trim();
                          } else if (entryId) {
                            displayName = entryId;
                          }
                          if (typeof obj.command === "string") {
                            const args = Array.isArray(obj.args)
                              ? obj.args.filter((x): x is string => typeof x === "string")
                              : [];
                            cmdSummary = `${obj.command} ${args.join(" ")}`.trim();
                          }
                          if (Array.isArray(obj.extensions)) {
                            extSummary = obj.extensions.join(", ");
                          }
                          if (obj.enabled === false) {
                            enabled = false;
                          }
                        } else if (entries.length > 1) {
                          displayName = `${cfg.fileName} (${entries.length} servers)`;
                          const names = entries.map((e) => {
                            if (typeof e.obj.name === "string" && e.obj.name.trim()) {
                              return e.obj.name.trim();
                            }
                            if (typeof e.obj.id === "string" && e.obj.id.trim()) {
                              return e.obj.id.trim();
                            }
                            if (e.id) return e.id;
                            return typeof e.obj.command === "string" ? e.obj.command : "server";
                          });
                          cmdSummary = names.join(" · ");
                          enabled = entries.some((e) => e.obj.enabled !== false);
                        }
                      } catch {
                        // ignore parse preview error
                      }
                      return (
                        <div
                          key={cfg.fileName}
                          className={`mcp-server-card ${enabled ? "" : "disabled"}`}
                        >
                          <div className="mcp-server-head">
                            <div className="mcp-server-title-row">
                              <span className="mcp-server-id">{displayName}</span>
                              <span className="mcp-transport-pill">
                                {enabled ? "LSP JSON" : "Tắt"}
                              </span>
                            </div>
                            <div className="pkg-toolbar-actions">
                              <button
                                type="button"
                                className="mcp-btn secondary"
                                onClick={() => onOpenFile?.(cfg.path)}
                                title="Mở file JSON để chỉnh sửa"
                              >
                                <Edit3 size={11} />
                                <span>Sửa</span>
                              </button>
                              <button
                                type="button"
                                className="mcp-btn danger"
                                onClick={() =>
                                  void handleDeletePackage("lsp", cfg.id, cfg.fileName)
                                }
                                title="Xóa cấu hình LSP này"
                              >
                                <Trash2 size={11} />
                              </button>
                            </div>
                          </div>
                          {(cmdSummary || extSummary) && (
                            <div className="mcp-server-cmd" title={cfg.path}>
                              {cmdSummary || cfg.fileName}
                              {extSummary ? `  ·  ${extSummary}` : ""}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          )}

          {activeTab === "mcp" && (
            <div className="mcp-tab-content">
              <div className="mcp-intro-box">
                <div>
                  <div className="mcp-intro-title">Đồng bộ MCP 1 chỗ cho cả 3 Agent</div>
                  <div className="mcp-intro-desc">
                    Tự động đồng bộ sang <code>~/.gemini/config/mcp_config.json</code> (Antigravity),{" "}
                    <code>~/.claude.json</code> (Claude) và <code>~/.codex/config.toml</code> (Codex).
                  </div>
                </div>
                <div className="mcp-intro-actions">
                  <button
                    type="button"
                    className="mcp-btn secondary"
                    onClick={() => void loadMcp()}
                    disabled={mcpLoading}
                    title="Tải lại từ máy"
                  >
                    <RefreshCw size={12} className={mcpLoading ? "spin" : ""} />
                    <span>Tải lại</span>
                  </button>
                  <button
                    type="button"
                    className="mcp-btn primary"
                    onClick={() => {
                      setDraft(createBlankDraft());
                      setRevealedSecrets({});
                    }}
                  >
                    <Plus size={13} />
                    <span>Thêm MCP</span>
                  </button>
                </div>
              </div>

              <section className="settings-section">
                <div className="settings-section-title">Mẫu kết nối nhanh (1 click)</div>
                <div className="mcp-presets-grid">
                  {MCP_PRESETS.map((preset) => {
                    const installed = mcpServers.some((s) => s.id === preset.server.id);
                    return (
                      <button
                        key={preset.key}
                        type="button"
                        className={`mcp-preset-card ${installed ? "installed" : ""}`}
                        onClick={() => handleOpenPreset(preset)}
                        title={preset.description}
                      >
                        <div className="mcp-preset-top">
                          <span className="mcp-preset-name">{preset.label}</span>
                          <span className="mcp-preset-badge">
                            {installed ? (
                              <>
                                <Check size={10} /> Đã có
                              </>
                            ) : (
                              preset.badge
                            )}
                          </span>
                        </div>
                        <div className="mcp-preset-desc">{preset.description}</div>
                      </button>
                    );
                  })}
                </div>
              </section>

              {mcpError && <div className="mcp-alert error">{mcpError}</div>}
              {mcpBanner && <div className="mcp-alert success">{mcpBanner}</div>}

              {draft && (
                <div className="mcp-editor-card">
                  <div className="mcp-editor-header">
                    <span>
                      {draft.originalId ? `Chỉnh sửa MCP: ${draft.originalId}` : "Cấu hình MCP Server mới"}
                    </span>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => setDraft(null)}
                      title="Đóng form"
                    >
                      <X size={13} />
                    </button>
                  </div>

                  <div className="mcp-form-grid">
                    <label className="mcp-field">
                      <span>Tên định danh (ID)</span>
                      <input
                        type="text"
                        value={draft.id}
                        onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                        placeholder="vd: backlog, gitlab, context7"
                      />
                    </label>
                    <label className="mcp-field">
                      <span>Giao thức (Transport)</span>
                      <div className="settings-segmented">
                        <button
                          type="button"
                          className={draft.transport === "stdio" ? "active" : ""}
                          onClick={() => setDraft({ ...draft, transport: "stdio" })}
                        >
                          Stdio (Local/npx)
                        </button>
                        <button
                          type="button"
                          className={draft.transport === "http" ? "active" : ""}
                          onClick={() => setDraft({ ...draft, transport: "http" })}
                        >
                          Streamable HTTP
                        </button>
                      </div>
                    </label>
                  </div>

                  {draft.transport === "stdio" ? (
                    <>
                      <div className="mcp-form-grid">
                        <label className="mcp-field">
                          <span>Command</span>
                          <input
                            type="text"
                            value={draft.command}
                            onChange={(e) => setDraft({ ...draft, command: e.target.value })}
                            placeholder="npx / uvx / node"
                          />
                        </label>
                        <label className="mcp-field">
                          <span>Arguments</span>
                          <input
                            type="text"
                            value={draft.argsText}
                            onChange={(e) => setDraft({ ...draft, argsText: e.target.value })}
                            placeholder="-y backlog-mcp-server"
                          />
                        </label>
                      </div>

                      <div className="mcp-kv-section">
                        <div className="mcp-kv-header">
                          <span>Biến môi trường (ENV — Domain, Token, API Key)</span>
                          <button
                            type="button"
                            className="mcp-link-btn"
                            onClick={() =>
                              setDraft({
                                ...draft,
                                envPairs: [
                                  ...draft.envPairs,
                                  { id: createKvPairId(), key: "", value: "" },
                                ],
                              })
                            }
                          >
                            <Plus size={11} /> Thêm biến
                          </button>
                        </div>
                        {draft.envPairs.map((pair, idx) => {
                          const secret = isSecretKey(pair.key);
                          const revealKey = pair.id;
                          const revealed = !!revealedSecrets[revealKey];
                          const hint = draft.envHints?.[pair.key];
                          return (
                            <div key={pair.id} className="mcp-kv-row-wrap">
                              <div className="mcp-kv-row">
                                <input
                                  type="text"
                                  value={pair.key}
                                  placeholder="KEY (vd: BACKLOG_API_KEY)"
                                  onChange={(e) => {
                                    const next = [...draft.envPairs];
                                    next[idx] = { ...next[idx], key: e.target.value };
                                    setDraft({ ...draft, envPairs: next });
                                  }}
                                />
                                <div className="mcp-secret-input">
                                  <input
                                    type={secret && !revealed ? "password" : "text"}
                                    value={pair.value}
                                    placeholder={hint || "Giá trị..."}
                                    onChange={(e) => {
                                      const next = [...draft.envPairs];
                                      next[idx] = { ...next[idx], value: e.target.value };
                                      setDraft({ ...draft, envPairs: next });
                                    }}
                                  />
                                  {secret && (
                                    <button
                                      type="button"
                                      className="icon-btn"
                                      onClick={() =>
                                        setRevealedSecrets((prev) => ({
                                          ...prev,
                                          [revealKey]: !prev[revealKey],
                                        }))
                                      }
                                      title={revealed ? "Ẩn" : "Hiện"}
                                    >
                                      {revealed ? <EyeOff size={12} /> : <Eye size={12} />}
                                    </button>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  className="icon-btn"
                                  onClick={() => {
                                    setDraft({
                                      ...draft,
                                      envPairs: draft.envPairs.filter((p) => p.id !== pair.id),
                                    });
                                    setRevealedSecrets((prev) => {
                                      if (!(pair.id in prev)) return prev;
                                      const next = { ...prev };
                                      delete next[pair.id];
                                      return next;
                                    });
                                  }}
                                  title="Xóa"
                                >
                                  <Trash2 size={12} />
                                </button>
                              </div>
                              {hint && <div className="mcp-kv-hint">{hint}</div>}
                            </div>
                          );
                        })}
                      </div>
                    </>
                  ) : (
                    <>
                      <label className="mcp-field">
                        <span>Server URL</span>
                        <input
                          type="text"
                          value={draft.url}
                          onChange={(e) => setDraft({ ...draft, url: e.target.value })}
                          placeholder="https://mcp.example.com/mcp"
                        />
                      </label>
                      <div className="mcp-kv-section">
                        <div className="mcp-kv-header">
                          <span>HTTP Headers (tùy chọn)</span>
                          <button
                            type="button"
                            className="mcp-link-btn"
                            onClick={() =>
                              setDraft({
                                ...draft,
                                headerPairs: [
                                  ...draft.headerPairs,
                                  { id: createKvPairId(), key: "", value: "" },
                                ],
                              })
                            }
                          >
                            <Plus size={11} /> Thêm header
                          </button>
                        </div>
                        {draft.headerPairs.map((pair, idx) => (
                          <div key={pair.id} className="mcp-kv-row">
                            <input
                              type="text"
                              value={pair.key}
                              placeholder="Authorization"
                              onChange={(e) => {
                                const next = [...draft.headerPairs];
                                next[idx] = { ...next[idx], key: e.target.value };
                                setDraft({ ...draft, headerPairs: next });
                              }}
                            />
                            <input
                              type={isSecretKey(pair.key) ? "password" : "text"}
                              value={pair.value}
                              placeholder="Bearer ..."
                              onChange={(e) => {
                                const next = [...draft.headerPairs];
                                next[idx] = { ...next[idx], value: e.target.value };
                                setDraft({ ...draft, headerPairs: next });
                              }}
                            />
                            <button
                              type="button"
                              className="icon-btn"
                              onClick={() =>
                                setDraft({
                                  ...draft,
                                  headerPairs: draft.headerPairs.filter((p) => p.id !== pair.id),
                                })
                              }
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        ))}
                      </div>
                    </>
                  )}

                  <div className="mcp-targets-edit">
                    <span>Đồng bộ tới Agent:</span>
                    {(["antigravity", "claude", "codex"] as const).map((t) => (
                      <label key={t} className="mcp-target-check">
                        <input
                          type="checkbox"
                          checked={draft.targets[t]}
                          onChange={(e) =>
                            setDraft({
                              ...draft,
                              targets: { ...draft.targets, [t]: e.target.checked },
                            })
                          }
                        />
                        <span>
                          {t === "antigravity" ? "Antigravity" : t === "claude" ? "Claude" : "Codex"}
                        </span>
                      </label>
                    ))}
                  </div>

                  <div className="mcp-editor-actions">
                    <button
                      type="button"
                      className="mcp-btn secondary"
                      onClick={() => setDraft(null)}
                    >
                      Hủy
                    </button>
                    <button
                      type="button"
                      className="mcp-btn primary"
                      onClick={() => void handleSaveDraft()}
                      disabled={mcpSaving}
                    >
                      <Save size={12} />
                      <span>{mcpSaving ? "Đang đồng bộ..." : "Lưu & Đồng bộ"}</span>
                    </button>
                  </div>
                </div>
              )}

              <section className="settings-section">
                <div className="settings-section-title">
                  Danh sách MCP đã cấu hình ({mcpServers.length})
                </div>

                {mcpLoading ? (
                  <div className="mcp-empty">Đang đọc cấu hình MCP trên máy...</div>
                ) : mcpServers.length === 0 ? (
                  <div className="mcp-empty">
                    Chưa có MCP server nào. Chọn nhanh <strong>Backlog</strong>,{" "}
                    <strong>GitLab</strong> ở trên hoặc bấm <strong>Thêm MCP</strong>.
                  </div>
                ) : (
                  <div className="mcp-server-list">
                    {mcpServers.map((s) => {
                      const summary =
                        s.transport === "http"
                          ? s.url || ""
                          : `${s.command || ""} ${(s.args || []).join(" ")}`.trim();
                      const envKeys = Object.keys(s.env || {});
                      const missingEnv = envKeys.filter((k) => !(s.env[k] || "").trim());
                      return (
                        <div key={s.id} className={`mcp-server-card ${s.enabled ? "" : "disabled"}`}>
                          <div className="mcp-server-head">
                            <label className="mcp-server-title-row">
                              <input
                                type="checkbox"
                                checked={s.enabled}
                                onChange={() => handleToggleServer(s.id)}
                                className="settings-toggle"
                                disabled={mcpSaving}
                              />
                              <span className="mcp-server-id">{s.id}</span>
                              <span className="mcp-transport-pill">
                                {s.transport === "http" ? "HTTP" : "STDIO"}
                              </span>
                              {missingEnv.length > 0 && (
                                <span
                                  className="mcp-warn-pill"
                                  title={`Chưa điền: ${missingEnv.join(", ")}`}
                                >
                                  Thiếu {missingEnv[0]}
                                </span>
                              )}
                            </label>
                            <div className="mcp-server-actions">
                              <button
                                type="button"
                                className="icon-btn"
                                onClick={() => {
                                  const preset = MCP_PRESETS.find((p) => p.server.id === s.id);
                                  setDraft(draftFromServer(s, s.id, preset?.envHints));
                                  setRevealedSecrets({});
                                }}
                                title="Chỉnh sửa"
                              >
                                <Edit3 size={12} />
                              </button>
                              <button
                                type="button"
                                className="icon-btn"
                                onClick={() => handleDeleteServer(s.id)}
                                title="Xóa"
                                disabled={mcpSaving}
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>
                          </div>

                          <div className="mcp-server-cmd" title={summary}>
                            {summary}
                          </div>

                          <div className="mcp-server-foot">
                            <div className="mcp-target-pills">
                              {(["antigravity", "claude", "codex"] as const).map((t) => (
                                <button
                                  key={t}
                                  type="button"
                                  className={`mcp-target-pill ${s.targets[t] ? "active" : ""}`}
                                  onClick={() => handleToggleTarget(s.id, t)}
                                  disabled={mcpSaving}
                                  title={`Bật/tắt đồng bộ cho ${t}`}
                                >
                                  {t === "antigravity"
                                    ? "Antigravity"
                                    : t === "claude"
                                      ? "Claude"
                                      : "Codex"}
                                </button>
                              ))}
                            </div>
                            {envKeys.length > 0 && (
                              <div className="mcp-env-tags">
                                {envKeys.map((k) => (
                                  <span key={k} className="mcp-env-tag">
                                    {k}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          )}

          {activeTab === "plugins" && (
            <div className="mcp-tab-content">
              <form className="plugin-install-bar" onSubmit={(e) => void handleInstallPlugin(e)}>
                <input
                  type="text"
                  value={installInput}
                  onChange={(e) => setInstallInput(e.target.value)}
                  placeholder="Cài plugin qua agy: nhập tên, GitHub URL hoặc đường dẫn local..."
                  disabled={installingPlugin}
                />
                <button
                  type="submit"
                  className="mcp-btn primary"
                  disabled={installingPlugin || !installInput.trim()}
                >
                  <Download size={12} />
                  <span>{installingPlugin ? "Đang cài..." : "Cài Plugin"}</span>
                </button>
                <button
                  type="button"
                  className="mcp-btn secondary"
                  onClick={() => void loadPlugins()}
                  disabled={pluginsLoading}
                  title="Quét lại danh sách plugin"
                >
                  <RefreshCw size={12} className={pluginsLoading ? "spin" : ""} />
                </button>
              </form>

              {pluginsError && <div className="mcp-alert error">{pluginsError}</div>}
              {pluginStatusMsg && <div className="mcp-alert success">{pluginStatusMsg}</div>}

              <section className="settings-section">
                <div className="settings-section-title">
                  Plugins đã cài trên máy & Workspace ({plugins.length})
                </div>

                {pluginsLoading ? (
                  <div className="mcp-empty">Đang quét plugins...</div>
                ) : plugins.length === 0 ? (
                  <div className="mcp-empty">
                    Chưa tìm thấy plugin nào trong <code>~/.gemini/config/plugins</code> hoặc{" "}
                    <code>.agents/plugins</code>.
                  </div>
                ) : (
                  <div className="mcp-server-list">
                    {plugins.map((p) => (
                      <div
                        key={`${p.scope}-${p.id}`}
                        className={`mcp-server-card ${p.enabled ? "" : "disabled"}`}
                      >
                        <div className="mcp-server-head">
                          <label className="mcp-server-title-row">
                            <input
                              type="checkbox"
                              checked={p.enabled}
                              onChange={() => void handleTogglePlugin(p)}
                              className="settings-toggle"
                              disabled={!!togglingPluginIds[`${p.scope}-${p.id}`]}
                            />
                            <span className="mcp-server-id">{p.name}</span>
                            <span className="mcp-transport-pill">
                              {p.scope === "workspace"
                                ? "Workspace"
                                : p.scope === "packages"
                                  ? "Packages"
                                  : "Global"}
                            </span>
                          </label>
                          <div className="mcp-env-tags">
                            {p.hasMcp && <span className="mcp-cap-pill mcp">MCP</span>}
                            {p.skillsCount > 0 && (
                              <span className="mcp-cap-pill skill">
                                {p.skillsCount} skill{p.skillsCount > 1 ? "s" : ""}
                              </span>
                            )}
                            {p.hasHooks && <span className="mcp-cap-pill">Hooks</span>}
                            {p.hasRules && <span className="mcp-cap-pill">Rules</span>}
                          </div>
                        </div>
                        {p.description && <div className="settings-desc">{p.description}</div>}
                        <div className="mcp-server-cmd" title={p.path}>
                          {p.path}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}

          {activeTab === "setup" && (
            <SetupPanel
              embedded
              deps={setupDeps}
              loading={setupLoading}
              installing={setupInstalling}
              activeDepId={setupActiveDepId}
              logs={setupLogs}
              onRefresh={() => onSetupRefresh?.()}
              onInstallIds={(ids) => onSetupInstallIds?.(ids)}
            />
          )}

          {activeTab === "guide" && (
            <div className="settings-accordion-list">
              <div className="settings-groups-toolbar">
                <span className="settings-groups-hint">
                  Tổng hợp tính năng nổi bật — bấm tiêu đề cụm để mở rộng hoặc thu gọn
                </span>
                <button
                  type="button"
                  className="settings-groups-toggle-all"
                  onClick={toggleAllGuideGroups}
                >
                  {allGuideGroupsOpen ? "Thu gọn tất cả" : "Mở tất cả"}
                </button>
              </div>

              {FEATURE_GUIDE_GROUPS.map((group) => {
                const isOpen = openGuideGroups[group.id];
                return (
                  <section
                    key={group.id}
                    className={`settings-group-card ${isOpen ? "open" : ""}`}
                  >
                    <button
                      type="button"
                      className="settings-group-header"
                      onClick={() => toggleGuideGroup(group.id)}
                    >
                      {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      {renderGuideGroupIcon(group.id)}
                      <span className="settings-group-title">{group.title}</span>
                      <span className="settings-group-summary">{group.summary}</span>
                    </button>
                    {isOpen && (
                      <div className="settings-group-body">
                        <div className="guide-item-list">
                          {group.items.map((item) => (
                            <div key={item.title} className="guide-item">
                              <div className="guide-item-title">{item.title}</div>
                              <div className="guide-item-desc">{item.description}</div>
                              {item.tip && <div className="guide-item-tip">{item.tip}</div>}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
