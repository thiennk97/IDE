import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { computeDragSwapTarget, reorderItemByIndex } from "../lib/tabOrderUtils";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  ArrowDown,
  ArrowUp,
  AtSign,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Circle,
  Clock,
  Copy,
  CornerDownLeft,
  Eraser,
  ExternalLink,
  FolderOpen,
  History,
  MessageSquare,
  MinusCircle,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  Terminal,
  Undo2,
  Upload,
  X,
  XCircle,
} from "lucide-react";
import {
  acpCancel,
  acpCloseSession,
  acpListSessions,
  acpLoadSession,
  acpNewSession,
  acpPrompt,
  acpSetModel,
  acpStart,
  convertFileSrc,
  deletePath,
  gitCheckpointDiff,
  gitCreateCheckpoints,
  gitRestoreCheckpoints,
  onAcpDisconnected,
  onAcpUpdate,
  openExternalUrl,
  pickFilesToAttach,
  pickWorkspaceFolder,
  savePastedImage,
  skillsList,
  type AcpModel,
  type AcpSessionSummary,
  type AcpUpdatePayload,
  type AgentProvider,
  type AgentSkillInfo,
  type GitCheckpoint,
  type GitCheckpointChange,
  type InlineImageAttachment,
} from "../lib/tauri";
import { FileIcon } from "./FileIcon";
import { ChatMarkdown } from "./ChatMarkdown";
import {
  ChatImageLightbox,
  ChatImageThumb,
  type ChatPreviewImage,
} from "./ChatImageLightbox";
import { extractUserMessageImages } from "../lib/chatImageUtils";
import {
  dragDropPositionToCss,
  isImageFilePath,
  isLikelyFileRef,
  isSafeExternalUrl,
  isSamePath,
  MOD_SYMBOL,
  pathBasename,
  pathDirname,
  resolveFileRefPath,
  splitTrailingUrlPunctuation,
} from "../lib/pathUtils";
import {
  applySlashReplacement,
  BUILTIN_SLASH_COMMANDS,
  filterSlashMenuItems,
  matchSlashTrigger,
  type SlashMenuItem,
} from "../lib/slashSkillUtils";

interface ToolCallItem {
  id: string;
  title: string;
  status: string;
  kind?: string;
}

type PlanStepStatus = "pending" | "in_progress" | "completed" | "failed" | "skipped";

interface PlanStepItem {
  content: string;
  status: PlanStepStatus;
  priority?: string;
}

const PLAN_META_TOOL_RE = /^(update_steps|todo_?write|update_plan|update_focus)$/i;

function normalizePlanStepStatus(raw?: string): PlanStepStatus {
  switch ((raw || "").trim().toLowerCase()) {
    case "completed":
    case "done":
    case "finished":
    case "success":
      return "completed";
    case "in_progress":
    case "inprogress":
    case "running":
    case "active":
      return "in_progress";
    case "failed":
    case "error":
      return "failed";
    case "skipped":
    case "cancelled":
    case "canceled":
      return "skipped";
    default:
      return "pending";
  }
}

function normalizePlanEntries(
  entries?: Array<{ content?: string; title?: string; step?: string; status?: string; priority?: string }>
): PlanStepItem[] | null {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const out: PlanStepItem[] = [];
  for (const e of entries) {
    const text = (e?.content || e?.title || e?.step || "").trim();
    if (!text) continue;
    out.push({
      content: text,
      status: normalizePlanStepStatus(e?.status),
      priority: e?.priority,
    });
  }
  return out.length > 0 ? out : null;
}

