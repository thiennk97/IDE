import { convertFileSrc, invoke } from "@tauri-apps/api/core";
export { convertFileSrc };
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { confirm as tauriConfirm, open, save } from "@tauri-apps/plugin-dialog";

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
}

export interface FileContent {
  path: string;
  content: string;
  mtime: number;
}

export interface ImageFileContent {
  path: string;
  mimeType: string;
  dataUrl: string;
  sizeBytes: number;
  mtime: number;
}

export type MediaFileKind = "pdf" | "video" | "audio" | "font" | "binary";

export interface FileMetaInfo {
  path: string;
  mimeType: string;
  kind: MediaFileKind;
  sizeBytes: number;
  mtime: number;
}

export interface BinaryFileContent {
  path: string;
  mimeType: string;
  dataBase64: string;
  sizeBytes: number;
  mtime: number;
}

export interface SearchResultLine {
  line: number;
  text: string;
  isMatch: boolean;
  ranges: [number, number][];
}

export interface SearchFileGroup {
  path: string;
  relPath: string;
  matchCount: number;
  lines: SearchResultLine[];
}

export interface SearchResponse {
  query: string;
  totalMatches: number;
  totalFiles: number;
  elapsedMs: number;
  truncated: boolean;
  cancelled: boolean;
  groups: SearchFileGroup[];
}

export interface SymbolDefinition {
  path: string;
  relPath: string;
  line: number;
  text: string;
}

export interface SearchOptions {
  root: string;
  query: string;
  caseSensitive?: boolean;
  useRegex?: boolean;
  wholeWord?: boolean;
  includeGlob?: string;
  contextLines?: number;
  maxMatches?: number;
}

export interface GitStatusSummary {
  branch: string;
  changedCount: number;
}

export interface GitChangedFile {
  path: string;
  absPath: string;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

export interface GitLineHunk {
  line: number;
  kind: "added" | "modified" | "deleted";
  hunkStart: number;
  hunkEnd: number;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  oldLines?: string[];
  newLines?: string[];
  baseHasTrailingNewline?: boolean;
}

export interface GitBlameInfo {
  hash: string;
  fullHash?: string;
  author: string;
  date: string;
  summary: string;
}

export interface GitCheckpoint {
  root: string;
  treeSha: string;
}

export interface GitCheckpointChange {
  root: string;
  relPath: string;
  absPath: string;
  status: "A" | "M" | "D" | string;
}

export interface GitRollbackResult {
  restoredCount: number;
  deletedCount: number;
  files: string[];
  absFiles: string[];
}

import {
  type LspContentChange,
  type LspRange,
  type LspRangePos,
} from "./lspSyncUtils";
export type { LspContentChange, LspRange, LspRangePos };

export interface LspStatus {
  language: string;
  serverName: string;
  running: boolean;
  syncKind?: number;
}

export interface LspLocation {
  path: string;
  line: number;
  col: number;
}

export interface LspCompletionItem {
  label: string;
  detail?: string;
  kind?: string;
  insertText?: string;
}

export interface LspDiagnostic {
  fromLine: number;
  fromCol: number;
  toLine: number;
  toCol: number;
  severity: "error" | "warning" | "info";
  message: string;
  source?: string;
}

export interface LspDiagnosticsPayload {
  serverKey?: string;
  path: string;
  diagnostics: LspDiagnostic[];
}

export interface CustomLspConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  extensions: string[];
  excludeExtensions: string[];
  filenames: string[];
  languageId?: string | null;
  initializationOptions?: unknown;
  settings?: unknown;
  enabled: boolean;
  sourcePath: string;
}

export interface AgentSkillInfo {
  id: string;
  name: string;
  description: string;
  scope: "workspace" | "packages" | "plugin" | "global";
  path: string;
  sourceLabel: string;
}

export interface QuotaBucket {
  id: string;
  name: string;
  window: string;
  remainingPercent?: number | null;
  resetTime?: string | null;
  description?: string | null;
}

