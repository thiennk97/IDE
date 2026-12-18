import React, { useEffect, useRef, useState } from "react";
import {
  Compartment,
  EditorState,
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  EditorView,
  GutterMarker,
  crosshairCursor,
  drawSelection,
  dropCursor,
  gutter,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  hoverTooltip,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  toggleComment,
} from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
} from "@codemirror/language";
import {
  highlightSelectionMatches,
  searchKeymap,
  selectNextOccurrence,
} from "@codemirror/search";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { Sparkles, X } from "lucide-react";
import {
  detectLanguageExtension,
  detectLspLanguage,
  getSublimeThemeExtensions,
  type EditorThemeName,
} from "../lib/languages";
import { createIndentGuidesExtension } from "../lib/indentGuides";
import { renderLspHoverDom } from "../lib/hoverMarkdown";
import { isMac, pathBasename } from "../lib/pathUtils";
import {
  findSymbolDefinitions,
  lspCompletion,
  lspDefinition,
  lspHover,
  type GitLineHunk,
  type LspDiagnostic,
  type SymbolDefinition,
} from "../lib/tauri";

export interface CursorSelectionInfo {
  line: number;
  col: number;
  startLine: number;
  endLine: number;
  selectedText: string;
}

class GitGutterMarker extends GutterMarker {
  constructor(readonly kind: "added" | "modified" | "deleted") {
    super();
  }
  toDOM() {
    const el = document.createElement("div");
    el.className = `cm-git-marker ${this.kind}`;
    return el;
  }
}

const setGitHunksEffect = StateEffect.define<GitLineHunk[]>();

const gitGutterField = StateField.define<RangeSet<GutterMarker>>({
  create() {
    return RangeSet.empty;
  },
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setGitHunksEffect)) {
        const builder = new RangeSetBuilder<GutterMarker>();
        const sorted = [...e.value].sort((a, b) => a.line - b.line);
        const seen = new Set<number>();
        for (const h of sorted) {
          if (h.line < 1 || h.line > tr.state.doc.lines || seen.has(h.line)) continue;
          seen.add(h.line);
          const lineInfo = tr.state.doc.line(h.line);
          builder.add(lineInfo.from, lineInfo.from, new GitGutterMarker(h.kind));
        }
        return builder.finish();
      }
    }
    return value.map(tr.changes);
  },
});

const gitGutterExtension = [
  gitGutterField,
  gutter({
    class: "cm-git-gutter",
    markers: (v) => v.state.field(gitGutterField),
  }),
];

const themeCompartment = new Compartment();
const tabSizeCompartment = new Compartment();
const wordWrapCompartment = new Compartment();

const LARGE_FILE_THRESHOLD = 50 * 1024;
const LARGE_FILE_DEBOUNCE_MS = 120;
const IMPLICIT_COMPLETION_DEBOUNCE_MS = 120;

interface EditorPaneProps {
  workspaceDir: string;
  filePath: string;
  content: string;
  version: number;
  themeName: EditorThemeName;
  themeRevision?: number;
  fontSize: number;
  tabSize?: number;
  wordWrap?: boolean;
  jumpTarget: { line: number; seq: number } | null;
  gitHunks: GitLineHunk[];
  diagnostics: LspDiagnostic[];
  lspReady: boolean;
  onChange: (value: string) => void;
  onSave: () => void;
  onBlurSave: () => void;
  onCursorChange: (info: CursorSelectionInfo) => void;
  onInlineAgentPrompt: (prompt: string, selection: CursorSelectionInfo) => void;
  onNavigateToLocation: (path: string, line: number) => void;
  onShowDefinitions: (symbol: string, defs: SymbolDefinition[]) => void;
  onNotify: (msg: string) => void;
}

