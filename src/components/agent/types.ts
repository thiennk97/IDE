import type { AcpModel, AcpSessionSummary, AgentProvider, GitCheckpoint, GitCheckpointChange } from "../../lib/tauri";

export interface ToolCallItem {
  id: string;
  title: string;
  status: string;
  kind?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
}

export type PlanStepStatus = "pending" | "in_progress" | "completed" | "failed" | "skipped";

export interface PlanStepItem {
  content: string;
  status: PlanStepStatus;
  priority?: string;
}

export interface RunningSubagentInfo {
  id: string;
  title: string;
  kind?: string;
  sessionId: string;
  threadTitle: string;
  isCurrentThread: boolean;
}

export interface StoredPromptCheckpoint {
  userIndex: number;
  textPrefix: string;
  checkpoints: GitCheckpoint[];
}

export interface PastedImageItem {
  id: string;
  name: string;
  mimeType: string;
  dataBase64: string;
  absPath?: string;
}

export interface ChatAttachmentTarget {
  label: string;
  absPath?: string;
  line?: number;
  endLine?: number;
  imageDataUrl?: string;
}

export interface ChatMessage {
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

export interface SelectedSkillRef {
  id: string;
  name: string;
  path: string;
  scope: string;
}

export interface QueuedPromptItem {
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

export interface ThreadComposerDraft {
  input: string;
  lineRefs: LineContextRef[];
  attachedPaths: string[];
  pastedImages: PastedImageItem[];
  selectedSkills: SelectedSkillRef[];
}

export const EMPTY_COMPOSER_DRAFT: ThreadComposerDraft = {
  input: "",
  lineRefs: [],
  attachedPaths: [],
  pastedImages: [],
  selectedSkills: [],
};

export interface ThreadState {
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
  stderrHint?: string | null;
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

export interface AgentPanelProps {
  workspaceDir: string;
  activeProjectDir?: string;
  openProjects?: string[];
  provider: AgentProvider;
  isVisible?: boolean;
  autoApprove?: boolean;
  onToggleAutoApprove?: (next: boolean) => void;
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

export interface ModelGroup {
  baseName: string;
  items: { model: AcpModel; variant: string }[];
}

export interface RollbackDialogState {
  msgId: string;
  promptText: string;
  checkpoints: GitCheckpoint[];
  loading: boolean;
  restoring: boolean;
  changes: GitCheckpointChange[];
  selectedPaths: Record<string, boolean>;
  error: string | null;
}

export interface ContextViewCache {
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
