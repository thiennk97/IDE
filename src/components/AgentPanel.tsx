import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { computeDragSwapTarget, reorderItemByIndex } from "../lib/tabOrderUtils";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ArrowDown, Undo2, Upload } from "lucide-react";
import {
  acpCancel,
  acpCloseSession,
  acpListSessions,
  acpLoadSession,
  acpNewSession,
  acpPrompt,
  acpRespondPermission,
  acpSetModel,
  acpStart,
  deletePath,
  gitCheckpointDiff,
  gitCreateCheckpoints,
  gitRestoreCheckpoints,
  onAcpDisconnected,
  onAcpPermissionRequest,
  onAcpStderr,
  onAcpUpdate,
  pickFilesToAttach,
  savePastedImage,
  skillsList,
  type AcpModel,
  type AcpSessionInfo,
  type AcpSessionSummary,
  type AcpUpdatePayload,
  type AgentProvider,
  type AgentSkillInfo,
  type GitCheckpoint,
  type GitCheckpointChange,
  type InlineImageAttachment,
  type PendingPermissionRequest,
} from "../lib/tauri";
import { capToolPayload } from "../lib/toolDetailUtils";
import { ChatImageLightbox, type ChatPreviewImage } from "./ChatImageLightbox";
import {
  dragDropPositionToCss,
  isImageFilePath,
  isSamePath,
  pathBasename,
  pathDirname,
} from "../lib/pathUtils";
import {
  applySlashReplacement,
  BUILTIN_SLASH_COMMANDS,
  filterSlashMenuItems,
  matchSlashTrigger,
  type SlashMenuItem,
} from "../lib/slashSkillUtils";
import {
  EMPTY_COMPOSER_DRAFT,
  type AgentPanelProps,
  type ChatAttachmentTarget,
  type ChatMessage,
  type ContextViewCache,
  type LineContextRef,
  type ModelQuotaSummary,
  type PastedImageItem,
  type QueuedPromptItem,
  type RollbackDialogState,
  type RunningSubagentInfo,
  type SelectedSkillRef,
  type ThreadComposerDraft,
  type ThreadState,
} from "./agent/types";
import {
  createEmptyThread,
  deriveShortTitle,
  extractPlanFromRawInput,
  getSavedModelId,
  getSavedThreadId,
  getSavedThreadTitle,
  groupModels,
  hasBackgroundTabFor,
  hydrateCheckpointsForMessages,
  isPlaceholderThreadTitle,
  isSubagentTool,
  isTempSessionId,
  MAX_CACHED_IDLE_THREADS,
  MAX_OPEN_THREADS,
  MAX_PASTED_IMAGE_BYTES,
  MAX_PASTED_IMAGES,
  normalizePlanEntries,
  parseLineRangeBounds,
  pathsOverlap,
  remapContextViewSession,
  resolvePreferredModelId,
  restoreUnsentComposerDraft,
  sanitizeThreadTitle,
  saveSessionCheckpoint,
  saveThreadTitle,
  toReplaceableSessionId,
  setSavedModelId,
  setSavedThreadId,
  shouldInvalidateCachedView,
  sortSessionsNewest,
  stripInjectedPromptMetadata,
} from "./agent/agentUtils";
import {
  ChatMessageRow,
  LogoLoading,
  StreamingActivityBar,
} from "./agent/ChatMessageRow";
import { AgentHeaderBar } from "./agent/AgentHeaderBar";
import { ThreadTabsBar } from "./agent/ThreadTabsBar";
import { QueuedMessagesTray } from "./agent/QueuedMessagesTray";
import { AgentComposer } from "./agent/AgentComposer";
import { RollbackDialogModal } from "./agent/RollbackDialogModal";
import { PermissionGateCard } from "./agent/PermissionGateCard";

export type { LineContextRef, ModelQuotaSummary };