export interface QuotaGroup {
  name: string;
  description: string;
  buckets: QuotaBucket[];
}

export interface AccountQuotaResponse {
  description: string;
  groups: QuotaGroup[];
}

export type AgentProvider = "antigravity" | "codex" | "claude";

export interface AcpModel {
  modelId: string;
  name: string;
}

export interface AcpSessionInfo {
  provider: AgentProvider;
  sessionId: string;
  models: AcpModel[];
  currentModelId: string;
  agentName: string;
  agentVersion: string;
  tierName: string;
  authenticated: boolean;
  accountEmail: string;
}

export interface AuthStatusInfo {
  provider: AgentProvider;
  authenticated: boolean;
  plan: string;
  email: string;
  detail: string;
}

export interface AcpSessionSummary {
  sessionId: string;
  cwd: string;
  title: string;
  updatedAt: string;
}

export interface AcpUpdatePayload {
  sessionId?: string;
  update?: {
    sessionUpdate?: string;
    content?: { type?: string; text?: string };
    toolCallId?: string;
    title?: string;
    status?: string;
    kind?: string;
    rawInput?: unknown;
    rawOutput?: unknown;
    used?: number;
    size?: number;
    entries?: Array<{ content?: string; status?: string; priority?: string }>;
    availableCommands?: Array<{ name: string; description?: string }>;
  };
}

export interface DepStatus {
  id: string;
  name: string;
  description: string;
  required: boolean;
  installed: boolean;
  resolvedPath?: string | null;
  canAutoInstall: boolean;
  installHint: string;
  error?: string | null;
}

export interface DepInstallLogPayload {
  id: string;
  line: string;
  stage: "start" | "log" | "done" | "error";
}

// Dependencies Auto-Setup
export const depsCheck = (workspaceDir?: string) =>
  invoke<DepStatus[]>("deps_check", { workspaceDir: workspaceDir || null });

export const depsInstall = (ids: string[], workspaceDir?: string) =>
  invoke<DepStatus[]>("deps_install", { ids, workspaceDir: workspaceDir || null });

export const onDepsInstallLog = (
  cb: (payload: DepInstallLogPayload) => void
): Promise<UnlistenFn> => listen<DepInstallLogPayload>("deps-install-log", (e) => cb(e.payload));

// Workspace & Files
export const defaultWorkspaceDir = () => invoke<string>("default_workspace_dir");

export interface InlineImageAttachment {
  mimeType: string;
  dataBase64: string;
}

export const pickWorkspaceFolder = async (defaultPath?: string): Promise<string | null> => {
  const selected = await open({
    directory: true,
    multiple: false,
    defaultPath,
    title: "Open Folder in MatchBoxIDE",
  });
  return typeof selected === "string" ? selected : null;
};

export const pickFilesToAttach = async (defaultPath?: string): Promise<string[]> => {
  const selected = await open({
    directory: false,
    multiple: true,
    defaultPath,
    title: "Attach files or documents to Antigravity",
  });
  if (Array.isArray(selected)) return selected;
  if (typeof selected === "string") return [selected];
  return [];
};

export const pickSaveFilePath = async (defaultPath?: string): Promise<string | null> => {
  const selected = await save({
    defaultPath,
    title: "Save File As",
  });
  return typeof selected === "string" ? selected : null;
};

export const listDir = (path: string) => invoke<FileEntry[]>("list_dir", { path });

export const listWorkspaceFiles = (root: string, maxFiles = 80000) =>
  invoke<string[]>("list_workspace_files", { root, maxFiles });

export interface QuickOpenStats {
  totalFiles: number;
  rootCount: number;
}

export interface QuickOpenMatchItem {
  absPath: string;
  relPath: string;
  projectName: string;
  base: string;
  dir: string;
  isOpen: boolean;
  recentRank: number;
  projectHits: number[];
  baseHits: number[];
  dirHits: number[];
}

