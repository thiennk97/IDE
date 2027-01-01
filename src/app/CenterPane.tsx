import React, { Suspense, lazy } from "react";
import {
  Code2,
  Columns2,
  Eye,
  FolderOpen,
  MoreHorizontal,
  Search,
  Table2,
  X,
} from "lucide-react";
import type { LspContentChange, SymbolDefinition } from "../lib/tauri";
import {
  lookupGitDecorFromSnapshot,
  useDiagnosticsForPath,
  useGitHunksForPath,
  useGitStore,
  type DiagnosticsStore,
  type GitStore,
} from "../stores/externalStores";
import {
  isSamePath,
  isSubpathOf,
  MOD_LABEL,
  MOD_SYMBOL,
  SHIFT_SYMBOL,
} from "../lib/pathUtils";
import type { EditorThemeName } from "../lib/languages";
import type { IdeSettings } from "../lib/ideSettings";
import { FileIcon } from "../components/FileIcon";
import type { GitDecorStatus } from "../components/FileTree";
import { FindResultsView } from "../components/FindResultsView";
import {
  EditorPane,
  flushAllPendingEditorChanges,
  type CursorSelectionInfo,
  type EditorJumpTarget,
  type SearchHighlightSpec,
} from "../components/EditorPane";
import { ChatMarkdown } from "../components/ChatMarkdown";
import { ErrorBoundary } from "../components/ErrorBoundary";
import {
  NOOP_CURSOR,
  type DiffViewState,
  type FindResultsTabState,
  type OpenTab,
} from "./appUtils";

const TabGitName: React.FC<{ gitStore: GitStore; path: string; name: string }> = React.memo(
  ({ gitStore, path, name }) => {
    const tabGitStatus = useGitStore(gitStore, (s) => lookupGitDecorFromSnapshot(s.byProject, path));
    return <span className={`tab-name ${tabGitStatus ? `git-${tabGitStatus}` : ""}`}>{name}</span>;
  }
);

const ConnectedEditorPane: React.FC<
  Omit<React.ComponentProps<typeof EditorPane>, "gitHunks" | "diagnostics"> & {
    gitStore: GitStore;
    diagnosticsStore: DiagnosticsStore;
  }
> = React.memo(({ gitStore, diagnosticsStore, filePath, ...props }) => {
  const gitHunks = useGitHunksForPath(gitStore, filePath);
  const diagnostics = useDiagnosticsForPath(diagnosticsStore, filePath);
  return <EditorPane filePath={filePath} gitHunks={gitHunks} diagnostics={diagnostics} {...props} />;
});
import type { TabContextMenuState } from "./AppOverlays";

const DiffViewer = lazy(() =>
  import("../components/DiffViewer").then((m) => ({ default: m.DiffViewer }))
);
const ImageViewer = lazy(() =>
  import("../components/ImageViewer").then((m) => ({ default: m.ImageViewer }))
);
const MediaViewer = lazy(() =>
  import("../components/MediaViewer").then((m) => ({ default: m.MediaViewer }))
);
const TerminalPanel = lazy(() =>
  import("../components/TerminalPanel").then((m) => ({ default: m.TerminalPanel }))
);
const CsvViewer = lazy(() =>
  import("../components/CsvViewer").then((m) => ({ default: m.CsvViewer }))
);

interface TabDragGhostState {
  path: string;
  name: string;
  isActive: boolean;
  isDirty: boolean;
  gitStatus?: GitDecorStatus;
  left: number;
  top: number;
  width: number;
  height: number;
}