export const AgentPanel: React.FC<AgentPanelProps> = React.memo(({
  workspaceDir,
  activeProjectDir = "",
  openProjects = [],
  provider,
  isVisible = true,
  autoApprove = true,
  onToggleAutoApprove,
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
  const [pendingPermissionsBySession, setPendingPermissionsBySession] = useState<
    Record<string, PendingPermissionRequest[]>
  >({});
  const [respondingPermId, setRespondingPermId] = useState<string | null>(null);
  const respondingPermIdsRef = useRef<Set<string>>(new Set());
  const [visibleMsgLimitBySession, setVisibleMsgLimitBySession] = useState<Record<string, number>>({});
  const scrollAnchorRef = useRef<{ prevHeight: number; prevTop: number; sid: string } | null>(null);
  const CHAT_MSG_PAGE_SIZE = 60;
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
  const connectEpochByCtxRef = useRef<Record<string, number>>({});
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
  const lastActivityAtBySessionRef = useRef<Record<string, number>>({});
  const streamStartedAtBySessionRef = useRef<Record<string, number>>({});
  const queueBySessionRef = useRef<Record<string, QueuedPromptItem[]>>({});
  const editingQueueIdRef = useRef<string | null>(null);
  const replayingSessionsRef = useRef<Set<string>>(new Set());
  const replayAssistantBySessionRef = useRef<Record<string, string | null>>({});
  const replayMsgCountBySessionRef = useRef<Record<string, number>>({});
  const pendingDeltasRef = useRef<
    Record<string, Record<string, { text: string; thoughts: string }>>
  >({});
  const deltaFlushTimerRef = useRef<number | null>(null);
  const deltaFlushIsTimeoutRef = useRef<boolean>(false);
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

  const cancelScheduledDeltaFlush = useCallback(() => {
    if (deltaFlushTimerRef.current !== null) {
      if (deltaFlushIsTimeoutRef.current) {
        window.clearTimeout(deltaFlushTimerRef.current);
      } else {
        window.cancelAnimationFrame(deltaFlushTimerRef.current);
      }
      deltaFlushTimerRef.current = null;
      deltaFlushIsTimeoutRef.current = false;
    }
  }, []);

  const flushPendingDeltas = useCallback(() => {
    cancelScheduledDeltaFlush();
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
  }, [cancelScheduledDeltaFlush]);

  // Flush streaming text/thought deltas on VSync (~60 FPS rAF) when visible, or throttled timer when hidden.
  const scheduleDeltaFlush = useCallback(() => {
    if (deltaFlushTimerRef.current !== null) return;
    if (typeof document !== "undefined" && document.hidden) {
      deltaFlushIsTimeoutRef.current = true;
      deltaFlushTimerRef.current = window.setTimeout(() => {
        deltaFlushTimerRef.current = null;
        deltaFlushIsTimeoutRef.current = false;
        flushPendingDeltas();
      }, 100);
    } else {
      deltaFlushIsTimeoutRef.current = false;
      deltaFlushTimerRef.current = window.requestAnimationFrame(() => {
        deltaFlushTimerRef.current = null;
        flushPendingDeltas();
      });
    }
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
  const visibleMsgLimit = currentSessionId
    ? visibleMsgLimitBySession[currentSessionId] ?? CHAT_MSG_PAGE_SIZE
    : CHAT_MSG_PAGE_SIZE;
  const hiddenMsgCount = Math.max(0, messages.length - visibleMsgLimit);
  const visibleMessages = useMemo(
    () => (hiddenMsgCount > 0 ? messages.slice(hiddenMsgCount) : messages),
    [messages, hiddenMsgCount]
  );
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
      (t) =>
        !protectedIds.has(t.sessionId) && !t.isStreaming && !t.isLoadingHistory && !t.isInitializing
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
      delete streamStartedAtBySessionRef.current[t.sessionId];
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

  // Strictly restrict selectable projects in chat to the workspace folder tree (openProjects).
  const projectOptions = useMemo(() => {
    const rawDirs = (openProjects.length > 0 ? openProjects : [workspaceDir]).filter((d) =>
      Boolean(d && d.trim())
    );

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
  }, [openProjects, workspaceDir]);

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

  // Changing Project Focus on an existing tab only updates prompt-level focus metadata;
  // the tab stays on its existing backend session and cwd.
  const applyThreadProjectSelection = (dir: string) => {
    const sid = activeSessionIdRef.current;
    if (!sid || isStreaming || isInitializing) return;
    if (!threadsByIdRef.current[sid]) return;
    updateThread(sid, (t) => ({
      ...t,
      focusedProjectDir: dir,
      focusDirty: true,
    }));
  };

  const handleSelectThreadProject = (dir: string) => {
    setProjectMenuOpen(false);
    applyThreadProjectSelection(dir);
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
      const list = await acpListSessions(
        dir,
        openProjectsRef.current,
        scope === "all",
        providerRef.current
      );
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
      const info = await acpLoadSession(
        dir,
        sess.sessionId,
        preferredModel || null,
        providerRef.current
      );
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
    if (!key || key !== makeCtxKey(provider) || status !== "ready" || openThreadIds.length === 0) {
      return;
    }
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
    let cachedUsable = true;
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
      openThreadIdsRef.current = cached.openThreadIds;
      setCurrentSessionId(cached.currentSessionId);
      activeSessionIdRef.current = cached.currentSessionId;
      setSessions(cached.sessions);
      setStatus("ready");
      onConnectionChange(cached.isAuthenticated, cached.connLabel);
      try {
        const startedInfo = await acpStart(
          effectiveDir,
          autoApprove,
          targetProvider,
          false,
          effectiveDefault || savedModelId
        );
        if (activeContextKeyRef.current !== ctxKey) return;
        const liveOpenIds =
          contextViewsRef.current[ctxKey]?.openThreadIds || openThreadIdsRef.current;
        const hasPendingTemp = liveOpenIds.some(
          (id) => isTempSessionId(id) && Boolean(pendingClearPromiseRef.current[id])
        );
        if (shouldInvalidateCachedView(startedInfo.sessionId, liveOpenIds, hasPendingTemp)) {
          // Backend respawned the process (e.g. autoApprove changed or crashed) — re-sync cleanly
          cachedUsable = false;
          delete contextViewsRef.current[ctxKey];
        } else {
          void fetchSessions(effectiveDir, ctxKey);
          return;
        }
      } catch {
        // Backend process died — clear stale cache and fall through to reconnect
        cachedUsable = false;
        delete contextViewsRef.current[ctxKey];
        if (activeContextKeyRef.current !== ctxKey) return;
      }
      if (cachedUsable) return;
    }

    // Clear visible threads/draft from the previous provider while connecting so state never bleeds across providers
    if (forceRestart || !cachedUsable) {
      setPendingPermissionsBySession((prev) => {
        let changed = false;
        const next: Record<string, PendingPermissionRequest[]> = {};
        for (const [sid, list] of Object.entries(prev)) {
          const tDir = threadsByIdRef.current[sid]?.workspaceDir;
          const matchesRestartedCtx = !tDir || isSamePath(tDir, dir);
          const filtered = list.filter((item) => {
            if (item.provider === targetProvider && matchesRestartedCtx) {
              return false;
            }
            return true;
          });
          if (filtered.length !== list.length) changed = true;
          if (filtered.length > 0) next[sid] = filtered;
        }
        return changed ? next : prev;
      });
    }
    connectEpochByCtxRef.current[ctxKey] = (connectEpochByCtxRef.current[ctxKey] || 0) + 1;
    delete contextViewsRef.current[ctxKey];
    setOpenThreadIds([]);
    openThreadIdsRef.current = [];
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
      let info = await acpStart(dir, autoApprove, targetProvider, forceRestart, savedModelId);
      // Guard against stale async completion if user switched away quickly
      if (activeContextKeyRef.current !== ctxKey) return;
      if (!info.sessionId || !info.sessionId.trim()) {
        info = await acpNewSession(dir, targetProvider, savedModelId || null, null, autoApprove);
        if (activeContextKeyRef.current !== ctxKey) return;
      }
      if (!info.sessionId || !info.sessionId.trim()) {
        throw new Error("Agent returned an empty session ID.");
      }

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

      const initFocusDir = openProjectsRef.current.includes(dir)
        ? dir
        : activeProjectDirRef.current || openProjectsRef.current[0] || undefined;
      const initThread = createEmptyThread(
        info.sessionId,
        initModelId,
        "New thread",
        `${info.agentName} ${info.agentVersion} • ${pathBasename(dir)}`.trim(),
        dir,
        initFocusDir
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
      // Auto-restore the user's last active thread ONLY for this exact project directory
      const savedSid = getSavedThreadId(dir, targetProvider);
      if (savedSid && savedSid !== info.sessionId) {
        const match = list.find(
          (s) => s.sessionId === savedSid && (!s.cwd || isSamePath(s.cwd, dir))
        );
        if (match && providerRef.current === targetProvider) {
          migrateSessionDraft(info.sessionId, match.sessionId);
          void restoreSessionFromHistory(match.cwd || dir, match, initModelId);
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

    // autoApprove is global: drop cached views for other providers so switching back re-syncs cleanly
    if (isApproveChanged) {
      const currentKey = makeCtxKey(provider);
      for (const k of Object.keys(contextViewsRef.current)) {
        if (k !== currentKey) {
          delete contextViewsRef.current[k];
        }
      }
    }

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
    const preferredProjectDir =
      activeProjectDirRef.current || openProjectsRef.current[0] || "";
    const targetDir =
      isReconnect || isApproveChanged
        ? activeThreadDir || preferredProjectDir || workspaceDir
        : preferredProjectDir || workspaceDir || activeThreadDir;
    void connectAcp(targetDir, provider, isReconnect || isApproveChanged);
  }, [workspaceDir, reconnectTrigger, provider, autoApprove]);

  // Multiplexed ACP event listener — routes updates by payload.sessionId for concurrent threads
  useEffect(() => {
    let disposed = false;
    let unlistenUpdate: (() => void) | null = null;
    let unlistenDisconnect: (() => void) | null = null;
    let unlistenStderr: (() => void) | null = null;
    let unlistenPerm: (() => void) | null = null;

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
        lastActivityAtBySessionRef.current[sid] = Date.now();
        if (threadsByIdRef.current[sid]?.stderrHint) {
          setThreadsById((prev) => {
            const t = prev[sid];
            if (!t || !t.stderrHint) return prev;
            return { ...prev, [sid]: { ...t, stderrHint: null } };
          });
        }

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
                  const cappedIn =
                    upd.rawInput !== undefined && upd.rawInput !== null
                      ? capToolPayload(upd.rawInput)
                      : undefined;
                  const cappedOut =
                    upd.rawOutput !== undefined && upd.rawOutput !== null
                      ? capToolPayload(upd.rawOutput)
                      : undefined;
                  const nextTools = found
                    ? existing.map((tool) =>
                        tool.id === callId
                          ? {
                              ...tool,
                              title: upd.title || tool.title,
                              status: upd.status || tool.status,
                              kind: upd.kind || tool.kind,
                              ...(cappedIn !== undefined ? { rawInput: cappedIn } : {}),
                              ...(cappedOut !== undefined ? { rawOutput: cappedOut } : {}),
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
                          ...(cappedIn !== undefined ? { rawInput: cappedIn } : {}),
                          ...(cappedOut !== undefined ? { rawOutput: cappedOut } : {}),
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
                  const cappedIn =
                    upd.rawInput !== undefined && upd.rawInput !== null
                      ? capToolPayload(upd.rawInput)
                      : undefined;
                  const cappedOut =
                    upd.rawOutput !== undefined && upd.rawOutput !== null
                      ? capToolPayload(upd.rawOutput)
                      : undefined;
                  const nextTools = found
                    ? existing.map((tool) =>
                        tool.id === callId
                          ? {
                              ...tool,
                              title: upd.title || tool.title,
                              status: upd.status || tool.status,
                              kind: upd.kind || tool.kind,
                              ...(cappedIn !== undefined ? { rawInput: cappedIn } : {}),
                              ...(cappedOut !== undefined ? { rawOutput: cappedOut } : {}),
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
                          ...(cappedIn !== undefined ? { rawInput: cappedIn } : {}),
                          ...(cappedOut !== undefined ? { rawOutput: cappedOut } : {}),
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
          delete streamStartedAtBySessionRef.current[disconnectedSid];
          delete queueBySessionRef.current[disconnectedSid];
          setPendingPermissionsBySession((prev) => {
            if (!(disconnectedSid in prev)) return prev;
            const next = { ...prev };
            delete next[disconnectedSid];
            return next;
          });
          setThreadsById((prev) => {
            const t = prev[disconnectedSid];
            if (!t) return prev;
            return {
              ...prev,
              [disconnectedSid]: {
                ...t,
                isStreaming: false,
                queue: [],
                stderrHint: null,
                errorMsg: payload?.detail
                  ? `Thread worker disconnected: ${payload.detail}`
                  : "Thread worker disconnected (gửi tin nhắn mới để tự kết nối lại).",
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
          delete streamStartedAtBySessionRef.current[sid];
          delete queueBySessionRef.current[sid];
        }
        setPendingPermissionsBySession((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const sid of affectedSids) {
            if (sid in next) {
              delete next[sid];
              changed = true;
            }
          }
          return changed ? next : prev;
        });
        setThreadsById((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const sid of affectedSids) {
            const t = next[sid];
            if (t && (t.isStreaming || t.queue.length > 0 || t.stderrHint)) {
              next[sid] = { ...t, isStreaming: false, queue: [], stderrHint: null };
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

      const fnStderr = await onAcpStderr((payload) => {
        let sid = payload?.sessionId || "";
        const line = (payload?.line || "").trim();
        if (!line) return;
        if (!sid && payload?.provider === "codex") {
          const codexSids = new Set<string>();
          const ctx = contextViewsRef.current["codex"];
          if (ctx) {
            for (const id of ctx.openThreadIds) codexSids.add(id);
            if (ctx.currentSessionId) codexSids.add(ctx.currentSessionId);
          }
          if (providerRef.current === "codex") {
            for (const id of openThreadIdsRef.current) codexSids.add(id);
            if (activeSessionIdRef.current) codexSids.add(activeSessionIdRef.current);
          }
          const codexStreaming = Array.from(streamingSessionsRef.current).filter((id) =>
            codexSids.has(id)
          );
          if (codexStreaming.length === 1) {
            sid = codexStreaming[0];
          }
        }
        if (!sid) return;
        if (!streamingSessionsRef.current.has(sid)) return;
        setThreadsById((prev) => {
          const t = prev[sid];
          if (!t || !t.isStreaming || t.stderrHint === line) return prev;
          return { ...prev, [sid]: { ...t, stderrHint: line } };
        });
      });

      if (disposed) {
        fnStderr();
        return;
      }
      unlistenStderr = fnStderr;

      const fnPerm = await onAcpPermissionRequest((req) => {
        const sid = req.sessionId || activeSessionIdRef.current;
        if (!sid) return;
        const normalizedReq: PendingPermissionRequest = { ...req, sessionId: sid };
        setPendingPermissionsBySession((prev) => {
          const cur = prev[sid] || [];
          if (cur.some((p) => p.requestId === req.requestId)) return prev;
          return { ...prev, [sid]: [...cur, normalizedReq] };
        });
      });

      if (disposed) {
        fnPerm();
        return;
      }
      unlistenPerm = fnPerm;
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
      unlistenStderr?.();
      unlistenPerm?.();
      cancelScheduledDeltaFlush();
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, [cancelScheduledDeltaFlush, flushPendingDeltas, scheduleDeltaFlush, onConnectionChange]);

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

  const expandEarlierMessages = useCallback(
    (sid: string) => {
      if (!sid) return;
      const el = messagesContainerRef.current;
      if (el) {
        scrollAnchorRef.current = {
          prevHeight: el.scrollHeight,
          prevTop: el.scrollTop,
          sid,
        };
      }
      setVisibleMsgLimitBySession((prev) => ({
        ...prev,
        [sid]: (prev[sid] ?? CHAT_MSG_PAGE_SIZE) + CHAT_MSG_PAGE_SIZE,
      }));
    },
    []
  );

  // Restore scroll position before paint after expanding older messages so the view never jumps
  useLayoutEffect(() => {
    const anchor = scrollAnchorRef.current;
    if (!anchor) return;
    if (anchor.sid !== currentSessionId) {
      scrollAnchorRef.current = null;
      return;
    }
    const el = messagesContainerRef.current;
    if (!el) return;
    const delta = el.scrollHeight - anchor.prevHeight;
    if (delta > 0) {
      el.scrollTop = anchor.prevTop + delta;
    }
    scrollAnchorRef.current = null;
  }, [visibleMsgLimit, currentSessionId]);

  const handleMessagesScroll = useCallback(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowScrollBottom(dist > 140);
    if (el.scrollTop < 80 && hiddenMsgCount > 0 && currentSessionId && !scrollAnchorRef.current) {
      expandEarlierMessages(currentSessionId);
    }
  }, [hiddenMsgCount, currentSessionId, expandEarlierMessages]);

  // Reset window size when reloading history so long threads always open fast
  useEffect(() => {
    if (isLoadingHistory && currentSessionId) {
      setVisibleMsgLimitBySession((prev) => {
        if (!(currentSessionId in prev)) return prev;
        const next = { ...prev };
        delete next[currentSessionId];
        return next;
      });
    }
  }, [isLoadingHistory, currentSessionId]);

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
    if (focusDir && (isFirstUserTurn || focusChangedMidThread || openProjectsRef.current.length > 1)) {
      contextLines.push(`[Focus project: ${focusDir}]`);
      if (openProjectsRef.current.length > 1) {
        contextLines.push(
          `[Target working directory: ${focusDir} — Execute all file searches, edits, creations, and shell commands strictly inside ${focusDir}. Do NOT modify files in other open folders unless explicitly requested by name.]`
        );
      }
    } else if (isFirstUserTurn && !focusDir && openProjectsRef.current.length > 1) {
      contextLines.push(`[Open workspace folders: ${openProjectsRef.current.join(", ")}]`);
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
    const turnStartedAt = Date.now();
    streamingSessionsRef.current.add(sessionId);
    activeAssistantBySessionRef.current[sessionId] = assistantId;
    lastActivityAtBySessionRef.current[sessionId] = turnStartedAt;
    streamStartedAtBySessionRef.current[sessionId] = turnStartedAt;
    setSavedThreadId(
      existingThread?.workspaceDir || workspaceDirRef.current || focusDir,
      providerRef.current,
      sessionId
    );

    updateThread(sessionId, (t) => ({
      ...t,
      workspaceDir: t.workspaceDir || focusDir,
      focusedProjectDir: t.focusedProjectDir !== undefined ? t.focusedProjectDir : focusDir,
      lastSentFocusDir: focusDir,
      focusDirty: false,
      title: isPlaceholderThreadTitle(t.title) && shortTitle ? shortTitle : t.title,
      messages: [...t.messages, userMsg, assistantMsg],
      isStreaming: true,
      hasUnreadDone: false,
      errorMsg: null,
      stderrHint: null,
      lastAccessedAt: turnStartedAt,
    }));
    if (activeSessionIdRef.current === sessionId) {
      scrollToBottomNow();
    }

    // Snapshot ALL open project repos so Rollback (Undo) catches changes across any open folder
    const candidateCheckpointRoots =
      openProjectsRef.current.length > 0
        ? [focusDir, existingThread?.workspaceDir, ...openProjectsRef.current]
        : [focusDir, existingThread?.workspaceDir, workspaceDirRef.current];
    const checkpointRoots = Array.from(
      new Set(candidateCheckpointRoots.filter((d): d is string => Boolean(d && d.trim())))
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
    const effectiveCwd = existingThread?.workspaceDir || workspaceDirRef.current || focusDir;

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
      delete streamStartedAtBySessionRef.current[sessionId];
      setPendingPermissionsBySession((prev) => {
        if (!(sessionId in prev)) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });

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
          stderrHint: null,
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
    skillsToSend: SelectedSkillRef[] = [],
    allowPendingReplay = false
  ) => {
    if (
      (!rawPrompt.trim() &&
        refsToSend.length === 0 &&
        filesToSend.length === 0 &&
        imagesToSend.length === 0 &&
        skillsToSend.length === 0) ||
      (!allowPendingReplay && status !== "ready") ||
      !sessionId
    ) {
      return;
    }

    let pendingInit: Promise<string | null> | undefined = pendingClearPromiseRef.current[sessionId];
    if (!pendingInit && isTempSessionId(sessionId) && threadsByIdRef.current[sessionId]) {
      // Optimistic tab whose provisioning failed earlier (e.g. Cmd+K clear error or provider switch):
      // self-heal by allocating a real backend session now instead of prompting a fake id forever.
      pendingInit = reprovisionTempSession(sessionId);
    }
    if (pendingInit) {
      void pendingInit.then((realSid) => {
        if (realSid) {
          enqueueOrSendPrompt(
            realSid,
            rawPrompt,
            refsToSend,
            filesToSend,
            imagesToSend,
            skillsToSend,
            true
          );
          return;
        }
        // Provisioning failed: the composer was already cleared on submit, so put the prompt back
        // (into the tab that replaced a discarded temp tab, if any) instead of silently dropping it.
        const redirected = discardedTempRedirectRef.current[sessionId];
        delete discardedTempRedirectRef.current[sessionId];
        const targetKey = redirected !== undefined ? redirected : sessionId;
        updateSessionDraft(targetKey, (cur) =>
          restoreUnsentComposerDraft(cur, {
            input: rawPrompt,
            lineRefs: refsToSend,
            attachedPaths: filesToSend,
            pastedImages: imagesToSend,
            selectedSkills: skillsToSend,
          })
        );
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
      setPendingPermissionsBySession((prev) => {
        if (!(sessionId in prev)) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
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
  const handleNewSession = async (overrideDir?: unknown) => {
    if (openThreadIdsRef.current.length >= MAX_OPEN_THREADS) {
      showRollbackNotice(
        `Tối đa ${MAX_OPEN_THREADS} threads mở cùng lúc — hãy đóng bớt 1 thread đã xong để mở thêm.`
      );
      return;
    }
    const prevActiveSid = activeSessionIdRef.current;
    if (
      prevActiveSid &&
      (threadsByIdRef.current[prevActiveSid]?.isInitializing ||
        Boolean(pendingClearPromiseRef.current[prevActiveSid]))
    ) {
      showRollbackNotice("Đang khởi tạo session…");
      return;
    }
    const explicitDir = typeof overrideDir === "string" ? overrideDir : undefined;
    const defaultFocus =
      explicitDir !== undefined
        ? explicitDir
        : activeProjectDirRef.current || effectiveFocusedProject || openProjectsRef.current[0] || "";
    const targetDir = defaultFocus || workspaceDir || activeThread?.workspaceDir || "";
    if (!targetDir || status !== "ready") return;
    const ctxKey = activeContextKeyRef.current;
    const startEpoch = connectEpochByCtxRef.current[ctxKey] || 0;
    const newProvider = providerRef.current;
    const preferredModel =
      currentModelId || defaultModelIdRef.current || getSavedModelId(newProvider) || "";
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
    const nextOpenNew = openThreadIdsRef.current.includes(tempId)
      ? openThreadIdsRef.current
      : [tempId, ...openThreadIdsRef.current];
    openThreadIdsRef.current = nextOpenNew;
    setCurrentSessionId(tempId);
    activeSessionIdRef.current = tempId;
    if (contextViewsRef.current[ctxKey]) {
      contextViewsRef.current[ctxKey] = {
        ...contextViewsRef.current[ctxKey],
        openThreadIds: nextOpenNew,
        currentSessionId: tempId,
      };
    }
    setSavedThreadId(workspaceDir || targetDir, newProvider, null);
    scheduleFocusTextarea();

    // 2) Provision backend session asynchronously bound to the focused project's cwd
    const initPromise = (async (): Promise<string | null> => {
      try {
        const info = await provisionBackendSession(newProvider, targetDir, preferredModel);
        // Commit even if the user switched provider meanwhile so the tab never stays isInitializing
        if (
          !commitProvisionedSession(ctxKey, startEpoch, tempId, info, preferredModel, optimisticThread)
        ) {
          return null;
        }
        if (activeContextKeyRef.current === ctxKey) {
          void fetchSessions(workspaceDir || targetDir, ctxKey);
        }
        return info.sessionId;
      } catch (err) {
        if ((connectEpochByCtxRef.current[ctxKey] || 0) !== startEpoch) {
          rememberDiscardedTemp(tempId, activeSessionIdRef.current || "");
          setThreadsById((prev) => {
            if (!(tempId in prev)) return prev;
            const next = { ...prev };
            delete next[tempId];
            return next;
          });
          clearSessionDraft(tempId);
          return null;
        }
        if (activeContextKeyRef.current !== ctxKey) {
          // Background provider: drop the temp tab from threads AND from its cached view
          setThreadsById((prev) => {
            if (!(tempId in prev)) return prev;
            const next = { ...prev };
            delete next[tempId];
            return next;
          });
          const view = contextViewsRef.current[ctxKey];
          if (view) {
            const nextView = remapContextViewSession(view, tempId, null, prevActiveSid);
            contextViewsRef.current[ctxKey] = nextView;
            rememberDiscardedTemp(tempId, nextView.currentSessionId);
          } else {
            rememberDiscardedTemp(tempId, prevActiveSid || "");
          }
          return null;
        }
        const restoreSid =
          prevActiveSid && prevActiveSid !== tempId && threadsByIdRef.current[prevActiveSid]
            ? prevActiveSid
            : openThreadIdsRef.current.find((id) => id !== tempId) || "";
        rememberDiscardedTemp(tempId, restoreSid);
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
  const pendingClearPromiseRef = useRef<Record<string, Promise<string | null>>>({});
  // Temp tab id -> tab that replaced it after provisioning failed ("" = default draft slot).
  // Lets a prompt queued on a discarded temp tab be restored into the composer the user now sees.
  const discardedTempRedirectRef = useRef<Record<string, string>>({});
  // The redirect is only read by a send already chained on the failed provisioning promise, so it
  // can be dropped shortly after instead of accumulating for the component's lifetime.
  const rememberDiscardedTemp = (tempId: string, targetKey: string) => {
    discardedTempRedirectRef.current[tempId] = targetKey;
    window.setTimeout(() => {
      delete discardedTempRedirectRef.current[tempId];
    }, 60_000);
  };

  // Single entry point for allocating a backend session (new thread, Cmd+K clear, temp-tab
  // self-heal). Guarded by a 30s frontend timeout so a hung CLI/RPC never locks the composer;
  // late responses after timeout are closed immediately instead of leaking.
  const SESSION_PROVISION_TIMEOUT_MS = 30_000;
  const provisionBackendSession = async (
    targetProvider: AgentProvider,
    dir: string,
    model: string,
    replaceSessionId?: string | null
  ): Promise<AcpSessionInfo> => {
    let timedOut = false;
    let timerId: number | undefined;
    const reqPromise = acpNewSession(
      dir,
      targetProvider,
      model || null,
      toReplaceableSessionId(replaceSessionId),
      autoApprove
    );
    const timeoutPromise = new Promise<never>((_, reject) => {
      timerId = window.setTimeout(() => {
        timedOut = true;
        reject(new Error("Khởi tạo session quá thời gian (30s). Hãy thử gửi lại hoặc tạo tab mới."));
      }, SESSION_PROVISION_TIMEOUT_MS);
    });
    try {
      const info = await Promise.race([reqPromise, timeoutPromise]);
      if (!info.sessionId || !info.sessionId.trim()) {
        throw new Error("Agent returned an empty session ID.");
      }
      return info;
    } catch (err) {
      if (timedOut) {
        void reqPromise
          .then((lateInfo) => {
            if (lateInfo?.sessionId?.trim()) {
              void acpCloseSession(lateInfo.sessionId).catch(() => {});
            }
          })
          .catch(() => {});
      }
      throw err;
    } finally {
      if (timerId !== undefined) window.clearTimeout(timerId);
    }
  };

  // Swap an optimistic tab (new-*/clearing-*) for its real backend session. Runs even when the user
  // switched provider meanwhile (threadsById is global; the background provider's cached view is
  // remapped) so a tab can never be restored later still stuck in isInitializing.
  // Returns false when no tab can reach the session any more: it is then closed, never orphaned.
  const commitProvisionedSession = (
    ctxKey: string,
    expectedEpoch: number,
    tempId: string,
    info: AcpSessionInfo,
    preferredModel: string,
    fallbackThread: ThreadState,
    patch?: Partial<ThreadState>
  ): boolean => {
    const isActiveCtx = activeContextKeyRef.current === ctxKey;
    const epochChanged = (connectEpochByCtxRef.current[ctxKey] || 0) !== expectedEpoch;
    const tabClosed = isActiveCtx
      ? !openThreadIdsRef.current.includes(tempId)
      : !hasBackgroundTabFor(contextViewsRef.current[ctxKey], tempId);
    if (epochChanged || tabClosed) {
      rememberDiscardedTemp(tempId, activeSessionIdRef.current || "");
      setThreadsById((prev) => {
        if (!(tempId in prev)) return prev;
        const next = { ...prev };
        delete next[tempId];
        return next;
      });
      clearSessionDraft(tempId);
      void acpCloseSession(info.sessionId).catch(() => {});
      return false;
    }
    const nextModel = info.currentModelId || preferredModel || defaultModelIdRef.current;
    if (isActiveCtx && info.models.length > 0) setModels(info.models);
    setThreadsById((prev) => {
      const next = { ...prev };
      const curTemp = next[tempId] || fallbackThread;
      delete next[tempId];
      next[info.sessionId] = {
        ...curTemp,
        ...patch,
        sessionId: info.sessionId,
        modelId: nextModel,
        isInitializing: false,
        errorMsg: null,
      };
      return next;
    });
    migrateSessionDraft(tempId, info.sessionId);
    if (isActiveCtx) {
      const nextOpen = openThreadIdsRef.current.includes(tempId)
        ? openThreadIdsRef.current.map((id) => (id === tempId ? info.sessionId : id))
        : openThreadIdsRef.current.includes(info.sessionId)
          ? openThreadIdsRef.current
          : [...openThreadIdsRef.current, info.sessionId];
      openThreadIdsRef.current = nextOpen;
      setOpenThreadIds((prev) => {
        if (prev.includes(tempId)) {
          return prev.map((id) => (id === tempId ? info.sessionId : id));
        }
        return prev.includes(info.sessionId) ? prev : [...prev, info.sessionId];
      });
      if (activeSessionIdRef.current === tempId) {
        setCurrentSessionId(info.sessionId);
        activeSessionIdRef.current = info.sessionId;
      }
    }
    const view = contextViewsRef.current[ctxKey];
    if (view) {
      contextViewsRef.current[ctxKey] = remapContextViewSession(view, tempId, info.sessionId);
    }
    return true;
  };

  // Re-provision a temp tab whose first provisioning failed, so sending on it self-heals.
  const reprovisionTempSession = (tempId: string): Promise<string | null> => {
    const inflight = pendingClearPromiseRef.current[tempId];
    if (inflight) return inflight;
    const thread = threadsByIdRef.current[tempId];
    const targetDir = thread?.workspaceDir || workspaceDirRef.current || "";
    if (!thread || !targetDir) return Promise.resolve(null);
    const ctxKey = activeContextKeyRef.current;
    const startEpoch = connectEpochByCtxRef.current[ctxKey] || 0;
    const targetProvider = providerRef.current;
    const preferredModel =
      thread.modelId || defaultModelIdRef.current || getSavedModelId(targetProvider) || "";
    updateThread(tempId, (t) => ({ ...t, isInitializing: true, errorMsg: null }));
    setGlobalError(null);

    const promise = (async (): Promise<string | null> => {
      try {
        const info = await provisionBackendSession(targetProvider, targetDir, preferredModel);
        if (!commitProvisionedSession(ctxKey, startEpoch, tempId, info, preferredModel, thread)) {
          return null;
        }
        return info.sessionId;
      } catch (err) {
        if ((connectEpochByCtxRef.current[ctxKey] || 0) !== startEpoch) return null;
        updateThread(tempId, (t) => ({ ...t, isInitializing: false, errorMsg: String(err) }));
        if (activeContextKeyRef.current === ctxKey) {
          setGlobalError(String(err));
        }
        return null;
      } finally {
        delete pendingClearPromiseRef.current[tempId];
      }
    })();
    pendingClearPromiseRef.current[tempId] = promise;
    return promise;
  };

  const handleClearCurrentSession = async () => {
    const targetDir = workspaceDir || activeThread?.workspaceDir || "";
    if (!targetDir || status !== "ready") return;
    const oldSessionId = activeSessionIdRef.current;
    const oldThread = oldSessionId ? threadsByIdRef.current[oldSessionId] : undefined;
    // Cmd+K bypasses the disabled header button: never clear a tab that is still provisioning
    if (
      oldThread?.isInitializing ||
      (oldSessionId && Boolean(pendingClearPromiseRef.current[oldSessionId]))
    ) {
      showRollbackNotice("Đang khởi tạo session…");
      return;
    }
    const ctxKey = activeContextKeyRef.current;
    const startEpoch = connectEpochByCtxRef.current[ctxKey] || 0;
    const preferredModel =
      currentModelId || defaultModelIdRef.current || getSavedModelId(providerRef.current) || "";
    const wasStreaming = !!oldThread?.isStreaming;
    const clearProvider = providerRef.current;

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
      setPendingPermissionsBySession((prev) => {
        if (!(oldSessionId in prev)) return prev;
        const next = { ...prev };
        delete next[oldSessionId];
        return next;
      });
      setVisibleMsgLimitBySession((prev) => {
        if (!(oldSessionId in prev)) return prev;
        const next = { ...prev };
        delete next[oldSessionId];
        return next;
      });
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
    const nextOpenClear =
      oldSessionId && openThreadIdsRef.current.includes(oldSessionId)
        ? openThreadIdsRef.current.map((id) => (id === oldSessionId ? tempId : id))
        : openThreadIdsRef.current.includes(tempId)
          ? openThreadIdsRef.current
          : [...openThreadIdsRef.current, tempId];
    openThreadIdsRef.current = nextOpenClear;
    setCurrentSessionId(tempId);
    activeSessionIdRef.current = tempId;
    if (contextViewsRef.current[ctxKey]) {
      contextViewsRef.current[ctxKey] = {
        ...contextViewsRef.current[ctxKey],
        openThreadIds: nextOpenClear,
        currentSessionId: tempId,
      };
    }
    setSavedThreadId(targetDir, clearProvider, null);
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

        // Backend recycles the old idle worker when possible and fully closes oldSessionId once the
        // new session exists — also when it was streaming or lives in another project's context.
        const info = await provisionBackendSession(
          clearProvider,
          sessionDir,
          preferredModel,
          oldSessionId
        );

        // Commit even if the user switched provider meanwhile so the tab never stays isInitializing
        if (
          !commitProvisionedSession(
            ctxKey,
            startEpoch,
            tempId,
            info,
            preferredModel,
            optimisticThread
          )
        ) {
          return null;
        }
        if (activeContextKeyRef.current === ctxKey) {
          void fetchSessions(targetDir, ctxKey);
        }
        return info.sessionId;
      } catch (err) {
        // The old thread is already gone from the UI: release its backend session so it never lingers
        // as an orphan worker / stale primary that a later "new thread" would silently resume.
        const replacedSid = toReplaceableSessionId(oldSessionId);
        if (replacedSid) {
          void acpCloseSession(replacedSid).catch(() => {});
        }
        if ((connectEpochByCtxRef.current[ctxKey] || 0) !== startEpoch) {
          rememberDiscardedTemp(tempId, activeSessionIdRef.current || "");
          setThreadsById((prev) => {
            if (!(tempId in prev)) return prev;
            const next = { ...prev };
            delete next[tempId];
            return next;
          });
          clearSessionDraft(tempId);
          return null;
        }
        const isActiveCtx = activeContextKeyRef.current === ctxKey;
        // Keep the temp tab but unlock it: the next send self-heals via reprovisionTempSession
        updateThread(tempId, (t) => ({
          ...t,
          isInitializing: false,
          errorMsg: isActiveCtx ? String(err) : t.errorMsg,
        }));
        if (isActiveCtx) {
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
      const t = threadsById[sessionId];
      setSavedThreadId(t.focusedProjectDir || t.workspaceDir || workspaceDir, provider, sessionId);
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
    // Streaming tabs cannot be closed mid-turn; initializing tabs CAN be closed — if their
    // provisioning promise resolves later, commitProvisionedSession detects the closed tab and
    // closes the orphaned backend session instead of resurrecting a ghost tab.
    if (t?.isStreaming || openThreadIds.length <= 1) return;
    const nextOpen = openThreadIds.filter((id) => id !== sessionId);
    setOpenThreadIds(nextOpen);
    openThreadIdsRef.current = nextOpen;
    const activeCtx = activeContextKeyRef.current;
    if (contextViewsRef.current[activeCtx]) {
      contextViewsRef.current[activeCtx] = remapContextViewSession(
        contextViewsRef.current[activeCtx],
        sessionId,
        null,
        nextOpen[0] || ""
      );
    }
    if (isTempSessionId(sessionId)) {
      rememberDiscardedTemp(sessionId, nextOpen[0] || "");
    } else {
      void acpCloseSession(sessionId).catch(() => {});
    }

    const msgIdsToPrune = t ? t.messages.map((m) => m.id) : [];
    delete queueBySessionRef.current[sessionId];
    delete replayMsgCountBySessionRef.current[sessionId];
    delete activeAssistantBySessionRef.current[sessionId];
    delete streamStartedAtBySessionRef.current[sessionId];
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
    setPendingPermissionsBySession((prev) => {
      if (!(sessionId in prev)) return prev;
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
    setVisibleMsgLimitBySession((prev) => {
      if (!(sessionId in prev)) return prev;
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });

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
      setPendingPermissionsBySession((prev) => {
        if (!(replaceTabId! in prev)) return prev;
        const next = { ...prev };
        delete next[replaceTabId!];
        return next;
      });
      setVisibleMsgLimitBySession((prev) => {
        if (!(replaceTabId! in prev)) return prev;
        const next = { ...prev };
        delete next[replaceTabId!];
        return next;
      });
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
    const toCancel = pendingPermissionsBySession[currentSessionId] || [];
    setPendingPermissionsBySession((prev) => {
      if (!(currentSessionId in prev)) return prev;
      const next = { ...prev };
      delete next[currentSessionId];
      return next;
    });
    for (const item of toCancel) {
      void acpRespondPermission(item.requestId, "cancel").catch(() => {});
    }
    try {
      await acpCancel(currentSessionId);
    } catch {
      // ignore cancel race
    }
  };

  const handleRespondPermission = useCallback(
    async (
      requestId: string,
      decision: "allow_once" | "allow_session" | "deny",
      optionId?: string
    ) => {
      if (respondingPermIdsRef.current.has(requestId)) return;
      respondingPermIdsRef.current.add(requestId);
      setRespondingPermId(requestId);
      try {
        await acpRespondPermission(requestId, decision, optionId);
      } catch {
        // ignore if request already resolved/cancelled
      } finally {
        respondingPermIdsRef.current.delete(requestId);
        setRespondingPermId((cur) => (cur === requestId ? null : cur));
        setPendingPermissionsBySession((prev) => {
          let targetSessionId: string | null = null;
          for (const [sid, list] of Object.entries(prev)) {
            if (list.some((item) => item.requestId === requestId)) {
              targetSessionId = sid;
              break;
            }
          }
          const resolvedSessionId = targetSessionId ?? currentSessionId;
          let changed = false;
          const next: Record<string, PendingPermissionRequest[]> = {};
          for (const [sid, list] of Object.entries(prev)) {
            const filtered = list.filter((item) => {
              if (item.requestId === requestId) return false;
              if (decision === "allow_session" && item.sessionId === resolvedSessionId) {
                return false;
              }
              return true;
            });
            if (filtered.length !== list.length) changed = true;
            if (filtered.length > 0) next[sid] = filtered;
          }
          return changed ? next : prev;
        });
      }
    },
    [currentSessionId]
  );

  const pendingPermissionCounts = useMemo(() => {
    const out: Record<string, number> = {};
    for (const [sid, list] of Object.entries(pendingPermissionsBySession)) {
      if (list.length > 0) out[sid] = list.length;
    }
    return out;
  }, [pendingPermissionsBySession]);

  const activePendingPermissions = currentSessionId
    ? pendingPermissionsBySession[currentSessionId] || []
    : [];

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

  const showThreadTabs = openThreadIds.length > 0;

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

      <AgentHeaderBar
        provider={provider}
        onProviderChange={onProviderChange}
        runningCountByProvider={runningCountByProvider}
        status={status}
        isAuthenticated={isAuthenticated}
        isInitializing={isInitializing}
        atThreadLimit={atThreadLimit}
        openThreadCount={openThreadIds.length}
        historyMenuRef={historyMenuRef}
        historyOpen={historyOpen}
        historyLoading={historyLoading}
        historySearch={historySearch}
        historyScope={historyScope}
        sessions={sessions}
        filteredSessions={filteredSessions}
        currentSessionId={currentSessionId}
        threadsById={threadsById}
        workspaceDir={workspaceDir}
        activeThreadWorkspaceDir={activeThread?.workspaceDir}
        onToggleHistory={handleToggleHistory}
        onHistoryScopeChange={(scope) => {
          setHistoryScope(scope);
          historyScopeRef.current = scope;
          void fetchSessions(activeThread?.workspaceDir || workspaceDir, undefined, scope);
        }}
        onHistorySearchChange={setHistorySearch}
        onRefreshSessions={() => void fetchSessions(activeThread?.workspaceDir || workspaceDir)}
        onSelectSession={(sess) => void handleSelectSession(sess)}
        projectOptions={projectOptions}
        activeProjectDir={activeProjectDir}
        onNewSession={(dir) => void handleNewSession(dir)}
        onClearCurrentSession={() => void handleClearCurrentSession()}
      />

      <ThreadTabsBar
        showThreadTabs={showThreadTabs}
        showProjectBadge={projectOptions.length > 1}
        openThreadIds={openThreadIds}
        threadsById={threadsById}
        currentSessionId={currentSessionId}
        atThreadLimit={atThreadLimit}
        threadTabsScrollRef={threadTabsScrollRef}
        threadTabElsRef={threadTabElsRef}
        threadCountPillRef={threadCountPillRef}
        threadTabGhostElRef={threadTabGhostElRef}
        threadTabGhostLeftRef={threadTabGhostLeftRef}
        suppressThreadTabClickRef={suppressThreadTabClickRef}
        threadTabDragGhost={threadTabDragGhost}
        onStartThreadTabDrag={startThreadTabDrag}
        onSwitchThreadTab={handleSwitchThreadTab}
        onCloseThreadTab={handleCloseThreadTab}
        onEnsureOpenTab={ensureOpenTab}
        showSubagentBar={false}
        subagentListOpen={subagentListOpen}
        onToggleSubagentList={() => setSubagentListOpen((v) => !v)}
        runningSubagents={runningSubagents}
        runningThreads={runningThreads}
        runningThreadsCount={runningThreadsCount}
        pendingPermissionCounts={pendingPermissionCounts}
      />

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

      <ThreadTabsBar
        showThreadTabs={false}
        openThreadIds={openThreadIds}
        threadsById={threadsById}
        currentSessionId={currentSessionId}
        atThreadLimit={atThreadLimit}
        threadTabsScrollRef={threadTabsScrollRef}
        threadTabElsRef={threadTabElsRef}
        threadCountPillRef={threadCountPillRef}
        threadTabGhostElRef={threadTabGhostElRef}
        threadTabGhostLeftRef={threadTabGhostLeftRef}
        suppressThreadTabClickRef={suppressThreadTabClickRef}
        threadTabDragGhost={threadTabDragGhost}
        onStartThreadTabDrag={startThreadTabDrag}
        onSwitchThreadTab={handleSwitchThreadTab}
        onCloseThreadTab={handleCloseThreadTab}
        onEnsureOpenTab={ensureOpenTab}
        showSubagentBar={showSubagentBar}
        subagentListOpen={subagentListOpen}
        onToggleSubagentList={() => setSubagentListOpen((v) => !v)}
        runningSubagents={runningSubagents}
        runningThreads={runningThreads}
        runningThreadsCount={runningThreadsCount}
      />

      <div className="agent-messages-wrap">
        <div
          className="agent-messages"
          ref={messagesContainerRef}
          onScroll={handleMessagesScroll}
        >
          {isLoadingHistory && (
            <div className="chat-system">
              <LogoLoading size={18} className="inline-logo-loading" />
              Đang tải lịch sử thread...
            </div>
          )}
          {hiddenMsgCount > 0 && (
            <button
              type="button"
              className="chat-load-earlier-btn"
              onClick={() => expandEarlierMessages(currentSessionId)}
            >
              Hiển thị thêm {hiddenMsgCount} tin nhắn cũ hơn
            </button>
          )}
          {visibleMessages.map((msg) => {
            const isStreamingBubble =
              isStreaming && activeAssistantBySessionRef.current[currentSessionId] === msg.id;
            return (
              <ChatMessageRow
                key={msg.id}
                msg={msg}
                workspaceDir={effectiveFocusedProject || activeThread?.workspaceDir || workspaceDir}
                openProjects={openProjects}
                onOpenFile={onOpenFile}
                onPreviewImages={handlePreviewImages}
                isThoughtOpen={!!expandedThoughts[msg.id]}
                isCurrentStreamingBubble={isStreamingBubble}
                sessionId={currentSessionId}
                lastActivityAtRef={lastActivityAtBySessionRef}
                streamStartedAtRef={streamStartedAtBySessionRef}
                stderrHint={isStreamingBubble ? activeThread?.stderrHint || null : null}
                onToggleThought={handleToggleThought}
                onRetryPrompt={handleRetryPrompt}
                onRequestRollback={handleRequestRollback}
              />
            );
          })}
          {isStreaming &&
            !messages.some(
              (m) => m.id === activeAssistantBySessionRef.current[currentSessionId]
            ) && (
            <div className="chat-msg assistant">
              <div className="chat-bubble assistant">
                <StreamingActivityBar
                  sessionId={currentSessionId}
                  lastActivityAtRef={lastActivityAtBySessionRef}
                  streamStartedAtRef={streamStartedAtBySessionRef}
                  stderrHint={activeThread?.stderrHint || null}
                />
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


      {activePendingPermissions.length > 0 && (
        <PermissionGateCard
          request={activePendingPermissions[0]}
          queueCount={activePendingPermissions.length}
          busy={respondingPermId === activePendingPermissions[0].requestId}
          onRespond={(reqId, decision, optId) =>
            void handleRespondPermission(reqId, decision, optId)
          }
        />
      )}

      <QueuedMessagesTray
        activeQueue={activeQueue}
        currentSessionId={currentSessionId}
        editingQueueId={editingQueueId}
        editingQueueText={editingQueueText}
        onEditingQueueTextChange={setEditingQueueText}
        onStartEdit={handleStartEditQueued}
        onCancelEdit={handleCancelEditQueued}
        onSaveEdit={handleSaveEditQueued}
        onRemoveItem={handleRemoveQueuedItem}
        onSendNow={(sid, id) => void handleSendQueuedNow(sid, id)}
      />

      <AgentComposer
        provider={provider}
        providerLabel={providerLabel}
        status={status}
        isStreaming={isStreaming}
        isInitializing={isInitializing}
        workspaceDir={workspaceDir}
        hasComposerContent={hasComposerContent}
        input={input}
        onInputChange={setInput}
        textareaRef={textareaRef}
        onComposerCaretChange={setComposerCaret}
        onDismissSlashToken={setDismissedSlashToken}
        onPaste={handlePaste}
        onSubmit={handleSubmit}
        onStop={handleStop}
        onAttachButton={handleAttachButton}
        onOpenFile={onOpenFile}
        onPreviewImages={handlePreviewImages}
        attachedPaths={attachedPaths}
        setAttachedPaths={setAttachedPaths}
        pastedImages={pastedImages}
        setPastedImages={setPastedImages}
        removedPastedImageIdsRef={removedPastedImageIdsRef}
        selectedSkills={selectedSkills}
        setSelectedSkills={setSelectedSkills}
        lineRefs={lineRefs}
        setLineRefs={setLineRefs}
        slashMenuRef={slashMenuRef}
        slashMenuVisible={slashMenuVisible}
        slashItems={slashItems}
        slashSelectedIndex={slashSelectedIndex}
        setSlashSelectedIndex={setSlashSelectedIndex}
        slashTokenKey={slashMatch?.tokenKey ?? null}
        onSelectSlashItem={handleSelectSlashItem}
        projectMenuRef={projectMenuRef}
        projectMenuOpen={projectMenuOpen}
        setProjectMenuOpen={setProjectMenuOpen}
        projectOptions={projectOptions}
        effectiveFocusedProject={effectiveFocusedProject}
        effectiveFocusedProjectLabel={effectiveFocusedProjectLabel}
        onSelectThreadProject={handleSelectThreadProject}
        modelMenuRef={modelMenuRef}
        modelMenuOpen={modelMenuOpen}
        setModelMenuOpen={setModelMenuOpen}
        models={models}
        modelGroups={modelGroups}
        currentModelId={currentModelId}
        currentModelLabel={currentModelLabel}
        expandedModelGroup={expandedModelGroup}
        setExpandedModelGroup={setExpandedModelGroup}
        onModelChange={handleModelChange}
      />

      {rollbackNotice && (
        <div className="agent-rollback-notice">
          <Undo2 size={12} />
          <span>{rollbackNotice}</span>
        </div>
      )}

      {rollbackDialog && (
        <RollbackDialogModal
          dialog={rollbackDialog}
          isRepoBusy={isRollbackRepoBusy}
          onClose={() => setRollbackDialog(null)}
          onChange={setRollbackDialog}
          onConfirm={() => void handleConfirmRollback()}
          onOpenFile={onOpenFile}
        />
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