export interface QuickOpenQueryResult {
  items: QuickOpenMatchItem[];
  totalIndexed: number;
  targetLine?: number | null;
  distinctProjects: number;
}

export const quickOpenSyncRoots = (roots: string[], maxFilesPerRoot = 80000) =>
  invoke<QuickOpenStats>("quick_open_sync_roots", { roots, maxFilesPerRoot });

export const quickOpenRescanRoots = (roots: string[], maxFilesPerRoot = 80000) =>
  invoke<QuickOpenStats>("quick_open_rescan_roots", { roots, maxFilesPerRoot });

export const quickOpenQuery = (opts: {
  query: string;
  scopeRoot?: string | null;
  openPaths?: string[];
  recentPaths?: string[];
  activePath?: string | null;
  limit?: number;
}) =>
  invoke<QuickOpenQueryResult>("quick_open_query", {
    query: opts.query,
    scopeRoot: opts.scopeRoot || null,
    openPaths: opts.openPaths && opts.openPaths.length > 0 ? opts.openPaths : null,
    recentPaths: opts.recentPaths && opts.recentPaths.length > 0 ? opts.recentPaths : null,
    activePath: opts.activePath || null,
    limit: opts.limit ?? 50,
  });

export interface WorkspaceFsChangedPayload {
  upsertFiles: string[];
  removedPaths: string[];
  rescanRoots: string[];
  contentPaths: string[];
  contentOverflow?: boolean;
  treeChanged: boolean;
  gitChanged: boolean;
}

export const watchWorkspaceDirs = (roots: string[]) =>
  invoke<number>("watch_workspace_dirs", { roots });

export const onWorkspaceFsChanged = (
  cb: (payload: WorkspaceFsChangedPayload) => void
): Promise<UnlistenFn> =>
  listen<WorkspaceFsChangedPayload>("workspace-fs-changed", (e) => cb(e.payload));

export const readFileText = (path: string) => invoke<FileContent>("read_file_text", { path });

export const readFileImage = (path: string) =>
  invoke<ImageFileContent>("read_file_image", { path });

export const getFileMeta = (path: string) =>
  invoke<FileMetaInfo>("get_file_meta", { path });

export const readFileBinaryBase64 = (path: string) =>
  invoke<BinaryFileContent>("read_file_binary_base64", { path });

export const openExternalUrl = (url: string) =>
  invoke<void>("open_external_url", { url });

export const openWithDefaultApp = (path: string) =>
  invoke<void>("open_with_default_app", { path });

export const writeFileText = (path: string, content: string) =>
  invoke<number>("write_file_text", { path, content });

export const getFileMtime = (path: string) => invoke<number>("get_file_mtime", { path });

export const createFile = (path: string) => invoke<void>("create_file", { path });

export interface CopyPathsResult {
  copied: string[];
  skipped: string[];
}

export const createDir = (path: string) => invoke<void>("create_dir", { path });

export const copyPathsToDir = (sourcePaths: string[], targetDir: string) =>
  invoke<CopyPathsResult>("copy_paths_to_dir", { sourcePaths, targetDir });

export const savePastedImage = (dataBase64: string, mimeType: string, name?: string) =>
  invoke<string>("save_pasted_image", {
    dataBase64,
    mimeType,
    name: name ?? null,
  });

export const renamePath = (oldPath: string, newPath: string) =>
  invoke<void>("rename_path", { oldPath, newPath });

export const deletePath = (path: string) => invoke<void>("delete_path", { path });

export async function confirmDialog(
  message: string,
  options?: {
    title?: string;
    kind?: "info" | "warning" | "error";
    okLabel?: string;
    cancelLabel?: string;
  }
): Promise<boolean> {
  try {
    return await tauriConfirm(message, {
      title: options?.title ?? "MatchBoxIDE",
      kind: options?.kind ?? "warning",
      okLabel: options?.okLabel,
      cancelLabel: options?.cancelLabel,
    });
  } catch {
    return false;
  }
}