export const EditorPane: React.FC<EditorPaneProps> = ({
  workspaceDir,
  filePath,
  content,
  version,
  themeName,
  themeRevision = 0,
  fontSize,
  tabSize = 2,
  wordWrap = false,
  jumpTarget,
  gitHunks,
  diagnostics,
  lspReady,
  onChange,
  onSave,
  onBlurSave,
  onCursorChange,
  onInlineAgentPrompt,
  onNavigateToLocation,
  onShowDefinitions,
  onNotify,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const onBlurSaveRef = useRef(onBlurSave);
  const onCursorChangeRef = useRef(onCursorChange);
  const onNavigateRef = useRef(onNavigateToLocation);
  const onShowDefinitionsRef = useRef(onShowDefinitions);
  const onNotifyRef = useRef(onNotify);
  const workspaceDirRef = useRef(workspaceDir);
  const lspReadyRef = useRef(lspReady);
  const themeNameRef = useRef(themeName);
  const fontSizeRef = useRef(fontSize);
  const tabSizeRef = useRef(tabSize);
  const wordWrapRef = useRef(wordWrap);
  const latestFilePathRef = useRef(filePath);
  const latestVersionRef = useRef(version);
  const onChangeForFileRef = useRef<{ filePath: string; fn: (value: string) => void }>({
    filePath,
    fn: onChange,
  });

  const [inlineOpen, setInlineOpen] = useState(false);
  const [inlineInput, setInlineInput] = useState("");
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const latestSelectionRef = useRef<CursorSelectionInfo>({
    line: 1,
    col: 1,
    startLine: 1,
    endLine: 1,
    selectedText: "",
  });

  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  onBlurSaveRef.current = onBlurSave;
  onCursorChangeRef.current = onCursorChange;
  onNavigateRef.current = onNavigateToLocation;
  onShowDefinitionsRef.current = onShowDefinitions;
  onNotifyRef.current = onNotify;
  workspaceDirRef.current = workspaceDir;
  lspReadyRef.current = lspReady;
  themeNameRef.current = themeName;
  fontSizeRef.current = fontSize;
  tabSizeRef.current = tabSize;
  wordWrapRef.current = wordWrap;
  latestFilePathRef.current = filePath;
  latestVersionRef.current = version;
  if (onChangeForFileRef.current.filePath === filePath) {
    onChangeForFileRef.current.fn = onChange;
  }

  const getWordRangeAtPos = (view: EditorView, pos: number) => {
    const lineObj = view.state.doc.lineAt(pos);
    const text = lineObj.text;
    const offset = pos - lineObj.from;
    const isWordChar = (ch: string) => /[\w!?]/.test(ch);
    let start = offset;
    let end = offset;
    while (start > 0 && isWordChar(text[start - 1])) start--;
    while (end < text.length && isWordChar(text[end])) end++;
    return {
      from: lineObj.from + start,
      to: lineObj.from + end,
      word: text.slice(start, end),
    };
  };

  const extractWordAtPos = (view: EditorView, pos: number): string =>
    getWordRangeAtPos(view, pos).word;

  const triggerDefinitionAtPos = async (view: EditorView, pos: number) => {
    const lspLang = detectLspLanguage(filePath);
    const safePos = Math.max(0, Math.min(pos, view.state.doc.length));
    const lineObj = view.state.doc.lineAt(safePos);
    const symbol = extractWordAtPos(view, safePos);

    // 1. Try LSP Go to Definition first when server is ready
    if (lspLang && lspReadyRef.current) {
      try {
        const loc = await lspDefinition(
          lspLang.serverKey,
          filePath,
          lineObj.number - 1,
          safePos - lineObj.from
        );
        if (viewRef.current !== view) return;
        if (loc) {
          onNavigateRef.current(loc.path, loc.line);
          return;
        }
      } catch {
        if (viewRef.current !== view) return;
        // fallback to ripgrep below
      }
    }

    // 2. Instant Sublime-style Ripgrep symbol definition fallback
    if (viewRef.current !== view) return;
    const root = workspaceDirRef.current;
    if (!symbol || symbol.length < 2 || !root) return;

    try {
      const defs = await findSymbolDefinitions(root, symbol);
      if (viewRef.current !== view) return;
      const filtered = defs.filter((d) => !(d.path === filePath && d.line === lineObj.number));
      const candidates = filtered.length > 0 ? filtered : defs;

      if (candidates.length === 1) {
        onNavigateRef.current(candidates[0].path, candidates[0].line);
      } else if (candidates.length > 1) {
        onShowDefinitionsRef.current(symbol, candidates);
      } else {
        onNotifyRef.current(`No definition found for "${symbol}"`);
      }
    } catch {
      if (viewRef.current !== view) return;
      onNotifyRef.current(`Definition search failed for "${symbol}"`);
    }
  };

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;

    onChangeForFileRef.current = { filePath, fn: onChangeRef.current };

    const lspLang = detectLspLanguage(filePath);
    let view: EditorView | null = null;
    let changeTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingChange = false;

    const flushPendingChange = (emitFn?: (value: string) => void): boolean => {
      if (changeTimer !== null) {
        clearTimeout(changeTimer);
        changeTimer = null;
      }
      if (pendingChange && view && viewRef.current === view) {
        pendingChange = false;
        const fn = emitFn ?? onChangeForFileRef.current.fn;
        fn(view.state.doc.toString());
        return true;
      }
      return false;
    };

    const lspCompletionSource = async (
      context: CompletionContext
    ): Promise<CompletionResult | null> => {
      if (!lspLang || !lspReadyRef.current || context.aborted) return null;
      const word = context.matchBefore(/[\w!?@$:]+/);
      if (!word && !context.explicit) return null;

      if (!context.explicit) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, IMPLICIT_COMPLETION_DEBOUNCE_MS);
          context.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { onDocChange: true }
          );
        });
        if (context.aborted || !lspReadyRef.current) return null;
      }

      const lineObj = context.state.doc.lineAt(context.pos);
      try {
        const items = await lspCompletion(
          lspLang.serverKey,
          filePath,
          lineObj.number - 1,
          context.pos - lineObj.from
        );
        if (context.aborted || !items.length) return null;
        return {
          from: word ? word.from : context.pos,
          options: items.map((item) => ({
            label: item.label,
            detail: item.detail,
            type: item.kind,
            apply: item.insertText || item.label,
          })),
        };
      } catch {
        return null;
      }
    };

    const lspHoverExtension = hoverTooltip(
      async (hoverView, pos) => {
        if (!lspLang || !lspReadyRef.current) return null;
        const safePos = Math.max(0, Math.min(pos, hoverView.state.doc.length));
        const lineObj = hoverView.state.doc.lineAt(safePos);
        const wordRange = getWordRangeAtPos(hoverView, safePos);
        try {
          const text = await lspHover(
            lspLang.serverKey,
            filePath,
            lineObj.number - 1,
            safePos - lineObj.from
          );
          if (viewRef.current !== hoverView || !text) return null;
          const dom = renderLspHoverDom(text, (targetPath, targetLine) => {
            onNavigateRef.current(targetPath, targetLine);
          });
          if (dom.childNodes.length === 0) return null;
          const docLen = hoverView.state.doc.length;
          const tooltipPos = Math.min(wordRange.word ? wordRange.from : safePos, docLen);
          const tooltipEnd = wordRange.word ? Math.min(wordRange.to, docLen) : undefined;
          return {
            pos: tooltipPos,
            end: tooltipEnd !== undefined && tooltipEnd >= tooltipPos ? tooltipEnd : undefined,
            above: true,
            create() {
              return { dom };
            },
          };
        } catch {
          return null;
        }
      },
      { hoverTime: 350 }
    );

    const cmdClickDefHandler = EditorView.domEventHandlers({
      mousedown(event, targetView) {
        const modClick = isMac ? event.metaKey : event.ctrlKey;
        if (modClick && event.button === 0) {
          const pos = targetView.posAtCoords({ x: event.clientX, y: event.clientY });
          if (pos !== null) {
            event.preventDefault();
            void triggerDefinitionAtPos(targetView, pos);
            return true;
          }
        }
        return false;
      },
      blur() {
        const flushed = flushPendingChange();
        if (flushed) {
          setTimeout(() => {
            if (view && viewRef.current === view) onBlurSaveRef.current();
          }, 0);
        } else {
          onBlurSaveRef.current();
        }
        return false;
      },
    });

    const customKeymap = keymap.of([
      {
        key: "Mod-s",
        preventDefault: true,
        run: () => {
          const flushed = flushPendingChange();
          if (flushed) {
            setTimeout(() => {
              if (view && viewRef.current === view) onSaveRef.current();
            }, 0);
          } else {
            onSaveRef.current();
          }
          return true;
        },
      },
      {
        key: "Mod-d",
        preventDefault: true,
        run: selectNextOccurrence,
      },
      {
        key: "Mod-/",
        preventDefault: true,
        run: toggleComment,
      },
      {
        key: "F12",
        preventDefault: true,
        run: (targetView) => {
          void triggerDefinitionAtPos(targetView, targetView.state.selection.main.head);
          return true;
        },
      },
      {
        key: "Mod-i",
        preventDefault: true,
        run: () => {
          setInlineOpen(true);
          setTimeout(() => inlineInputRef.current?.focus(), 15);
          return true;
        },
      },
    ]);

    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        if (update.state.doc.length > LARGE_FILE_THRESHOLD) {
          pendingChange = true;
          if (changeTimer !== null) {
            clearTimeout(changeTimer);
          }
          changeTimer = setTimeout(() => {
            flushPendingChange();
          }, LARGE_FILE_DEBOUNCE_MS);
        } else {
          if (changeTimer !== null) {
            clearTimeout(changeTimer);
            changeTimer = null;
          }
          pendingChange = false;
          onChangeForFileRef.current.fn(update.state.doc.toString());
        }
      }
      if (update.selectionSet || update.docChanged) {
        const sel = update.state.selection.main;
        const headLine = update.state.doc.lineAt(sel.head);
        const startLine = update.state.doc.lineAt(sel.from).number;
        const endLine = update.state.doc.lineAt(sel.to).number;
        const selectedText = sel.empty
          ? ""
          : update.state.sliceDoc(sel.from, Math.min(sel.to, sel.from + 4000));
        const info: CursorSelectionInfo = {
          line: headLine.number,
          col: sel.head - headLine.from + 1,
          startLine,
          endLine,
          selectedText,
        };
        latestSelectionRef.current = info;
        onCursorChangeRef.current(info);
      }
    });

    const initialTabSize = tabSizeRef.current;
    const state = EditorState.create({
      doc: content,
      extensions: [
        gitGutterExtension,
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        foldGutter(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        tabSizeCompartment.of([
          EditorState.tabSize.of(initialTabSize),
          indentUnit.of(" ".repeat(initialTabSize)),
        ]),
        wordWrapCompartment.of(wordWrapRef.current ? EditorView.lineWrapping : []),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        rectangularSelection(),
        crosshairCursor(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        createIndentGuidesExtension(filePath),
        themeCompartment.of(getSublimeThemeExtensions(themeNameRef.current, fontSizeRef.current)),
        ...detectLanguageExtension(filePath),
        autocompletion({
          override: lspLang ? [lspCompletionSource] : undefined,
        }),
        lspHoverExtension,
        cmdClickDefHandler,
        customKeymap,
        keymap.of([
          indentWithTab,
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
        ]),
        updateListener,
      ],
    });

    view = new EditorView({ state, parent });
    viewRef.current = view;

    const initialInfo: CursorSelectionInfo = {
      line: 1,
      col: 1,
      startLine: 1,
      endLine: 1,
      selectedText: "",
    };
    latestSelectionRef.current = initialInfo;
    onCursorChangeRef.current(initialInfo);

    return () => {
      const isExternalReload =
        latestFilePathRef.current === filePath && latestVersionRef.current !== version;
      if (isExternalReload) {
        if (changeTimer !== null) {
          clearTimeout(changeTimer);
          changeTimer = null;
        }
        pendingChange = false;
      } else {
        flushPendingChange(onChangeForFileRef.current.fn);
      }
      view?.destroy();
      viewRef.current = null;
    };
  }, [filePath, version]);

  // Reconfigure theme & font size without recreating EditorView
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartment.reconfigure(getSublimeThemeExtensions(themeName, fontSize)),
    });
  }, [themeName, fontSize, themeRevision]);

  // Reconfigure tab size & indent unit without recreating EditorView
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: tabSizeCompartment.reconfigure([
        EditorState.tabSize.of(tabSize),
        indentUnit.of(" ".repeat(tabSize)),
      ]),
    });
  }, [tabSize]);

  // Reconfigure word wrap without recreating EditorView
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: wordWrapCompartment.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap]);

  // Apply Git gutter hunks
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: setGitHunksEffect.of(gitHunks) });
  }, [gitHunks, filePath, version]);

  // Apply LSP diagnostics
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const doc = view.state.doc;
    const mapped: Diagnostic[] = [];

    for (const d of diagnostics) {
      const rawFromLine = Number.isFinite(d.fromLine) ? Math.floor(d.fromLine) : 0;
      const rawToLine = Number.isFinite(d.toLine) ? Math.floor(d.toLine) : rawFromLine;
      const rawFromCol = Number.isFinite(d.fromCol) ? Math.floor(d.fromCol) : 0;
      const rawToCol = Number.isFinite(d.toCol) ? Math.floor(d.toCol) : rawFromCol;

      const startLineNo = Math.max(1, Math.min(rawFromLine + 1, doc.lines));
      const endLineNo = Math.max(startLineNo, Math.min(rawToLine + 1, doc.lines));
      const startLine = doc.line(startLineNo);
      const endLine = doc.line(endLineNo);

      const from = Math.max(
        startLine.from,
        Math.min(startLine.from + Math.max(0, rawFromCol), startLine.to)
      );
      const rawTo = Math.max(
        endLine.from,
        Math.min(endLine.from + Math.max(0, rawToCol), endLine.to)
      );
      const to = Math.max(from, rawTo);

      mapped.push({
        from,
        to: to === from && from < doc.length ? from + 1 : to,
        severity: d.severity,
        message: d.source ? `[${d.source}] ${d.message}` : d.message,
      });
    }

    view.dispatch(setDiagnostics(view.state, mapped));
  }, [diagnostics, filePath, version]);

  // Jump to line
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !jumpTarget) return;
    const rawLine = Number.isFinite(jumpTarget.line) ? Math.floor(jumpTarget.line) : 1;
    const clamped = Math.max(1, Math.min(rawLine, view.state.doc.lines));
    const lineObj = view.state.doc.line(clamped);
    view.dispatch({
      selection: { anchor: lineObj.from },
      effects: EditorView.scrollIntoView(lineObj.from, { y: "center" }),
    });
    view.focus();
  }, [jumpTarget]);

  const submitInline = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = inlineInput.trim();
    if (!trimmed) return;
    onInlineAgentPrompt(trimmed, latestSelectionRef.current);
    setInlineInput("");
    setInlineOpen(false);
    viewRef.current?.focus();
  };

  const sel = latestSelectionRef.current;
  const lineRangeLabel =
    sel.startLine === sel.endLine ? `L${sel.startLine}` : `L${sel.startLine}-L${sel.endLine}`;

  return (
    <div className="editor-pane">
      {inlineOpen && (
        <form className="inline-agent-bar" onSubmit={submitInline}>
          <Sparkles size={14} className="inline-agent-icon" />
          <span className="inline-agent-badge">
            {pathBasename(filePath)}:{lineRangeLabel}
          </span>
          <input
            ref={inlineInputRef}
            className="inline-agent-input"
            value={inlineInput}
            onChange={(e) => setInlineInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setInlineOpen(false);
                viewRef.current?.focus();
              }
            }}
            placeholder="Ask Antigravity to edit this selection/line (Enter)..."
          />
          <button
            type="button"
            className="icon-btn"
            onClick={() => {
              setInlineOpen(false);
              viewRef.current?.focus();
            }}
          >
            <X size={13} />
          </button>
        </form>
      )}
      <div className="cm-host" ref={containerRef} />
    </div>
  );
};
