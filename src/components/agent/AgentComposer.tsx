import React from "react";
import {
  ArrowUp,
  AtSign,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FolderOpen,
  Paperclip,
  Sparkles,
  Square,
  Terminal,
  X,
} from "lucide-react";
import {
  convertFileSrc,
  deletePath,
  type AcpModel,
  type AgentProvider,
} from "../../lib/tauri";
import { FileIcon } from "../FileIcon";
import { ChatImageThumb, type ChatPreviewImage } from "../ChatImageLightbox";
import { isImageFilePath, MOD_SYMBOL, pathBasename } from "../../lib/pathUtils";
import type { SlashMenuItem } from "../../lib/slashSkillUtils";
import { LogoLoading } from "./ChatMessageRow";
import { parseLineRangeBounds } from "./agentUtils";
import type {
  LineContextRef,
  ModelGroup,
  PastedImageItem,
  SelectedSkillRef,
} from "./types";

interface AgentComposerProps {
  provider: AgentProvider;
  providerLabel: string;
  status: "idle" | "connecting" | "ready" | "error";
  isStreaming: boolean;
  isInitializing: boolean;
  workspaceDir: string;
  hasComposerContent: boolean;
  input: string;
  onInputChange: (val: string) => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  onComposerCaretChange: (caret: number) => void;
  onDismissSlashToken: (token: string | null) => void;
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  onSubmit: (e?: React.FormEvent) => void;
  onStop: () => void;
  onAttachButton: () => void;
  onOpenFile: (absPath: string, line?: number, endLine?: number) => void;
  onPreviewImages: (images: ChatPreviewImage[], index: number) => void;
  attachedPaths: string[];
  setAttachedPaths: React.Dispatch<React.SetStateAction<string[]>>;
  pastedImages: PastedImageItem[];
  setPastedImages: React.Dispatch<React.SetStateAction<PastedImageItem[]>>;
  removedPastedImageIdsRef: React.MutableRefObject<Set<string>>;
  selectedSkills: SelectedSkillRef[];
  setSelectedSkills: React.Dispatch<React.SetStateAction<SelectedSkillRef[]>>;
  lineRefs: LineContextRef[];
  setLineRefs: React.Dispatch<React.SetStateAction<LineContextRef[]>>;
  slashMenuRef: React.RefObject<HTMLDivElement | null>;
  slashMenuVisible: boolean;
  slashItems: SlashMenuItem[];
  slashSelectedIndex: number;
  setSlashSelectedIndex: React.Dispatch<React.SetStateAction<number>>;
  slashTokenKey: string | null;
  onSelectSlashItem: (item: SlashMenuItem) => void;
  projectMenuRef: React.RefObject<HTMLDivElement | null>;
  projectMenuOpen: boolean;
  setProjectMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  projectOptions: Array<{ dir: string; label: string }>;
  effectiveFocusedProject: string;
  effectiveFocusedProjectLabel: string;
  onSelectThreadProject: (dir: string) => void;
  onBrowseThreadProject: () => void;
  modelMenuRef: React.RefObject<HTMLDivElement | null>;
  modelMenuOpen: boolean;
  setModelMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  models: AcpModel[];
  modelGroups: ModelGroup[];
  currentModelId: string;
  currentModelLabel: string;
  expandedModelGroup: string | null;
  setExpandedModelGroup: React.Dispatch<React.SetStateAction<string | null>>;
  onModelChange: (modelId: string) => void;
}

export const AgentComposer: React.FC<AgentComposerProps> = ({
  provider,
  providerLabel,
  status,
  isStreaming,
  isInitializing,
  workspaceDir,
  hasComposerContent,
  input,
  onInputChange,
  textareaRef,
  onComposerCaretChange,
  onDismissSlashToken,
  onPaste,
  onSubmit,
  onStop,
  onAttachButton,
  onOpenFile,
  onPreviewImages,
  attachedPaths,
  setAttachedPaths,
  pastedImages,
  setPastedImages,
  removedPastedImageIdsRef,
  selectedSkills,
  setSelectedSkills,
  lineRefs,
  setLineRefs,
  slashMenuRef,
  slashMenuVisible,
  slashItems,
  slashSelectedIndex,
  setSlashSelectedIndex,
  slashTokenKey,
  onSelectSlashItem,
  projectMenuRef,
  projectMenuOpen,
  setProjectMenuOpen,
  projectOptions,
  effectiveFocusedProject,
  effectiveFocusedProjectLabel,
  onSelectThreadProject,
  onBrowseThreadProject,
  modelMenuRef,
  modelMenuOpen,
  setModelMenuOpen,
  models,
  modelGroups,
  currentModelId,
  currentModelLabel,
  expandedModelGroup,
  setExpandedModelGroup,
  onModelChange,
}) => {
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
    <form className="agent-composer" onSubmit={onSubmit}>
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
                      onSelectSlashItem(item);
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

        {composerPreviewImages.length > 0 && (
          <div className="composer-image-strip">
            {attachedImagePaths.map((p, idx) => (
              <ChatImageThumb
                key={`att-${p}`}
                image={composerPreviewImages[idx]}
                variant="composer"
                onPreview={() => onPreviewImages(composerPreviewImages, idx)}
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
                    onPreviewImages(composerPreviewImages, previewIdx)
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
            onInputChange(e.target.value);
            onComposerCaretChange(e.target.selectionStart ?? e.target.value.length);
            onDismissSlashToken(null);
          }}
          onClick={(e) => {
            onComposerCaretChange(e.currentTarget.selectionStart ?? 0);
          }}
          onKeyUp={(e) => {
            if (
              e.key === "ArrowLeft" ||
              e.key === "ArrowRight" ||
              e.key === "Home" ||
              e.key === "End"
            ) {
              onComposerCaretChange(e.currentTarget.selectionStart ?? 0);
            }
          }}
          onPaste={onPaste}
          onKeyDown={(e) => {
            if (slashMenuVisible && slashItems.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSlashSelectedIndex((i) => (i + 1) % slashItems.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setSlashSelectedIndex(
                  (i) => (i - 1 + slashItems.length) % slashItems.length
                );
                return;
              }
              if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
                e.preventDefault();
                onSelectSlashItem(slashItems[slashSelectedIndex] || slashItems[0]);
                return;
              }
              if (e.key === "Escape" && slashTokenKey) {
                e.preventDefault();
                onDismissSlashToken(slashTokenKey);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              onSubmit();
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

        <div className="composer-footer">
          <div className="composer-footer-left">
            <button
              type="button"
              className="composer-tool-btn"
              onClick={onAttachButton}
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
                          onClick={() => onSelectThreadProject(opt.dir)}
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
                      onClick={onBrowseThreadProject}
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
                disabled={
                  status !== "ready" ||
                  isStreaming ||
                  isInitializing ||
                  models.length === 0
                }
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
                            onClick={() => onModelChange(m.modelId)}
                          >
                            <span className="model-option-left">
                              <span
                                className={`model-active-dot ${isSelected ? "on" : ""}`}
                              />
                              <span className="model-option-name">{m.name}</span>
                            </span>
                            {isSelected && (
                              <Check size={12} className="model-option-check" />
                            )}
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
                              <span
                                className={`model-active-dot ${selectedItem ? "on" : ""}`}
                              />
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
                                      onClick={() => onModelChange(m.modelId)}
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
                onClick={onStop}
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
  );
};
