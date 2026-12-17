import React, { useEffect, useRef, useState } from "react";
import { EditorState, RangeSet, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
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

interface EditorPaneProps {
  workspaceDir: string;
  filePath: string;
  content: string;
  version: number;
  themeName: EditorThemeName;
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
    const lineObj = view.state.doc.lineAt(pos);

    // 1. Try LSP Go to Definition first when server is ready
    if (lspLang && lspReadyRef.current) {
      try {
        const loc = await lspDefinition(
          lspLang.serverKey,
          filePath,
          lineObj.number - 1,
          pos - lineObj.from
        );
        if (loc) {
          onNavigateRef.current(loc.path, loc.line);
          return;
        }
      } catch {
        // fallback to ripgrep below
      }
    }

    // 2. Instant Sublime-style Ripgrep symbol definition fallback
    const symbol = extractWordAtPos(view, pos);
    const root = workspaceDirRef.current;
    if (!symbol || symbol.length < 2 || !root) return;

    try {
      const defs = await findSymbolDefinitions(root, symbol);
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
      onNotifyRef.current(`Definition search failed for "${symbol}"`);
    }
  };

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;

    const lspLang = detectLspLanguage(filePath);

    const lspCompletionSource = async (
      context: CompletionContext
    ): Promise<CompletionResult | null> => {
      if (!lspLang || !lspReadyRef.current) return null;
      const word = context.matchBefore(/[\w!?@$:]+/);
      if (!word && !context.explicit) return null;

      const lineObj = context.state.doc.lineAt(context.pos);
      try {
        const items = await lspCompletion(
          lspLang.serverKey,
          filePath,
          lineObj.number - 1,
          context.pos - lineObj.from
        );
        if (!items.length) return null;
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
      async (view, pos) => {
        if (!lspLang || !lspReadyRef.current) return null;
        const lineObj = view.state.doc.lineAt(pos);
        const wordRange = getWordRangeAtPos(view, pos);
        try {
          const text = await lspHover(
            lspLang.serverKey,
            filePath,
            lineObj.number - 1,
            pos - lineObj.from
          );
          if (!text) return null;
          const dom = renderLspHoverDom(text, (targetPath, targetLine) => {
            onNavigateRef.current(targetPath, targetLine);
          });
          if (dom.childNodes.length === 0) return null;
          return {
            pos: wordRange.word ? wordRange.from : pos,
            end: wordRange.word ? wordRange.to : undefined,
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
      mousedown(event, view) {
        const modClick = isMac ? event.metaKey : event.ctrlKey;
        if (modClick && event.button === 0) {
          const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
          if (pos !== null) {
            event.preventDefault();
            void triggerDefinitionAtPos(view, pos);
            return true;
          }
        }
        return false;
      },
      blur() {
        onBlurSaveRef.current();
        return false;
      },
    });

    const customKeymap = keymap.of([
      {
        key: "Mod-s",
        preventDefault: true,
        run: () => {
          onSaveRef.current();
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
        run: (view) => {
          void triggerDefinitionAtPos(view, view.state.selection.main.head);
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
        onChangeRef.current(update.state.doc.toString());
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
        EditorState.tabSize.of(tabSize),
        indentUnit.of(" ".repeat(tabSize)),
        ...(wordWrap ? [EditorView.lineWrapping] : []),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        rectangularSelection(),
        crosshairCursor(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        createIndentGuidesExtension(filePath),
        ...getSublimeThemeExtensions(themeName, fontSize),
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

    const view = new EditorView({ state, parent });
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
      view.destroy();
      viewRef.current = null;
    };
  }, [filePath, version, themeName, fontSize, tabSize, wordWrap]);

  // Apply Git gutter hunks
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: setGitHunksEffect.of(gitHunks) });
  }, [gitHunks, filePath, version, themeName, fontSize, tabSize, wordWrap]);

  // Apply LSP diagnostics
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const doc = view.state.doc;
    const mapped: Diagnostic[] = [];

    for (const d of diagnostics) {
      const startLineNo = Math.max(1, Math.min(d.fromLine + 1, doc.lines));
      const endLineNo = Math.max(startLineNo, Math.min(d.toLine + 1, doc.lines));
      const startLine = doc.line(startLineNo);
      const endLine = doc.line(endLineNo);
      const from = Math.min(startLine.from + d.fromCol, startLine.to);
      const to = Math.max(from, Math.min(endLine.from + d.toCol, endLine.to));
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
    const clamped = Math.max(1, Math.min(jumpTarget.line, view.state.doc.lines));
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