interface CenterPaneProps {
  tabsScrollRef: React.RefObject<HTMLDivElement | null>;
  tabElsRef: React.MutableRefObject<Map<string, HTMLDivElement>>;
  suppressTabClickRef: React.MutableRefObject<boolean>;
  findResultsTab: FindResultsTabState | null;
  showingFindResults: boolean;
  diffView: DiffViewState | null;
  setDiffView: React.Dispatch<React.SetStateAction<DiffViewState | null>>;
  setShowingFindResults: React.Dispatch<React.SetStateAction<boolean>>;
  setFindResultsTab: React.Dispatch<React.SetStateAction<FindResultsTabState | null>>;
  tabs: OpenTab[];
  activeTab: OpenTab | null;
  activeTabPath: string | null;
  setActiveTabPath: (path: string) => void;
  lookupGitDecor: (path: string) => GitDecorStatus | undefined;
  tabDragGhost: TabDragGhostState | null;
  onStartTabDrag: (
    e: React.MouseEvent<HTMLDivElement>,
    tab: OpenTab,
    isActive: boolean,
    gitStatus?: GitDecorStatus
  ) => void;
  autoSaveActiveFile: () => void;
  revealTabInSidebar: (path: string) => void;
  closeTab: (path: string, e?: React.MouseEvent) => void;
  openTabContextMenu: (
    e: React.MouseEvent,
    path: string,
    anchorRect?: DOMRect
  ) => void;
  tabContextMenu: TabContextMenuState | null;
  setTabContextMenu: React.Dispatch<React.SetStateAction<TabContextMenuState | null>>;
  activeIsMarkdown: boolean;
  activeIsCsv: boolean;
  activePreviewOn: boolean;
  setPreviewModeByPath: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  splitTab: OpenTab | null;
  splitTabPath: string | null;
  setSplitTabPath: React.Dispatch<React.SetStateAction<string | null>>;
  onToggleSplitEditor: () => void;
  openFile: (path: string, line?: number) => Promise<void> | void;
  setActiveSearchHighlight: React.Dispatch<React.SetStateAction<SearchHighlightSpec | null>>;
  getTabLiveContent: (tab: OpenTab) => string;
  projects: string[];
  workspaceDir: string;
  handleRevealInFinder: (path: string) => void;
  handleAttachToAgent: (path: string) => void;
  handleOpenImageAsText: (path: string) => void;
  stableOpenFileFromAgent: (absPath: string, line?: number, endLine?: number) => void;
  contentSyncSeq: number;
  splitContentSyncSeq: number;
  themeName: EditorThemeName;
  packagesRevision: number;
  fontSize: number;
  extraSettings: Omit<IdeSettings, "themeName" | "iconPackId" | "editorFontSize">;
  jumpTarget: EditorJumpTarget | null;
  editorFocusSeq: number;
  activeSearchHighlight: SearchHighlightSpec | null;
  gitStore: GitStore;
  diagnosticsStore: DiagnosticsStore;
  activeLspReadyKeys: string[];
  splitLspReadyKeys: string[];
  handleEditorChange: (value: string) => void;
  handleEditorLspChanges: (filePath: string, changes: LspContentChange[]) => void;
  largeFileOverrideByPath?: Record<string, boolean>;
  onEnableFullLargeFile?: (filePath: string) => void;
  saveActiveFile: () => void;
  handleCursorChange: (info: CursorSelectionInfo) => void;
  handleInlineAgentPrompt: (instruction: string, selection: CursorSelectionInfo) => void;
  handleShowDefinitions: (symbol: string, defs: SymbolDefinition[]) => void;
  flushLspForFile: (filePath: string, content: string) => Promise<void>;
  handleConsumeJumpTarget: (seq: number) => void;
  showToast: (msg: string) => void;
  handleClearSearchHighlight: () => void;
  handleEditorSendToChat: (filePath: string, startLine: number, endLine: number) => void;
  handleEditorFindInProject: (queryText: string) => void;
  handleEditorShowFileDiff: (filePath: string) => void;
  handleEditorShowCommitDiff: (
    absPath: string,
    commitHash: string,
    opts?: { fileOnly?: boolean; subtitle?: string }
  ) => void;
  handleSplitEditorChange: (value: string) => void;
  handleSplitEditorSave: () => void;
  handleSplitEditorBlurSave: () => void;
  onAddProjectFolder: () => void;
  terminalEverOpened: boolean;
  showTerminal: boolean;
  terminalHeight: number;
  onCloseTerminal: () => void;
  onStartTerminalResize: (e: React.MouseEvent) => void;
}