export const revealInFinder = (path: string) => invoke<void>("reveal_in_finder", { path });

export const readClipboardText = async (): Promise<string> => {
  try {
    return await invoke<string>("read_clipboard_text");
  } catch {
    return await navigator.clipboard.readText();
  }
};

export const searchWorkspace = (opts: SearchOptions) =>
  invoke<SearchResponse>("search_workspace", {
    root: opts.root,
    query: opts.query,
    caseSensitive: opts.caseSensitive ?? false,
    useRegex: opts.useRegex ?? false,
    wholeWord: opts.wholeWord ?? false,
    includeGlob: opts.includeGlob || null,
    contextLines: opts.contextLines ?? 0,
    maxMatches: opts.maxMatches ?? 200,
  });

export const findSymbolDefinitions = (root: string, symbol: string) =>
  invoke<SymbolDefinition[]>("find_symbol_definitions", { root, symbol });

export const getGitStatus = (root: string) => invoke<GitStatusSummary>("get_git_status", { root });

// Git Operations
export const gitChangedFiles = (root: string) =>
  invoke<GitChangedFile[]>("git_changed_files", { root });

export const gitFileDiff = (root: string, relPath: string, staged: boolean) =>
  invoke<string>("git_file_diff", { root, relPath, staged });

export const gitStageFile = (root: string, relPath: string) =>
  invoke<void>("git_stage_file", { root, relPath });

export const gitUnstageFile = (root: string, relPath: string) =>
  invoke<void>("git_unstage_file", { root, relPath });

export const gitStageAll = (root: string) => invoke<void>("git_stage_all", { root });

export const gitDiscardFile = (root: string, relPath: string, untracked: boolean) =>
  invoke<void>("git_discard_file", { root, relPath, untracked });

export const gitCommit = (root: string, message: string) =>
  invoke<string>("git_commit", { root, message });

export const gitFileGutter = (root: string, absPath: string, liveContent?: string) =>
  invoke<GitLineHunk[]>("git_file_gutter", {
    root,
    absPath,
    liveContent: liveContent ?? null,
  });

export const gitLineBlame = (root: string, absPath: string, line: number) =>
  invoke<GitBlameInfo | null>("git_line_blame", { root, absPath, line });

export const gitShowCommitDiff = (root: string, commitHash: string, absPath?: string) =>
  invoke<string>("git_show_commit_diff", {
    root,
    commitHash,
    absPath: absPath ?? null,
  });

export const gitCreateCheckpoints = (roots: string[]) =>
  invoke<GitCheckpoint[]>("git_create_checkpoints", { roots });

export const gitCheckpointDiff = (checkpoints: GitCheckpoint[]) =>
  invoke<GitCheckpointChange[]>("git_checkpoint_diff", { checkpoints });

export const gitRestoreCheckpoints = (
  checkpoints: GitCheckpoint[],
  onlyAbsPaths?: string[]
) =>
  invoke<GitRollbackResult>("git_restore_checkpoints", {
    checkpoints,
    onlyAbsPaths: onlyAbsPaths && onlyAbsPaths.length > 0 ? onlyAbsPaths : null,
  });

// LSP Operations
export const lspListConfigs = (workspaceDir?: string) =>
  invoke<CustomLspConfig[]>("lsp_list_configs", { workspaceDir: workspaceDir || null });

export const lspStart = (workspaceDir: string, language: string) =>
  invoke<LspStatus>("lsp_start", { workspaceDir, language });

export const lspDidOpen = (
  language: string,
  path: string,
  languageId: string,
  text: string,
  version: number
) => invoke<void>("lsp_did_open", { language, path, languageId, text, version });

export const lspDidChange = (
  language: string,
  path: string,
  text: string | null,
  version: number,
  changes?: LspContentChange[] | null
) =>
  invoke<void>("lsp_did_change", {
    language,
    path,
    text: text ?? null,
    version,
    changes: changes && changes.length > 0 ? changes : null,
  });

