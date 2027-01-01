import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Copy,
  ExternalLink,
  MinusCircle,
  RotateCcw,
  Undo2,
  XCircle,
} from "lucide-react";
import { convertFileSrc, openExternalUrl } from "../../lib/tauri";
import { FileIcon } from "../FileIcon";
import { ChatMarkdown } from "../ChatMarkdown";
import { ChatImageThumb, type ChatPreviewImage } from "../ChatImageLightbox";
import { extractUserMessageImages } from "../../lib/chatImageUtils";
import { formatToolPayloadForDisplay, hasToolDetailContent } from "../../lib/toolDetailUtils";
import {
  isImageFilePath,
  isLikelyFileRef,
  isSafeExternalUrl,
  isSamePath,
  pathBasename,
  resolveFileRefPath,
  splitTrailingUrlPunctuation,
} from "../../lib/pathUtils";
import type { ChatAttachmentTarget, ChatMessage, PlanStepItem, ToolCallItem } from "./types";
import { formatElapsedSec, isPlanMetaTool } from "./agentUtils";

export function renderUserMessageText(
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

export interface ChatMessageRowProps {
  msg: ChatMessage;
  workspaceDir: string;
  openProjects?: string[];
  onOpenFile: (absPath: string, line?: number, endLine?: number) => void;
  onPreviewImages: (images: ChatPreviewImage[], index: number) => void;
  isThoughtOpen: boolean;
  isCurrentStreamingBubble: boolean;
  sessionId?: string;
  lastActivityAtRef?: React.MutableRefObject<Record<string, number>>;
  streamStartedAtRef?: React.MutableRefObject<Record<string, number>>;
  stderrHint?: string | null;
  onToggleThought: (msgId: string) => void;
  onRetryPrompt?: (text: string) => void;
  onRequestRollback?: (msg: ChatMessage) => void;
}

export const LogoLoading: React.FC<{ size?: number; className?: string }> = ({
  size = 18,
  className = "",
}) => {
  const gradId = useId();
  return (
    <span
      className={`mb-loader ${className}`.trim()}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <svg
        width={size}
        height={size}
        viewBox="1.6 2.8 20.2 19.4"
        fill="none"
        className="mb-code-loader-svg"
      >
        <defs>
          <linearGradient
            id={gradId}
            x1="11"
            y1="3"
            x2="21"
            y2="18"
            gradientUnits="userSpaceOnUse"
          >
            <stop stopColor="var(--accent)" />
            <stop offset="1" stopColor="var(--accent-strong)" />
          </linearGradient>
        </defs>
        <path
          d="M8.4 4.1C9 3.4 10 3.1 10.9 3.4L19.4 5.9C20.5 6.3 21.3 7.3 21.3 8.5V16.2C21.3 17.2 20.6 18.1 19.7 18.4L16.7 19.6V10.6C16.7 9.1 15.8 7.9 14.4 7.5L8.4 4.1Z"
          fill={`url(#${gradId})`}
        />
        <rect
          x="2.2"
          y="7.4"
          width="14.9"
          height="14.1"
          rx="3.5"
          fill="var(--loader-box-bg, var(--bg-chrome, #181e26))"
          stroke="var(--accent-strong)"
          strokeWidth="1.3"
        />
        <path
          className="mb-code-glyph mb-code-lt"
          d="M7.0 12.2L4.6 14.5L7.0 16.8"
          stroke="var(--loader-glyph, #ffffff)"
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          className="mb-code-glyph mb-code-sl"
          d="M10.7 11.4L8.7 17.6"
          stroke="var(--accent)"
          strokeWidth="1.95"
          strokeLinecap="round"
        />
        <path
          className="mb-code-glyph mb-code-gt"
          d="M12.4 12.2L14.8 14.5L12.4 16.8"
          stroke="var(--loader-glyph, #ffffff)"
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
};

export const StepDotsSpinner: React.FC = () => (
  <span className="step-dots-spinner" aria-hidden="true">
    <i />
    <i />
    <i />
    <i />
  </span>
);

export const StreamingActivityBar: React.FC<{
  tools?: ToolCallItem[];
  plan?: PlanStepItem[];
  hasText?: boolean;
  hasThoughts?: boolean;
  persistent?: boolean;
  sessionId?: string;
  lastActivityAtRef?: React.MutableRefObject<Record<string, number>>;
  streamStartedAtRef?: React.MutableRefObject<Record<string, number>>;
  stderrHint?: string | null;
}> = ({
  tools,
  plan,
  hasText = false,
  hasThoughts = false,
  persistent = false,
  sessionId,
  lastActivityAtRef,
  streamStartedAtRef,
  stderrHint,
}) => {
  const [elapsedSec, setElapsedSec] = useState(0);
  const [idleSec, setIdleSec] = useState(0);

  useEffect(() => {
    const start = Date.now();
    const update = () => {
      const now = Date.now();
      const startedAt = (sessionId && streamStartedAtRef?.current[sessionId]) || start;
      setElapsedSec(Math.max(0, Math.floor((now - startedAt) / 1000)));
      const lastAct = (sessionId && lastActivityAtRef?.current[sessionId]) || startedAt;
      setIdleSec(Math.max(0, Math.floor((now - lastAct) / 1000)));
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [sessionId, lastActivityAtRef, streamStartedAtRef]);

  const activeTools = (tools || []).filter(
    (t) => t.status !== "completed" && t.status !== "failed" && !isPlanMetaTool(t.title, t.kind)
  );
  const activeStep = (plan || []).find((s) => s.status === "in_progress");
  const isStalled = idleSec >= 120;
  const isQuiet = idleSec >= 45 && !isStalled;

  let statusLabel = "Đang suy nghĩ...";
  if (isStalled) {
    statusLabel = `Chưa có phản hồi mới ${formatElapsedSec(idleSec)} — tác vụ có thể đang chạy nền dài hoặc bị kẹt`;
  } else if (isQuiet) {
    statusLabel = `Đang chờ phản hồi nền (${formatElapsedSec(idleSec)} chưa có cập nhật mới)`;
  } else if (activeTools.length === 1) {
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
    <div
      className={`streaming-indicator-wrap ${isStalled ? "stalled" : ""}`.trim()}
      title={stderrHint || undefined}
    >
      <div
        className={`streaming-indicator ${persistent ? "persistent" : "initial"} ${isStalled ? "stalled" : ""}`.trim()}
      >
        <LogoLoading size={24} />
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
      {stderrHint && (isQuiet || isStalled) && (
        <div className="streaming-stderr-hint" title={stderrHint}>
          {stderrHint}
        </div>
      )}
    </div>
  );
};

const ToolCallAccordionRow: React.FC<{ tool: ToolCallItem }> = React.memo(({ tool }) => {
  const [expanded, setExpanded] = useState(false);
  const [copiedKey, setCopiedKey] = useState<"in" | "out" | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const hasDetails = useMemo(
    () => hasToolDetailContent(tool.rawInput) || hasToolDetailContent(tool.rawOutput),
    [tool.rawInput, tool.rawOutput]
  );

  // Lazy-format payloads ONLY when the accordion is expanded (zero JSON.stringify cost while collapsed)
  const inputText = useMemo(
    () => (expanded ? formatToolPayloadForDisplay(tool.rawInput) : null),
    [expanded, tool.rawInput]
  );
  const outputText = useMemo(
    () => (expanded ? formatToolPayloadForDisplay(tool.rawOutput) : null),
    [expanded, tool.rawOutput]
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const handleCopyDetail = (kind: "in" | "out", text: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        setCopiedKey(kind);
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedKey(null);
        }, 1200);
      })
      .catch(() => {});
  };

  return (
    <div className={`tool-accordion-item ${tool.status}`}>
      <div
        className={`tool-pill ${tool.status} ${hasDetails ? "clickable" : ""}`}
        onClick={hasDetails ? () => setExpanded((v) => !v) : undefined}
        role={hasDetails ? "button" : undefined}
        tabIndex={hasDetails ? 0 : undefined}
        onKeyDown={
          hasDetails
            ? (e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setExpanded((v) => !v);
                }
              }
            : undefined
        }
      >
        {tool.status === "completed" ? (
          <CheckCircle2 size={12} />
        ) : tool.status === "failed" ? (
          <XCircle size={12} />
        ) : (
          <StepDotsSpinner />
        )}
        <span className="tool-title">{tool.title}</span>
        {hasDetails && (
          <span className="tool-expand-chevron">
            {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          </span>
        )}
      </div>
      {expanded && hasDetails && Boolean(inputText || outputText) && (
        <div className="tool-detail-panel">
          {inputText && (
            <div className="tool-detail-section">
              <div className="tool-detail-header">
                <span>Input</span>
                <button
                  type="button"
                  className="tool-detail-copy-btn"
                  onClick={() => handleCopyDetail("in", inputText)}
                >
                  {copiedKey === "in" ? <Check size={10} /> : <Copy size={10} />}
                  <span>{copiedKey === "in" ? "Copied" : "Copy"}</span>
                </button>
              </div>
              <pre className="tool-detail-pre">{inputText}</pre>
            </div>
          )}
          {outputText && (
            <div className="tool-detail-section">
              <div className="tool-detail-header">
                <span>Output</span>
                <button
                  type="button"
                  className="tool-detail-copy-btn"
                  onClick={() => handleCopyDetail("out", outputText)}
                >
                  {copiedKey === "out" ? <Check size={10} /> : <Copy size={10} />}
                  <span>{copiedKey === "out" ? "Copied" : "Copy"}</span>
                </button>
              </div>
              <pre className="tool-detail-pre">{outputText}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

const ToolStepsAccordionCard: React.FC<{ tools: ToolCallItem[] }> = React.memo(({ tools }) => {
  const [collapsed, setCollapsed] = useState(false);
  if (tools.length === 0) return null;
  const doneCount = tools.filter((t) => t.status === "completed").length;
  const allDone = doneCount === tools.length;
  const hasRunning = tools.some((t) => t.status !== "completed" && t.status !== "failed");
  const showHeader = tools.length >= 6 && allDone;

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
            Hoàn thành {doneCount}/{tools.length} đầu mục
          </span>
        </button>
      )}
      {!collapsed && (
        <div className="tool-list compact">
          {tools.map((tool) => (
            <ToolCallAccordionRow key={tool.id} tool={tool} />
          ))}
        </div>
      )}
    </div>
  );
});

export const StepsChecklistCard: React.FC<{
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

export const ChatMessageRow: React.FC<ChatMessageRowProps> = React.memo(
  ({
    msg,
    workspaceDir,
    openProjects,
    onOpenFile,
    onPreviewImages,
    isThoughtOpen,
    isCurrentStreamingBubble,
    sessionId,
    lastActivityAtRef,
    streamStartedAtRef,
    stderrHint,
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
    const checklistSteps: PlanStepItem[] = hasExplicitPlan ? msg.plan! : [];

    const latestTool = visibleTools.length > 0 ? visibleTools[visibleTools.length - 1] : null;
    const activeToolCount = visibleTools.filter(
      (t) => t.status !== "completed" && t.status !== "failed"
    ).length;

    return (
      <div className={`chat-msg assistant${isCurrentStreamingBubble ? " streaming" : ""}`}>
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
                  <ToolCallAccordionRow key={tool.id} tool={tool} />
                ))}
              </div>
            )}
          </div>
        )}

        {hasExplicitPlan && checklistSteps.length > 0 && (
          <StepsChecklistCard steps={checklistSteps} />
        )}
        {!hasExplicitPlan && visibleTools.length > 0 && (
          <ToolStepsAccordionCard tools={visibleTools} />
        )}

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
                sessionId={sessionId}
                lastActivityAtRef={lastActivityAtRef}
                streamStartedAtRef={streamStartedAtRef}
                stderrHint={stderrHint}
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