export const CenterPane: React.FC<CenterPaneProps> = ({
  tabsScrollRef,
  tabElsRef,
  suppressTabClickRef,
  findResultsTab,
  showingFindResults,
  diffView,
  setDiffView,
  setShowingFindResults,
  setFindResultsTab,
  tabs,
  activeTab,
  activeTabPath,
  setActiveTabPath,
  lookupGitDecor,
  tabDragGhost,
  onStartTabDrag,
  autoSaveActiveFile,
  revealTabInSidebar,
  closeTab,
  openTabContextMenu,
  tabContextMenu,
  setTabContextMenu,
  activeIsMarkdown,
  activeIsCsv,
  activePreviewOn,
  setPreviewModeByPath,
  splitTab,
  splitTabPath,
  setSplitTabPath,
  onToggleSplitEditor,
  openFile,
  setActiveSearchHighlight,
  getTabLiveContent,
  projects,
  workspaceDir,
  handleRevealInFinder,
  handleAttachToAgent,
  handleOpenImageAsText,
  stableOpenFileFromAgent,
  contentSyncSeq,
  splitContentSyncSeq,
  themeName,
  packagesRevision,
  fontSize,
  extraSettings,
  jumpTarget,
  editorFocusSeq,
  activeSearchHighlight,
  gitStore,
  diagnosticsStore,
  activeLspReadyKeys,
  splitLspReadyKeys,
  handleEditorChange,
  handleEditorLspChanges,
  largeFileOverrideByPath,
  onEnableFullLargeFile,
  saveActiveFile,
  handleCursorChange,
  handleInlineAgentPrompt,
  handleShowDefinitions,
  flushLspForFile,
  handleConsumeJumpTarget,
  showToast,
  handleClearSearchHighlight,
  handleEditorSendToChat,
  handleEditorFindInProject,
  handleEditorShowFileDiff,
  handleEditorShowCommitDiff,
  handleSplitEditorChange,
  handleSplitEditorSave,
  handleSplitEditorBlurSave,
  onAddProjectFolder,
  terminalEverOpened,
  showTerminal,
  terminalHeight,
  onCloseTerminal,
  onStartTerminalResize,
}) => (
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
          const isDragging = tabDragGhost?.path === tab.path;
          return (
            <div
              key={tab.path}
              ref={(el) => {
                if (el) tabElsRef.current.set(tab.path, el);
                else tabElsRef.current.delete(tab.path);
              }}
              className={`editor-tab ${isActive ? "active" : ""} ${isDirty ? "dirty" : ""} ${isDragging ? "dragging-slot" : ""}`}
              onMouseDown={(e) => onStartTabDrag(e, tab, isActive, lookupGitDecor(tab.path))}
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
              <TabGitName gitStore={gitStore} path={tab.path} name={tab.name} />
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
          {activeTab &&
            !diffView &&
            !showingFindResults &&
            !activeTab.isImageTab &&
            !activeTab.isMediaTab && (
              <button
                type="button"
                className={`tabbar-action-btn ${splitTabPath ? "active" : ""}`}
                onClick={onToggleSplitEditor}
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
                  <ConnectedEditorPane
                    paneId="primary"
                    gitStore={gitStore}
                    diagnosticsStore={diagnosticsStore}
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
                    lspReady={activeLspReadyKeys.length > 0}
                    lspServerKeys={activeLspReadyKeys}
                    onChange={handleEditorChange}
                    onLspChanges={handleEditorLspChanges}
                    largeFileOverride={Boolean(largeFileOverrideByPath?.[activeTab.path])}
                    onEnableFullLargeFile={onEnableFullLargeFile}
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
                      <ConnectedEditorPane
                        paneId="split"
                        gitStore={gitStore}
                        diagnosticsStore={diagnosticsStore}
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
                        lspReady={splitLspReadyKeys.length > 0}
                        lspServerKeys={splitLspReadyKeys}
                        onChange={handleSplitEditorChange}
                        onLspChanges={handleEditorLspChanges}
                        largeFileOverride={Boolean(largeFileOverrideByPath?.[splitTab.path])}
                        onEnableFullLargeFile={onEnableFullLargeFile}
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
              <button className="welcome-btn" onClick={onAddProjectFolder}>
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
            onClose={onCloseTerminal}
            onStartResize={onStartTerminalResize}
          />
        </Suspense>
      )}
    </ErrorBoundary>
  </section>
);
