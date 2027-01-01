import { isSamePath } from "../../lib/pathUtils";
import type { AcpModel, AcpSessionSummary, AgentProvider, GitCheckpoint } from "../../lib/tauri";
import type {
  ChatMessage,
  ModelGroup,
  PlanStepItem,
  PlanStepStatus,
  StoredPromptCheckpoint,
  ThreadComposerDraft,
  ThreadState,
  ToolCallItem,
} from "./types";

export const PLAN_META_TOOL_RE = /^(update_steps|todo_?write|update_plan|update_focus)$/i;

export function normalizePlanStepStatus(raw?: string): PlanStepStatus {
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

export function normalizePlanEntries(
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

export function extractPlanFromRawInput(rawInput: unknown): PlanStepItem[] | null {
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

export function isPlanMetaTool(title?: string, kind?: string): boolean {
  const t = (title || "").trim();
  const k = (kind || "").trim();
  return PLAN_META_TOOL_RE.test(t) || PLAN_META_TOOL_RE.test(k);
}

export const SUBAGENT_TOOL_RE = /subagent|invoke_subagent|delegate|spawn_agent|swarm|\bagent\b|\btask\b/i;

export function isSubagentTool(tool: ToolCallItem): boolean {
  if (tool.status !== "in_progress") return false;
  return SUBAGENT_TOOL_RE.test(tool.kind || "") || SUBAGENT_TOOL_RE.test(tool.title || "");
}

export const MAX_PASTED_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB
export const MAX_PASTED_IMAGES = 8;
export const MAX_OPEN_THREADS = 5;
export const MAX_CACHED_IDLE_THREADS = 10;
export const CHECKPOINTS_STORAGE_KEY = "matchbox_ide_chat_checkpoints_v1";
export const THREAD_TITLES_STORAGE_KEY = "matchbox_thread_titles_v1";
export const MAX_SAVED_THREAD_TITLES = 200;
export const MAX_STORED_CHECKPOINT_SESSIONS = 40;

export function loadSessionCheckpoints(sessionId: string): StoredPromptCheckpoint[] {
  try {
    const raw = localStorage.getItem(CHECKPOINTS_STORAGE_KEY);
    if (!raw) return [];
    const map = JSON.parse(raw) as Record<string, StoredPromptCheckpoint[]>;
    return Array.isArray(map[sessionId]) ? map[sessionId] : [];
  } catch {
    return [];
  }
}

export function saveSessionCheckpoint(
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

export function hydrateCheckpointsForMessages(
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

export function parseLineRangeBounds(lineRange: string): { line?: number; endLine?: number } {
  const m = lineRange.trim().match(/^L?(\d+)(?:-L?(\d+))?$/i);
  if (!m) return {};
  const line = parseInt(m[1], 10);
  const endLine = m[2] ? parseInt(m[2], 10) : undefined;
  return {
    line: Number.isFinite(line) ? line : undefined,
    endLine: endLine !== undefined && Number.isFinite(endLine) && endLine > line ? endLine : undefined,
  };
}

export function sortSessionsNewest(list: AcpSessionSummary[]): AcpSessionSummary[] {
  return [...list].sort((a, b) => {
    const ta = Date.parse(a.updatedAt) || 0;
    const tb = Date.parse(b.updatedAt) || 0;
    if (tb !== ta) return tb - ta;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export const EFFORT_ORDER: Record<string, number> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  med: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

export function groupModels(models: AcpModel[]): ModelGroup[] {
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

export function formatThreadTime(iso: string): string {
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

export function deriveShortTitle(prompt: string): string {
  const cleaned = prompt.replace(/\s+/g, " ").trim();
  if (!cleaned) return "New thread";
  return cleaned.length > 42 ? `${cleaned.slice(0, 42)}…` : cleaned;
}

export function stripInjectedPromptMetadata(raw: string): string {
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

export function sanitizeThreadTitle(raw: string): string {
  const cleaned = stripInjectedPromptMetadata(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length > 64 ? `${cleaned.slice(0, 64)}…` : cleaned;
}

export function isPlaceholderThreadTitle(title: string): boolean {
  const t = title.trim().toLowerCase();
  return !t || t === "new thread" || t === "thread" || t === "untitled thread";
}

export function readSavedThreadTitleMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(THREAD_TITLES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function getSavedThreadTitle(sessionId: string): string | null {
  if (!sessionId) return null;
  const map = readSavedThreadTitleMap();
  const val = map[sessionId];
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

export function saveThreadTitle(sessionId: string, title: string) {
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

export function normalizePathOverlapKey(p: string): string {
  const norm = p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-zA-Z]:/.test(norm) ? norm.toLowerCase() : norm;
}

export function pathsOverlap(a: string, b: string): boolean {
  const na = normalizePathOverlapKey(a);
  const nb = normalizePathOverlapKey(b);
  if (!na || !nb) return false;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

export const ACTIVE_THREAD_STORAGE_KEY = "matchbox_active_thread_v1";
export const PREFERRED_MODEL_STORAGE_KEY = "matchbox_preferred_model_v1";

export function readSavedModelMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(PREFERRED_MODEL_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function getSavedModelId(provider: AgentProvider): string | null {
  const map = readSavedModelMap();
  const val = map[provider];
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

export function setSavedModelId(provider: AgentProvider, modelId: string | null) {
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

export function resolvePreferredModelId(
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

export function readSavedThreadMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(ACTIVE_THREAD_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function getSavedThreadId(workspaceDir: string, provider: AgentProvider): string | null {
  if (!workspaceDir) return null;
  const map = readSavedThreadMap();
  return map[`${provider}::${workspaceDir}`] || null;
}

export function setSavedThreadId(workspaceDir: string, provider: AgentProvider, sessionId: string | null) {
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

export function canReuseStartedSession(
  startedSessionId: string | null | undefined,
  existingThreads: Record<string, unknown>,
  excludedSessionId?: string | null
): boolean {
  const sid = (startedSessionId || "").trim();
  if (!sid) return false;
  if (excludedSessionId && sid === excludedSessionId) return false;
  return !existingThreads[sid];
}

/** Optimistic tab ids created before the backend session exists (new parallel thread / Cmd+K clear). */
export function isTempSessionId(sessionId: string | null | undefined): boolean {
  const sid = sessionId || "";
  return sid.startsWith("new-") || sid.startsWith("clearing-");
}

/** Backend session a new session replaces (closed server-side on success); never a temp/blank id. */
export function toReplaceableSessionId(sessionId: string | null | undefined): string | null {
  const sid = (sessionId || "").trim();
  return sid && !isTempSessionId(sid) ? sid : null;
}

/**
 * Whether a session provisioned for a provider that is no longer active still has a home: only when
 * that provider's cached view still shows the optimistic tab. Otherwise the session is an orphan and
 * must be closed instead of being committed into a thread no tab can reach.
 */
export function hasBackgroundTabFor(
  view: { openThreadIds: string[] } | undefined,
  tabId: string
): boolean {
  return !!view && view.openThreadIds.includes(tabId);
}

/**
 * Decides whether a cached per-provider view must be invalidated after `acpStart` returns a
 * `startedSessionId`. Never invalidates while an optimistic tab in the view is still provisioning,
 * because `startedSessionId` may reflect the pre-clear session or the newly created one before
 * React flushes the tab swap.
 */
export function shouldInvalidateCachedView(
  startedSessionId: string | null | undefined,
  currentOpenThreadIds: string[],
  hasPendingTempProvisioning: boolean
): boolean {
  const sid = (startedSessionId || "").trim();
  if (!sid) return false;
  if (currentOpenThreadIds.includes(sid)) return false;
  if (hasPendingTempProvisioning) return false;
  return true;
}

/**
 * Returns whether the tab's selected Project Focus differs from the session's fixed cwd.
 * Returns `false` when either path is empty (e.g. "All projects" or before a session cwd exists)
 * or when both normalize to the same directory.
 */
export function hasFocusCwdMismatch(
  sessionCwd: string | null | undefined,
  focusedProjectDir: string | null | undefined
): boolean {
  const cwd = (sessionCwd || "").trim();
  const focus = (focusedProjectDir || "").trim();
  if (!cwd || !focus) return false;
  return !isSamePath(cwd, focus);
}

/**
 * Remaps a cached per-provider view when an optimistic tab resolves while that provider is in the
 * background: `toId` replaces `fromId` (deduped); `toId = null` drops it and re-points the current tab
 * to `fallbackId` (if still open) or the first remaining tab. Keeps cached views from restoring a
 * stale temp tab that would lock the composer forever.
 */
export function remapContextViewSession<T extends { openThreadIds: string[]; currentSessionId: string }>(
  view: T,
  fromId: string,
  toId: string | null,
  fallbackId?: string | null
): T {
  if (!fromId) return view;
  if (toId) {
    const mapped: string[] = [];
    for (const id of view.openThreadIds) {
      const next = id === fromId ? toId : id;
      if (!mapped.includes(next)) mapped.push(next);
    }
    return {
      ...view,
      openThreadIds: mapped,
      currentSessionId: view.currentSessionId === fromId ? toId : view.currentSessionId,
    };
  }
  const remaining = view.openThreadIds.filter((id) => id !== fromId);
  let current = view.currentSessionId;
  if (current === fromId) {
    current = fallbackId && remaining.includes(fallbackId) ? fallbackId : remaining[0] || "";
  }
  return { ...view, openThreadIds: remaining, currentSessionId: current };
}

function isComposerDraftEmpty(d: ThreadComposerDraft): boolean {
  return (
    !d.input.trim() &&
    d.lineRefs.length === 0 &&
    d.attachedPaths.length === 0 &&
    d.pastedImages.length === 0 &&
    d.selectedSkills.length === 0
  );
}

function mergeUniqueBy<T>(first: T[], second: T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of [...first, ...second]) {
    const k = keyOf(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

/**
 * Puts a prompt that could not be sent (session provisioning failed after the composer was already
 * cleared on submit) back into the composer. Never overwrites what the user typed meanwhile: the
 * unsent text goes first, followed by the current text, and attachments are merged without duplicates.
 */
export function restoreUnsentComposerDraft(
  current: ThreadComposerDraft,
  unsent: ThreadComposerDraft
): ThreadComposerDraft {
  if (isComposerDraftEmpty(unsent)) return current;
  if (isComposerDraftEmpty(current)) return unsent;
  const unsentText = unsent.input.trim();
  const currentText = current.input.trim();
  return {
    input: unsentText && currentText ? `${unsent.input}\n${current.input}` : unsentText ? unsent.input : current.input,
    lineRefs: mergeUniqueBy(unsent.lineRefs, current.lineRefs, (r) => `${r.path}:${r.lineRange}`),
    attachedPaths: mergeUniqueBy(unsent.attachedPaths, current.attachedPaths, (p) => p),
    pastedImages: mergeUniqueBy(unsent.pastedImages, current.pastedImages, (img) => img.id),
    selectedSkills: mergeUniqueBy(unsent.selectedSkills, current.selectedSkills, (s) => s.path || s.id),
  };
}

export function formatElapsedSec(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

export function createEmptyThread(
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