export const lspDidSave = (language: string, path: string) =>
  invoke<void>("lsp_did_save", { language, path });

export const lspHover = (language: string, path: string, line: number, character: number) =>
  invoke<string | null>("lsp_hover", { language, path, line, character });

export const lspDefinition = (language: string, path: string, line: number, character: number) =>
  invoke<LspLocation[]>("lsp_definition", { language, path, line, character });

export const lspCompletion = (language: string, path: string, line: number, character: number) =>
  invoke<LspCompletionItem[]>("lsp_completion", { language, path, line, character });

export const lspStopAll = () => invoke<void>("lsp_stop_all");

export const onLspDiagnostics = (cb: (payload: LspDiagnosticsPayload) => void): Promise<UnlistenFn> =>
  listen<LspDiagnosticsPayload>("lsp-diagnostics", (e) => cb(e.payload));

// Agent ACP / Codex Operations
export const acpStart = (
  workspaceDir: string,
  autoApprove = true,
  provider: AgentProvider = "antigravity",
  forceRestart = false,
  preferredModelId?: string | null
) =>
  invoke<AcpSessionInfo>("acp_start", {
    workspaceDir,
    autoApprove,
    provider,
    forceRestart,
    preferredModelId: preferredModelId || null,
  });

/**
 * Allocates a new session on the `(provider, workspaceDir)` context, starting it on demand.
 * `provider` is required so the backend never resolves the global *active* provider (which any
 * in-flight acpStart may have changed). `reuseSessionId` is closed by the backend once the new
 * session exists, in whichever context owns it.
 */
export const acpNewSession = (
  workspaceDir: string,
  provider: AgentProvider,
  modelId?: string | null,
  reuseSessionId?: string | null,
  autoApprove = true
) =>
  invoke<AcpSessionInfo>("acp_new_session", {
    workspaceDir,
    modelId: modelId || null,
    reuseSessionId: reuseSessionId || null,
    provider,
    autoApprove,
  });

export const acpListSessions = (
  workspaceDir?: string,
  openProjects?: string[],
  includeAll?: boolean,
  provider?: AgentProvider | null
) =>
  invoke<AcpSessionSummary[]>("acp_list_sessions", {
    workspaceDir: workspaceDir || null,
    openProjects: openProjects && openProjects.length > 0 ? openProjects : null,
    includeAll: !!includeAll,
    provider: provider || null,
  });

export const acpLoadSession = (
  workspaceDir: string,
  sessionId: string,
  preferredModelId?: string | null,
  provider?: AgentProvider | null
) =>
  invoke<AcpSessionInfo>("acp_load_session", {
    workspaceDir,
    sessionId,
    preferredModelId: preferredModelId || null,
    provider: provider || null,
  });

export const acpPrompt = (
  prompt: string,
  attachedPaths?: string[],
  inlineImages?: InlineImageAttachment[],
  sessionId?: string,
  cwd?: string
) =>
  invoke<Record<string, unknown>>("acp_prompt", {
    sessionId: sessionId || null,
    prompt,
    attachedPaths: attachedPaths && attachedPaths.length > 0 ? attachedPaths : null,
    inlineImages: inlineImages && inlineImages.length > 0 ? inlineImages : null,
    cwd: cwd || null,
  });

export interface PermissionOption {
  optionId: string;
  label: string;
  kind: "allow_once" | "allow_session" | "deny" | string;
}

export interface PendingPermissionRequest {
  requestId: string;
  provider: string;
  sessionId: string;
  method: string;
  title: string;
  detail: string;
  rawInput?: unknown;
  options: PermissionOption[];
}

export const acpCancel = (sessionId?: string) =>
  invoke<void>("acp_cancel", { sessionId: sessionId || null });