function extractPlanFromRawInput(rawInput: unknown): PlanStepItem[] | null {
  if (!rawInput) return null;
  let obj: unknown = rawInput;
  if (typeof rawInput === "string") {
    try {
      obj = JSON.parse(rawInput);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;
  const list = rec.steps || rec.todos || rec.plan || rec.entries;
  if (!Array.isArray(list)) return null;
  return normalizePlanEntries(
    list as Array<{ content?: string; title?: string; step?: string; status?: string; priority?: string }>
  );
}

function isPlanMetaTool(title?: string, kind?: string): boolean {
  const t = (title || "").trim();
  const k = (kind || "").trim();
  return PLAN_META_TOOL_RE.test(t) || PLAN_META_TOOL_RE.test(k);
}

const SUBAGENT_TOOL_RE = /subagent|invoke_subagent|delegate|spawn_agent|swarm|\bagent\b|\btask\b/i;

function isSubagentTool(tool: ToolCallItem): boolean {
  if (tool.status !== "in_progress") return false;
  return SUBAGENT_TOOL_RE.test(tool.kind || "") || SUBAGENT_TOOL_RE.test(tool.title || "");
}

interface RunningSubagentInfo {
  id: string;
  title: string;
  kind?: string;
  sessionId: string;
  threadTitle: string;
  isCurrentThread: boolean;
}

const MAX_PASTED_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB
const MAX_PASTED_IMAGES = 8;
const MAX_OPEN_THREADS = 5;
const MAX_CACHED_IDLE_THREADS = 10;
const CHECKPOINTS_STORAGE_KEY = "matchbox_ide_chat_checkpoints_v1";
const THREAD_TITLES_STORAGE_KEY = "matchbox_thread_titles_v1";
const MAX_SAVED_THREAD_TITLES = 200;
const MAX_STORED_CHECKPOINT_SESSIONS = 40;

interface StoredPromptCheckpoint {
  userIndex: number;
  textPrefix: string;
  checkpoints: GitCheckpoint[];
}

function loadSessionCheckpoints(sessionId: string): StoredPromptCheckpoint[] {
  try {
    const raw = localStorage.getItem(CHECKPOINTS_STORAGE_KEY);
    if (!raw) return [];
    const map = JSON.parse(raw) as Record<string, StoredPromptCheckpoint[]>;
    return Array.isArray(map[sessionId]) ? map[sessionId] : [];
  } catch {
    return [];
  }
}

function saveSessionCheckpoint(
  sessionId: string,
  userIndex: number,
  text: string,
  checkpoints: GitCheckpoint[]
) {
  if (!sessionId || checkpoints.length === 0) return;
  try {
    const raw = localStorage.getItem(CHECKPOINTS_STORAGE_KEY);
    const map: Record<string, StoredPromptCheckpoint[]> = raw ? JSON.parse(raw) : {};
    const list = Array.isArray(map[sessionId]) ? map[sessionId] : [];
    const entry: StoredPromptCheckpoint = {
      userIndex,
      textPrefix: text.trim().slice(0, 80),
      checkpoints,
    };
    const nextList = [...list.filter((e) => e.userIndex !== userIndex), entry];
    delete map[sessionId];
    map[sessionId] = nextList;
    const keys = Object.keys(map);
    if (keys.length > MAX_STORED_CHECKPOINT_SESSIONS) {
      for (const oldKey of keys.slice(0, keys.length - MAX_STORED_CHECKPOINT_SESSIONS)) {
        delete map[oldKey];
      }
    }
    localStorage.setItem(CHECKPOINTS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function hydrateCheckpointsForMessages(
  sessionId: string,
  messages: ChatMessage[]
): ChatMessage[] {
  const stored = loadSessionCheckpoints(sessionId);
  if (stored.length === 0) return messages;
  let userIdx = 0;
  return messages.map((m) => {
    if (m.role !== "user") return m;
    const idx = userIdx++;
    if (m.checkpoints && m.checkpoints.length > 0) return m;
    const matched = stored.find((s) => s.userIndex === idx);
    if (matched && matched.checkpoints.length > 0) {
      return { ...m, checkpoints: matched.checkpoints };
    }
    return m;
  });
}

interface PastedImageItem {
  id: string;
  name: string;
  mimeType: string;
  dataBase64: string;
  absPath?: string;
}

interface ChatAttachmentTarget {
  label: string;
  absPath?: string;
  line?: number;
  endLine?: number;
  imageDataUrl?: string;
}

function parseLineRangeBounds(lineRange: string): { line?: number; endLine?: number } {
  const m = lineRange.trim().match(/^L?(\d+)(?:-L?(\d+))?$/i);
  if (!m) return {};
  const line = parseInt(m[1], 10);
  const endLine = m[2] ? parseInt(m[2], 10) : undefined;
  return {
    line: Number.isFinite(line) ? line : undefined,
    endLine: endLine !== undefined && Number.isFinite(endLine) && endLine > line ? endLine : undefined,
  };
}

function renderUserMessageText(
  text: string,
  workspaceDir: string,
  onOpenFile: (absPath: string, line?: number, endLine?: number) => void,
  openProjects?: string[]
): React.ReactNode {
  if (!text.includes("@[") && !text.includes("http://") && !text.includes("https://")) {
    return text;
  }
  const re = /@\[([^\]]+)\]|https?:\/\/[^\s<>"`]+/g;
  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = re.exec(text)) !== null) {
    if (match[1] !== undefined) {
      const inner = match[1];
      const colonMatch = inner.match(/^(.+?):L(\d+)(?:-L?(\d+))?$/i);
      const rawPath = colonMatch ? colonMatch[1] : inner;
      if (!isLikelyFileRef(rawPath, Boolean(colonMatch))) {
        continue;
      }
      if (match.index > lastIdx) {
        nodes.push(<React.Fragment key={key++}>{text.slice(lastIdx, match.index)}</React.Fragment>);
      }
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
          className="md-file-pill user-ref-pill"
          onClick={() => onOpenFile(absPath, line, endLine)}
        >
          <FileIcon name={base} size={12} />
          <span className="md-file-pill-name">{base}</span>
          {lineLabel && <span className="md-file-pill-line">{lineLabel}</span>}
        </button>
      );
      lastIdx = match.index + match[0].length;
    } else {
      const { url, trailing } = splitTrailingUrlPunctuation(match[0]);
      if (!isSafeExternalUrl(url)) {
        continue;
      }
      if (match.index > lastIdx) {
        nodes.push(<React.Fragment key={key++}>{text.slice(lastIdx, match.index)}</React.Fragment>);
      }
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
      if (trailing) {
        nodes.push(<React.Fragment key={key++}>{trailing}</React.Fragment>);
      }
      lastIdx = match.index + match[0].length;
    }
  }

  if (lastIdx < text.length) {
    nodes.push(<React.Fragment key={key++}>{text.slice(lastIdx)}</React.Fragment>);
  }
  return nodes;
}

interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  attachments?: string[];
  attachmentTargets?: ChatAttachmentTarget[];
  thoughts?: string;
  tools?: ToolCallItem[];
  plan?: PlanStepItem[];
  checkpoints?: GitCheckpoint[];
  rolledBackAt?: number;
}

interface SelectedSkillRef {
  id: string;
  name: string;
  path: string;
  scope: string;
}

interface QueuedPromptItem {
  id: string;
  rawPrompt: string;
  refs: LineContextRef[];
  files: string[];
  images: PastedImageItem[];
  skills: SelectedSkillRef[];
  attachmentLabels: string[];
  attachmentTargets: ChatAttachmentTarget[];
  createdAt: number;
}

interface ThreadComposerDraft {
  input: string;
  lineRefs: LineContextRef[];
  attachedPaths: string[];
  pastedImages: PastedImageItem[];
  selectedSkills: SelectedSkillRef[];
}

const EMPTY_COMPOSER_DRAFT: ThreadComposerDraft = {
  input: "",
  lineRefs: [],
  attachedPaths: [],
  pastedImages: [],
  selectedSkills: [],
};

interface ThreadState {
  sessionId: string;
  workspaceDir: string;
  focusedProjectDir?: string;
  lastSentFocusDir?: string;
  focusDirty?: boolean;
  isInitializing?: boolean;
  title: string;
  messages: ChatMessage[];
  isStreaming: boolean;
  isLoadingHistory: boolean;
  usage: { used: number; size: number } | null;
  modelId: string;
  queue: QueuedPromptItem[];
  hasUnreadDone: boolean;
  errorMsg: string | null;
  lastAccessedAt: number;
}

export interface ModelQuotaSummary {
  modelId: string;
  modelName: string;
  tierName: string;
  used: number;
  size: number;
}

export interface LineContextRef {
  id: string;
  path: string;
  lineRange: string;
  seq: number;
}

interface AgentPanelProps {
  workspaceDir: string;
  activeProjectDir?: string;
  openProjects?: string[];
  provider: AgentProvider;
  isVisible?: boolean;
  autoApprove?: boolean;
  newThreadTrigger?: number;
  onProviderChange: (provider: AgentProvider) => void;
  queuedInlinePrompt: { text: string; seq: number } | null;
  queuedContextRef: LineContextRef | null;
  queuedAttachPath?: { path: string; seq: number } | null;
  reconnectTrigger: number;
  onOpenAccount: () => void;
  onOpenFile: (absPath: string, line?: number, endLine?: number) => void;
  onAgentTurnComplete: () => void;
  onRollbackComplete?: (absPaths: string[]) => void;
  onConnectionChange: (connected: boolean, label: string) => void;
  onModelQuotaChange: (summary: ModelQuotaSummary | null) => void;
}

function sortSessionsNewest(list: AcpSessionSummary[]): AcpSessionSummary[] {
  return [...list].sort((a, b) => {
    const ta = Date.parse(a.updatedAt) || 0;
    const tb = Date.parse(b.updatedAt) || 0;
    if (tb !== ta) return tb - ta;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

interface ModelGroup {
  baseName: string;
  items: { model: AcpModel; variant: string }[];
}

const EFFORT_ORDER: Record<string, number> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  med: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

function groupModels(models: AcpModel[]): ModelGroup[] {
  const map = new Map<string, ModelGroup>();
  const order: string[] = [];
  for (const m of models) {
    const match = m.name.trim().match(/^(.+?)\s*\(([^()]+)\)$/);
    const baseName = match ? match[1].trim() : m.name.trim();
    const variant = match ? match[2].trim() : "";
    let group = map.get(baseName);
    if (!group) {
      group = { baseName, items: [] };
      map.set(baseName, group);
      order.push(baseName);
    }
    group.items.push({ model: m, variant });
  }
  return order.map((key) => {
    const g = map.get(key)!;
    if (g.items.length > 1) {
      g.items.sort((a, b) => {
        const oa = EFFORT_ORDER[a.variant.toLowerCase()];
        const ob = EFFORT_ORDER[b.variant.toLowerCase()];
        if (oa !== undefined && ob !== undefined) return oa - ob;
        if (oa !== undefined) return -1;
        if (ob !== undefined) return 1;
        return 0;
      });
    }
    return g;
  });
}

function formatThreadTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "Vừa xong";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  const d = new Date(ts);
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${dd}/${mm} ${hh}:${mi}`;
}

function deriveShortTitle(prompt: string): string {
  const cleaned = prompt.replace(/\s+/g, " ").trim();
  if (!cleaned) return "New thread";
  return cleaned.length > 42 ? `${cleaned.slice(0, 42)}…` : cleaned;
}

function stripInjectedPromptMetadata(raw: string): string {
  let s = raw.trim();
  if (!s) return "";

  const ctxIdx = s.indexOf("[MatchBox Context]");
  if (ctxIdx >= 0) {
    s = s.slice(0, ctxIdx).trim();
  }

  // Strip leading injected metadata prefixes from legacy v0.1.25 prompts or image/file headers
  for (let iter = 0; iter < 12; iter++) {
    const trimmed = s.trimStart();
    if (!trimmed) return "";

    let matchedBracket = false;
    for (const prefix of ["[Focus project:", "[Open workspace folders:", "[Mode:"]) {
      if (trimmed.startsWith(prefix)) {
        const closeIdx = trimmed.indexOf("]");
        if (closeIdx < 0) return "";
        s = trimmed.slice(closeIdx + 1);
        matchedBracket = true;
        break;
      }
    }
    if (matchedBracket) continue;

    if (trimmed.startsWith("Attached image file(s) (please use the Read tool to view them):")) {
      const rest = trimmed.slice(
        "Attached image file(s) (please use the Read tool to view them):".length
      );
      const lines = rest.split(/\r?\n/);
      let i = 0;
      while (i < lines.length && (!lines[i].trim() || lines[i].trim().startsWith("- "))) {
        i++;
      }
      s = lines.slice(i).join("\n");
      continue;
    }

    if (trimmed.startsWith("@[")) {
      const closeIdx = trimmed.indexOf("]");
      if (closeIdx < 0) return "";
      s = trimmed.slice(closeIdx + 1);
      continue;
    }

    return trimmed;
  }
  return s.trim();
}

function sanitizeThreadTitle(raw: string): string {
  const cleaned = stripInjectedPromptMetadata(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length > 64 ? `${cleaned.slice(0, 64)}…` : cleaned;
}

function isPlaceholderThreadTitle(title: string): boolean {
  const t = title.trim().toLowerCase();
  return !t || t === "new thread" || t === "thread" || t === "untitled thread";
}

function readSavedThreadTitleMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(THREAD_TITLES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function getSavedThreadTitle(sessionId: string): string | null {
  if (!sessionId) return null;
  const map = readSavedThreadTitleMap();
  const val = map[sessionId];
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

function saveThreadTitle(sessionId: string, title: string) {
  const clean = sanitizeThreadTitle(title);
  if (!sessionId || !clean || isPlaceholderThreadTitle(clean)) return;
  try {
    const map = readSavedThreadTitleMap();
    delete map[sessionId];
    map[sessionId] = clean;
    const keys = Object.keys(map);
    if (keys.length > MAX_SAVED_THREAD_TITLES) {
      for (const oldKey of keys.slice(0, keys.length - MAX_SAVED_THREAD_TITLES)) {
        delete map[oldKey];
      }
    }
    localStorage.setItem(THREAD_TITLES_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function normalizePathOverlapKey(p: string): string {
  const norm = p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-zA-Z]:/.test(norm) ? norm.toLowerCase() : norm;
}

function pathsOverlap(a: string, b: string): boolean {
  const na = normalizePathOverlapKey(a);
  const nb = normalizePathOverlapKey(b);
  if (!na || !nb) return false;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

const ACTIVE_THREAD_STORAGE_KEY = "matchbox_active_thread_v1";
const PREFERRED_MODEL_STORAGE_KEY = "matchbox_preferred_model_v1";

function readSavedModelMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(PREFERRED_MODEL_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function getSavedModelId(provider: AgentProvider): string | null {
  const map = readSavedModelMap();
  const val = map[provider];
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

function setSavedModelId(provider: AgentProvider, modelId: string | null) {
  try {
    const map = readSavedModelMap();
    if (modelId && modelId.trim()) {
      map[provider] = modelId.trim();
    } else {
      delete map[provider];
    }
    localStorage.setItem(PREFERRED_MODEL_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function resolvePreferredModelId(
  models: AcpModel[],
  ...candidates: Array<string | null | undefined>
): string {
  for (const raw of candidates) {
    const id = raw?.trim();
    if (!id) continue;
    if (models.length === 0 || models.some((m) => m.modelId === id)) {
      return id;
    }
  }
  return models[0]?.modelId || "";
}

function readSavedThreadMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(ACTIVE_THREAD_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function getSavedThreadId(workspaceDir: string, provider: AgentProvider): string | null {
  if (!workspaceDir) return null;
  const map = readSavedThreadMap();
  return map[`${provider}::${workspaceDir}`] || null;
}

function setSavedThreadId(workspaceDir: string, provider: AgentProvider, sessionId: string | null) {
  if (!workspaceDir) return;
  try {
    const map = readSavedThreadMap();
    const key = `${provider}::${workspaceDir}`;
    if (sessionId) {
      map[key] = sessionId;
    } else {
      delete map[key];
    }
    localStorage.setItem(ACTIVE_THREAD_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

interface ChatMessageRowProps {
  msg: ChatMessage;
  workspaceDir: string;
  openProjects?: string[];
  onOpenFile: (absPath: string, line?: number, endLine?: number) => void;
  onPreviewImages: (images: ChatPreviewImage[], index: number) => void;
  isThoughtOpen: boolean;
  isCurrentStreamingBubble: boolean;
  onToggleThought: (msgId: string) => void;
  onRetryPrompt?: (text: string) => void;
  onRequestRollback?: (msg: ChatMessage) => void;
}

const LogoLoading: React.FC<{ size?: number; className?: string }> = ({
  size = 14,
  className = "",
}) => (
  <span
    className={`mb-loader ${className}`.trim()}
    style={{ width: size, height: size }}
    aria-hidden="true"
  >
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      className="mb-sparkle-svg"
    >
      <path d="M12 2L14.4 9.6L22 12L14.4 14.4L12 22L9.6 14.4L2 12L9.6 9.6L12 2Z" />
    </svg>
  </span>
);

function formatElapsedSec(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

const StepDotsSpinner: React.FC = () => (
  <span className="step-dots-spinner" aria-hidden="true">
    <i />
    <i />
    <i />
    <i />
  </span>
);

const StreamingActivityBar: React.FC<{
  tools?: ToolCallItem[];
  plan?: PlanStepItem[];
  hasText?: boolean;
  hasThoughts?: boolean;
  persistent?: boolean;
}> = ({ tools, plan, hasText = false, hasThoughts = false, persistent = false }) => {
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    const start = Date.now();
    setElapsedSec(0);
    const id = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - start) / 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  const activeTools = (tools || []).filter(
    (t) => t.status !== "completed" && t.status !== "failed" && !isPlanMetaTool(t.title, t.kind)
  );
  const activeStep = (plan || []).find((s) => s.status === "in_progress");

  let statusLabel = "Đang suy nghĩ...";
  if (activeTools.length === 1) {
    statusLabel = `Đang chạy: ${activeTools[0].title}`;
  } else if (activeTools.length > 1) {
    statusLabel = `Đang chạy ${activeTools.length} tiến trình · ${activeTools[activeTools.length - 1].title}`;
  } else if (activeStep) {
    statusLabel = activeStep.content;
  } else if (hasText) {
    statusLabel = "Đang viết phản hồi...";
  } else if (hasThoughts) {
    statusLabel = "Đang phân tích & suy luận...";
  }

  return (
    <div className={`streaming-indicator ${persistent ? "persistent" : "initial"}`}>
      <LogoLoading size={15} />
      <span className="streaming-shimmer-text">
        {statusLabel}
      </span>
      <span className="streaming-wave" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span className="streaming-elapsed">{formatElapsedSec(elapsedSec)}</span>
    </div>
  );
};

const StepsChecklistCard: React.FC<{
  steps: PlanStepItem[];
}> = ({ steps }) => {
  const [collapsed, setCollapsed] = useState(false);
  if (steps.length === 0) return null;

  const doneCount = steps.filter((s) => s.status === "completed").length;
  const allDone = doneCount === steps.length;
  const hasRunning = steps.some((s) => s.status === "in_progress");
  const showHeader = steps.length >= 6 && allDone;

  return (
    <div className={`chat-steps-card ${allDone ? "all-done" : hasRunning ? "running" : ""}`}>
      {showHeader && (
        <button
          type="button"
          className="chat-steps-header"
          onClick={() => setCollapsed((v) => !v)}
        >
          {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
          <span>
            Hoàn thành {doneCount}/{steps.length} đầu mục
          </span>
        </button>
      )}
      {!collapsed && (
        <div className="chat-steps-list">
          {steps.map((step, idx) => (
            <div key={`${idx}-${step.content}`} className={`chat-step-row ${step.status}`}>
              <span className="chat-step-icon">
                {step.status === "completed" ? (
                  <CheckCircle2 size={14} />
                ) : step.status === "in_progress" ? (
                  <StepDotsSpinner />
                ) : step.status === "failed" ? (
                  <XCircle size={14} />
                ) : step.status === "skipped" ? (
                  <MinusCircle size={14} />
                ) : (
                  <Circle size={14} />
                )}
              </span>
              <span className="chat-step-text">
                {step.content}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const ChatMessageRow: React.FC<ChatMessageRowProps> = React.memo(
  ({
    msg,
    workspaceDir,
    openProjects,
    onOpenFile,
    onPreviewImages,
    isThoughtOpen,
    isCurrentStreamingBubble,
    onToggleThought,
    onRetryPrompt,
    onRequestRollback,
  }) => {
    const [copied, setCopied] = useState(false);
    const [toolsExpanded, setToolsExpanded] = useState(false);
    const copyTimerRef = useRef<number | null>(null);

    useEffect(() => {
      return () => {
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
          copyTimerRef.current = null;
        }
      };
    }, []);

    const handleCopy = async () => {
      if (!msg.text) return;
      try {
        await navigator.clipboard.writeText(msg.text);
        setCopied(true);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopied(false);
        }, 1500);
      } catch {
        // ignore
      }
    };

    if (msg.role === "system") {
      return <div className="chat-system">{msg.text}</div>;
    }
    if (msg.role === "user") {
      const attachmentItems: ChatAttachmentTarget[] =
        msg.attachmentTargets && msg.attachmentTargets.length > 0
          ? msg.attachmentTargets
          : (msg.attachments || []).map((label) => ({ label }));

      const imageItems: ChatPreviewImage[] = [];
      const nonImageAttachments: ChatAttachmentTarget[] = [];
      for (const att of attachmentItems) {
        if (att.imageDataUrl) {
          imageItems.push({
            src: att.imageDataUrl,
            label: att.label,
            absPath: att.absPath,
          });
        } else if (att.absPath && isImageFilePath(att.absPath)) {
          imageItems.push({
            src: convertFileSrc(att.absPath),
            label: att.label,
            absPath: att.absPath,
          });
        } else {
          nonImageAttachments.push(att);
        }
      }

      const { cleanedText, images: textImages } = extractUserMessageImages(
        msg.text,
        workspaceDir,
        openProjects
      );
      for (const img of textImages) {
        if (imageItems.some((existing) => existing.absPath && isSamePath(existing.absPath, img.absPath))) {
          continue;
        }
        imageItems.push({
          src: convertFileSrc(img.absPath),
          label: img.label,
          absPath: img.absPath,
        });
      }

      const copyText = cleanedText || msg.text;

      return (
        <div className="chat-msg user">
          {imageItems.length > 0 && (
            <div className="msg-image-strip">
              {imageItems.map((img, idx) => (
                <ChatImageThumb
                  key={img.absPath || `${img.label}-${idx}`}
                  image={img}
                  variant="message"
                  onPreview={() => onPreviewImages(imageItems, idx)}
                />
              ))}
            </div>
          )}
          {nonImageAttachments.length > 0 && (
            <div className="msg-attachments">
              {nonImageAttachments.map((att, idx) =>
                att.absPath ? (
                  <button
                    key={idx}
                    type="button"
                    className="msg-attachment-pill clickable"
                    onClick={() => onOpenFile(att.absPath!, att.line, att.endLine)}
                  >
                    <FileIcon name={pathBasename(att.absPath) || att.label} size={12} />
                    <span>{att.label}</span>
                  </button>
                ) : (
                  <span key={idx} className="msg-attachment-pill">
                    <FileIcon name={att.label} size={12} />
                    <span>{att.label}</span>
                  </span>
                )
              )}
            </div>
          )}
          {(cleanedText.trim().length > 0 || imageItems.length === 0) && (
            <div className="chat-bubble user">
              {renderUserMessageText(copyText, workspaceDir, onOpenFile, openProjects)}
            </div>
          )}
          <div className="msg-hover-actions user">
            {msg.rolledBackAt && (
              <span className="msg-rolled-back-badge">
                Đã rollback
              </span>
            )}
            {onRequestRollback && msg.checkpoints && msg.checkpoints.length > 0 && (
              <button
                type="button"
                className="msg-action-btn rollback"
                onClick={() => onRequestRollback(msg)}
              >
                <Undo2 size={11} />
                <span>Rollback</span>
              </button>
            )}
            <button
              type="button"
              className="msg-action-btn"
              onClick={() => void handleCopy()}
            >
              {copied ? <Check size={11} /> : <Copy size={11} />}
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
            {onRetryPrompt && msg.text.trim() && (
              <button
                type="button"
                className="msg-action-btn"
                onClick={() => onRetryPrompt(msg.text)}
              >
                <RotateCcw size={11} />
                <span>Gửi lại</span>
              </button>
            )}
          </div>
        </div>
      );
    }

    const visibleTools = (msg.tools || []).filter((t) => !isPlanMetaTool(t.title, t.kind));
    const hasExplicitPlan = Boolean(msg.plan && msg.plan.length > 0);
    const checklistSteps: PlanStepItem[] = hasExplicitPlan
      ? msg.plan!
      : visibleTools.map((t) => ({
          content: t.title,
          status:
            t.status === "completed"
              ? "completed"
              : t.status === "failed"
                ? "failed"
                : "in_progress",
        }));

    const latestTool = visibleTools.length > 0 ? visibleTools[visibleTools.length - 1] : null;
    const activeToolCount = visibleTools.filter(
      (t) => t.status !== "completed" && t.status !== "failed"
    ).length;

    return (
      <div className="chat-msg assistant">
        {msg.thoughts && (
          <div className="thought-box">
            <button className="thought-toggle" onClick={() => onToggleThought(msg.id)}>
              {isThoughtOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>Thought process</span>
            </button>
            {isThoughtOpen && <div className="thought-body">{msg.thoughts}</div>}
          </div>
        )}

        {hasExplicitPlan && visibleTools.length > 0 && (
          <div className="chat-tools-summary">
            <button
              type="button"
              className="chat-tools-summary-btn"
              onClick={() => setToolsExpanded((v) => !v)}
            >
              <span className="chat-tools-summary-label">
                {activeToolCount > 0
                  ? `${latestTool?.title || "Đang chạy tác vụ"} (${visibleTools.length})`
                  : `${latestTool?.title || "Tác vụ"} · ${visibleTools.length} bước`}
              </span>
              {toolsExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
            {toolsExpanded && (
              <div className="tool-list compact">
                {visibleTools.map((tool) => (
                  <div key={tool.id} className={`tool-pill ${tool.status}`}>
                    {tool.status === "completed" ? (
                      <CheckCircle2 size={12} />
                    ) : tool.status === "failed" ? (
                      <XCircle size={12} />
                    ) : (
                      <StepDotsSpinner />
                    )}
                    <span className="tool-title">{tool.title}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {checklistSteps.length > 0 && <StepsChecklistCard steps={checklistSteps} />}

        {(msg.text || isCurrentStreamingBubble) && (
          <div className="chat-bubble assistant">
            {msg.text && (
              <ChatMarkdown
                text={msg.text}
                workspaceDir={workspaceDir}
                openProjects={openProjects}
                onOpenFile={onOpenFile}
              />
            )}
            {isCurrentStreamingBubble && (
              <StreamingActivityBar
                tools={msg.tools}
                plan={msg.plan}
                hasText={Boolean(msg.text)}
                hasThoughts={Boolean(msg.thoughts)}
                persistent={Boolean(msg.text)}
              />
            )}
          </div>
        )}
        {msg.text && !isCurrentStreamingBubble && (
          <div className="msg-hover-actions assistant">
            <button
              type="button"
              className="msg-action-btn"
              onClick={() => void handleCopy()}
            >
              {copied ? <Check size={11} /> : <Copy size={11} />}
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
          </div>
        )}
      </div>
    );
  }
);

function createEmptyThread(
  sessionId: string,
  modelId: string,
  title = "New thread",
  systemText?: string,
  workspaceDir = "",
  focusedProjectDir?: string,
  isInitializing = false
): ThreadState {
  return {
    sessionId,
    workspaceDir,
    focusedProjectDir,
    isInitializing,
    title,
    messages: systemText
      ? [{ id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, role: "system", text: systemText }]
      : [],
    isStreaming: false,
    isLoadingHistory: false,
    usage: null,
    modelId,
    queue: [],
    hasUnreadDone: false,
    errorMsg: null,
    lastAccessedAt: Date.now(),
  };
}

export const AgentPanel: React.FC<AgentPanelProps> = React.memo(({
  workspaceDir,
  activeProjectDir = "",
  openProjects = [],
  provider,
  isVisible = true,
  autoApprove = true,
  newThreadTrigger = 0,
  onProviderChange,
  queuedInlinePrompt,
  queuedContextRef,
  queuedAttachPath,
  reconnectTrigger,
  onOpenAccount,
  onOpenFile,
  onAgentTurnComplete,
  onRollbackComplete,
  onConnectionChange,
  onModelQuotaChange,
}) => {
  const [status, setStatus] = useState<"idle" | "connecting" | "ready" | "error">("idle");
  const [isAuthenticated, setIsAuthenticated] = useState(true);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [models, setModels] = useState<AcpModel[]>([]);
  const [defaultModelId, setDefaultModelId] = useState<string>("");
  const [tierName, setTierName] = useState<string>("");
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [expandedModelGroup, setExpandedModelGroup] = useState<string | null>(null);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [customProjectDirs, setCustomProjectDirs] = useState<string[]>([]);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const removedPastedImageIdsRef = useRef<Set<string>>(new Set());
  const [lightboxState, setLightboxState] = useState<{
    images: ChatPreviewImage[];
    index: number;
  } | null>(null);
  const handlePreviewImages = useCallback((images: ChatPreviewImage[], index: number) => {
    if (images.length > 0) {
      setLightboxState({ images, index });
    }
  }, []);

  // Multi-thread concurrent state
  const [threadsById, setThreadsById] = useState<Record<string, ThreadState>>({});
  const [openThreadIds, setOpenThreadIds] = useState<string[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState<string>("");
  const [sessions, setSessions] = useState<AcpSessionSummary[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historySearch, setHistorySearch] = useState("");
  const [historyScope, setHistoryScope] = useState<"workspace" | "all">("workspace");
  const historyScopeRef = useRef<"workspace" | "all">("workspace");
  historyScopeRef.current = historyScope;

  // Per-thread independent composer draft state (input, Cmd+L line refs, files, pasted images)
  const [draftsBySession, setDraftsBySession] = useState<Record<string, ThreadComposerDraft>>({});
  const [isDragOver, setIsDragOver] = useState(false);
  const [expandedThoughts, setExpandedThoughts] = useState<Record<string, boolean>>({});
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState("");
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [subagentListOpen, setSubagentListOpen] = useState(false);
  const [rollbackDialog, setRollbackDialog] = useState<{
    msgId: string;
    promptText: string;
    checkpoints: GitCheckpoint[];
    loading: boolean;
    restoring: boolean;
    changes: GitCheckpointChange[];
    selectedPaths: Record<string, boolean>;
    error: string | null;
  } | null>(null);
  const [rollbackNotice, setRollbackNotice] = useState<string | null>(null);
  const rollbackNoticeTimerRef = useRef<number | null>(null);

  const showRollbackNotice = useCallback((text: string) => {
    if (rollbackNoticeTimerRef.current !== null) {
      window.clearTimeout(rollbackNoticeTimerRef.current);
    }
    setRollbackNotice(text);
    rollbackNoticeTimerRef.current = window.setTimeout(() => {
      rollbackNoticeTimerRef.current = null;
      setRollbackNotice(null);
    }, 3600);
  }, []);

  // Per-(provider, workspace) view snapshot so switching Project or Provider never loses running threads!
  const contextViewsRef = useRef<
    Record<
      string,
      {
        provider: AgentProvider;
        workspaceDir: string;
        openThreadIds: string[];
        currentSessionId: string;
        models: AcpModel[];
        defaultModelId: string;
        tierName: string;
        isAuthenticated: boolean;
        sessions: AcpSessionSummary[];
        connLabel: string;
      }
    >
  >({});
  const activeContextKeyRef = useRef<string>("");
  const lastProviderRef = useRef<AgentProvider>(provider);
  const lastReconnectSeqRef = useRef<number>(reconnectTrigger);
  const lastNewThreadSeqRef = useRef<number>(newThreadTrigger);
  const lastAutoApproveRef = useRef<boolean>(autoApprove);
  const openThreadIdsRef = useRef<string[]>(openThreadIds);
  openThreadIdsRef.current = openThreadIds;
  const threadTabsScrollRef = useRef<HTMLDivElement>(null);
  const threadTabElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const threadCountPillRef = useRef<HTMLSpanElement>(null);
  const threadTabGhostElRef = useRef<HTMLDivElement>(null);
  const threadTabGhostLeftRef = useRef(0);
  const suppressThreadTabClickRef = useRef(false);
  const activeThreadDragCleanupRef = useRef<(() => void) | null>(null);
  const [threadTabDragGhost, setThreadTabDragGhost] = useState<{
    id: string;
    left: number;
    top: number;
    width: number;
    height: number;
    isActive: boolean;
  } | null>(null);

  // Refs for async concurrent ACP event routing without stale closures
  const activeSessionIdRef = useRef<string>("");
  const activeProjectDirRef = useRef<string>(activeProjectDir);
  activeProjectDirRef.current = activeProjectDir;

  const activeDraftKey = currentSessionId || "__default__";
  const activeDraft = draftsBySession[activeDraftKey] ?? EMPTY_COMPOSER_DRAFT;
  const input = activeDraft.input;
  const lineRefs = activeDraft.lineRefs;
  const attachedPaths = activeDraft.attachedPaths;
  const pastedImages = activeDraft.pastedImages;
  const selectedSkills = activeDraft.selectedSkills;

  // Slash (`/`) skill & command picker state
  const [availableSkills, setAvailableSkills] = useState<AgentSkillInfo[]>([]);
  const lastSkillsFetchAtRef = useRef(0);
  const [composerCaret, setComposerCaret] = useState<number>(0);
  const [slashSelectedIndex, setSlashSelectedIndex] = useState<number>(0);
  const [dismissedSlashToken, setDismissedSlashToken] = useState<string | null>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);

  const updateSessionDraft = useCallback(
    (
      sessionKey: string,
      updater: (prev: ThreadComposerDraft) => ThreadComposerDraft
    ) => {
      const key = sessionKey || "__default__";
      setDraftsBySession((prev) => {
        const cur = prev[key] ?? EMPTY_COMPOSER_DRAFT;
        const next = updater(cur);
        if (next === cur) return prev;
        const isEmpty =
          !next.input &&
          next.lineRefs.length === 0 &&
          next.attachedPaths.length === 0 &&
          next.pastedImages.length === 0 &&
          next.selectedSkills.length === 0;
        if (isEmpty) {
          if (!(key in prev)) return prev;
          const copy = { ...prev };
          delete copy[key];
          return copy;
        }
        return { ...prev, [key]: next };
      });
    },
    []
  );

  const setInput = useCallback(
    (valueOrFn: React.SetStateAction<string>) => {
      const key = activeSessionIdRef.current || "__default__";
      updateSessionDraft(key, (cur) => {
        const nextVal = typeof valueOrFn === "function" ? valueOrFn(cur.input) : valueOrFn;
        return nextVal === cur.input ? cur : { ...cur, input: nextVal };
      });
    },
    [updateSessionDraft]
  );

  const setLineRefs = useCallback(
    (valueOrFn: React.SetStateAction<LineContextRef[]>) => {
      const key = activeSessionIdRef.current || "__default__";
      updateSessionDraft(key, (cur) => {
        const nextVal = typeof valueOrFn === "function" ? valueOrFn(cur.lineRefs) : valueOrFn;
        return nextVal === cur.lineRefs ? cur : { ...cur, lineRefs: nextVal };
      });
    },
    [updateSessionDraft]
  );

  const setAttachedPaths = useCallback(
    (valueOrFn: React.SetStateAction<string[]>) => {
      const key = activeSessionIdRef.current || "__default__";
      updateSessionDraft(key, (cur) => {
        const nextVal =
          typeof valueOrFn === "function" ? valueOrFn(cur.attachedPaths) : valueOrFn;
        return nextVal === cur.attachedPaths ? cur : { ...cur, attachedPaths: nextVal };
      });
    },
    [updateSessionDraft]
  );

  const setPastedImages = useCallback(
    (valueOrFn: React.SetStateAction<PastedImageItem[]>) => {
      const key = activeSessionIdRef.current || "__default__";
      updateSessionDraft(key, (cur) => {
        const nextVal =
          typeof valueOrFn === "function" ? valueOrFn(cur.pastedImages) : valueOrFn;
        return nextVal === cur.pastedImages ? cur : { ...cur, pastedImages: nextVal };
      });
    },
    [updateSessionDraft]
  );

  const setSelectedSkills = useCallback(
    (valueOrFn: React.SetStateAction<SelectedSkillRef[]>) => {
      const key = activeSessionIdRef.current || "__default__";
      updateSessionDraft(key, (cur) => {
        const nextVal =
          typeof valueOrFn === "function" ? valueOrFn(cur.selectedSkills) : valueOrFn;
        return nextVal === cur.selectedSkills ? cur : { ...cur, selectedSkills: nextVal };
      });
    },
    [updateSessionDraft]
  );

  const clearSessionDraft = useCallback((sessionKey: string) => {
    if (!sessionKey) return;
    setDraftsBySession((prev) => {
      if (!(sessionKey in prev)) return prev;
      const next = { ...prev };
      delete next[sessionKey];
      return next;
    });
  }, []);

  const migrateSessionDraft = useCallback((fromKey: string, toKey: string) => {
    if (!fromKey || !toKey || fromKey === toKey) return;
    setDraftsBySession((prev) => {
      if (!(fromKey in prev)) return prev;
      const next = { ...prev };
      const carried = next[fromKey];
      delete next[fromKey];
      if (!(toKey in next)) {
        next[toKey] = carried;
      }
      return next;
    });
  }, []);
  const defaultModelIdRef = useRef<string>("");
  const workspaceDirRef = useRef<string>(workspaceDir);
  const openProjectsRef = useRef<string[]>(openProjects);
  openProjectsRef.current = openProjects;
  const providerRef = useRef<AgentProvider>(provider);
  const streamingSessionsRef = useRef<Set<string>>(new Set());
  const activeAssistantBySessionRef = useRef<Record<string, string>>({});
  const queueBySessionRef = useRef<Record<string, QueuedPromptItem[]>>({});
  const editingQueueIdRef = useRef<string | null>(null);
  const replayingSessionsRef = useRef<Set<string>>(new Set());
  const replayAssistantBySessionRef = useRef<Record<string, string | null>>({});
  const replayMsgCountBySessionRef = useRef<Record<string, number>>({});
  const pendingDeltasRef = useRef<
    Record<string, Record<string, { text: string; thoughts: string }>>
  >({});
  const deltaFlushTimerRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const scrollNowRaf1Ref = useRef<number | null>(null);
  const scrollNowRaf2Ref = useRef<number | null>(null);
  const focusTimerRef = useRef<number | null>(null);
  const threadsByIdRef = useRef<Record<string, ThreadState>>({});
  const onAgentTurnCompleteRef = useRef(onAgentTurnComplete);
  const onRollbackCompleteRef = useRef(onRollbackComplete);
  onRollbackCompleteRef.current = onRollbackComplete;
  const lastEmittedQuotaKeyRef = useRef<string | null>(null);

  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const historyMenuRef = useRef<HTMLDivElement>(null);
  const lastInlineSeqRef = useRef<number>(0);
  const lastContextSeqRef = useRef<number>(0);
  const lastAttachSeqRef = useRef<number>(0);

  useEffect(() => {
    activeSessionIdRef.current = currentSessionId;
  }, [currentSessionId]);

  useEffect(() => {
    workspaceDirRef.current = workspaceDir;
  }, [workspaceDir]);

  useEffect(() => {
    providerRef.current = provider;
  }, [provider]);

  useEffect(() => {
    threadsByIdRef.current = threadsById;
  }, [threadsById]);

  useEffect(() => {
    onAgentTurnCompleteRef.current = onAgentTurnComplete;
  }, [onAgentTurnComplete]);

  const scheduleFocusTextarea = useCallback(() => {
    if (focusTimerRef.current !== null) {
      window.clearTimeout(focusTimerRef.current);
    }
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = null;
      textareaRef.current?.focus();
    }, 20);
  }, []);

  // Cancel any pending timers or nested scroll rAFs on unmount
  useEffect(() => {
    return () => {
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
      }
      if (scrollNowRaf1Ref.current !== null) {
        cancelAnimationFrame(scrollNowRaf1Ref.current);
        scrollNowRaf1Ref.current = null;
      }
      if (scrollNowRaf2Ref.current !== null) {
        cancelAnimationFrame(scrollNowRaf2Ref.current);
        scrollNowRaf2Ref.current = null;
      }
    };
  }, []);

  const flushPendingDeltas = useCallback(() => {
    if (deltaFlushTimerRef.current !== null) {
      window.clearTimeout(deltaFlushTimerRef.current);
      deltaFlushTimerRef.current = null;
    }
    const batch = pendingDeltasRef.current;
    const sids = Object.keys(batch);
    if (sids.length === 0) return;
    pendingDeltasRef.current = {};

    setThreadsById((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const sid of sids) {
        const t = next[sid];
        if (!t) continue;
        const msgDeltas = batch[sid];
        let msgsChanged = false;
        const updatedMsgs = t.messages.map((m) => {
          const d = msgDeltas[m.id];
          if (!d) return m;
          msgsChanged = true;
          return {
            ...m,
            text: d.text ? m.text + d.text : m.text,
            thoughts: d.thoughts ? (m.thoughts || "") + d.thoughts : m.thoughts,
          };
        });
        if (msgsChanged) {
          next[sid] = { ...t, messages: updatedMsgs };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  // Coalesce streaming text/thought deltas at ~20Hz (50ms) instead of 60Hz rAF so React
  // reconciliation and Markdown parsing stay smooth on long threads without sacrificing responsiveness.
  const scheduleDeltaFlush = useCallback(() => {
    if (deltaFlushTimerRef.current !== null) return;
    deltaFlushTimerRef.current = window.setTimeout(() => {
      deltaFlushTimerRef.current = null;
      flushPendingDeltas();
    }, 50);
  }, [flushPendingDeltas]);

  const handleToggleThought = useCallback((msgId: string) => {
    setExpandedThoughts((prev) => ({
      ...prev,
      [msgId]: !prev[msgId],
    }));
  }, []);

  const pruneExpandedThoughts = useCallback((msgIds: string[]) => {
    if (msgIds.length === 0) return;
    setExpandedThoughts((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of msgIds) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const activeThread = currentSessionId ? threadsById[currentSessionId] : undefined;
  const messages = activeThread?.messages || [];
  const isStreaming = !!activeThread?.isStreaming;
  const isInitializing = !!activeThread?.isInitializing;
  const isLoadingHistory = !!activeThread?.isLoadingHistory;
  const usage = activeThread?.usage || null;
  const currentModelId = activeThread?.modelId || defaultModelId;
  const activeQueue = activeThread?.queue || [];
  const errorMsg = activeThread?.errorMsg || globalError;
  const atThreadLimit = openThreadIds.length >= MAX_OPEN_THREADS;

  const runningThreads = useMemo(
    () => Object.values(threadsById).filter((t) => t.isStreaming),
    [threadsById]
  );

  const runningSessionIds = useMemo(
    () => runningThreads.map((t) => t.sessionId),
    [runningThreads]
  );

  const runningThreadsCount = runningThreads.length;

  const runningSubagents = useMemo<RunningSubagentInfo[]>(() => {
    const list: RunningSubagentInfo[] = [];
    for (const t of runningThreads) {
      for (const msg of t.messages) {
        if (!msg.tools || msg.tools.length === 0) continue;
        for (const tool of msg.tools) {
          if (isSubagentTool(tool)) {
            list.push({
              id: `${t.sessionId}:${tool.id}`,
              title: tool.title,
              kind: tool.kind,
              sessionId: t.sessionId,
              threadTitle: t.title,
              isCurrentThread: t.sessionId === currentSessionId,
            });
          }
        }
      }
    }
    list.sort((a, b) => Number(b.isCurrentThread) - Number(a.isCurrentThread));
    return list;
  }, [runningThreads, currentSessionId]);

  const showSubagentBar = runningSubagents.length > 0 || runningThreadsCount > 1;

  useEffect(() => {
    if (!showSubagentBar && subagentListOpen) {
      setSubagentListOpen(false);
    }
  }, [showSubagentBar, subagentListOpen]);

  // Evict oldest idle non-open threads when cached count exceeds MAX_CACHED_IDLE_THREADS
  const totalThreadCount = Object.keys(threadsById).length;
  useEffect(() => {
    if (totalThreadCount <= MAX_CACHED_IDLE_THREADS) return;
    const protectedIds = new Set<string>(openThreadIds);
    if (currentSessionId) protectedIds.add(currentSessionId);
    for (const ctx of Object.values(contextViewsRef.current)) {
      for (const sid of ctx.openThreadIds) {
        protectedIds.add(sid);
      }
    }
    const idleThreads = Object.values(threadsByIdRef.current).filter(
      (t) => !protectedIds.has(t.sessionId) && !t.isStreaming && !t.isLoadingHistory
    );
    if (idleThreads.length <= MAX_CACHED_IDLE_THREADS) return;

    idleThreads.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
    const toEvict = idleThreads.slice(0, idleThreads.length - MAX_CACHED_IDLE_THREADS);
    const evictIds = new Set(toEvict.map((t) => t.sessionId));
    const msgIdsToPrune: string[] = [];

    for (const t of toEvict) {
      for (const m of t.messages) msgIdsToPrune.push(m.id);
      delete queueBySessionRef.current[t.sessionId];
      delete replayMsgCountBySessionRef.current[t.sessionId];
      delete activeAssistantBySessionRef.current[t.sessionId];
      delete replayAssistantBySessionRef.current[t.sessionId];
      delete pendingDeltasRef.current[t.sessionId];
      replayingSessionsRef.current.delete(t.sessionId);
    }

    setThreadsById((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const sid of evictIds) {
        if (sid in next && !next[sid].isStreaming) {
          delete next[sid];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setDraftsBySession((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const sid of evictIds) {
        if (sid in next) {
          delete next[sid];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    pruneExpandedThoughts(msgIdsToPrune);
  }, [totalThreadCount, openThreadIds, currentSessionId, runningThreadsCount, pruneExpandedThoughts]);

  const updateThread = (
    sessionId: string,
    updater: (prev: ThreadState) => ThreadState
  ) => {
    setThreadsById((prev) => {
      const existing = prev[sessionId];
      if (!existing) return prev;
      return { ...prev, [sessionId]: updater(existing) };
    });
  };

  const ensureOpenTab = (sessionId: string) => {
    setOpenThreadIds((prev) => (prev.includes(sessionId) ? prev : [sessionId, ...prev]));
  };

  const addAttachedPaths = (paths: string[]) => {
    if (!paths.length) return;
    setAttachedPaths((prev) => {
      const merged = [...prev];
      for (const p of paths) {
        if (p && !merged.includes(p)) merged.push(p);
      }
      return merged;
    });
  };

  const modelGroups = useMemo(() => groupModels(models), [models]);

  // Auto-expand the active model's group when opening the model picker
  useEffect(() => {
    if (!modelMenuOpen) return;
    const activeGroup = modelGroups.find((g) =>
      g.items.some((item) => item.model.modelId === currentModelId)
    );
    setExpandedModelGroup(activeGroup && activeGroup.items.length > 1 ? activeGroup.baseName : null);
  }, [modelMenuOpen, modelGroups, currentModelId]);

  // Close model popover when clicking outside
  useEffect(() => {
    if (!modelMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (modelMenuRef.current && !modelMenuRef.current.contains(e.target as Node)) {
        setModelMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [modelMenuOpen]);

  // Close project focus popover when clicking outside or pressing Escape
  useEffect(() => {
    if (!projectMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (projectMenuRef.current && !projectMenuRef.current.contains(e.target as Node)) {
        setProjectMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setProjectMenuOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [projectMenuOpen]);

  const projectOptions = useMemo(() => {
    const rawDirs = [
      ...openProjects,
      activeProjectDir,
      activeThread?.focusedProjectDir || "",
      ...customProjectDirs,
    ].filter((d) => Boolean(d && d.trim()));

    const unique: string[] = [];
    const seen = new Set<string>();
    for (const dir of rawDirs) {
      const key = dir.replace(/[\\/]+$/, "");
      if (!key || seen.has(key)) continue;
      seen.add(key);
      unique.push(dir);
    }

    const baseCounts = new Map<string, number>();
    for (const dir of unique) {
      const b = pathBasename(dir) || dir;
      baseCounts.set(b, (baseCounts.get(b) || 0) + 1);
    }

    return unique.map((dir) => {
      const b = pathBasename(dir) || dir;
      const parent = pathBasename(pathDirname(dir));
      const label = (baseCounts.get(b) || 0) > 1 && parent ? `${parent}/${b}` : b;
      return { dir, label };
    });
  }, [openProjects, activeProjectDir, activeThread?.focusedProjectDir, customProjectDirs]);

  const effectiveFocusedProject = useMemo(() => {
    if (activeThread && activeThread.focusedProjectDir !== undefined) {
      return activeThread.focusedProjectDir;
    }
    if (openProjects.length === 1) return openProjects[0];
    if (activeProjectDir) return activeProjectDir;
    return openProjects[0] || "";
  }, [activeThread, openProjects, activeProjectDir]);

  const refreshAvailableSkills = useCallback(async (force = false) => {
    const now = Date.now();
    if (!force && now - lastSkillsFetchAtRef.current < 5000) return;
    lastSkillsFetchAtRef.current = now;
    try {
      const focusDir = effectiveFocusedProject || workspaceDirRef.current || undefined;
      const list = await skillsList(focusDir, openProjectsRef.current);
      setAvailableSkills(list);
    } catch {
      // ignore discovery errors
    }
  }, [effectiveFocusedProject]);

  useEffect(() => {
    void refreshAvailableSkills(true);
  }, [workspaceDir, effectiveFocusedProject, openProjects.length, refreshAvailableSkills]);

  const slashMatch = useMemo(() => {
    if (status !== "ready") return null;
    return matchSlashTrigger(input, composerCaret);
  }, [input, composerCaret, status]);

  const slashItems = useMemo<SlashMenuItem[]>(() => {
    if (!slashMatch) return [];
    return filterSlashMenuItems(slashMatch.query, availableSkills, BUILTIN_SLASH_COMMANDS);
  }, [slashMatch, availableSkills]);

  const slashMenuVisible = Boolean(
    slashMatch &&
      dismissedSlashToken !== slashMatch.tokenKey &&
      slashItems.length > 0
  );

  useEffect(() => {
    setSlashSelectedIndex(0);
    if (slashMatch) {
      void refreshAvailableSkills(false);
    }
  }, [slashMatch?.query, refreshAvailableSkills]);

  useEffect(() => {
    if (!slashMenuVisible || !slashMenuRef.current) return;
    const activeEl = slashMenuRef.current.querySelector<HTMLElement>(".slash-skill-item.active");
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [slashSelectedIndex, slashMenuVisible]);

  const handleSelectSlashItem = (item: SlashMenuItem) => {
    if (!slashMatch) return;
    const { nextInput, nextCaret } = applySlashReplacement(
      input,
      slashMatch.tokenStart,
      slashMatch.tokenEnd
    );
    setInput(nextInput);
    setComposerCaret(nextCaret);
    setDismissedSlashToken(null);

    if (item.kind === "builtin") {
      if (item.id === "clear") {
        void handleClearCurrentSession();
      } else if (item.id === "new") {
        void handleNewSession();
      }
      return;
    }

    if (item.skill) {
      const picked = item.skill;
      setSelectedSkills((prev) => {
        if (prev.some((s) => s.id === picked.id)) return prev;
        return [
          ...prev,
          { id: picked.id, name: picked.name, path: picked.path, scope: picked.scope },
        ];
      });
    }

    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const effectiveFocusedProjectLabel = useMemo(() => {
    if (!effectiveFocusedProject) {
      return projectOptions.length > 1 ? "All projects" : pathBasename(workspaceDir) || "Project";
    }
    const found = projectOptions.find((o) => o.dir === effectiveFocusedProject);
    return found ? found.label : pathBasename(effectiveFocusedProject) || effectiveFocusedProject;
  }, [effectiveFocusedProject, projectOptions, workspaceDir]);

  const handleSelectThreadProject = (dir: string) => {
    setProjectMenuOpen(false);
    if (!currentSessionId || isStreaming || isInitializing) return;
    updateThread(currentSessionId, (t) => ({
      ...t,
      focusedProjectDir: dir,
      focusDirty: true,
    }));
  };

  const handleBrowseThreadProject = async () => {
    setProjectMenuOpen(false);
    if (isStreaming || isInitializing) return;
    try {
      const picked = await pickWorkspaceFolder(effectiveFocusedProject || workspaceDir || undefined);
      if (!picked) return;
      setCustomProjectDirs((prev) => (prev.includes(picked) ? prev : [...prev, picked]));
      if (currentSessionId) {
        updateThread(currentSessionId, (t) => ({
          ...t,
          focusedProjectDir: picked,
          focusDirty: true,
        }));
      }
    } catch {
      // ignore cancelled dialog
    }
  };

  // Close thread history popover when clicking outside
  useEffect(() => {
    if (!historyOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (historyMenuRef.current && !historyMenuRef.current.contains(e.target as Node)) {
        setHistoryOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [historyOpen]);

  const fetchSessions = async (
    dir: string,
    expectedCtxKey?: string,
    overrideScope?: "workspace" | "all"
  ): Promise<AcpSessionSummary[]> => {
    const ctxKey = expectedCtxKey ?? activeContextKeyRef.current;
    const scope = overrideScope ?? historyScopeRef.current;
    if (!dir && scope !== "all") {
      if (activeContextKeyRef.current === ctxKey) setSessions([]);
      return [];
    }
    setHistoryLoading(true);
    try {
      const list = await acpListSessions(dir, openProjectsRef.current, scope === "all");
      if (activeContextKeyRef.current !== ctxKey) return [];
      // Merge active/in-memory non-empty threads and sanitize backend titles so legacy
      // [Focus project: ...] / @[...] headers never pollute History or open tab titles.
      const byId = new Map<string, AcpSessionSummary>();
      for (const s of list) {
        const memThread = threadsByIdRef.current[s.sessionId];
        const savedTitle = getSavedThreadTitle(s.sessionId);
        const sanitized = sanitizeThreadTitle(s.title);
        const memTitle =
          memThread?.title && !isPlaceholderThreadTitle(memThread.title)
            ? sanitizeThreadTitle(memThread.title)
            : "";
        const resolvedTitle = savedTitle || sanitized || memTitle || "Untitled thread";
        byId.set(s.sessionId, { ...s, title: resolvedTitle });
      }
      const curOpenIds = new Set(openThreadIdsRef.current);
      for (const [sid, t] of Object.entries(threadsByIdRef.current)) {
        if (!curOpenIds.has(sid)) continue;
        const hasRealMessages = t.messages.some((m) => m.role === "user" || m.role === "assistant");
        if (!hasRealMessages && !t.isStreaming) continue;
        if (!byId.has(sid)) {
          const savedTitle = getSavedThreadTitle(sid);
          const cleanMem = sanitizeThreadTitle(t.title);
          byId.set(sid, {
            sessionId: sid,
            cwd: t.workspaceDir || dir,
            title: savedTitle || cleanMem || "Untitled thread",
            updatedAt: new Date(t.lastAccessedAt || Date.now()).toISOString(),
          });
        }
      }
      const sorted = sortSessionsNewest(Array.from(byId.values()));
      setSessions(sorted);
      // Only sync official clean titles into threads that still have a placeholder/polluted title
      setThreadsById((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const s of sorted) {
          const t = next[s.sessionId];
          if (
            t &&
            s.title &&
            !isPlaceholderThreadTitle(s.title) &&
            (isPlaceholderThreadTitle(t.title) || !sanitizeThreadTitle(t.title))
          ) {
            if (t.title !== s.title) {
              next[s.sessionId] = { ...t, title: s.title };
              changed = true;
            }
          }
        }
        return changed ? next : prev;
      });
      return sorted;
    } catch {
      // ignore transient list failures
      return [];
    } finally {
      if (activeContextKeyRef.current === ctxKey) {
        setHistoryLoading(false);
      }
    }
  };

  // Native macOS Finder drag-and-drop via Tauri 2 webview event (scoped to AgentPanel bounds)
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    const isInsidePanel = (pos: { x: number; y: number } | undefined) => {
      if (!pos || !panelRef.current) return false;
      const { x, y } = dragDropPositionToCss(pos);
      const rect = panelRef.current.getBoundingClientRect();
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    };
    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "enter" || event.payload.type === "over") {
          setIsDragOver(isInsidePanel(event.payload.position));
        } else if (event.payload.type === "drop") {
          const inside = isInsidePanel(event.payload.position);
          setIsDragOver(false);
          if (inside && event.payload.paths?.length) {
            addAttachedPaths(event.payload.paths);
            textareaRef.current?.focus();
          }
        } else {
          setIsDragOver(false);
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
  }, []);

  const providerLabel =
    provider === "codex" ? "Codex" : provider === "claude" ? "Claude" : "Antigravity";

  const restoreSessionFromHistory = async (
    dir: string,
    sess: AcpSessionSummary,
    fallbackModelId: string,
    replaceTabId?: string
  ) => {
    const ctxKey = activeContextKeyRef.current;
    const isMultiProjectCommonRoot =
      openProjectsRef.current.length > 1 &&
      dir === workspaceDirRef.current &&
      !openProjectsRef.current.includes(dir);
    const restoredFocus = dir
      ? isMultiProjectCommonRoot
        ? activeProjectDirRef.current || openProjectsRef.current[0] || ""
        : dir
      : activeProjectDirRef.current || openProjectsRef.current[0] || "";
    const initialTitle =
      getSavedThreadTitle(sess.sessionId) || sanitizeThreadTitle(sess.title) || "Thread";
    const placeholder = createEmptyThread(
      sess.sessionId,
      fallbackModelId,
      initialTitle,
      undefined,
      dir,
      restoredFocus
    );
    placeholder.isLoadingHistory = true;

    setThreadsById((prev) => {
      const next = { ...prev, [sess.sessionId]: placeholder };
      if (replaceTabId && replaceTabId !== sess.sessionId && !next[replaceTabId]?.isStreaming) {
        delete next[replaceTabId];
      }
      return next;
    });
    setOpenThreadIds((prev) => {
      if (prev.includes(sess.sessionId)) {
        return replaceTabId && replaceTabId !== sess.sessionId
          ? prev.filter((id) => id !== replaceTabId)
          : prev;
      }
      if (replaceTabId && prev.includes(replaceTabId)) {
        return prev.map((id) => (id === replaceTabId ? sess.sessionId : id));
      }
      return [sess.sessionId, ...prev];
    });
    setCurrentSessionId(sess.sessionId);
    activeSessionIdRef.current = sess.sessionId;

    replayingSessionsRef.current.add(sess.sessionId);
    replayAssistantBySessionRef.current[sess.sessionId] = null;
    replayMsgCountBySessionRef.current[sess.sessionId] = 0;

    try {
      const preferredModel =
        fallbackModelId || defaultModelIdRef.current || getSavedModelId(providerRef.current) || "";
      const info = await acpLoadSession(dir, sess.sessionId, preferredModel || null);
      flushPendingDeltas();
      const loadedCount = replayMsgCountBySessionRef.current[sess.sessionId] || 0;
      updateThread(sess.sessionId, (t) => {
        const cleanedMessages =
          loadedCount === 0 && t.messages.length === 0
            ? [
                {
                  id: `sys-${Date.now()}`,
                  role: "system" as const,
                  text: `Loaded thread: ${initialTitle}`,
                },
              ]
            : hydrateCheckpointsForMessages(sess.sessionId, t.messages).map((m) =>
                m.role === "user"
                  ? { ...m, text: stripInjectedPromptMetadata(m.text) || "(Attached context)" }
                  : m
              );

        const firstCleanUser = cleanedMessages.find(
          (m) => m.role === "user" && m.text.trim() && m.text !== "(Attached context)"
        );
        const saved = getSavedThreadTitle(sess.sessionId);
        const derived = firstCleanUser ? sanitizeThreadTitle(firstCleanUser.text) : "";
        const bestTitle = saved || (derived && !isPlaceholderThreadTitle(derived) ? derived : t.title);
        if (!saved && derived && !isPlaceholderThreadTitle(derived)) {
          saveThreadTitle(sess.sessionId, derived);
        }

        return {
          ...t,
          title: bestTitle || t.title,
          isLoadingHistory: false,
          lastAccessedAt: Date.now(),
          modelId: info.currentModelId || t.modelId,
          messages: cleanedMessages,
        };
      });
      if (activeContextKeyRef.current !== ctxKey) return;
      if (info.models.length > 0) setModels(info.models);
      if (info.tierName) setTierName(info.tierName);
    } catch (err) {
      updateThread(sess.sessionId, (t) => ({
        ...t,
        isLoadingHistory: false,
        errorMsg: String(err),
      }));
    } finally {
      replayingSessionsRef.current.delete(sess.sessionId);
      delete replayAssistantBySessionRef.current[sess.sessionId];
      delete replayMsgCountBySessionRef.current[sess.sessionId];
    }
  };

  const makeCtxKey = (prov: AgentProvider) => prov;

  // Continuously persist active provider's view state into contextViewsRef
  useEffect(() => {
    const key = activeContextKeyRef.current;
    if (!key || status !== "ready" || openThreadIds.length === 0) return;
    const prev = contextViewsRef.current[key];
    const currentThreadDir =
      (currentSessionId ? threadsById[currentSessionId]?.workspaceDir : "") ||
      prev?.workspaceDir ||
      workspaceDir;
    contextViewsRef.current[key] = {
      provider,
      workspaceDir: currentThreadDir,
      openThreadIds,
      currentSessionId,
      models,
      defaultModelId,
      tierName,
      isAuthenticated,
      sessions,
      connLabel: prev?.connLabel || `${providerLabel}`,
    };
  }, [
    provider,
    workspaceDir,
    status,
    openThreadIds,
    currentSessionId,
    threadsById,
    models,
    defaultModelId,
    tierName,
    isAuthenticated,
    sessions,
    providerLabel,
  ]);

  const connectAcp = async (
    dir: string,
    targetProvider: AgentProvider = provider,
    forceRestart = false
  ) => {
    if (!dir) {
      activeContextKeyRef.current = "";
      setStatus("idle");
      setIsAuthenticated(true);
      setModels([]);
      setDefaultModelId("");
      defaultModelIdRef.current = "";
      setTierName("");
      setCurrentSessionId("");
      activeSessionIdRef.current = "";
      setOpenThreadIds([]);
      setSessions([]);
      if (lastEmittedQuotaKeyRef.current !== "null") {
        lastEmittedQuotaKeyRef.current = "null";
        onModelQuotaChange(null);
      }
      onConnectionChange(false, "Select a project");
      return;
    }

    const ctxKey = makeCtxKey(targetProvider);
    activeContextKeyRef.current = ctxKey;
    setGlobalError(null);
    setHistoryOpen(false);
    setModelMenuOpen(false);

    // If we already have a live view cached for this provider and not forcing restart,
    // restore it instantaneously while keeping all threads running undisturbed!
    const savedModelId = getSavedModelId(targetProvider);
    const cached = !forceRestart ? contextViewsRef.current[ctxKey] : undefined;
    if (cached && cached.openThreadIds.length > 0) {
      const effectiveDir = cached.workspaceDir || dir;
      const effectiveDefault = resolvePreferredModelId(
        cached.models,
        savedModelId,
        cached.defaultModelId
      );
      setModels(cached.models);
      setDefaultModelId(effectiveDefault);
      defaultModelIdRef.current = effectiveDefault;
      setTierName(cached.tierName);
      setIsAuthenticated(cached.isAuthenticated);
      setOpenThreadIds(cached.openThreadIds);
      setCurrentSessionId(cached.currentSessionId);
      activeSessionIdRef.current = cached.currentSessionId;
      setSessions(cached.sessions);
      setStatus("ready");
      onConnectionChange(cached.isAuthenticated, cached.connLabel);
      try {
        await acpStart(
          effectiveDir,
          autoApprove,
          targetProvider,
          false,
          effectiveDefault || savedModelId
        );
        if (activeContextKeyRef.current !== ctxKey) return;
        void fetchSessions(effectiveDir, ctxKey);
        return;
      } catch {
        // Backend process died — clear stale cache and fall through to reconnect
        delete contextViewsRef.current[ctxKey];
        if (activeContextKeyRef.current !== ctxKey) return;
      }
    }

    // Clear visible threads/draft from the previous provider while connecting so state never bleeds across providers
    setOpenThreadIds([]);
    setCurrentSessionId("");
    activeSessionIdRef.current = "";
    setStatus("connecting");
    onConnectionChange(
      false,
      targetProvider === "codex"
        ? "Connecting Codex..."
        : targetProvider === "claude"
          ? "Connecting Claude..."
          : "Connecting agy..."
    );
    try {
      const info = await acpStart(dir, autoApprove, targetProvider, forceRestart, savedModelId);
      // Guard against stale async completion if user switched away quickly
      if (activeContextKeyRef.current !== ctxKey) return;

      const initModelId = resolvePreferredModelId(
        info.models,
        info.currentModelId,
        savedModelId,
        info.models[0]?.modelId
      );
      setModels(info.models);
      setDefaultModelId(initModelId);
      defaultModelIdRef.current = initModelId;
      setTierName(info.tierName || "");
      setIsAuthenticated(info.authenticated);
      setStatus("ready");

      const initThread = createEmptyThread(
        info.sessionId,
        initModelId,
        "New thread",
        `${info.agentName} ${info.agentVersion} • ${pathBasename(dir)}`.trim(),
        dir
      );
      initThread.usage = {
        used: 0,
        size: targetProvider === "codex" ? 272000 : targetProvider === "claude" ? 200000 : 1048576,
      };

      // Merge into global threadsById (never wipe background running threads in other projects/providers!)
      setThreadsById((prev) => ({
        ...prev,
        [info.sessionId]: prev[info.sessionId] && !forceRestart ? prev[info.sessionId] : initThread,
      }));
      setOpenThreadIds([info.sessionId]);
      migrateSessionDraft("__default__", info.sessionId);
      setCurrentSessionId(info.sessionId);
      activeSessionIdRef.current = info.sessionId;
      const connLabel = info.authenticated
        ? `${info.agentName} ${info.agentVersion}`.trim()
        : `${info.agentName} (Chưa đăng nhập)`;
      contextViewsRef.current[ctxKey] = {
        provider: targetProvider,
        workspaceDir: dir,
        openThreadIds: [info.sessionId],
        currentSessionId: info.sessionId,
        models: info.models,
        defaultModelId: initModelId,
        tierName: info.tierName || "",
        isAuthenticated: info.authenticated,
        sessions: [],
        connLabel,
      };
      onConnectionChange(info.authenticated, connLabel);

      const list = await fetchSessions(dir, ctxKey);
      if (activeContextKeyRef.current !== ctxKey) return;
      // Auto-restore the user's last active thread if WebView reloaded or reconnected
      const savedSid = getSavedThreadId(dir, targetProvider);
      if (savedSid && savedSid !== info.sessionId) {
        const match = list.find((s) => s.sessionId === savedSid);
        if (match && providerRef.current === targetProvider) {
          migrateSessionDraft(info.sessionId, match.sessionId);
          void restoreSessionFromHistory(dir, match, initModelId);
        }
      }
    } catch (err) {
      if (activeContextKeyRef.current !== ctxKey) return;
      setStatus("error");
      setIsAuthenticated(false);
      setGlobalError(String(err));
      onConnectionChange(
        false,
        targetProvider === "codex"
          ? "Codex Error"
          : targetProvider === "claude"
            ? "Claude Error"
            : "ACP Error"
      );
    }
  };

  useEffect(() => {
    const isReconnect = reconnectTrigger !== lastReconnectSeqRef.current;
    const isApproveChanged = autoApprove !== lastAutoApproveRef.current;
    const isProviderChanged = provider !== lastProviderRef.current;
    lastReconnectSeqRef.current = reconnectTrigger;
    lastAutoApproveRef.current = autoApprove;
    lastProviderRef.current = provider;

    // Clicking files/folders in another project must NEVER hide or hijack an active thread!
    // Only connect when: (1) initial connect with no open threads yet, (2) provider switched,
    // or (3) explicit reconnect / autoApprove toggle.
    if (!isReconnect && !isApproveChanged && !isProviderChanged) {
      if (activeContextKeyRef.current === provider && openThreadIdsRef.current.length > 0) {
        return;
      }
    }

    const activeThreadDir = activeSessionIdRef.current
      ? threadsByIdRef.current[activeSessionIdRef.current]?.workspaceDir
      : "";
    const targetDir =
      isReconnect || isApproveChanged
        ? activeThreadDir || workspaceDir
        : workspaceDir || activeThreadDir;
    void connectAcp(targetDir, provider, isReconnect || isApproveChanged);
  }, [workspaceDir, reconnectTrigger, provider, autoApprove]);

  // Multiplexed ACP event listener — routes updates by payload.sessionId for concurrent threads
  useEffect(() => {
    let disposed = false;
    let unlistenUpdate: (() => void) | null = null;
    let unlistenDisconnect: (() => void) | null = null;

    const queueDelta = (sid: string, msgId: string, field: "text" | "thoughts", chunk: string) => {
      const byMsg = pendingDeltasRef.current[sid] || (pendingDeltasRef.current[sid] = {});
      const entry = byMsg[msgId] || (byMsg[msgId] = { text: "", thoughts: "" });
      entry[field] += chunk;
      scheduleDeltaFlush();
    };

    const setup = async () => {
      try {
      const fnUpdate = await onAcpUpdate((payload: AcpUpdatePayload) => {
        const upd = payload.update;
        if (!upd) return;
        const sid = payload.sessionId || activeSessionIdRef.current;
        if (!sid) return;

        if (upd.sessionUpdate === "usage_update" && typeof upd.used === "number") {
          const nextUsage = { used: upd.used, size: upd.size || 1048576 };
          setThreadsById((prev) => {
            const t = prev[sid];
            if (!t) return prev;
            if (t.usage && t.usage.used === nextUsage.used && t.usage.size === nextUsage.size) {
              return prev;
            }
            return { ...prev, [sid]: { ...t, usage: nextUsage } };
          });
          return;
        }

        // Historical replay via ACP session/load
        if (replayingSessionsRef.current.has(sid)) {
          if (upd.sessionUpdate === "user_message_chunk" && upd.content?.text) {
            flushPendingDeltas();
            const chunk = upd.content.text;
            replayAssistantBySessionRef.current[sid] = null;
            replayMsgCountBySessionRef.current[sid] =
              (replayMsgCountBySessionRef.current[sid] || 0) + 1;

            setThreadsById((prev) => {
              const t = prev[sid];
              if (!t) return prev;
              const last = t.messages[t.messages.length - 1];
              const nextMessages: ChatMessage[] =
                last && last.role === "user"
                  ? [...t.messages.slice(0, -1), { ...last, text: last.text + chunk }]
                  : [
                      ...t.messages,
                      {
                        id: `ru-${Date.now()}-${t.messages.length}`,
                        role: "user",
                        text: chunk,
                      },
                    ];
              return { ...prev, [sid]: { ...t, messages: nextMessages } };
            });
            return;
          }

          if (
            upd.sessionUpdate === "agent_thought_chunk" ||
            upd.sessionUpdate === "agent_message_chunk" ||
            upd.sessionUpdate === "tool_call" ||
            upd.sessionUpdate === "tool_call_update" ||
            upd.sessionUpdate === "plan"
          ) {
            let assistId = replayAssistantBySessionRef.current[sid];
            let createdNow = false;
            if (!assistId) {
              assistId = `ra-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
              replayAssistantBySessionRef.current[sid] = assistId;
              createdNow = true;
            }
            const targetReplayId = assistId;
            replayMsgCountBySessionRef.current[sid] =
              (replayMsgCountBySessionRef.current[sid] || 0) + 1;

            if (
              !createdNow &&
              (upd.sessionUpdate === "agent_message_chunk" ||
                upd.sessionUpdate === "agent_thought_chunk") &&
              upd.content?.text
            ) {
              queueDelta(
                sid,
                targetReplayId,
                upd.sessionUpdate === "agent_thought_chunk" ? "thoughts" : "text",
                upd.content.text
              );
              return;
            }

            flushPendingDeltas();
            setThreadsById((prev) => {
              const t = prev[sid];
              if (!t) return prev;
              const exists = t.messages.some((m) => m.id === targetReplayId);
              const baseList = exists
                ? t.messages
                : [
                    ...t.messages,
                    {
                      id: targetReplayId,
                      role: "assistant" as const,
                      text: "",
                      thoughts: "",
                      tools: [],
                    },
                  ];

              const nextMessages = baseList.map((m) => {
                if (m.id !== targetReplayId) return m;
                if (upd.sessionUpdate === "agent_thought_chunk" && upd.content?.text) {
                  return { ...m, thoughts: (m.thoughts || "") + upd.content.text };
                }
                if (upd.sessionUpdate === "agent_message_chunk" && upd.content?.text) {
                  return { ...m, text: m.text + upd.content.text };
                }
                if (upd.sessionUpdate === "plan") {
                  const planEntries = normalizePlanEntries(upd.entries);
                  if (planEntries) {
                    return { ...m, plan: planEntries };
                  }
                  return m;
                }
                if (
                  (upd.sessionUpdate === "tool_call" ||
                    upd.sessionUpdate === "tool_call_update") &&
                  upd.toolCallId
                ) {
                  const extractedPlan = extractPlanFromRawInput(upd.rawInput);
                  const callId = upd.toolCallId;
                  const existing = m.tools || [];
                  const found = existing.find((tool) => tool.id === callId);
                  const nextTools = found
                    ? existing.map((tool) =>
                        tool.id === callId
                          ? {
                              ...tool,
                              title: upd.title || tool.title,
                              status: upd.status || tool.status,
                              kind: upd.kind || tool.kind,
                            }
                          : tool
                      )
                    : [
                        ...existing,
                        {
                          id: callId,
                          title: upd.title || upd.kind || "Tool call",
                          status: upd.status || "completed",
                          kind: upd.kind,
                        },
                      ];
                  return {
                    ...m,
                    tools: nextTools,
                    ...(extractedPlan ? { plan: extractedPlan } : {}),
                  };
                }
                return m;
              });
              return { ...prev, [sid]: { ...t, messages: nextMessages } };
            });
          }
          return;
        }

        // Live streaming route to the exact thread's active assistant message (batched via rAF)
        const targetId = activeAssistantBySessionRef.current[sid];
        if (!targetId) return;

        if (upd.sessionUpdate === "agent_thought_chunk" && upd.content?.text) {
          queueDelta(sid, targetId, "thoughts", upd.content.text);
        } else if (upd.sessionUpdate === "agent_message_chunk" && upd.content?.text) {
          queueDelta(sid, targetId, "text", upd.content.text);
        } else if (upd.sessionUpdate === "plan") {
          const planEntries = normalizePlanEntries(upd.entries);
          if (planEntries) {
            setThreadsById((prev) => {
              const t = prev[sid];
              if (!t) return prev;
              return {
                ...prev,
                [sid]: {
                  ...t,
                  messages: t.messages.map((m) =>
                    m.id === targetId ? { ...m, plan: planEntries } : m
                  ),
                },
              };
            });
          }
        } else if (
          (upd.sessionUpdate === "tool_call" || upd.sessionUpdate === "tool_call_update") &&
          upd.toolCallId
        ) {
          const callId = upd.toolCallId;
          const extractedPlan = extractPlanFromRawInput(upd.rawInput);
          setThreadsById((prev) => {
            const t = prev[sid];
            if (!t) return prev;
            return {
              ...prev,
              [sid]: {
                ...t,
                messages: t.messages.map((m) => {
                  if (m.id !== targetId) return m;
                  const existing = m.tools || [];
                  const found = existing.find((tool) => tool.id === callId);
                  const nextTools = found
                    ? existing.map((tool) =>
                        tool.id === callId
                          ? {
                              ...tool,
                              title: upd.title || tool.title,
                              status: upd.status || tool.status,
                              kind: upd.kind || tool.kind,
                            }
                          : tool
                      )
                    : [
                        ...existing,
                        {
                          id: callId,
                          title: upd.title || upd.kind || "Tool call",
                          status: upd.status || "in_progress",
                          kind: upd.kind,
                        },
                      ];
                  return {
                    ...m,
                    tools: nextTools,
                    ...(extractedPlan ? { plan: extractedPlan } : {}),
                  };
                }),
              },
            };
          });
        }
      });

      if (disposed) {
        fnUpdate();
        return;
      }
      unlistenUpdate = fnUpdate;

      const fnDisconnect = await onAcpDisconnected((payload) => {
        flushPendingDeltas();
        const disconnectedSid = payload?.sessionId;
        const disconnectedProv = payload?.provider;
        if (disconnectedSid) {
          // Only mark this specific parallel worker thread as interrupted; keep other threads running
          streamingSessionsRef.current.delete(disconnectedSid);
          delete activeAssistantBySessionRef.current[disconnectedSid];
          delete queueBySessionRef.current[disconnectedSid];
          setThreadsById((prev) => {
            const t = prev[disconnectedSid];
            if (!t) return prev;
            return {
              ...prev,
              [disconnectedSid]: {
                ...t,
                isStreaming: false,
                queue: [],
                errorMsg: "Thread worker disconnected (gửi tin nhắn mới để tự kết nối lại).",
              },
            };
          });
          return;
        }
        // Ignore untagged disconnects from spare Antigravity control workers
        if (disconnectedProv === "antigravity") {
          return;
        }
        // Provider-scoped disconnect (Codex/Claude): never stop threads of another provider
        const affectedSids = new Set<string>();
        if (disconnectedProv) {
          const ctx = contextViewsRef.current[disconnectedProv];
          if (ctx) {
            for (const sid of ctx.openThreadIds) affectedSids.add(sid);
            if (ctx.currentSessionId) affectedSids.add(ctx.currentSessionId);
          }
          if (providerRef.current === disconnectedProv) {
            for (const sid of openThreadIdsRef.current) affectedSids.add(sid);
            if (activeSessionIdRef.current) affectedSids.add(activeSessionIdRef.current);
          }
        } else {
          for (const sid of Object.keys(threadsByIdRef.current)) affectedSids.add(sid);
        }
        for (const sid of affectedSids) {
          streamingSessionsRef.current.delete(sid);
          delete activeAssistantBySessionRef.current[sid];
          delete queueBySessionRef.current[sid];
        }
        setThreadsById((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const sid of affectedSids) {
            const t = next[sid];
            if (t && (t.isStreaming || t.queue.length > 0)) {
              next[sid] = { ...t, isStreaming: false, queue: [] };
              changed = true;
            }
          }
          return changed ? next : prev;
        });
        if (!disconnectedProv || providerRef.current === disconnectedProv) {
          setStatus("error");
          onConnectionChange(false, `${disconnectedProv === "codex" ? "Codex" : "ACP"} Disconnected`);
        }
      });

      if (disposed) {
        fnDisconnect();
        return;
      }
      unlistenDisconnect = fnDisconnect;
      } catch (err) {
        if (!disposed) {
          setGlobalError(`ACP listener setup failed: ${String(err)}`);
        }
      }
    };

    void setup();

    return () => {
      disposed = true;
      unlistenUpdate?.();
      unlistenDisconnect?.();
      if (deltaFlushTimerRef.current !== null) {
        window.clearTimeout(deltaFlushTimerRef.current);
        deltaFlushTimerRef.current = null;
      }
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, [flushPendingDeltas, scheduleDeltaFlush, onConnectionChange]);

  const scrollToBottomNow = useCallback((smooth = false) => {
    if (scrollNowRaf1Ref.current !== null) {
      cancelAnimationFrame(scrollNowRaf1Ref.current);
      scrollNowRaf1Ref.current = null;
    }
    if (scrollNowRaf2Ref.current !== null) {
      cancelAnimationFrame(scrollNowRaf2Ref.current);
      scrollNowRaf2Ref.current = null;
    }
    scrollNowRaf1Ref.current = requestAnimationFrame(() => {
      scrollNowRaf1Ref.current = null;
      scrollNowRaf2Ref.current = requestAnimationFrame(() => {
        scrollNowRaf2Ref.current = null;
        const el = messagesContainerRef.current;
        if (el) {
          if (smooth) {
            el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
          } else {
            el.scrollTop = el.scrollHeight;
          }
          setShowScrollBottom(false);
        }
      });
    });
  }, []);

  const handleMessagesScroll = useCallback(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowScrollBottom(dist > 140);
  }, []);

  // Force auto-scroll to bottom when switching thread tabs, finishing history load, or reopening chat panel
  useEffect(() => {
    if (!isVisible) return;
    scrollToBottomNow();
  }, [currentSessionId, isLoadingHistory, isVisible, scrollToBottomNow]);

  // Smooth-free auto-scroll throttled via rAF — avoids WebKit layout thrashing during streaming
  const msgCount = messages.length;
  const lastMsgTextLen = messages[msgCount - 1]?.text.length ?? 0;

  useEffect(() => {
    if (!isVisible) return;
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current);
    }
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = messagesContainerRef.current;
      if (!el) return;
      const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distFromBottom > 180 && msgCount > 2) return;
      el.scrollTop = el.scrollHeight;
    });
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, [isVisible, msgCount, lastMsgTextLen]);

  // Cmd+L explicitly attaches active file + line range and focuses chat input
  useEffect(() => {
    if (queuedContextRef && queuedContextRef.seq !== lastContextSeqRef.current) {
      lastContextSeqRef.current = queuedContextRef.seq;
      setLineRefs((prev) => {
        const key = `${queuedContextRef.path}:${queuedContextRef.lineRange}`;
        if (prev.some((r) => `${r.path}:${r.lineRange}` === key)) return prev;
        return [...prev, queuedContextRef];
      });
      scheduleFocusTextarea();
    }
  }, [queuedContextRef, scheduleFocusTextarea]);

  // Attach file directly from ImageViewer / Editor
  useEffect(() => {
    if (queuedAttachPath && queuedAttachPath.seq !== lastAttachSeqRef.current) {
      lastAttachSeqRef.current = queuedAttachPath.seq;
      addAttachedPaths([queuedAttachPath.path]);
      scheduleFocusTextarea();
    }
  }, [queuedAttachPath, scheduleFocusTextarea]);

  const dispatchPromptToSession = async (sessionId: string, item: QueuedPromptItem) => {
    if (!sessionId) return;

    const refPrefixes = item.refs.map((r) => `@[${r.path}:${r.lineRange}]`);
    const skillIds = (item.skills || []).map((s) => `/${s.id}`);
    const baseText =
      item.rawPrompt.trim() ||
      (skillIds.length > 0
        ? `Apply skill ${skillIds.join(", ")}.`
        : "Please inspect the attached file(s).");
    const existingThread = threadsByIdRef.current[sessionId];
    const priorUserCount = existingThread
      ? existingThread.messages.filter((m) => m.role === "user").length
      : 0;
    const isFirstUserTurn = priorUserCount === 0;
    const focusDir =
      existingThread && existingThread.focusedProjectDir !== undefined
        ? existingThread.focusedProjectDir
        : openProjectsRef.current.length === 1
          ? openProjectsRef.current[0]
          : activeProjectDirRef.current || openProjectsRef.current[0] || "";
    const focusChangedMidThread =
      !isFirstUserTurn &&
      (Boolean(existingThread?.focusDirty) ||
        (existingThread?.lastSentFocusDir !== undefined &&
          existingThread.lastSentFocusDir !== focusDir));

    const contextLines: string[] = [];
    for (const sk of item.skills || []) {
      contextLines.push(
        `[Active Skill /${sk.id}: Read and follow instructions in @[${sk.path}]]`
      );
    }
    if (refPrefixes.length > 0) {
      contextLines.push(refPrefixes.join(" "));
    }
    if (isFirstUserTurn) {
      if (focusDir) {
        contextLines.push(
          openProjectsRef.current.length > 1
            ? `[Focus project: ${focusDir} | Open workspace folders: ${openProjectsRef.current.join(", ")}]`
            : `[Focus project: ${focusDir}]`
        );
      } else if (openProjectsRef.current.length > 1) {
        contextLines.push(`[Open workspace folders: ${openProjectsRef.current.join(", ")}]`);
      }
    } else if (focusChangedMidThread && focusDir) {
      contextLines.push(`[Focus project: ${focusDir}]`);
    }

    // Keep the user's actual prompt on line 1 so Antigravity/Codex/Claude generate clean history titles
    const finalPrompt =
      contextLines.length > 0
        ? `${baseText}\n\n[MatchBox Context]\n${contextLines.join("\n")}`
        : baseText;

    const userMsgId = `u-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const userDisplayText =
      item.rawPrompt.trim() ||
      (skillIds.length > 0 ? skillIds.join(" ") : "(Attached files)");
    const shortTitle = item.rawPrompt.trim() ? deriveShortTitle(item.rawPrompt) : "";
    if (isFirstUserTurn && shortTitle && !isPlaceholderThreadTitle(shortTitle)) {
      saveThreadTitle(sessionId, shortTitle);
    }

    const userMsg: ChatMessage = {
      id: userMsgId,
      role: "user",
      text: userDisplayText,
      attachments: item.attachmentLabels.length > 0 ? item.attachmentLabels : undefined,
      attachmentTargets: item.attachmentTargets.length > 0 ? item.attachmentTargets : undefined,
    };
    const assistantId = `a-${Date.now() + 1}-${Math.random().toString(36).slice(2, 5)}`;
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: "assistant",
      text: "",
      thoughts: "",
      tools: [],
    };

    // Render user message & streaming state IMMEDIATELY (0ms) so the prompt never disappears
    streamingSessionsRef.current.add(sessionId);
    activeAssistantBySessionRef.current[sessionId] = assistantId;
    setSavedThreadId(workspaceDirRef.current, providerRef.current, sessionId);

    updateThread(sessionId, (t) => ({
      ...t,
      focusedProjectDir: t.focusedProjectDir !== undefined ? t.focusedProjectDir : focusDir,
      lastSentFocusDir: focusDir,
      focusDirty: false,
      title: isPlaceholderThreadTitle(t.title) && shortTitle ? shortTitle : t.title,
      messages: [...t.messages, userMsg, assistantMsg],
      isStreaming: true,
      hasUnreadDone: false,
      errorMsg: null,
      lastAccessedAt: Date.now(),
    }));
    if (activeSessionIdRef.current === sessionId) {
      scrollToBottomNow();
    }

    // Scope checkpoint strictly to the focused project repo when set.
    const checkpointRoots = focusDir
      ? [focusDir]
      : Array.from(
          new Set(
            [
              existingThread?.workspaceDir,
              workspaceDirRef.current,
              ...openProjectsRef.current,
            ].filter((d): d is string => Boolean(d && d.trim()))
          )
        );
    if (checkpointRoots.length > 0) {
      try {
        const capturedCheckpoints = await gitCreateCheckpoints(checkpointRoots);
        if (capturedCheckpoints.length > 0) {
          saveSessionCheckpoint(sessionId, priorUserCount, userDisplayText, capturedCheckpoints);
          updateThread(sessionId, (t) => ({
            ...t,
            messages: t.messages.map((m) =>
              m.id === userMsgId ? { ...m, checkpoints: capturedCheckpoints } : m
            ),
          }));
        }
      } catch {
        // non-git workspace or git unavailable — gracefully skip checkpoint
      }
    }

    const inlineImgs: InlineImageAttachment[] = item.images.map((img) => ({
      mimeType: img.mimeType,
      dataBase64: img.dataBase64,
    }));
    const effectiveCwd = focusDir || existingThread?.workspaceDir || workspaceDirRef.current;

    try {
      await acpPrompt(finalPrompt, item.files, inlineImgs, sessionId, effectiveCwd);
    } catch (err) {
      flushPendingDeltas();
      updateThread(sessionId, (t) => ({
        ...t,
        messages: t.messages.map((m) =>
          m.id === assistantId
            ? { ...m, text: m.text || `Error: ${String(err)}` }
            : m
        ),
      }));
    } finally {
      flushPendingDeltas();
      streamingSessionsRef.current.delete(sessionId);
      delete activeAssistantBySessionRef.current[sessionId];

      const settleTools = (msgs: ChatMessage[]) =>
        msgs.map((m) =>
          m.id === assistantId && m.tools?.some((tl) => tl.status !== "completed" && tl.status !== "failed")
            ? {
                ...m,
                tools: m.tools.map((tl) =>
                  tl.status !== "completed" && tl.status !== "failed"
                    ? { ...tl, status: "completed" }
                    : tl
                ),
              }
            : m
        );

      // Auto-drain next queued message for this thread (Antigravity-style follow-up queue)
      const pendingQueue = queueBySessionRef.current[sessionId] || [];
      if (pendingQueue.length > 0 && pendingQueue[0].id !== editingQueueIdRef.current) {
        const [nextItem, ...rest] = pendingQueue;
        queueBySessionRef.current[sessionId] = rest;
        updateThread(sessionId, (t) => ({
          ...t,
          messages: settleTools(t.messages),
          isStreaming: true,
          queue: rest,
        }));
        onAgentTurnCompleteRef.current();
        void dispatchPromptToSession(sessionId, nextItem);
      } else {
        updateThread(sessionId, (t) => ({
          ...t,
          messages: settleTools(t.messages),
          isStreaming: false,
          hasUnreadDone: activeSessionIdRef.current !== sessionId,
        }));
        onAgentTurnCompleteRef.current();
        void fetchSessions(workspaceDirRef.current);
      }
    }
  };

  const enqueueOrSendPrompt = (
    sessionId: string,
    rawPrompt: string,
    refsToSend: LineContextRef[] = [],
    filesToSend: string[] = [],
    imagesToSend: PastedImageItem[] = [],
    skillsToSend: SelectedSkillRef[] = []
  ) => {
    if (
      (!rawPrompt.trim() &&
        refsToSend.length === 0 &&
        filesToSend.length === 0 &&
        imagesToSend.length === 0 &&
        skillsToSend.length === 0) ||
      status !== "ready" ||
      !sessionId
    ) {
      return;
    }

    const pendingInit = pendingClearPromiseRef.current[sessionId];
    if (pendingInit) {
      void pendingInit.then((realSid) => {
        if (realSid) {
          enqueueOrSendPrompt(
            realSid,
            rawPrompt,
            refsToSend,
            filesToSend,
            imagesToSend,
            skillsToSend
          );
        }
      });
      return;
    }

    const savedPasted = imagesToSend.filter((img) => Boolean(img.absPath));
    const unsavedPasted = imagesToSend.filter((img) => !img.absPath);
    const effectiveFiles = [...filesToSend];
    for (const img of savedPasted) {
      if (img.absPath && !effectiveFiles.includes(img.absPath)) {
        effectiveFiles.push(img.absPath);
      }
    }

    const attachmentTargets: ChatAttachmentTarget[] = [
      ...skillsToSend.map((s) => ({
        label: `/${s.id}`,
        absPath: s.path,
      })),
      ...refsToSend.map((r) => {
        const bounds = parseLineRangeBounds(r.lineRange);
        return {
          label: `${pathBasename(r.path) || r.path}:${r.lineRange}`,
          absPath: r.path,
          line: bounds.line,
          endLine: bounds.endLine,
        };
      }),
      ...filesToSend.map((p) => ({
        label: pathBasename(p) || p,
        absPath: p,
      })),
      ...savedPasted.map((img) => ({
        label: img.name,
        absPath: img.absPath!,
      })),
      ...unsavedPasted.map((img) => ({
        label: img.name,
        imageDataUrl: `data:${img.mimeType};base64,${img.dataBase64}`,
      })),
    ];

    const attachmentLabels = attachmentTargets.map((t) => t.label);

    const item: QueuedPromptItem = {
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      rawPrompt,
      refs: refsToSend,
      files: effectiveFiles,
      images: unsavedPasted,
      skills: skillsToSend,
      attachmentLabels,
      attachmentTargets,
      createdAt: Date.now(),
    };

    // If this thread is currently running, queue the message visibly instead of dropping it
    if (streamingSessionsRef.current.has(sessionId)) {
      const nextQueue = [...(queueBySessionRef.current[sessionId] || []), item];
      queueBySessionRef.current[sessionId] = nextQueue;
      updateThread(sessionId, (t) => ({
        ...t,
        queue: nextQueue,
      }));
      return;
    }

    void dispatchPromptToSession(sessionId, item);
  };

  const enqueueOrSendPromptRef = useRef(enqueueOrSendPrompt);
  enqueueOrSendPromptRef.current = enqueueOrSendPrompt;

  const handleRetryPrompt = useCallback((promptText: string) => {
    const sid = activeSessionIdRef.current;
    if (sid) enqueueOrSendPromptRef.current(sid, promptText);
  }, []);

  const handleRequestRollback = useCallback(
    async (msg: ChatMessage) => {
      if (!msg.checkpoints || msg.checkpoints.length === 0) return;
      setRollbackDialog({
        msgId: msg.id,
        promptText: msg.text,
        checkpoints: msg.checkpoints,
        loading: true,
        restoring: false,
        changes: [],
        selectedPaths: {},
        error: null,
      });
      try {
        const changes = await gitCheckpointDiff(msg.checkpoints);
        if (changes.length === 0) {
          setRollbackDialog(null);
          showRollbackNotice("Không có thay đổi code nào kể từ yêu cầu này.");
          return;
        }
        const selectedPaths: Record<string, boolean> = {};
        for (const ch of changes) {
          selectedPaths[ch.absPath] = true;
        }
        setRollbackDialog((prev) =>
          prev && prev.msgId === msg.id
            ? { ...prev, loading: false, changes, selectedPaths }
            : prev
        );
      } catch (err) {
        setRollbackDialog((prev) =>
          prev && prev.msgId === msg.id
            ? { ...prev, loading: false, error: `Không thể kiểm tra thay đổi: ${String(err)}` }
            : prev
        );
      }
    },
    [showRollbackNotice]
  );

  const isRollbackRepoBusy = useMemo(() => {
    if (!rollbackDialog) return false;
    return runningThreads.some((t) => {
      const tDir = t.focusedProjectDir || t.workspaceDir;
      if (!tDir) return false;
      return rollbackDialog.checkpoints.some((cp) => pathsOverlap(tDir, cp.root));
    });
  }, [rollbackDialog, runningThreads]);

  const handleConfirmRollback = useCallback(async () => {
    if (!rollbackDialog || rollbackDialog.restoring || isRollbackRepoBusy) return;
    const { msgId, checkpoints, changes, selectedPaths } = rollbackDialog;
    const chosenAbsPaths = changes
      .filter((ch) => Boolean(selectedPaths[ch.absPath]))
      .map((ch) => ch.absPath);
    if (chosenAbsPaths.length === 0) return;

    setRollbackDialog((prev) => (prev ? { ...prev, restoring: true, error: null } : null));
    try {
      const res = await gitRestoreCheckpoints(checkpoints, chosenAbsPaths);
      const sid = activeSessionIdRef.current;
      if (sid) {
        updateThread(sid, (t) => ({
          ...t,
          messages: t.messages.map((m) =>
            m.id === msgId ? { ...m, rolledBackAt: Date.now() } : m
          ),
        }));
      }
      setRollbackDialog(null);
      if (onRollbackCompleteRef.current) {
        onRollbackCompleteRef.current(res.absFiles || chosenAbsPaths);
      } else {
        onAgentTurnCompleteRef.current();
      }
      const total = res.restoredCount + res.deletedCount;
      showRollbackNotice(
        `Đã rollback ${total} file (${res.restoredCount} khôi phục, ${res.deletedCount} xoá file mới).`
      );
    } catch (err) {
      setRollbackDialog((prev) =>
        prev
          ? { ...prev, restoring: false, error: `Rollback thất bại: ${String(err)}` }
          : null
      );
    }
  }, [rollbackDialog, isRollbackRepoBusy, showRollbackNotice]);

  useEffect(() => {
    if (
      queuedInlinePrompt &&
      queuedInlinePrompt.seq !== lastInlineSeqRef.current &&
      status === "ready" &&
      currentSessionId
    ) {
      lastInlineSeqRef.current = queuedInlinePrompt.seq;
      enqueueOrSendPrompt(currentSessionId, queuedInlinePrompt.text);
    }
  }, [queuedInlinePrompt, status, currentSessionId]);

  const handleSubmit = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (status !== "ready" || !currentSessionId || threadsByIdRef.current[currentSessionId]?.isInitializing) {
      return;
    }
    if (
      !input.trim() &&
      lineRefs.length === 0 &&
      attachedPaths.length === 0 &&
      pastedImages.length === 0 &&
      selectedSkills.length === 0
    ) {
      return;
    }
    const text = input;
    const refsSnapshot = [...lineRefs];
    const filesSnapshot = [...attachedPaths];
    const imgsSnapshot = [...pastedImages];
    const skillsSnapshot = [...selectedSkills];
    clearSessionDraft(currentSessionId);
    setComposerCaret(0);
    setDismissedSlashToken(null);
    enqueueOrSendPrompt(
      currentSessionId,
      text,
      refsSnapshot,
      filesSnapshot,
      imgsSnapshot,
      skillsSnapshot
    );
  };

  const drainQueueIfIdle = (sessionId: string) => {
    if (!sessionId || streamingSessionsRef.current.has(sessionId)) return;
    const curQueue = queueBySessionRef.current[sessionId] || [];
    if (curQueue.length === 0) return;
    if (curQueue[0].id === editingQueueIdRef.current) return;
    const [nextItem, ...rest] = curQueue;
    queueBySessionRef.current[sessionId] = rest;
    updateThread(sessionId, (t) => ({ ...t, queue: rest }));
    void dispatchPromptToSession(sessionId, nextItem);
  };

  const handleStartEditQueued = (item: QueuedPromptItem) => {
    editingQueueIdRef.current = item.id;
    setEditingQueueId(item.id);
    setEditingQueueText(item.rawPrompt);
  };

  const handleCancelEditQueued = (sessionId: string) => {
    editingQueueIdRef.current = null;
    setEditingQueueId(null);
    setEditingQueueText("");
    drainQueueIfIdle(sessionId);
  };

  const handleSaveEditQueued = (sessionId: string, itemId: string) => {
    const curQueue = queueBySessionRef.current[sessionId] || [];
    const target = curQueue.find((q) => q.id === itemId);
    const trimmed = editingQueueText.trim();
    editingQueueIdRef.current = null;
    setEditingQueueId(null);
    setEditingQueueText("");

    if (!target) return;
    if (
      !trimmed &&
      target.refs.length === 0 &&
      target.files.length === 0 &&
      target.images.length === 0
    ) {
      handleRemoveQueuedItem(sessionId, itemId);
      drainQueueIfIdle(sessionId);
      return;
    }

    const nextQueue = curQueue.map((q) =>
      q.id === itemId ? { ...q, rawPrompt: editingQueueText } : q
    );
    queueBySessionRef.current[sessionId] = nextQueue;
    updateThread(sessionId, (t) => ({ ...t, queue: nextQueue }));
    drainQueueIfIdle(sessionId);
  };

  const handleRemoveQueuedItem = (sessionId: string, itemId: string) => {
    if (editingQueueIdRef.current === itemId) {
      editingQueueIdRef.current = null;
      setEditingQueueId(null);
      setEditingQueueText("");
    }
    const nextQueue = (queueBySessionRef.current[sessionId] || []).filter(
      (q) => q.id !== itemId
    );
    queueBySessionRef.current[sessionId] = nextQueue;
    updateThread(sessionId, (t) => ({ ...t, queue: nextQueue }));
  };

  // Steer: promote this queued message to the front and cancel the current turn so it runs immediately
  const handleSendQueuedNow = async (sessionId: string, itemId: string) => {
    if (editingQueueIdRef.current === itemId) {
      handleSaveEditQueued(sessionId, itemId);
    }
    const curQueue = queueBySessionRef.current[sessionId] || [];
    const target = curQueue.find((q) => q.id === itemId);
    if (!target) return;
    const reordered = [target, ...curQueue.filter((q) => q.id !== itemId)];
    queueBySessionRef.current[sessionId] = reordered;
    updateThread(sessionId, (t) => ({ ...t, queue: reordered }));

    if (streamingSessionsRef.current.has(sessionId)) {
      try {
        await acpCancel(sessionId);
      } catch {
        // ignore cancel race
      }
    } else {
      const [first, ...rest] = reordered;
      queueBySessionRef.current[sessionId] = rest;
      updateThread(sessionId, (t) => ({ ...t, queue: rest }));
      void dispatchPromptToSession(sessionId, first);
    }
  };

  const handleAttachButton = async () => {
    const targetDraftKey = activeSessionIdRef.current || "__default__";
    try {
      const picked = await pickFilesToAttach(effectiveFocusedProject || workspaceDir || undefined);
      if (picked.length > 0) {
        updateSessionDraft(targetDraftKey, (cur) => {
          const merged = [...cur.attachedPaths];
          for (const p of picked) {
            if (p && !merged.includes(p)) merged.push(p);
          }
          return merged.length === cur.attachedPaths.length
            ? cur
            : { ...cur, attachedPaths: merged };
        });
        if ((activeSessionIdRef.current || "__default__") === targetDraftKey) {
          textareaRef.current?.focus();
        }
      }
    } catch (err) {
      setGlobalError(String(err));
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const targetDraftKey = activeSessionIdRef.current || "__default__";
    let queuedInPaste = 0;
    const readImageFile = (file: File, fallbackMime: string) => {
      if (file.size > MAX_PASTED_IMAGE_BYTES) {
        setGlobalError(
          `Ảnh "${file.name || "pasted"}" vượt quá giới hạn 15 MB.`
        );
        return;
      }
      if (pastedImages.length + queuedInPaste >= MAX_PASTED_IMAGES) {
        setGlobalError(`Chỉ hỗ trợ dán tối đa ${MAX_PASTED_IMAGES} ảnh mỗi lần.`);
        return;
      }
      queuedInPaste += 1;
      const mimeType = file.type || fallbackMime || "image/png";
      const reader = new FileReader();
      reader.onerror = () => {
        setGlobalError(`Không thể đọc ảnh "${file.name || "pasted"}".`);
      };
      reader.onload = () => {
        const dataUrl = String(reader.result || "");
        const commaIdx = dataUrl.indexOf(",");
        if (commaIdx < 0) return;
        const base64 = dataUrl.slice(commaIdx + 1);
        const imgId = `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const imgName = file.name || `screenshot-${pastedImages.length + queuedInPaste}.png`;
        updateSessionDraft(targetDraftKey, (cur) => {
          if (cur.pastedImages.length >= MAX_PASTED_IMAGES) return cur;
          return {
            ...cur,
            pastedImages: [
              ...cur.pastedImages,
              {
                id: imgId,
                name: imgName,
                mimeType,
                dataBase64: base64,
              },
            ],
          };
        });
        void savePastedImage(base64, mimeType, imgName)
          .then((savedPath) => {
            if (removedPastedImageIdsRef.current.has(imgId)) {
              removedPastedImageIdsRef.current.delete(imgId);
              void deletePath(savedPath).catch(() => {});
              return;
            }
            updateSessionDraft(targetDraftKey, (cur) => {
              const idx = cur.pastedImages.findIndex((x) => x.id === imgId);
              if (idx < 0) return cur;
              const next = [...cur.pastedImages];
              next[idx] = { ...next[idx], absPath: savedPath };
              return { ...cur, pastedImages: next };
            });
          })
          .catch(() => {
            // fallback: acp_prompt persists inline_images on send
          });
      };
      reader.readAsDataURL(file);
    };

    const items = e.clipboardData?.items;
    let handled = false;
    if (items) {
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (!file) continue;
          e.preventDefault();
          handled = true;
          readImageFile(file, item.type);
        }
      }
    }
    if (!handled && e.clipboardData?.files?.length) {
      for (const file of Array.from(e.clipboardData.files)) {
        if (file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name)) {
          e.preventDefault();
          readImageFile(file, file.type || "image/png");
        }
      }
    }
  };

  // Start a new parallel thread even while other threads are running (capped at MAX_OPEN_THREADS)
  const handleNewSession = async () => {
    if (openThreadIdsRef.current.length >= MAX_OPEN_THREADS) {
      showRollbackNotice(
        `Tối đa ${MAX_OPEN_THREADS} threads mở cùng lúc — hãy đóng bớt 1 thread đã xong để mở thêm.`
      );
      return;
    }
    const prevActiveSid = activeSessionIdRef.current;
    if (prevActiveSid && threadsByIdRef.current[prevActiveSid]?.isInitializing) {
      return;
    }
    const defaultFocus =
      effectiveFocusedProject || activeProjectDirRef.current || openProjectsRef.current[0] || "";
    const targetDir = defaultFocus || workspaceDir || activeThread?.workspaceDir || "";
    if (!targetDir || status !== "ready") return;
    const ctxKey = activeContextKeyRef.current;
    const preferredModel =
      currentModelId || defaultModelIdRef.current || getSavedModelId(providerRef.current) || "";
    setHistoryOpen(false);
    setGlobalError(null);

    // 1) Instant optimistic tab creation (0ms draft input, controls locked until real sessionId resolves)
    const tempId = `new-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const optimisticThread = createEmptyThread(
      tempId,
      preferredModel || defaultModelIdRef.current,
      "New thread",
      `Started new ${providerLabel} thread • ${pathBasename(defaultFocus || targetDir)}.`,
      targetDir,
      defaultFocus,
      true
    );
    setThreadsById((prev) => ({ ...prev, [tempId]: optimisticThread }));
    ensureOpenTab(tempId);
    setCurrentSessionId(tempId);
    activeSessionIdRef.current = tempId;
    setSavedThreadId(workspaceDir || targetDir, provider, null);
    scheduleFocusTextarea();

    // 2) Provision backend session asynchronously bound to the focused project's cwd
    const initPromise = (async (): Promise<string | null> => {
      try {
        let info;
        try {
          info = await acpNewSession(targetDir, preferredModel || null);
        } catch (firstErr) {
          if (String(firstErr).toLowerCase().includes("not started")) {
            const started = await acpStart(
              targetDir,
              autoApprove,
              provider,
              false,
              preferredModel || null
            );
            if (activeContextKeyRef.current !== ctxKey) return null;
            info = threadsByIdRef.current[started.sessionId]
              ? await acpNewSession(targetDir, preferredModel || null)
              : started;
          } else {
            throw firstErr;
          }
        }
        if (activeContextKeyRef.current !== ctxKey) return info.sessionId;
        if (info.models.length > 0) setModels(info.models);
        const nextModel = info.currentModelId || preferredModel || defaultModelIdRef.current;

        setThreadsById((prev) => {
          const next = { ...prev };
          const curTemp = next[tempId] || optimisticThread;
          delete next[tempId];
          next[info.sessionId] = {
            ...curTemp,
            sessionId: info.sessionId,
            modelId: nextModel,
            isInitializing: false,
          };
          return next;
        });
        setOpenThreadIds((prev) => {
          if (prev.includes(tempId)) {
            return prev.map((id) => (id === tempId ? info.sessionId : id));
          }
          return prev.includes(info.sessionId) ? prev : [...prev, info.sessionId];
        });
        migrateSessionDraft(tempId, info.sessionId);
        if (activeSessionIdRef.current === tempId) {
          setCurrentSessionId(info.sessionId);
          activeSessionIdRef.current = info.sessionId;
        }
        void fetchSessions(workspaceDir || targetDir, ctxKey);
        return info.sessionId;
      } catch (err) {
        const restoreSid =
          prevActiveSid && prevActiveSid !== tempId && threadsByIdRef.current[prevActiveSid]
            ? prevActiveSid
            : openThreadIdsRef.current.find((id) => id !== tempId) || "";
        if (restoreSid) {
          migrateSessionDraft(tempId, restoreSid);
        }
        setThreadsById((prev) => {
          if (!(tempId in prev)) return prev;
          const next = { ...prev };
          delete next[tempId];
          return next;
        });
        setOpenThreadIds((prev) => prev.filter((id) => id !== tempId));
        if (activeSessionIdRef.current === tempId) {
          setCurrentSessionId(restoreSid);
          activeSessionIdRef.current = restoreSid;
        }
        if (activeContextKeyRef.current === ctxKey) {
          setGlobalError(String(err));
        }
        return null;
      } finally {
        delete pendingClearPromiseRef.current[tempId];
      }
    })();

    pendingClearPromiseRef.current[tempId] = initPromise;
    await initPromise;
  };

  // Clear current chat tab in-place: instant optimistic UI reset + reuse idle worker in background (Cmd+K / Ctrl+K)
  const clearingSessionRef = useRef(false);
  const pendingClearPromiseRef = useRef<Record<string, Promise<string | null>>>({});
  const handleClearCurrentSession = async () => {
    if (clearingSessionRef.current) return;
    const targetDir = workspaceDir || activeThread?.workspaceDir || "";
    if (!targetDir || status !== "ready") return;
    const oldSessionId = activeSessionIdRef.current;
    const oldThread = oldSessionId ? threadsByIdRef.current[oldSessionId] : undefined;
    const ctxKey = activeContextKeyRef.current;
    const preferredModel =
      currentModelId || defaultModelIdRef.current || getSavedModelId(providerRef.current) || "";
    const wasStreaming = !!oldThread?.isStreaming;

    clearingSessionRef.current = true;
    setHistoryOpen(false);
    setGlobalError(null);

    // 1) Instant optimistic UI clear (0ms draft input, controls locked until real sessionId resolves)
    const tempId = `clearing-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const preservedFocus =
      oldThread?.focusedProjectDir !== undefined
        ? oldThread.focusedProjectDir
        : activeProjectDirRef.current || openProjectsRef.current[0] || "";
    const sessionDir = preservedFocus || targetDir;
    const optimisticThread = createEmptyThread(
      tempId,
      preferredModel || defaultModelIdRef.current,
      "New thread",
      `Cleared chat • Started fresh ${providerLabel} session (${pathBasename(preservedFocus || targetDir)}).`,
      sessionDir,
      preservedFocus,
      true
    );

    if (oldSessionId) {
      const oldMsgIds = oldThread ? oldThread.messages.map((m) => m.id) : [];
      delete queueBySessionRef.current[oldSessionId];
      delete replayMsgCountBySessionRef.current[oldSessionId];
      delete activeAssistantBySessionRef.current[oldSessionId];
      delete replayAssistantBySessionRef.current[oldSessionId];
      delete pendingDeltasRef.current[oldSessionId];
      replayingSessionsRef.current.delete(oldSessionId);
      streamingSessionsRef.current.delete(oldSessionId);
      pruneExpandedThoughts(oldMsgIds);
    }

    setThreadsById((prev) => {
      const next = { ...prev };
      if (oldSessionId) delete next[oldSessionId];
      next[tempId] = optimisticThread;
      return next;
    });
    setOpenThreadIds((prev) => {
      if (oldSessionId && prev.includes(oldSessionId)) {
        return prev.map((id) => (id === oldSessionId ? tempId : id));
      }
      return prev.includes(tempId) ? prev : [...prev, tempId];
    });
    setCurrentSessionId(tempId);
    activeSessionIdRef.current = tempId;
    setSavedThreadId(targetDir, provider, null);
    if (oldSessionId) clearSessionDraft(oldSessionId);
    clearSessionDraft(tempId);
    setEditingQueueId(null);
    scheduleFocusTextarea();

    // 2) Provision fresh backend session in background (reusing idle worker when available)
    const initPromise = (async (): Promise<string | null> => {
      try {
        if (oldSessionId && wasStreaming) {
          void acpCancel(oldSessionId).catch(() => {});
        }

        const reuseId =
          !wasStreaming &&
          oldSessionId &&
          !oldSessionId.startsWith("clearing-") &&
          !oldSessionId.startsWith("new-")
            ? oldSessionId
            : null;

        let info;
        if (oldThread?.workspaceDir && sessionDir !== oldThread.workspaceDir) {
          const started = await acpStart(
            sessionDir,
            autoApprove,
            provider,
            false,
            preferredModel || null
          );
          if (activeContextKeyRef.current !== ctxKey) return null;
          info = threadsByIdRef.current[started.sessionId]
            ? await acpNewSession(sessionDir, preferredModel || null, reuseId)
            : started;
        } else {
          info = await acpNewSession(sessionDir, preferredModel || null, reuseId);
        }

        if (wasStreaming && oldSessionId && oldSessionId !== info.sessionId) {
          void acpCloseSession(oldSessionId).catch(() => {});
        }

        if (activeContextKeyRef.current !== ctxKey) return info.sessionId;

        if (info.models.length > 0) setModels(info.models);
        const nextModel = info.currentModelId || preferredModel || defaultModelIdRef.current;

        setThreadsById((prev) => {
          const next = { ...prev };
          const curTemp = next[tempId] || optimisticThread;
          delete next[tempId];
          next[info.sessionId] = {
            ...curTemp,
            sessionId: info.sessionId,
            modelId: nextModel,
            isInitializing: false,
          };
          return next;
        });
        setOpenThreadIds((prev) => {
          if (prev.includes(tempId)) {
            return prev.map((id) => (id === tempId ? info.sessionId : id));
          }
          return prev.includes(info.sessionId) ? prev : [...prev, info.sessionId];
        });
        migrateSessionDraft(tempId, info.sessionId);
        if (activeSessionIdRef.current === tempId) {
          setCurrentSessionId(info.sessionId);
          activeSessionIdRef.current = info.sessionId;
        }
        void fetchSessions(targetDir, ctxKey);
        return info.sessionId;
      } catch (err) {
        updateThread(tempId, (t) => ({ ...t, isInitializing: false, errorMsg: String(err) }));
        if (activeContextKeyRef.current === ctxKey) {
          setGlobalError(String(err));
        }
        return null;
      } finally {
        delete pendingClearPromiseRef.current[tempId];
        clearingSessionRef.current = false;
      }
    })();

    pendingClearPromiseRef.current[tempId] = initPromise;
    await initPromise;
  };

  const handleClearCurrentSessionRef = useRef(handleClearCurrentSession);
  handleClearCurrentSessionRef.current = handleClearCurrentSession;

  // Cmd+K / Ctrl+K: clear active chat tab in-place and start a fresh session (skip if focused in Terminal)
  useEffect(() => {
    if (!isVisible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() !== "k") return;
      const target = e.target as HTMLElement | null;
      if (target?.closest(".terminal-panel, .terminal-drawer, .xterm")) return;
      e.preventDefault();
      void handleClearCurrentSessionRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isVisible]);

  useEffect(() => {
    return () => {
      activeThreadDragCleanupRef.current?.();
    };
  }, []);

  const startThreadTabDrag = useCallback(
    (e: React.MouseEvent<HTMLDivElement>, tid: string, isActive: boolean) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement).closest(".agent-thread-tab-close")) return;
      const visibleCount = openThreadIdsRef.current.filter((id) =>
        Boolean(threadsByIdRef.current[id])
      ).length;
      if (visibleCount < 2) return;

      activeThreadDragCleanupRef.current?.();

      const tabEl = e.currentTarget;
      const startRect = tabEl.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const pointerOffsetX = startX - startRect.left;

      let isDragging = false;
      let latestClientX = startX;
      let lastSwapAt = 0;
      let autoScrollRaf: number | null = null;
      let finished = false;

      const computeClampedLeft = (clientX: number) => {
        const scrollEl = threadTabsScrollRef.current;
        const rawLeft = clientX - pointerOffsetX;
        if (!scrollEl) return rawLeft;
        const barRect = scrollEl.getBoundingClientRect();
        const minLeft = barRect.left + 2;
        const pillRect = threadCountPillRef.current?.getBoundingClientRect();
        const rightBound =
          pillRect && pillRect.left > barRect.left + startRect.width
            ? pillRect.left - startRect.width - 4
            : barRect.right - startRect.width + 6;
        const maxLeft = Math.max(minLeft, rightBound);
        return Math.max(minLeft, Math.min(rawLeft, maxLeft));
      };

      const animateNeighborFlip = (neighborId: string, beforeLeft: number) => {
        window.requestAnimationFrame(() => {
          const el = threadTabElsRef.current.get(neighborId);
          if (!el) return;
          const afterLeft = el.getBoundingClientRect().left;
          const dx = beforeLeft - afterLeft;
          if (Math.abs(dx) <= 0.5) return;
          el.style.transition = "none";
          el.style.transform = `translateX(${dx}px)`;
          void el.offsetWidth;
          el.style.transition = "transform 160ms cubic-bezier(0.2, 0.9, 0.2, 1)";
          el.style.transform = "";
          window.setTimeout(() => {
            el.style.transition = "";
          }, 175);
        });
      };

      const maybeLiveSwap = (clientX: number) => {
        const now = performance.now();
        if (now - lastSwapAt < 45) return;

        const currentIds = openThreadIdsRef.current;
        const fromIdx = currentIds.indexOf(tid);
        if (fromIdx === -1) return;

        const ghostCenterX = computeClampedLeft(clientX) + startRect.width / 2;
        const leftEl = fromIdx > 0 ? threadTabElsRef.current.get(currentIds[fromIdx - 1]) : undefined;
        const rightEl =
          fromIdx < currentIds.length - 1
            ? threadTabElsRef.current.get(currentIds[fromIdx + 1])
            : undefined;
        const leftRect = leftEl ? leftEl.getBoundingClientRect() : null;
        const rightRect = rightEl ? rightEl.getBoundingClientRect() : null;

        const targetIdx = computeDragSwapTarget(
          fromIdx,
          ghostCenterX,
          leftRect,
          rightRect,
          currentIds.length
        );
        if (targetIdx === null) return;

        const neighborId = currentIds[targetIdx];
        const beforeLeft =
          targetIdx < fromIdx ? (leftRect ? leftRect.left : null) : rightRect ? rightRect.left : null;
        const next = reorderItemByIndex(currentIds, fromIdx, targetIdx);
        openThreadIdsRef.current = next;
        setOpenThreadIds(next);
        lastSwapAt = now;

        if (beforeLeft !== null) {
          animateNeighborFlip(neighborId, beforeLeft);
        }
      };

      const stepAutoScroll = () => {
        if (!isDragging || finished) return;
        const scrollEl = threadTabsScrollRef.current;
        if (scrollEl) {
          const barRect = scrollEl.getBoundingClientRect();
          if (latestClientX < barRect.left + 28) {
            scrollEl.scrollLeft -= 8;
            maybeLiveSwap(latestClientX);
          } else if (latestClientX > barRect.right - 28) {
            scrollEl.scrollLeft += 8;
            maybeLiveSwap(latestClientX);
          }
          if (threadTabGhostElRef.current) {
            const nextLeft = computeClampedLeft(latestClientX);
            threadTabGhostLeftRef.current = nextLeft;
            threadTabGhostElRef.current.style.left = `${nextLeft}px`;
          }
        }
        autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
      };

      const finishDrag = () => {
        if (finished) return;
        finished = true;
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", finishDrag);
        window.removeEventListener("blur", finishDrag);
        window.removeEventListener("keydown", onKeyDown, true);
        if (autoScrollRaf !== null) {
          window.cancelAnimationFrame(autoScrollRaf);
          autoScrollRaf = null;
        }
        document.body.classList.remove("tab-dragging");
        activeThreadDragCleanupRef.current = null;

        if (isDragging) {
          suppressThreadTabClickRef.current = true;
          window.setTimeout(() => {
            suppressThreadTabClickRef.current = false;
          }, 80);
        }

        setThreadTabDragGhost(null);
      };

      const onMouseMove = (ev: MouseEvent) => {
        latestClientX = ev.clientX;
        if (!isDragging) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
          isDragging = true;
          document.body.classList.add("tab-dragging");
          const nextLeft = computeClampedLeft(ev.clientX);
          threadTabGhostLeftRef.current = nextLeft;
          setThreadTabDragGhost({
            id: tid,
            left: nextLeft,
            top: startRect.top,
            width: startRect.width,
            height: startRect.height,
            isActive,
          });
          autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
        } else if (threadTabGhostElRef.current) {
          const nextLeft = computeClampedLeft(ev.clientX);
          threadTabGhostLeftRef.current = nextLeft;
          threadTabGhostElRef.current.style.left = `${nextLeft}px`;
        }

        maybeLiveSwap(ev.clientX);
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (isDragging && ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          finishDrag();
        }
      };

      activeThreadDragCleanupRef.current = finishDrag;
      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", finishDrag);
      window.addEventListener("blur", finishDrag);
      window.addEventListener("keydown", onKeyDown, true);
    },
    []
  );

  const handleSwitchThreadTab = (sessionId: string) => {
    if (!threadsById[sessionId]) return;
    setCurrentSessionId(sessionId);
    activeSessionIdRef.current = sessionId;
    if (threadsById[sessionId].messages.some((m) => m.role !== "system")) {
      setSavedThreadId(workspaceDir, provider, sessionId);
    }
    updateThread(sessionId, (t) => ({
      ...t,
      hasUnreadDone: false,
      lastAccessedAt: Date.now(),
    }));
  };

  const handleCloseThreadTab = (e: React.MouseEvent, sessionId: string) => {
    e.stopPropagation();
    const t = threadsById[sessionId];
    if (t?.isStreaming || openThreadIds.length <= 1) return;
    const nextOpen = openThreadIds.filter((id) => id !== sessionId);
    setOpenThreadIds(nextOpen);
    void acpCloseSession(sessionId).catch(() => {});

    const msgIdsToPrune = t ? t.messages.map((m) => m.id) : [];
    delete queueBySessionRef.current[sessionId];
    delete replayMsgCountBySessionRef.current[sessionId];
    delete activeAssistantBySessionRef.current[sessionId];
    delete replayAssistantBySessionRef.current[sessionId];
    delete pendingDeltasRef.current[sessionId];
    replayingSessionsRef.current.delete(sessionId);

    setThreadsById((prev) => {
      if (!(sessionId in prev)) return prev;
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
    clearSessionDraft(sessionId);
    pruneExpandedThoughts(msgIdsToPrune);

    if (currentSessionId === sessionId && nextOpen.length > 0) {
      setCurrentSessionId(nextOpen[0]);
      activeSessionIdRef.current = nextOpen[0];
    }
  };

  const handleToggleHistory = () => {
    if (status !== "ready") return;
    const targetDir = activeThread?.workspaceDir || workspaceDir;
    setHistoryOpen((prev) => {
      const next = !prev;
      if (next && targetDir) {
        setHistorySearch("");
        void fetchSessions(targetDir);
      }
      return next;
    });
  };

  const handleSelectSession = async (sess: AcpSessionSummary) => {
    const targetDir = sess.cwd || activeThread?.workspaceDir || workspaceDir;
    if (!targetDir || status !== "ready") return;
    setHistoryOpen(false);

    // Already loaded in memory (or running in background) -> switch immediately without interrupting stream
    const existing = threadsById[sess.sessionId];
    if (existing && (existing.isStreaming || existing.messages.some((m) => m.role !== "system"))) {
      ensureOpenTab(sess.sessionId);
      handleSwitchThreadTab(sess.sessionId);
      return;
    }

    // Enforce MAX_OPEN_THREADS when opening from History by recycling an idle tab slot
    let replaceTabId: string | undefined;
    if (
      !openThreadIdsRef.current.includes(sess.sessionId) &&
      openThreadIdsRef.current.length >= MAX_OPEN_THREADS
    ) {
      const curSid = activeSessionIdRef.current;
      const curT = curSid ? threadsByIdRef.current[curSid] : undefined;
      if (curSid && curT && !curT.isStreaming && !curT.isInitializing) {
        replaceTabId = curSid;
      } else {
        const idleCandidates = openThreadIdsRef.current
          .map((id) => threadsByIdRef.current[id])
          .filter((t): t is ThreadState => Boolean(t && !t.isStreaming && !t.isInitializing))
          .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
        replaceTabId = idleCandidates[0]?.sessionId;
      }
      if (!replaceTabId) {
        showRollbackNotice(
          `Cả ${MAX_OPEN_THREADS} threads đều đang chạy — hãy đợi 1 thread xong hoặc bấm Stop trước khi mở từ lịch sử.`
        );
        return;
      }
      const victim = threadsByIdRef.current[replaceTabId];
      void acpCloseSession(replaceTabId).catch(() => {});
      delete queueBySessionRef.current[replaceTabId];
      delete replayMsgCountBySessionRef.current[replaceTabId];
      delete activeAssistantBySessionRef.current[replaceTabId];
      delete replayAssistantBySessionRef.current[replaceTabId];
      delete pendingDeltasRef.current[replaceTabId];
      replayingSessionsRef.current.delete(replaceTabId);
      clearSessionDraft(replaceTabId);
      if (victim) {
        pruneExpandedThoughts(victim.messages.map((m) => m.id));
      }
    }

    setSavedThreadId(targetDir, provider, sess.sessionId);
    await restoreSessionFromHistory(
      targetDir,
      sess,
      currentModelId || defaultModelId,
      replaceTabId
    );
  };

  const filteredSessions = historySearch.trim()
    ? sessions.filter((s) =>
        s.title.toLowerCase().includes(historySearch.trim().toLowerCase())
      )
    : sessions;

  // Sync selected model + context usage up to the status bar (deduped to avoid cascading App re-renders)
  useEffect(() => {
    if (status !== "ready" || !currentModelId) {
      if (lastEmittedQuotaKeyRef.current !== "null") {
        lastEmittedQuotaKeyRef.current = "null";
        onModelQuotaChange(null);
      }
      return;
    }
    const modelObj = models.find((m) => m.modelId === currentModelId);
    const modelName = modelObj?.name || currentModelId;
    const defaultSize =
      provider === "codex"
        ? 272000
        : provider === "claude" || currentModelId.startsWith("claude-")
          ? 200000
          : 1048576;
    const used = usage?.used ?? 0;
    const size = usage?.size || defaultSize;
    const usedK = Math.round(used / 1000);
    const sizeK = Math.round(size / 1000);
    const pct = size > 0 ? Math.min(100, Math.round((used / size) * 100)) : 0;
    const quotaKey = `${currentModelId}|${modelName}|${tierName}|${usedK}|${sizeK}|${pct}`;
    if (lastEmittedQuotaKeyRef.current === quotaKey) return;
    lastEmittedQuotaKeyRef.current = quotaKey;
    onModelQuotaChange({
      modelId: currentModelId,
      modelName,
      tierName,
      used,
      size,
    });
  }, [status, currentModelId, models, tierName, usage, provider, onModelQuotaChange]);

  const handleModelChange = async (modelId: string) => {
    setModelMenuOpen(false);
    if (isStreaming || isInitializing) return;
    const activeProv = providerRef.current;
    const ctxKey = activeContextKeyRef.current;
    const prevDefault = defaultModelIdRef.current;
    const prevThreadModel = currentSessionId ? threadsById[currentSessionId]?.modelId : undefined;
    setDefaultModelId(modelId);
    defaultModelIdRef.current = modelId;
    setSavedModelId(activeProv, modelId);
    if (ctxKey && contextViewsRef.current[ctxKey]) {
      contextViewsRef.current[ctxKey].defaultModelId = modelId;
    }
    if (!currentSessionId) return;
    updateThread(currentSessionId, (t) => ({ ...t, modelId, errorMsg: null }));
    try {
      await acpSetModel(modelId, currentSessionId);
    } catch (err) {
      setDefaultModelId(prevDefault);
      defaultModelIdRef.current = prevDefault;
      setSavedModelId(activeProv, prevDefault || null);
      if (ctxKey && contextViewsRef.current[ctxKey]) {
        contextViewsRef.current[ctxKey].defaultModelId = prevDefault;
      }
      updateThread(currentSessionId, (t) => ({
        ...t,
        modelId: prevThreadModel || prevDefault || t.modelId,
        errorMsg: String(err),
      }));
    }
  };

  const handleStop = async () => {
    if (!currentSessionId) return;
    try {
      await acpCancel(currentSessionId);
    } catch {
      // ignore cancel race
    }
  };

  const handleNewSessionRef = useRef(handleNewSession);
  handleNewSessionRef.current = handleNewSession;

  // Trigger new parallel thread from Command Palette
  useEffect(() => {
    if (newThreadTrigger !== lastNewThreadSeqRef.current) {
      lastNewThreadSeqRef.current = newThreadTrigger;
      void handleNewSessionRef.current();
    }
  }, [newThreadTrigger]);

  const runningCountByProvider = useMemo<Record<AgentProvider, number>>(() => {
    const sets: Record<AgentProvider, Set<string>> = {
      antigravity: new Set<string>(),
      codex: new Set<string>(),
      claude: new Set<string>(),
    };
    const assigned = new Set<string>();
    for (const ctx of Object.values(contextViewsRef.current)) {
      for (const sid of ctx.openThreadIds) {
        if (threadsById[sid]?.isStreaming) {
          sets[ctx.provider].add(sid);
          assigned.add(sid);
        }
      }
      if (ctx.currentSessionId && threadsById[ctx.currentSessionId]?.isStreaming) {
        sets[ctx.provider].add(ctx.currentSessionId);
        assigned.add(ctx.currentSessionId);
      }
    }
    if (activeContextKeyRef.current === provider) {
      for (const sid of openThreadIds) {
        if (threadsById[sid]?.isStreaming) {
          sets[provider].add(sid);
          assigned.add(sid);
        }
      }
      if (currentSessionId && threadsById[currentSessionId]?.isStreaming) {
        sets[provider].add(currentSessionId);
        assigned.add(currentSessionId);
      }
    }
    for (const t of runningThreads) {
      if (!assigned.has(t.sessionId)) {
        sets[provider].add(t.sessionId);
      }
    }
    return {
      antigravity: sets.antigravity.size,
      codex: sets.codex.size,
      claude: sets.claude.size,
    };
  }, [threadsById, openThreadIds, currentSessionId, provider, runningThreads]);

  const currentModelObj = models.find((m) => m.modelId === currentModelId);
  const currentModelLabel =
    currentModelObj?.name || (status === "connecting" ? "Connecting..." : "Select Model");

  const hasComposerContent =
    !!input.trim() ||
    lineRefs.length > 0 ||
    attachedPaths.length > 0 ||
    pastedImages.length > 0 ||
    selectedSkills.length > 0;

  const showThreadTabs = openThreadIds.length > 1 || runningSessionIds.length > 0;

  return (
    <div
      ref={panelRef}
      className={`agent-panel ${isDragOver ? "drag-over" : ""}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("text/x-matchbox-path")) {
          e.preventDefault();
          setIsDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          setIsDragOver(false);
        }
      }}
      onDrop={(e) => {
        const treePath = e.dataTransfer.getData("text/x-matchbox-path");
        if (treePath) {
          e.preventDefault();
          setIsDragOver(false);
          addAttachedPaths([treePath]);
          textareaRef.current?.focus();
        }
      }}
    >
      {isDragOver && (
        <div className="agent-drop-overlay">
          <Upload size={22} />
          <span>Thả file / tài liệu vào đây để đính kèm cho {providerLabel}</span>
        </div>
      )}

      <div className="agent-header">
        <div className="agent-title">
          <div className="provider-switch" role="tablist" aria-label="Agent Provider">
            <button
              type="button"
              role="tab"
              aria-selected={provider === "antigravity"}
              className={`provider-switch-btn ${provider === "antigravity" ? "active" : ""} ${runningCountByProvider.antigravity > 0 ? "has-running" : ""}`}
              onClick={() => provider !== "antigravity" && onProviderChange("antigravity")}
            >
              {runningCountByProvider.antigravity > 0 ? (
                <LogoLoading size={12} className="provider-running-star" />
              ) : (
                <Sparkles size={11} />
              )}
              <span className="provider-label-full">Antigravity</span>
              <span className="provider-label-short" aria-hidden="true">AGY</span>
              {runningCountByProvider.antigravity > 0 && (
                <span className="provider-running-count">
                  {runningCountByProvider.antigravity}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={provider === "codex"}
              className={`provider-switch-btn ${provider === "codex" ? "active" : ""} ${runningCountByProvider.codex > 0 ? "has-running" : ""}`}
              onClick={() => provider !== "codex" && onProviderChange("codex")}
            >
              {runningCountByProvider.codex > 0 ? (
                <LogoLoading size={12} className="provider-running-star" />
              ) : (
                <Terminal size={11} />
              )}
              <span className="provider-label">Codex</span>
              {runningCountByProvider.codex > 0 && (
                <span className="provider-running-count">
                  {runningCountByProvider.codex}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={provider === "claude"}
              className={`provider-switch-btn ${provider === "claude" ? "active" : ""} ${runningCountByProvider.claude > 0 ? "has-running" : ""}`}
              onClick={() => provider !== "claude" && onProviderChange("claude")}
            >
              {runningCountByProvider.claude > 0 ? (
                <LogoLoading size={12} className="provider-running-star" />
              ) : (
                <Bot size={11} />
              )}
              <span className="provider-label">Claude</span>
              {runningCountByProvider.claude > 0 && (
                <span className="provider-running-count">
                  {runningCountByProvider.claude}
                </span>
              )}
            </button>
          </div>
          <span
            className={`acp-dot ${status === "ready" && !isAuthenticated ? "connecting" : status}`}
          />
        </div>
        <div className="agent-header-actions">
          <div className="history-picker-wrap" ref={historyMenuRef}>
            <button
              className={`icon-btn ${historyOpen ? "active" : ""}`}
              onClick={handleToggleHistory}
              aria-label="Lịch sử các thread"
              disabled={status !== "ready"}
            >
              <History size={14} />
            </button>

            {historyOpen && (
              <div className="history-popover">
                <div className="history-popover-header">
                  <span className="history-popover-title">
                    Threads ({sessions.length})
                  </span>
                  <div className="history-popover-actions">
                    <div className="history-scope-toggle" role="group" aria-label="History scope">
                      <button
                        type="button"
                        className={`history-scope-btn ${historyScope === "workspace" ? "active" : ""}`}
                        onClick={() => {
                          setHistoryScope("workspace");
                          historyScopeRef.current = "workspace";
                          void fetchSessions(activeThread?.workspaceDir || workspaceDir, undefined, "workspace");
                        }}
                      >
                        Workspace
                      </button>
                      <button
                        type="button"
                        className={`history-scope-btn ${historyScope === "all" ? "active" : ""}`}
                        onClick={() => {
                          setHistoryScope("all");
                          historyScopeRef.current = "all";
                          void fetchSessions(activeThread?.workspaceDir || workspaceDir, undefined, "all");
                        }}
                      >
                        All
                      </button>
                    </div>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => void fetchSessions(activeThread?.workspaceDir || workspaceDir)}
                      aria-label="Refresh threads"
                      disabled={historyLoading}
                    >
                      <RefreshCw size={11} className={historyLoading ? "spin" : ""} />
                    </button>
                    <button
                      type="button"
                      className="history-new-btn"
                      onClick={handleNewSession}
                      disabled={status !== "ready" || isInitializing || atThreadLimit}
                      title={
                        atThreadLimit
                          ? `Tối đa ${MAX_OPEN_THREADS} threads mở cùng lúc — hãy đóng bớt 1 tab đã xong`
                          : "Mở thread song song mới"
                      }
                    >
                      <Plus size={11} />
                      <span>New</span>
                    </button>
                  </div>
                </div>

                {sessions.length > 4 && (
                  <div className="history-search-box">
                    <Search size={11} className="muted-icon" />
                    <input
                      type="text"
                      className="history-search-input"
                      value={historySearch}
                      onChange={(e) => setHistorySearch(e.target.value)}
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      placeholder="Tìm thread..."
                      autoFocus
                    />
                  </div>
                )}

                <div className="history-popover-list">
                  {historyLoading && sessions.length === 0 ? (
                    <div className="history-empty">
                      <LogoLoading size={15} />
                      <span>Đang tải lịch sử thread...</span>
                    </div>
                  ) : filteredSessions.length === 0 ? (
                    <div className="history-empty">
                      <span>
                        {historySearch.trim()
                          ? "Không tìm thấy thread phù hợp"
                          : "Chưa có lịch sử thread nào"}
                      </span>
                    </div>
                  ) : (
                    filteredSessions.map((sess) => {
                      const isCurrent = sess.sessionId === currentSessionId;
                      const memThread = threadsById[sess.sessionId];
                      const isRunning = !!memThread?.isStreaming;
                      return (
                        <button
                          key={sess.sessionId}
                          type="button"
                          className={`history-item ${isCurrent ? "active" : ""}`}
                          onClick={() => void handleSelectSession(sess)}
                          title={`${sess.title}${sess.updatedAt ? `\n${sess.updatedAt}` : ""}`}
                        >
                          {isRunning ? (
                            <LogoLoading size={14} className="history-item-running-icon" />
                          ) : (
                            <MessageSquare size={12} className="history-item-icon" />
                          )}
                          <div className="history-item-main">
                            <div className="history-item-title">{sess.title}</div>
                            <div className="history-item-meta">
                              <Clock size={10} />
                              <span>{formatThreadTime(sess.updatedAt)}</span>
                              {sess.cwd && (historyScope === "all" || sess.cwd !== workspaceDir) && (
                                <span className="history-cwd-tag">
                                  {pathBasename(sess.cwd)}
                                </span>
                              )}
                              {isRunning && <span className="history-running-tag">Running</span>}
                              {!isRunning && memThread?.hasUnreadDone && (
                                <span className="history-done-tag">Done</span>
                              )}
                            </div>
                          </div>
                          {isCurrent && <Check size={12} className="history-item-check" />}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>
          <button
            className="icon-btn"
            onClick={() => void handleClearCurrentSession()}
            aria-label="Clear tab hiện tại & tạo session mới"
            title={`Clear tab hiện tại & tạo session mới (${MOD_SYMBOL}K)`}
            disabled={status !== "ready" || isInitializing}
          >
            <Eraser size={14} />
          </button>
          <button
            className="icon-btn"
            onClick={handleNewSession}
            aria-label="New Parallel Thread"
            title={
              atThreadLimit
                ? `Tối đa ${MAX_OPEN_THREADS} threads mở cùng lúc — hãy đóng bớt 1 tab đã xong`
                : `New Parallel Thread (${openThreadIds.length}/${MAX_OPEN_THREADS})`
            }
            disabled={status !== "ready" || isInitializing || atThreadLimit}
          >
            <Plus size={14} />
          </button>
        </div>
      </div>

      {/* Concurrent Multi-Thread Tabs Bar (Antigravity-style parallel agents) */}
      {showThreadTabs && (
        <>
          <div
            className="agent-thread-tabs"
            ref={threadTabsScrollRef}
            onWheel={(e) => {
              if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && threadTabsScrollRef.current) {
                threadTabsScrollRef.current.scrollLeft += e.deltaY;
              }
            }}
          >
            {openThreadIds.map((tid) => {
              const t = threadsById[tid];
              if (!t) return null;
              const isActive = tid === currentSessionId;
              const isDragging = threadTabDragGhost?.id === tid;
              return (
                <div
                  key={tid}
                  ref={(el) => {
                    if (el) threadTabElsRef.current.set(tid, el);
                    else threadTabElsRef.current.delete(tid);
                  }}
                  className={`agent-thread-tab ${isActive ? "active" : ""} ${t.isStreaming ? "running" : ""} ${isDragging ? "dragging-slot" : ""}`}
                  onMouseDown={(e) => startThreadTabDrag(e, tid, isActive)}
                  onClick={() => {
                    if (suppressThreadTabClickRef.current) return;
                    handleSwitchThreadTab(tid);
                  }}
                  title={`${t.title}${t.focusedProjectDir ? ` (${pathBasename(t.focusedProjectDir)})` : ""}`}
                >
                  {t.isStreaming ? (
                    <LogoLoading size={13} className="thread-tab-spinner" />
                  ) : t.hasUnreadDone ? (
                    <span className="thread-tab-done-dot" />
                  ) : null}
                  <span className="agent-thread-tab-title">{t.title}</span>
                  {t.queue.length > 0 && (
                    <span className="thread-tab-queue-badge">
                      +{t.queue.length}
                    </span>
                  )}
                  {!t.isStreaming && openThreadIds.length > 1 && (
                    <button
                      type="button"
                      className="agent-thread-tab-close"
                      onClick={(e) => handleCloseThreadTab(e, tid)}
                      aria-label="Đóng tab thread"
                    >
                      <X size={10} />
                    </button>
                  )}
                </div>
              );
            })}
            <span
              ref={threadCountPillRef}
              className={`thread-count-pill ${atThreadLimit ? "full" : ""}`}
              title={`Số thread đang mở (${openThreadIds.length}/${MAX_OPEN_THREADS})`}
            >
              {openThreadIds.length}/{MAX_OPEN_THREADS}
            </span>
          </div>
          {threadTabDragGhost && (() => {
            const gt = threadsById[threadTabDragGhost.id];
            if (!gt) return null;
            return (
              <div
                ref={threadTabGhostElRef}
                className={`agent-thread-tab agent-thread-tab-drag-ghost ${threadTabDragGhost.isActive ? "active" : ""} ${gt.isStreaming ? "running" : ""}`}
                style={{
                  left: `${threadTabGhostLeftRef.current}px`,
                  top: `${threadTabDragGhost.top}px`,
                  width: `${threadTabDragGhost.width}px`,
                  height: `${threadTabDragGhost.height}px`,
                }}
                aria-hidden="true"
              >
                {gt.isStreaming ? (
                  <LogoLoading size={13} className="thread-tab-spinner" />
                ) : gt.hasUnreadDone ? (
                  <span className="thread-tab-done-dot" />
                ) : null}
                <span className="agent-thread-tab-title">{gt.title}</span>
                {gt.queue.length > 0 && (
                  <span className="thread-tab-queue-badge">+{gt.queue.length}</span>
                )}
              </div>
            );
          })()}
        </>
      )}

      {(provider === "codex" || provider === "claude") && status === "ready" && !isAuthenticated && (
        <div className="codex-auth-banner">
          <span>
            {provider === "claude"
              ? "Claude chưa đăng nhập. Bấm để đăng nhập Claude.ai hoặc Anthropic Console."
              : "Codex chưa đăng nhập. Bấm để đăng nhập ChatGPT hoặc API Key."}
          </span>
          <button type="button" className="codex-auth-banner-btn" onClick={onOpenAccount}>
            {provider === "claude" ? "Đăng nhập Claude" : "Đăng nhập Codex"}
          </button>
        </div>
      )}

      {errorMsg && <div className="agent-error">{errorMsg}</div>}

      {/* Live Running Subagents & Parallel Threads Indicator */}
      {showSubagentBar && (
        <div className="agent-subagent-bar">
          <button
            type="button"
            className={`agent-subagent-pill ${subagentListOpen ? "open" : ""}`}
            onClick={() => setSubagentListOpen((v) => !v)}
          >
            <span className="agent-subagent-dot" aria-hidden="true" />
            <span className="agent-subagent-summary">
              {runningSubagents.length > 0 && runningThreadsCount > 1
                ? `${runningSubagents.length} ${runningSubagents.length === 1 ? "subagent" : "subagents"} đang chạy · ${runningThreadsCount} threads đang chạy`
                : runningSubagents.length > 0
                  ? `${runningSubagents.length} ${runningSubagents.length === 1 ? "subagent" : "subagents"} đang chạy`
                  : `${runningThreadsCount} threads đang chạy`}
            </span>
            {subagentListOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>

          {subagentListOpen && (
            <div className="agent-subagent-list">
              {runningSubagents.map((sa) => (
                <button
                  key={sa.id}
                  type="button"
                  className={`agent-subagent-item ${sa.isCurrentThread ? "current" : ""}`}
                  onClick={() => {
                    if (!sa.isCurrentThread && threadsById[sa.sessionId]) {
                      ensureOpenTab(sa.sessionId);
                      handleSwitchThreadTab(sa.sessionId);
                    }
                  }}
                >
                  <span className="agent-subagent-dot small" aria-hidden="true" />
                  <span className="agent-subagent-item-title">{sa.title}</span>
                  <span className="agent-subagent-item-thread">{sa.threadTitle}</span>
                </button>
              ))}
              {runningThreadsCount > 1 &&
                runningThreads
                  .filter((rt) => !runningSubagents.some((sa) => sa.sessionId === rt.sessionId))
                  .map((rt) => (
                    <button
                      key={rt.sessionId}
                      type="button"
                      className={`agent-subagent-item thread-only ${rt.sessionId === currentSessionId ? "current" : ""}`}
                      onClick={() => {
                        if (rt.sessionId !== currentSessionId) {
                          ensureOpenTab(rt.sessionId);
                          handleSwitchThreadTab(rt.sessionId);
                        }
                      }}
                    >
                      <LogoLoading size={11} />
                      <span className="agent-subagent-item-title">{rt.title}</span>
                      <span className="agent-subagent-item-thread">
                        {rt.sessionId === currentSessionId ? "Đang xem" : "Chạy nền"}
                      </span>
                    </button>
                  ))}
            </div>
          )}
        </div>
      )}

      <div className="agent-messages-wrap">
        <div
          className="agent-messages"
          ref={messagesContainerRef}
          onScroll={handleMessagesScroll}
        >
          {isLoadingHistory && (
            <div className="chat-system">
              <LogoLoading size={14} className="inline-logo-loading" />
              Đang tải lịch sử thread...
            </div>
          )}
          {messages.map((msg) => (
            <ChatMessageRow
              key={msg.id}
              msg={msg}
              workspaceDir={effectiveFocusedProject || activeThread?.workspaceDir || workspaceDir}
              openProjects={openProjects}
              onOpenFile={onOpenFile}
              onPreviewImages={handlePreviewImages}
              isThoughtOpen={!!expandedThoughts[msg.id]}
              isCurrentStreamingBubble={
                isStreaming && activeAssistantBySessionRef.current[currentSessionId] === msg.id
              }
              onToggleThought={handleToggleThought}
              onRetryPrompt={handleRetryPrompt}
              onRequestRollback={handleRequestRollback}
            />
          ))}
          {isStreaming &&
            !messages.some(
              (m) => m.id === activeAssistantBySessionRef.current[currentSessionId]
            ) && (
            <div className="chat-msg assistant">
              <div className="chat-bubble assistant">
                <StreamingActivityBar />
              </div>
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>
        {showScrollBottom && (
          <button
            type="button"
            className={`chat-scroll-bottom-btn ${isStreaming ? "streaming" : ""}`}
            onClick={() => scrollToBottomNow(true)}
            aria-label="Cuộn xuống tin nhắn mới nhất"
          >
            <ArrowDown size={14} />
          </button>
        )}
      </div>

      {/* Antigravity-style Queued Follow-Up Messages Tray */}
      {activeQueue.length > 0 && (
        <div className="queued-tray">
          <div className="queued-tray-header">
            <span>Queued ({activeQueue.length}) — tự động gửi khi lượt hiện tại xong</span>
          </div>
          <div className="queued-tray-list">
            {activeQueue.map((qItem, idx) => {
              const isEditing = editingQueueId === qItem.id;
              return (
                <div
                  key={qItem.id}
                  className={`queued-item ${isEditing ? "editing" : ""}`}
                >
                  <span className="queued-index">#{idx + 1}</span>
                  <div className="queued-item-body">
                    {isEditing ? (
                      <textarea
                        className="queued-edit-input"
                        rows={2}
                        autoFocus
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="off"
                        spellCheck={false}
                        value={editingQueueText}
                        onChange={(e) => setEditingQueueText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.shiftKey) {
                            e.preventDefault();
                            handleSaveEditQueued(currentSessionId, qItem.id);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            handleCancelEditQueued(currentSessionId);
                          }
                        }}
                        placeholder="Chỉnh sửa tin nhắn đang chờ... (Enter để lưu, Esc để huỷ)"
                      />
                    ) : (
                      <div
                        className="queued-item-text"
                        onDoubleClick={() => handleStartEditQueued(qItem)}
                      >
                        {qItem.rawPrompt.trim() || "(Attached files)"}
                      </div>
                    )}
                    {qItem.attachmentLabels.length > 0 && (
                      <div className="queued-item-atts">
                        {qItem.attachmentLabels.join(", ")}
                      </div>
                    )}
                  </div>
                  {isEditing ? (
                    <div className="queued-edit-actions">
                      <button
                        type="button"
                        className="queued-action-btn save"
                        onClick={() => handleSaveEditQueued(currentSessionId, qItem.id)}
                      >
                        <Check size={11} />
                        <span>Lưu</span>
                      </button>
                      <button
                        type="button"
                        className="queued-action-btn remove"
                        onClick={() => handleCancelEditQueued(currentSessionId)}
                        aria-label="Huỷ sửa"
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="queued-action-btn edit"
                        onClick={() => handleStartEditQueued(qItem)}
                        aria-label="Chỉnh sửa tin nhắn đang chờ"
                      >
                        <Pencil size={11} />
                      </button>
                      <button
                        type="button"
                        className="queued-action-btn steer"
                        onClick={() => void handleSendQueuedNow(currentSessionId, qItem.id)}
                      >
                        <CornerDownLeft size={11} />
                        <span>Gửi ngay</span>
                      </button>
                      <button
                        type="button"
                        className="queued-action-btn remove"
                        onClick={() => handleRemoveQueuedItem(currentSessionId, qItem.id)}
                        aria-label="Xoá khỏi hàng chờ"
                      >
                        <X size={11} />
                      </button>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Antigravity-style unified Composer Card */}
      <form className="agent-composer" onSubmit={handleSubmit}>
        <div className="composer-card">
          {slashMenuVisible && (
            <div className="slash-skill-popover" ref={slashMenuRef} role="listbox">
              <div className="slash-skill-header">
                <span>Skills & Commands</span>
                <span className="slash-skill-hint">↑↓ chọn · Enter/Tab chèn · Esc đóng</span>
              </div>
              <div className="slash-skill-list">
                {slashItems.map((item, idx) => {
                  const isActive = idx === slashSelectedIndex;
                  return (
                    <button
                      key={`${item.kind}-${item.id}`}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className={`slash-skill-item ${isActive ? "active" : ""}`}
                      onMouseEnter={() => setSlashSelectedIndex(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        handleSelectSlashItem(item);
                      }}
                    >
                      <span className="slash-skill-main">
                        <span className="slash-skill-title-row">
                          {item.kind === "skill" ? (
                            <Sparkles size={11} className="accent-icon" />
                          ) : (
                            <Terminal size={11} className="slash-cmd-icon" />
                          )}
                          <span className="slash-skill-name">{item.label}</span>
                          <span className={`slash-skill-badge ${item.kind}`}>
                            {item.badge}
                          </span>
                        </span>
                        {item.description && (
                          <span className="slash-skill-desc">{item.description}</span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Attached Images Preview Strip */}
          {(() => {
            const attachedImagePaths = attachedPaths.filter((p) => isImageFilePath(p));
            const attachedNonImagePaths = attachedPaths.filter((p) => !isImageFilePath(p));
            const composerPreviewImages: ChatPreviewImage[] = [
              ...attachedImagePaths.map((p) => ({
                src: convertFileSrc(p),
                label: pathBasename(p) || p,
                absPath: p,
              })),
              ...pastedImages.map((img) => ({
                src: img.absPath
                  ? convertFileSrc(img.absPath)
                  : `data:${img.mimeType};base64,${img.dataBase64}`,
                label: img.name,
                absPath: img.absPath,
              })),
            ];

            return (
              <>
                {composerPreviewImages.length > 0 && (
                  <div className="composer-image-strip">
                    {attachedImagePaths.map((p, idx) => (
                      <ChatImageThumb
                        key={`att-${p}`}
                        image={composerPreviewImages[idx]}
                        variant="composer"
                        onPreview={() => handlePreviewImages(composerPreviewImages, idx)}
                        onRemove={() =>
                          setAttachedPaths((prev) => prev.filter((x) => x !== p))
                        }
                      />
                    ))}
                    {pastedImages.map((img, pIdx) => {
                      const previewIdx = attachedImagePaths.length + pIdx;
                      return (
                        <ChatImageThumb
                          key={`paste-${img.id}`}
                          image={composerPreviewImages[previewIdx]}
                          variant="composer"
                          onPreview={() =>
                            handlePreviewImages(composerPreviewImages, previewIdx)
                          }
                          onRemove={() => {
                            removedPastedImageIdsRef.current.add(img.id);
                            setPastedImages((prev) => prev.filter((x) => x.id !== img.id));
                            if (img.absPath) {
                              void deletePath(img.absPath).catch(() => {});
                            }
                          }}
                        />
                      );
                    })}
                  </div>
                )}

                {/* Attached Skills (/), Line Refs (Cmd+L) & Non-Image Files Chips */}
                {(selectedSkills.length > 0 ||
                  lineRefs.length > 0 ||
                  attachedNonImagePaths.length > 0) && (
                  <div className="composer-chips">
                    {selectedSkills.map((sk) => (
                      <span
                        key={sk.id}
                        className="context-chip active skill-chip"
                        title={`${sk.name} — ${sk.path}`}
                        onClick={() => onOpenFile(sk.path)}
                      >
                        <Sparkles size={10} />
                        <span>/{sk.id}</span>
                        <button
                          type="button"
                          className="attached-chip-remove"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedSkills((prev) => prev.filter((x) => x.id !== sk.id));
                          }}
                        >
                          <X size={10} />
                        </button>
                      </span>
                    ))}

                    {lineRefs.map((ref) => {
                      const name = pathBasename(ref.path) || ref.path;
                      const bounds = parseLineRangeBounds(ref.lineRange);
                      return (
                        <span
                          key={ref.id}
                          className="context-chip active"
                          onClick={() => onOpenFile(ref.path, bounds.line, bounds.endLine)}
                        >
                          <AtSign size={10} />
                          <span>
                            {name}:{ref.lineRange}
                          </span>
                          <button
                            type="button"
                            className="attached-chip-remove"
                            onClick={(e) => {
                              e.stopPropagation();
                              setLineRefs((prev) => prev.filter((r) => r.id !== ref.id));
                            }}
                          >
                            <X size={10} />
                          </button>
                        </span>
                      );
                    })}

                    {attachedNonImagePaths.map((p) => {
                      const name = pathBasename(p) || p;
                      return (
                        <span
                          key={p}
                          className="attached-chip clickable"
                          onClick={() => onOpenFile(p)}
                        >
                          <FileIcon name={name} size={12} />
                          <span className="attached-chip-name">{name}</span>
                          <button
                            type="button"
                            className="attached-chip-remove"
                            onClick={(e) => {
                              e.stopPropagation();
                              setAttachedPaths((prev) => prev.filter((x) => x !== p));
                            }}
                          >
                            <X size={10} />
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}
              </>
            );
          })()}

          <textarea
            ref={textareaRef}
            className="composer-textarea"
            rows={3}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setComposerCaret(e.target.selectionStart ?? e.target.value.length);
              setDismissedSlashToken(null);
            }}
            onClick={(e) => {
              setComposerCaret(e.currentTarget.selectionStart ?? 0);
            }}
            onKeyUp={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
                setComposerCaret(e.currentTarget.selectionStart ?? 0);
              }
            }}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (slashMenuVisible && slashItems.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSlashSelectedIndex((i) => (i + 1) % slashItems.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSlashSelectedIndex((i) => (i - 1 + slashItems.length) % slashItems.length);
                  return;
                }
                if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
                  e.preventDefault();
                  handleSelectSlashItem(slashItems[slashSelectedIndex] || slashItems[0]);
                  return;
                }
                if (e.key === "Escape" && slashMatch) {
                  e.preventDefault();
                  setDismissedSlashToken(slashMatch.tokenKey);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSubmit();
              }
            }}
            placeholder={
              status === "ready"
                ? isStreaming
                  ? "Agent đang chạy — gõ để xếp hàng chờ (Enter), hoặc bấm + mở thread song song..."
                  : `Ask ${providerLabel}... (gõ / chọn Skill, ${MOD_SYMBOL}L gắn dòng, ${MOD_SYMBOL}V dán ảnh)`
                : workspaceDir
                  ? `Connecting to ${
                      provider === "codex"
                        ? "Codex"
                        : provider === "claude"
                          ? "Claude"
                          : "agy acp"
                    }...`
                  : "Thêm 1 dự án ở sidebar trái để bắt đầu..."
            }
            disabled={status !== "ready"}
          />

          {/* Bottom Composer Toolbar (Model Picker + Attach + Stop + Queue/Send) */}
          <div className="composer-footer">
            <div className="composer-footer-left">
              <button
                type="button"
                className="composer-tool-btn"
                onClick={handleAttachButton}
                disabled={status !== "ready"}
                aria-label="Đính kèm file / PDF / ảnh"
              >
                <Paperclip size={13} />
              </button>

              <div className="project-picker-wrap" ref={projectMenuRef}>
                <button
                  type="button"
                  className={`model-picker-btn project-picker-btn ${projectMenuOpen ? "open" : ""}`}
                  onClick={() => {
                    setModelMenuOpen(false);
                    setProjectMenuOpen((v) => !v);
                  }}
                  disabled={status !== "ready" || isStreaming || isInitializing}
                  title={
                    isStreaming
                      ? "Đang chạy — không thể đổi Project Focus giữa lượt"
                      : `Project Focus: ${effectiveFocusedProject || workspaceDir}`
                  }
                >
                  <FolderOpen size={11} className="accent-icon" />
                  <span className="model-picker-label">{effectiveFocusedProjectLabel}</span>
                  <ChevronUp size={12} className="model-picker-chevron" />
                </button>

                {projectMenuOpen && (
                  <div className="model-popover project-popover">
                    <div className="model-popover-header">
                      <span>Project Focus</span>
                      <span className="model-popover-hint">Thread này</span>
                    </div>
                    <div className="model-popover-list">
                      {projectOptions.map((opt) => {
                        const isSelected = effectiveFocusedProject === opt.dir;
                        return (
                          <button
                            key={opt.dir}
                            type="button"
                            className={`model-option ${isSelected ? "selected" : ""}`}
                            onClick={() => handleSelectThreadProject(opt.dir)}
                          >
                            <span className="model-option-left">
                              <span className={`model-active-dot ${isSelected ? "on" : ""}`} />
                              <span className="model-option-name">{opt.label}</span>
                            </span>
                            {isSelected && <Check size={12} className="model-option-check" />}
                          </button>
                        );
                      })}
                      <div className="project-popover-sep" />
                      <button
                        type="button"
                        className="model-option project-browse-opt"
                        onClick={() => void handleBrowseThreadProject()}
                      >
                        <span className="model-option-left">
                          <FolderOpen size={12} className="accent-icon" />
                          <span className="model-option-name">Chọn thư mục khác...</span>
                        </span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="model-picker-wrap" ref={modelMenuRef}>
                <button
                  type="button"
                  className={`model-picker-btn ${modelMenuOpen ? "open" : ""}`}
                  onClick={() => {
                    setProjectMenuOpen(false);
                    setModelMenuOpen((v) => !v);
                  }}
                  disabled={status !== "ready" || isStreaming || isInitializing || models.length === 0}
                >
                  {provider === "codex" ? (
                    <Terminal size={11} className="accent-icon" />
                  ) : provider === "claude" ? (
                    <Bot size={11} className="accent-icon" />
                  ) : (
                    <Sparkles size={11} className="accent-icon" />
                  )}
                  <span className="model-picker-label">{currentModelLabel}</span>
                  <ChevronUp size={12} className="model-picker-chevron" />
                </button>

                {modelMenuOpen && models.length > 0 && (
                  <div className="model-popover">
                    <div className="model-popover-header">
                      <span>Model</span>
                      <span className="model-popover-hint">Thinking level</span>
                    </div>
                    <div className="model-popover-list">
                      {modelGroups.map((group) => {
                        if (group.items.length === 1) {
                          const m = group.items[0].model;
                          const isSelected = m.modelId === currentModelId;
                          return (
                            <button
                              key={m.modelId}
                              type="button"
                              className={`model-option ${isSelected ? "selected" : ""}`}
                              onClick={() => handleModelChange(m.modelId)}
                            >
                              <span className="model-option-left">
                                <span className={`model-active-dot ${isSelected ? "on" : ""}`} />
                                <span className="model-option-name">{m.name}</span>
                              </span>
                              {isSelected && <Check size={12} className="model-option-check" />}
                            </button>
                          );
                        }
                        const selectedItem = group.items.find(
                          (it) => it.model.modelId === currentModelId
                        );
                        const isExpanded = expandedModelGroup === group.baseName;
                        return (
                          <div
                            key={group.baseName}
                            className={`model-group ${selectedItem ? "has-selected" : ""} ${isExpanded ? "expanded" : ""}`}
                          >
                            <button
                              type="button"
                              className={`model-option model-group-header ${selectedItem ? "is-active-group" : ""}`}
                              onClick={() =>
                                setExpandedModelGroup((prev) =>
                                  prev === group.baseName ? null : group.baseName
                                )
                              }
                            >
                              <span className="model-option-left">
                                <span className={`model-active-dot ${selectedItem ? "on" : ""}`} />
                                <span className="model-option-name">{group.baseName}</span>
                              </span>
                              <span className="model-group-right">
                                {selectedItem && (
                                  <span className="model-variant-badge">
                                    {selectedItem.variant}
                                  </span>
                                )}
                                {isExpanded ? (
                                  <ChevronDown size={12} className="model-group-chevron" />
                                ) : (
                                  <ChevronRight size={12} className="model-group-chevron" />
                                )}
                              </span>
                            </button>
                            {isExpanded && (
                              <div className="model-seg-wrap">
                                <div className="model-seg-track">
                                  {group.items.map(({ model: m, variant }) => {
                                    const isSelected = m.modelId === currentModelId;
                                    const shortLabel =
                                      variant.toLowerCase() === "medium"
                                        ? "Med"
                                        : variant || m.name;
                                    return (
                                      <button
                                        key={m.modelId}
                                        type="button"
                                        className={`model-seg-btn ${isSelected ? "selected" : ""}`}
                                        onClick={() => handleModelChange(m.modelId)}
                                      >
                                        {shortLabel}
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div className="composer-footer-right">
              {isStreaming && (
                <button
                  type="button"
                  className="send-btn stop"
                  onClick={handleStop}
                  aria-label="Stop current thread"
                >
                  <Square size={11} />
                </button>
              )}
              <button
                type="submit"
                className={`send-btn ${isStreaming ? "queue-send" : ""}`}
                disabled={status !== "ready" || isInitializing || !hasComposerContent}
                aria-label={
                  isInitializing
                    ? "Đang khởi tạo thread..."
                    : isStreaming
                      ? "Xếp vào hàng chờ"
                      : "Send"
                }
              >
                {isInitializing ? <LogoLoading size={13} /> : <ArrowUp size={14} />}
              </button>
            </div>
          </div>
        </div>
      </form>

      {rollbackNotice && (
        <div className="agent-rollback-notice">
          <Undo2 size={12} />
          <span>{rollbackNotice}</span>
        </div>
      )}

      {rollbackDialog && (
        <div
          className="modal-backdrop"
          onClick={() => !rollbackDialog.restoring && setRollbackDialog(null)}
        >
          <div className="rollback-modal" onClick={(e) => e.stopPropagation()}>
            <div className="rollback-modal-header">
              <div className="rollback-modal-title">
                <Undo2 size={14} className="accent-icon" />
                <span>Rollback code về trước yêu cầu này</span>
              </div>
              <button
                type="button"
                className="icon-btn"
                disabled={rollbackDialog.restoring}
                onClick={() => setRollbackDialog(null)}
              >
                <X size={14} />
              </button>
            </div>
            <div className="rollback-modal-body">
              <div className="rollback-prompt-preview">
                “{rollbackDialog.promptText.slice(0, 140)}
                {rollbackDialog.promptText.length > 140 ? "…" : ""}”
              </div>
              {rollbackDialog.loading ? (
                <div className="rollback-loading">
                  <LogoLoading size={14} />
                  <span>Đang quét các file đã thay đổi...</span>
                </div>
              ) : rollbackDialog.error ? (
                <div className="rollback-error">{rollbackDialog.error}</div>
              ) : (() => {
                const selectedCount = rollbackDialog.changes.filter(
                  (ch) => Boolean(rollbackDialog.selectedPaths[ch.absPath])
                ).length;
                const allSelected =
                  rollbackDialog.changes.length > 0 &&
                  selectedCount === rollbackDialog.changes.length;
                return (
                  <>
                    {isRollbackRepoBusy && (
                      <div className="rollback-busy-warn">
                        Đang có thread khác chạy trên dự án này — hãy đợi hoàn tất hoặc bấm Stop
                        trước khi xác nhận Rollback.
                      </div>
                    )}
                    <div className="rollback-toolbar">
                      <span className="rollback-summary">
                        Chọn file hoàn tác ({selectedCount}/{rollbackDialog.changes.length}):
                      </span>
                      <button
                        type="button"
                        className="rollback-select-toggle"
                        disabled={rollbackDialog.restoring}
                        onClick={() => {
                          setRollbackDialog((prev) => {
                            if (!prev) return null;
                            const nextVal = !allSelected;
                            const nextMap: Record<string, boolean> = {};
                            for (const ch of prev.changes) {
                              nextMap[ch.absPath] = nextVal;
                            }
                            return { ...prev, selectedPaths: nextMap };
                          });
                        }}
                      >
                        {allSelected ? "Bỏ chọn hết" : "Chọn tất cả"}
                      </button>
                    </div>
                    <div className="rollback-file-list">
                      {rollbackDialog.changes.map((ch) => {
                        const checked = Boolean(rollbackDialog.selectedPaths[ch.absPath]);
                        return (
                          <div
                            key={`${ch.root}:${ch.relPath}`}
                            className={`rollback-file-item ${checked ? "checked" : ""}`}
                          >
                            <input
                              type="checkbox"
                              className="rollback-file-check"
                              checked={checked}
                              disabled={rollbackDialog.restoring}
                              onChange={(e) => {
                                const val = e.target.checked;
                                setRollbackDialog((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        selectedPaths: {
                                          ...prev.selectedPaths,
                                          [ch.absPath]: val,
                                        },
                                      }
                                    : null
                                );
                              }}
                              aria-label={`Chọn rollback ${ch.relPath}`}
                            />
                            <button
                              type="button"
                              className="rollback-file-row"
                              onClick={() => onOpenFile(ch.absPath)}
                              title={`Mở ${ch.absPath}`}
                            >
                              <span
                                className={`rollback-status-badge st-${ch.status.toLowerCase()}`}
                              >
                                {ch.status === "A"
                                  ? "Xoá mới"
                                  : ch.status === "D"
                                    ? "Khôi phục"
                                    : "Hoàn tác"}
                              </span>
                              <FileIcon name={ch.relPath} size={13} />
                              <span className="rollback-file-path">{ch.relPath}</span>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </>
                );
              })()}
            </div>
            <div className="rollback-modal-footer">
              <button
                type="button"
                className="topbar-btn"
                disabled={rollbackDialog.restoring}
                onClick={() => setRollbackDialog(null)}
              >
                Huỷ
              </button>
              {(() => {
                const selectedCount = rollbackDialog.changes.filter(
                  (ch) => Boolean(rollbackDialog.selectedPaths[ch.absPath])
                ).length;
                return (
                  <button
                    type="button"
                    className="rollback-confirm-btn"
                    disabled={
                      rollbackDialog.loading ||
                      rollbackDialog.restoring ||
                      isRollbackRepoBusy ||
                      selectedCount === 0
                    }
                    onClick={() => void handleConfirmRollback()}
                  >
                    <Undo2 size={12} />
                    <span>
                      {rollbackDialog.restoring
                        ? "Đang rollback..."
                        : `Rollback ${selectedCount} file`}
                    </span>
                  </button>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {lightboxState && (
        <ChatImageLightbox
          images={lightboxState.images}
          initialIndex={lightboxState.index}
          onClose={() => setLightboxState(null)}
          onOpenInEditor={(absPath) => {
            setLightboxState(null);
            onOpenFile(absPath);
          }}
        />
      )}
    </div>
  );
});