export const acpRespondPermission = (
  requestId: string,
  decision: "allow_once" | "allow_session" | "deny" | "cancel",
  optionId?: string
) =>
  invoke<boolean>("acp_respond_permission", {
    requestId,
    decision,
    optionId: optionId || null,
  });

export const onAcpPermissionRequest = (
  cb: (payload: PendingPermissionRequest) => void
): Promise<UnlistenFn> =>
  listen<PendingPermissionRequest>("acp-permission-request", (e) => cb(e.payload));

export const acpSetModel = (modelId: string, sessionId?: string) =>
  invoke<void>("acp_set_model", { sessionId: sessionId || null, modelId });

export const acpCloseSession = (sessionId: string) =>
  invoke<void>("acp_close_session", { sessionId });

export const acpStop = () => invoke<void>("acp_stop");

export const acpLogout = (provider?: AgentProvider) =>
  invoke<void>("acp_logout", { provider: provider || null });

export const acpLogin = (
  noBrowser = false,
  provider?: AgentProvider,
  codexMode?: "chatgpt" | "device" | "apiKey" | "claude" | "console",
  apiKey?: string
) =>
  invoke<string>("acp_login", {
    noBrowser,
    provider: provider || null,
    codexMode: codexMode || null,
    apiKey: apiKey || null,
  });

export const acpAuthStatus = (provider?: AgentProvider) =>
  invoke<AuthStatusInfo>("acp_auth_status", { provider: provider || null });

export const acpSubmitLoginCode = (code: string) =>
  invoke<void>("acp_submit_login_code", { code });

export const acpCancelLogin = () => invoke<void>("acp_cancel_login");

export const acpFetchQuota = (provider?: AgentProvider, force = false) =>
  invoke<AccountQuotaResponse>("acp_fetch_quota", {
    provider: provider || null,
    force,
  });

export const onAcpAuthLog = (cb: (line: string) => void): Promise<UnlistenFn> =>
  listen<string>("acp-auth-log", (e) => cb(e.payload));

export const onAcpUpdate = (cb: (payload: AcpUpdatePayload) => void): Promise<UnlistenFn> =>
  listen<AcpUpdatePayload>("acp-update", (e) => cb(e.payload));

export interface AcpStderrPayload {
  provider?: string;
  sessionId?: string;
  line: string;
}

export const onAcpStderr = (cb: (payload: AcpStderrPayload) => void): Promise<UnlistenFn> =>
  listen<AcpStderrPayload>("acp-stderr", (e) => cb(e.payload));

export interface AcpDisconnectedPayload {
  provider?: string;
  sessionId?: string;
  detail?: string;
}

export const onAcpDisconnected = (
  cb: (payload?: AcpDisconnectedPayload) => void
): Promise<UnlistenFn> =>
  listen<AcpDisconnectedPayload>("acp-disconnected", (e) => cb(e.payload));

// Integrated PTY Terminal
export interface TermOutputPayload {
  id: string;
  data: string;
}

export interface TermExitPayload {
  id: string;
}

export const termSpawn = (cwd?: string, cols = 100, rows = 24) =>
  invoke<string>("term_spawn", { cwd: cwd || null, cols, rows });

export const termWrite = (id: string, data: string) =>
  invoke<void>("term_write", { id, data });

export const termResize = (id: string, cols: number, rows: number) =>
  invoke<void>("term_resize", { id, cols, rows });

export const termKill = (id: string) => invoke<void>("term_kill", { id });

export const onTermOutput = (cb: (payload: TermOutputPayload) => void): Promise<UnlistenFn> =>
  listen<TermOutputPayload>("term-output", (e) => cb(e.payload));

export const onTermExit = (cb: (payload: TermExitPayload) => void): Promise<UnlistenFn> =>
  listen<TermExitPayload>("term-exit", (e) => cb(e.payload));

// Unified MCP & Plugins Management
export interface McpTargets {
  antigravity: boolean;
  claude: boolean;
  codex: boolean;
}

export interface UnifiedMcpServer {
  id: string;
  transport: "stdio" | "http";
  command?: string | null;
  args: string[];
  env: Record<string, string>;
  url?: string | null;
  headers: Record<string, string>;
  enabled: boolean;
  targets: McpTargets;
  description?: string | null;
}

export interface McpSyncResult {
  servers: UnifiedMcpServer[];
  syncedProviders: string[];
  warnings: string[];
}

export interface PluginInfo {
  id: string;
  name: string;
  description: string;
  scope: "global" | "workspace" | "packages";
  path: string;
  enabled: boolean;
  hasMcp: boolean;
  hasHooks: boolean;
  hasRules: boolean;
  skillsCount: number;
}

export const mcpListServers = () => invoke<UnifiedMcpServer[]>("mcp_list_servers");

export const mcpSaveAndSync = (servers: UnifiedMcpServer[]) =>
  invoke<McpSyncResult>("mcp_save_and_sync", { servers });

export const pluginsList = (workspaceDir?: string) =>
  invoke<PluginInfo[]>("plugins_list", { workspaceDir: workspaceDir || null });

export const skillsList = (workspaceDir?: string, extraDirs?: string[]) =>
  invoke<AgentSkillInfo[]>("skills_list", {
    workspaceDir: workspaceDir || null,
    extraDirs: extraDirs && extraDirs.length > 0 ? extraDirs : null,
  });

// Sublime-style Packages (Custom Themes, Icon Packs, Custom LSPs, User CSS)
export interface CustomPackageFile {
  id: string;
  fileName: string;
  path: string;
  rawJson: string;
}

export interface PackagesBundle {
  packagesDir: string;
  themesDir: string;
  iconsDir: string;
  lspDir: string;
  userCssPath: string;
  themes: CustomPackageFile[];
  iconPacks: CustomPackageFile[];
  lspConfigs: CustomPackageFile[];
  userCss: string;
}

export interface UserSettingsFile {
  path: string;
  settings: Record<string, unknown>;
}

export const packagesList = () => invoke<PackagesBundle>("packages_list");

export const packagesImportTheme = (sourcePath: string) =>
  invoke<PackagesBundle>("packages_import_theme", { sourcePath });

export const packagesImportIconPack = (sourcePath: string) =>
  invoke<PackagesBundle>("packages_import_icon_pack", { sourcePath });

export const packagesImportLsp = (sourcePath: string) =>
  invoke<PackagesBundle>("packages_import_lsp", { sourcePath });

export const packagesCreateSampleTheme = () =>
  invoke<string>("packages_create_sample_theme");

export const packagesCreateSampleIconPack = () =>
  invoke<string>("packages_create_sample_icon_pack");

export const packagesCreateSampleLsp = (preset?: string) =>
  invoke<string>("packages_create_sample_lsp", { preset: preset || null });

export const packagesDelete = (kind: "theme" | "icon_pack" | "lsp", fileName: string) =>
  invoke<PackagesBundle>("packages_delete", { kind, fileName });

export const packagesOpenDir = () => invoke<string>("packages_open_dir");

export const settingsLoad = () => invoke<UserSettingsFile>("settings_load");

export const settingsSave = (settings: Record<string, unknown>) =>
  invoke<string>("settings_save", { settings });

export const pickPackageFile = async (
  title: string,
  extensions: string[]
): Promise<string | null> => {
  const selected = await open({
    directory: false,
    multiple: false,
    title,
    filters: [{ name: "Package JSON", extensions }],
  });
  return typeof selected === "string" ? selected : null;
};

export const pluginSetEnabled = (pluginId: string, enabled: boolean, workspaceDir?: string) =>
  invoke<PluginInfo[]>("plugin_set_enabled", {
    pluginId,
    enabled,
    workspaceDir: workspaceDir || null,
  });

export const pluginInstall = (source: string, workspaceDir?: string) =>
  invoke<string>("plugin_install", { source, workspaceDir: workspaceDir || null });
