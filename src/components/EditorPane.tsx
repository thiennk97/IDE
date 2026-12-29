import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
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
  copyLineDown,
  copyLineUp,
  cursorMatchingBracket,
  defaultKeymap,
  deleteLine,
  history,
  historyField,
  historyKeymap,
  indentLess,
  indentMore,
  indentWithTab,
  moveLineDown,
  moveLineUp,
  redo,
  redoSelection,
  simplifySelection,
  toggleBlockComment,
  toggleComment,
  undo,
  undoSelection,
} from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
} from "@codemirror/language";
import {
  SearchQuery,
  closeSearchPanel,
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
  searchPanelOpen,
  selectNextOccurrence,
  selectSelectionMatches,
  setSearchQuery,
} from "@codemirror/search";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { setDiagnostics, type Diagnostic } from "@codemirror/lint";
import {
  AtSign,
  ClipboardPaste,
  Code2,
  Copy,
  FileCode2,
  GitCommitHorizontal,
  GitCompare,
  History,
  Scissors,
  Search,
  Sparkles,
  Undo2,
  X,
} from "lucide-react";
import {
  detectLanguageExtension,
  detectLspLanguage,
  getSublimeThemeExtensions,
  type EditorThemeName,
} from "../lib/languages";
import { createIndentGuidesExtension } from "../lib/indentGuides";
import { mergeConflictsExtension } from "../lib/mergeConflicts";
import { renderLspHoverDom } from "../lib/hoverMarkdown";
import { isMac, MOD_SYMBOL, pathBasename, relativePathFrom, SHIFT_SYMBOL } from "../lib/pathUtils";
import {
  findSymbolDefinitions,
  gitLineBlame,
  lspCompletion,
  lspDefinition,
  lspHover,
  readClipboardText,
  type GitBlameInfo,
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

export interface SearchHighlightSpec {
  query: string;
  caseSensitive: boolean;
  useRegex: boolean;
  wholeWord: boolean;
}

const STRICT_WORD_CHAR_RE = /[\p{L}\p{N}_-]/u;

function isStrictWordChar(ch: string | undefined): boolean {
  return Boolean(ch && STRICT_WORD_CHAR_RE.test(ch));
}

function escapeRegExpLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findMatchesInLineText(
  lineText: string,
  spec: SearchHighlightSpec
): Array<[number, number]> {
  const q = spec.query;
  if (!q) return [];
  const results: Array<[number, number]> = [];
  const flags = spec.caseSensitive ? "gu" : "giu";
  let regex: RegExp;
  try {
    const pattern = spec.useRegex ? q : escapeRegExpLiteral(q);
    regex = new RegExp(pattern, flags);
  } catch {
    return [];
  }
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = regex.exec(lineText)) !== null && guard++ < 200) {
    const text = m[0];
    if (text.length === 0) {
      regex.lastIndex++;
      continue;
    }
    const start = m.index;
    const end = start + text.length;
    if (spec.wholeWord && !spec.useRegex) {
      const firstCh = text[0];
      const lastCh = text[text.length - 1];
      if (isStrictWordChar(firstCh) && isStrictWordChar(lineText[start - 1])) {
        continue;
      }
      if (isStrictWordChar(lastCh) && isStrictWordChar(lineText[end])) {
        continue;
      }
    }
    results.push([start, end]);
  }
  return results;
}

function buildWorkspaceSearchDecorations(
  state: EditorState,
  spec: SearchHighlightSpec | null
): DecorationSet {
  if (!spec || !spec.query.trim()) return Decoration.none;
  const mark = Decoration.mark({ class: "cm-workspace-search-match" });
  const builder = new RangeSetBuilder<Decoration>();
  const doc = state.doc;
  const MAX_HIGHLIGHTS = 2000;
  let count = 0;

  for (let ln = 1; ln <= doc.lines && count < MAX_HIGHLIGHTS; ln++) {
    const lineObj = doc.line(ln);
    const hits = findMatchesInLineText(lineObj.text, spec);
    for (const [s, e] of hits) {
      if (count >= MAX_HIGHLIGHTS) break;
      builder.add(lineObj.from + s, lineObj.from + e, mark);
      count++;
    }
  }
  return builder.finish();
}

const setWorkspaceSearchEffect = StateEffect.define<SearchHighlightSpec | null>();

const workspaceSearchHighlightField = StateField.define<{
  spec: SearchHighlightSpec | null;
  deco: DecorationSet;
}>({
  create() {
    return { spec: null, deco: Decoration.none };
  },
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setWorkspaceSearchEffect)) {
        return {
          spec: e.value,
          deco: buildWorkspaceSearchDecorations(tr.state, e.value),
        };
      }
    }
    if (tr.docChanged && value.spec) {
      return {
        spec: value.spec,
        deco: buildWorkspaceSearchDecorations(tr.state, value.spec),
      };
    }
    return value;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

// Preserve per-file undo/redo history, selection & scroll position across tab switches
interface CachedEditorSnapshot {
  version: number;
  doc: string;
  json: unknown;
  scrollTop: number;
  scrollLeft: number;
}
const MAX_CACHED_EDITOR_SNAPSHOTS = 30;
const editorSnapshotCache = new Map<string, CachedEditorSnapshot>();

function saveEditorSnapshot(filePath: string, version: number, view: EditorView) {
  try {
    const doc = view.state.doc.toString();
    // Skip caching huge files (> 1 MB) to keep memory footprint lean
    if (doc.length > 1_000_000) return;
    const json = view.state.toJSON({ history: historyField });
    if (editorSnapshotCache.has(filePath)) {
      editorSnapshotCache.delete(filePath);
    }
    editorSnapshotCache.set(filePath, {
      version,
      doc,
      json,
      scrollTop: view.scrollDOM.scrollTop,
      scrollLeft: view.scrollDOM.scrollLeft,
    });
    if (editorSnapshotCache.size > MAX_CACHED_EDITOR_SNAPSHOTS) {
      const oldestKey = editorSnapshotCache.keys().next().value;
      if (oldestKey) editorSnapshotCache.delete(oldestKey);
    }
  } catch {
    // ignore serialization errors
  }
}

/** Sublime-style Duplicate Selection or Line (Cmd+Shift+D) */
function duplicateSelectionOrLine(view: EditorView): boolean {
  const { state } = view;
  const hasNonEmpty = state.selection.ranges.some((r) => !r.empty);
  if (!hasNonEmpty) {
    return copyLineDown(view);
  }
  const tr = state.changeByRange((range) => {
    if (range.empty) {
      const line = state.doc.lineAt(range.head);
      const insert = `\n${line.text}`;
      return {
        changes: { from: line.to, insert },
        range: EditorSelection.cursor(line.to + 1 + (range.head - line.from)),
      };
    }
    const text = state.sliceDoc(range.from, range.to);
    return {
      changes: { from: range.to, insert: text },
      range: EditorSelection.range(range.to, range.to + text.length),
    };
  });
  view.dispatch(tr, { scrollIntoView: true, userEvent: "input" });
  return true;
}

/** Insert a new line below current line from anywhere in the line (Cmd+Enter) */
function insertLineBelow(view: EditorView): boolean {
  const { state } = view;
  const tr = state.changeByRange((range) => {
    const line = state.doc.lineAt(range.to);
    const indent = line.text.match(/^[\t ]*/)?.[0] || "";
    const insert = `\n${indent}`;
    const pos = line.to + insert.length;
    return {
      changes: { from: line.to, insert },
      range: EditorSelection.cursor(pos),
    };
  });
  view.dispatch(tr, { scrollIntoView: true, userEvent: "input" });
  return true;
}

/** Insert a new line above current line from anywhere in the line (Cmd+Shift+Enter) */
function insertLineAbove(view: EditorView): boolean {
  const { state } = view;
  const tr = state.changeByRange((range) => {
    const line = state.doc.lineAt(range.from);
    const indent = line.text.match(/^[\t ]*/)?.[0] || "";
    const insert = `${indent}\n`;
    const pos = line.from + indent.length;
    return {
      changes: { from: line.from, insert },
      range: EditorSelection.cursor(pos),
    };
  });
  view.dispatch(tr, { scrollIntoView: true, userEvent: "input" });
  return true;
}

/** Sublime-style Join Lines (Cmd+J) */
function joinLines(view: EditorView): boolean {
  const { state } = view;
  const tr = state.changeByRange((range) => {
    const startLine = state.doc.lineAt(range.from);
    let endLine = state.doc.lineAt(range.to);
    if (startLine.number === endLine.number) {
      if (endLine.number >= state.doc.lines) return { range };
      endLine = state.doc.line(endLine.number + 1);
    }
    const changes: { from: number; to: number; insert: string }[] = [];
    for (let ln = startLine.number; ln < endLine.number; ln++) {
      const cur = state.doc.line(ln);
      const next = state.doc.line(ln + 1);
      const leadingWs = next.text.match(/^[\t ]*/)?.[0].length || 0;
      const needsSpace = cur.text.trim().length > 0 && next.text.trim().length > 0;
      changes.push({
        from: cur.to,
        to: next.from + leadingWs,
        insert: needsSpace ? " " : "",
      });
    }
    if (changes.length === 0) return { range };
    const mappedEnd = state.changes(changes).mapPos(endLine.to);
    return { changes, range: EditorSelection.cursor(mappedEnd) };
  });
  view.dispatch(tr, { scrollIntoView: true, userEvent: "input" });
  return true;
}

class GitGutterMarker extends GutterMarker {
  constructor(readonly kind: "added" | "modified" | "deleted") {
    super();
  }
  toDOM() {
    const el = document.createElement("div");
    el.className = `cm-git-marker ${this.kind}`;
    el.title = "Bấm để xem diff / Revert thay đổi";
    return el;
  }
}

const setGitHunksEffect = StateEffect.define<GitLineHunk[]>();
const setGitPeekEffect = StateEffect.define<GitLineHunk | null>();

const gitHunksDataField = StateField.define<GitLineHunk[]>({
  create() {
    return [];
  },
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setGitHunksEffect)) return e.value;
    }
    return value;
  },
});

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

function findAnchorHunkForLine(hunks: GitLineHunk[], lineNo: number): GitLineHunk | null {
  const hit = hunks.find((h) => h.line === lineNo);
  if (!hit) return null;
  if (hit.oldLines !== undefined || hit.newLines !== undefined) return hit;
  return (
    hunks.find(
      (h) =>
        h.hunkStart === hit.hunkStart &&
        h.newCount === hit.newCount &&
        (h.oldLines !== undefined || h.newLines !== undefined)
    ) ?? hit
  );
}

function revertGitHunk(view: EditorView, hunk: GitLineHunk) {
  const doc = view.state.doc;
  const oldLines = hunk.oldLines ?? [];
  const oldText = oldLines.join("\n");

  if (hunk.newCount === 0) {
    // Pure deletion: re-insert deleted lines
    if (oldLines.length === 0) {
      view.dispatch({ effects: setGitPeekEffect.of(null) });
      return;
    }
    if (hunk.newStart === 0) {
      view.dispatch({
        changes: { from: 0, to: 0, insert: doc.length > 0 ? `${oldText}\n` : oldText },
        effects: setGitPeekEffect.of(null),
      });
    } else {
      const anchor = doc.line(Math.max(1, Math.min(hunk.newStart, doc.lines)));
      view.dispatch({
        changes: { from: anchor.to, to: anchor.to, insert: `\n${oldText}` },
        effects: setGitPeekEffect.of(null),
      });
    }
    view.focus();
    return;
  }

  const startNo = Math.max(1, Math.min(hunk.hunkStart, doc.lines));
  const endNo = Math.max(startNo, Math.min(hunk.hunkEnd, doc.lines));
  const startLine = doc.line(startNo);
  const endLine = doc.line(endNo);

  if (hunk.oldCount === 0) {
    // Pure addition: remove added lines
    if (endLine.number < doc.lines) {
      view.dispatch({
        changes: { from: startLine.from, to: endLine.to + 1, insert: "" },
        effects: setGitPeekEffect.of(null),
      });
    } else if (startLine.number > 1) {
      view.dispatch({
        changes: { from: startLine.from - 1, to: endLine.to, insert: "" },
        effects: setGitPeekEffect.of(null),
      });
    } else {
      view.dispatch({
        changes: { from: 0, to: doc.length, insert: "" },
        effects: setGitPeekEffect.of(null),
      });
    }
  } else {
    // Modified lines: restore old lines
    view.dispatch({
      changes: { from: startLine.from, to: endLine.to, insert: oldText },
      effects: setGitPeekEffect.of(null),
    });
  }
  view.focus();
}

class GitHunkPeekWidget extends WidgetType {
  constructor(private readonly hunk: GitLineHunk) {
    super();
  }

  eq(other: GitHunkPeekWidget): boolean {
    return (
      this.hunk.hunkStart === other.hunk.hunkStart &&
      this.hunk.hunkEnd === other.hunk.hunkEnd &&
      this.hunk.kind === other.hunk.kind &&
      this.hunk.oldCount === other.hunk.oldCount &&
      this.hunk.newCount === other.hunk.newCount
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-git-peek";

    const header = document.createElement("div");
    header.className = "cm-git-peek-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "cm-git-peek-title";

    const badge = document.createElement("span");
    const kindLabel =
      this.hunk.newCount === 0
        ? "Deleted"
        : this.hunk.oldCount === 0
          ? "Added"
          : "Modified";
    badge.className = `cm-git-peek-badge ${kindLabel.toLowerCase()}`;
    badge.textContent = kindLabel;

    const rangeSpan = document.createElement("span");
    rangeSpan.className = "cm-git-peek-range";
    rangeSpan.textContent =
      this.hunk.hunkStart === this.hunk.hunkEnd
        ? `L${this.hunk.hunkStart} (-${this.hunk.oldCount} / +${this.hunk.newCount})`
        : `L${this.hunk.hunkStart}-L${this.hunk.hunkEnd} (-${this.hunk.oldCount} / +${this.hunk.newCount})`;

    titleWrap.appendChild(badge);
    titleWrap.appendChild(rangeSpan);

    const actions = document.createElement("div");
    actions.className = "cm-git-peek-actions";

    const oldLines = this.hunk.oldLines ?? [];
    if (oldLines.length > 0) {
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "cm-git-peek-btn";
      copyBtn.textContent = "Copy cũ";
      copyBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        void navigator.clipboard?.writeText(oldLines.join("\n"));
        copyBtn.textContent = "Đã copy";
        setTimeout(() => {
          copyBtn.textContent = "Copy cũ";
        }, 1200);
      });
      actions.appendChild(copyBtn);
    }

    const revertBtn = document.createElement("button");
    revertBtn.type = "button";
    revertBtn.className = "cm-git-peek-btn revert";
    revertBtn.textContent = "Revert hunk";
    revertBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      revertGitHunk(view, this.hunk);
    });
    actions.appendChild(revertBtn);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "cm-git-peek-btn close";
    closeBtn.textContent = "×";
    closeBtn.title = "Đóng (Esc)";
    closeBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      view.dispatch({ effects: setGitPeekEffect.of(null) });
    });
    actions.appendChild(closeBtn);

    header.appendChild(titleWrap);
    header.appendChild(actions);
    wrap.appendChild(header);

    const body = document.createElement("div");
    body.className = "cm-git-peek-body";

    const newLines = this.hunk.newLines ?? [];
    if (oldLines.length === 0 && newLines.length === 0) {
      const empty = document.createElement("div");
      empty.className = "cm-git-peek-line empty";
      empty.textContent = "(Không có nội dung diff chi tiết)";
      body.appendChild(empty);
    } else {
      for (const l of oldLines) {
        const row = document.createElement("div");
        row.className = "cm-git-peek-line del";
        const sign = document.createElement("span");
        sign.className = "cm-git-peek-sign";
        sign.textContent = "-";
        const code = document.createElement("span");
        code.className = "cm-git-peek-code";
        code.textContent = l || " ";
        row.appendChild(sign);
        row.appendChild(code);
        body.appendChild(row);
      }
      for (const l of newLines) {
        const row = document.createElement("div");
        row.className = "cm-git-peek-line add";
        const sign = document.createElement("span");
        sign.className = "cm-git-peek-sign";
        sign.textContent = "+";
        const code = document.createElement("span");
        code.className = "cm-git-peek-code";
        code.textContent = l || " ";
        row.appendChild(sign);
        row.appendChild(code);
        body.appendChild(row);
      }
    }

    wrap.appendChild(body);
    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

const gitPeekField = StateField.define<{ hunk: GitLineHunk | null; deco: DecorationSet }>({
  create() {
    return { hunk: null, deco: Decoration.none };
  },
  update(value, tr) {
    if (tr.docChanged) {
      return { hunk: null, deco: Decoration.none };
    }
    for (const e of tr.effects) {
      if (e.is(setGitPeekEffect)) {
        const next = e.value;
        if (!next || tr.state.doc.lines === 0) {
          return { hunk: null, deco: Decoration.none };
        }
        const anchorLineNo = Math.max(1, Math.min(next.hunkStart, tr.state.doc.lines));
        const pos = tr.state.doc.line(anchorLineNo).from;
        const deco = Decoration.set([
          Decoration.widget({
            widget: new GitHunkPeekWidget(next),
            block: true,
            side: -1,
          }).range(pos),
        ]);
        return { hunk: next, deco };
      }
    }
    return value;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

function toggleGitPeekAtPos(view: EditorView, pos: number): boolean {
  const lineNo = view.state.doc.lineAt(Math.max(0, Math.min(pos, view.state.doc.length))).number;
  const hunks = view.state.field(gitHunksDataField);
  const anchor = findAnchorHunkForLine(hunks, lineNo);
  if (!anchor) return false;
  const current = view.state.field(gitPeekField).hunk;
  const same =
    current &&
    current.hunkStart === anchor.hunkStart &&
    current.hunkEnd === anchor.hunkEnd &&
    current.newCount === anchor.newCount;
  view.dispatch({ effects: setGitPeekEffect.of(same ? null : anchor) });
  return true;
}

const gitGutterExtension = [
  gitHunksDataField,
  gitGutterField,
  gitPeekField,
  gutter({
    class: "cm-git-gutter",
    markers: (v) => v.state.field(gitGutterField),
    domEventHandlers: {
      mousedown(view, line) {
        return toggleGitPeekAtPos(view, line.from);
      },
    },
  }),
];

const themeCompartment = new Compartment();
const tabSizeCompartment = new Compartment();
const wordWrapCompartment = new Compartment();
const rulerCompartment = new Compartment();
const autocompleteCompartment = new Compartment();

function createRulerExtension(enabled: boolean, column: number) {
  if (!enabled || !Number.isFinite(column) || column < 20) return [];
  const safeCol = Math.max(20, Math.min(300, Math.round(column)));
  return ViewPlugin.fromClass(
    class {
      private view: EditorView;
      private measureScheduled = false;
      private destroyed = false;

      constructor(view: EditorView) {
        this.view = view;
        this.view.contentDOM.classList.add("cm-has-ruler");
        this.scheduleMeasure();
      }

      update(update: ViewUpdate) {
        if (update.geometryChanged || update.viewportChanged) {
          this.scheduleMeasure();
        }
      }

      private scheduleMeasure() {
        if (this.destroyed || this.measureScheduled) return;
        this.measureScheduled = true;
        this.view.requestMeasure({
          read: (view) => {
            if (this.destroyed) return 0;
            const cs = window.getComputedStyle(view.contentDOM);
            const contentPadLeft = parseFloat(cs.paddingLeft) || 0;
            const firstLine = view.contentDOM.querySelector(".cm-line");
            const linePadLeft = firstLine
              ? parseFloat(window.getComputedStyle(firstLine).paddingLeft) || 0
              : 6;
            const charWidth = view.defaultCharacterWidth || 8;
            return Math.round(contentPadLeft + linePadLeft + safeCol * charWidth);
          },
          write: (x, view) => {
            this.measureScheduled = false;
            if (this.destroyed) return;
            view.contentDOM.classList.add("cm-has-ruler");
            view.contentDOM.style.setProperty("--cm-ruler-x", `${x}px`);
          },
        });
      }

      destroy() {
        this.destroyed = true;
        this.view.contentDOM.classList.remove("cm-has-ruler");
        this.view.contentDOM.style.removeProperty("--cm-ruler-x");
      }
    }
  );
}

const LARGE_FILE_THRESHOLD = 50 * 1024;
const LARGE_FILE_DEBOUNCE_MS = 120;
const DEFAULT_COMPLETION_DEBOUNCE_MS = 120;

interface EditorPaneProps {
  workspaceDir: string;
  filePath: string;
  content: string;
  version: number;
  contentSyncSeq?: number;
  themeName: EditorThemeName;
  themeRevision?: number;
  fontSize: number;
  tabSize?: number;
  wordWrap?: boolean;
  rulerEnabled?: boolean;
  rulerColumn?: number;
  autoComplete?: boolean;
  autoCompleteOnTyping?: boolean;
  autoCompleteDelayMs?: number;
  autoCompleteMaxRendered?: number;
  jumpTarget: { line: number; seq: number } | null;
  focusSeq?: number;
  searchHighlight?: SearchHighlightSpec | null;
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
  onClearSearchHighlight?: () => void;
  onSendToChat?: (filePath: string, startLine: number, endLine: number) => void;
  onFindInProject?: (query: string) => void;
  onShowFileDiff?: (absPath: string) => void;
  onShowCommitDiff?: (
    absPath: string,
    commitHash: string,
    opts?: { fileOnly?: boolean; subtitle?: string }
  ) => void;
}

interface EditorContextMenuState {
  x: number;
  y: number;
  pos: number;
  lineNo: number;
  startLine: number;
  endLine: number;
  word: string;
  selectedText: string;
  hasHunk: boolean;
  blameLoading: boolean;
  blame: GitBlameInfo | null;
}

export const EditorPane: React.FC<EditorPaneProps> = React.memo(({
  workspaceDir,
  filePath,
  content,
  version,
  contentSyncSeq = 0,
  themeName,
  themeRevision = 0,
  fontSize,
  tabSize = 2,
  wordWrap = false,
  rulerEnabled = false,
  rulerColumn = 120,
  autoComplete = true,
  autoCompleteOnTyping = true,
  autoCompleteDelayMs = DEFAULT_COMPLETION_DEBOUNCE_MS,
  autoCompleteMaxRendered = 100,
  jumpTarget,
  focusSeq = 0,
  searchHighlight = null,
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
  onClearSearchHighlight,
  onSendToChat,
  onFindInProject,
  onShowFileDiff,
  onShowCommitDiff,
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
  const onClearSearchHighlightRef = useRef(onClearSearchHighlight);
  const searchHighlightRef = useRef<SearchHighlightSpec | null>(searchHighlight);
  const workspaceDirRef = useRef(workspaceDir);
  const lspReadyRef = useRef(lspReady);
  const themeNameRef = useRef(themeName);
  const fontSizeRef = useRef(fontSize);
  const tabSizeRef = useRef(tabSize);
  const wordWrapRef = useRef(wordWrap);
  const rulerEnabledRef = useRef(rulerEnabled);
  const rulerColumnRef = useRef(rulerColumn);
  const autoCompleteRef = useRef(autoComplete);
  const autoCompleteOnTypingRef = useRef(autoCompleteOnTyping);
  const autoCompleteDelayMsRef = useRef(autoCompleteDelayMs);
  const autoCompleteMaxRenderedRef = useRef(autoCompleteMaxRendered);
  const lspCompletionOverrideRef = useRef<
    ((context: CompletionContext) => Promise<CompletionResult | null>)[] | undefined
  >(undefined);
  const latestFilePathRef = useRef(filePath);
  const latestVersionRef = useRef(version);
  const onChangeForFileRef = useRef<{ filePath: string; fn: (value: string) => void }>({
    filePath,
    fn: onChange,
  });

  const [inlineOpen, setInlineOpen] = useState(false);
  const [inlineInput, setInlineInput] = useState("");
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const [ctxMenu, setCtxMenu] = useState<EditorContextMenuState | null>(null);
  const [ctxMenuPos, setCtxMenuPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const ctxMenuRef = useRef<HTMLDivElement>(null);
  const blameReqSeqRef = useRef(0);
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
  onClearSearchHighlightRef.current = onClearSearchHighlight;
  searchHighlightRef.current = searchHighlight;
  workspaceDirRef.current = workspaceDir;
  lspReadyRef.current = lspReady;
  themeNameRef.current = themeName;
  fontSizeRef.current = fontSize;
  tabSizeRef.current = tabSize;
  wordWrapRef.current = wordWrap;
  rulerEnabledRef.current = rulerEnabled;
  rulerColumnRef.current = rulerColumn;
  autoCompleteRef.current = autoComplete;
  autoCompleteOnTypingRef.current = autoCompleteOnTyping;
  autoCompleteDelayMsRef.current = autoCompleteDelayMs;
  autoCompleteMaxRenderedRef.current = autoCompleteMaxRendered;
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
        const delayMs = Math.max(0, autoCompleteDelayMsRef.current);
        if (delayMs > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delayMs);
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
      contextmenu(event, targetView) {
        event.preventDefault();
        event.stopPropagation();

        const rawPos = targetView.posAtCoords({ x: event.clientX, y: event.clientY });
        const doc = targetView.state.doc;
        const mainSel = targetView.state.selection.main;
        const clickPos = rawPos !== null ? rawPos : mainSel.head;

        // If right-clicking outside current selection, move cursor to clicked position
        const insideSelection =
          !mainSel.empty && clickPos >= mainSel.from && clickPos <= mainSel.to;
        if (!insideSelection && rawPos !== null) {
          targetView.dispatch({ selection: { anchor: clickPos } });
        }

        const activeSel = targetView.state.selection.main;
        const lineObj = doc.lineAt(clickPos);
        const startLine = doc.lineAt(activeSel.from).number;
        const endLine = doc.lineAt(activeSel.to).number;
        const selectedText = activeSel.empty
          ? ""
          : targetView.state.sliceDoc(activeSel.from, Math.min(activeSel.to, activeSel.from + 4000));
        const word = extractWordAtPos(targetView, clickPos);
        const hasHunk = Boolean(
          findAnchorHunkForLine(targetView.state.field(gitHunksDataField), lineObj.number)
        );

        const reqSeq = ++blameReqSeqRef.current;
        setCtxMenu({
          x: event.clientX,
          y: event.clientY,
          pos: clickPos,
          lineNo: lineObj.number,
          startLine,
          endLine,
          word,
          selectedText,
          hasHunk,
          blameLoading: true,
          blame: null,
        });

        const root = workspaceDirRef.current;
        const targetFile = latestFilePathRef.current;
        if (root && targetFile) {
          void gitLineBlame(root, targetFile, lineObj.number)
            .then((info) => {
              if (blameReqSeqRef.current !== reqSeq) return;
              setCtxMenu((prev) =>
                prev && prev.lineNo === lineObj.number
                  ? { ...prev, blameLoading: false, blame: info }
                  : prev
              );
            })
            .catch(() => {
              if (blameReqSeqRef.current !== reqSeq) return;
              setCtxMenu((prev) =>
                prev && prev.lineNo === lineObj.number ? { ...prev, blameLoading: false } : prev
              );
            });
        } else {
          setCtxMenu((prev) => (prev ? { ...prev, blameLoading: false } : prev));
        }

        return true;
      },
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
      beforeinput(event, targetView) {
        if (event.inputType === "historyUndo") {
          event.preventDefault();
          undo(targetView);
          return true;
        }
        if (event.inputType === "historyRedo") {
          event.preventDefault();
          redo(targetView);
          return true;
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

    const toggleSearchPanel = (targetView: EditorView): boolean => {
      if (searchPanelOpen(targetView.state)) {
        const closed = closeSearchPanel(targetView);
        targetView.focus();
        return closed;
      }
      return openSearchPanel(targetView);
    };

    const customKeymap = Prec.high(
      keymap.of([
        {
          key: "Mod-z",
          preventDefault: true,
          run: undo,
        },
        {
          key: "Mod-Shift-z",
          preventDefault: true,
          run: redo,
        },
        {
          key: "Mod-y",
          preventDefault: true,
          run: redo,
        },
        {
          key: "Mod-u",
          preventDefault: true,
          run: undoSelection,
        },
        {
          key: "Mod-Shift-u",
          preventDefault: true,
          run: redoSelection,
        },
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
          key: "Mod-Shift-l",
          preventDefault: true,
          run: selectSelectionMatches,
        },
        {
          key: "Mod-Ctrl-g",
          preventDefault: true,
          run: selectSelectionMatches,
        },
        {
          key: "Mod-Shift-d",
          preventDefault: true,
          run: duplicateSelectionOrLine,
        },
        {
          key: "Mod-Shift-k",
          preventDefault: true,
          run: deleteLine,
        },
        {
          key: "Alt-ArrowUp",
          preventDefault: true,
          run: moveLineUp,
        },
        {
          key: "Alt-ArrowDown",
          preventDefault: true,
          run: moveLineDown,
        },
        {
          key: "Ctrl-Mod-ArrowUp",
          preventDefault: true,
          run: moveLineUp,
        },
        {
          key: "Ctrl-Mod-ArrowDown",
          preventDefault: true,
          run: moveLineDown,
        },
        {
          key: "Shift-Alt-ArrowUp",
          preventDefault: true,
          run: copyLineUp,
        },
        {
          key: "Shift-Alt-ArrowDown",
          preventDefault: true,
          run: copyLineDown,
        },
        {
          key: "Mod-Enter",
          preventDefault: true,
          run: insertLineBelow,
        },
        {
          key: "Mod-Shift-Enter",
          preventDefault: true,
          run: insertLineAbove,
        },
        {
          key: "Mod-]",
          preventDefault: true,
          run: indentMore,
        },
        {
          key: "Mod-[",
          preventDefault: true,
          run: indentLess,
        },
        {
          key: "Mod-/",
          preventDefault: true,
          run: toggleComment,
        },
        {
          key: "Alt-Shift-a",
          preventDefault: true,
          run: toggleBlockComment,
        },
        {
          key: "Mod-Alt-/",
          preventDefault: true,
          run: toggleBlockComment,
        },
        {
          key: "Mod-j",
          preventDefault: true,
          run: joinLines,
        },
        {
          key: "Mod-Shift-\\",
          preventDefault: true,
          run: cursorMatchingBracket,
        },
        {
          key: "Mod-f",
          scope: "editor search-panel",
          preventDefault: true,
          run: toggleSearchPanel,
        },
        {
          key: "Mod-Alt-f",
          scope: "editor search-panel",
          preventDefault: true,
          run: toggleSearchPanel,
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
        {
          key: "Escape",
          run: (targetView) => {
            if (targetView.state.field(gitPeekField).hunk) {
              targetView.dispatch({ effects: setGitPeekEffect.of(null) });
              return true;
            }
            if (targetView.state.field(workspaceSearchHighlightField).spec) {
              targetView.dispatch({ effects: setWorkspaceSearchEffect.of(null) });
              onClearSearchHighlightRef.current?.();
              return true;
            }
            if (targetView.state.selection.ranges.length > 1) {
              return simplifySelection(targetView);
            }
            return false;
          },
        },
      ])
    );

    const updateListener = EditorView.updateListener.of((update) => {
      // Ensure CodeMirror search/replace inputs never trigger macOS autocorrect / predictive text
      const searchInputs = update.view.dom.querySelectorAll<HTMLInputElement>(
        ".cm-panel.cm-search input.cm-textfield:not([data-no-ac])"
      );
      if (searchInputs.length > 0) {
        searchInputs.forEach((inp) => {
          inp.setAttribute("data-no-ac", "1");
          inp.setAttribute("autocomplete", "off");
          inp.setAttribute("autocorrect", "off");
          inp.setAttribute("autocapitalize", "off");
          inp.setAttribute("spellcheck", "false");
        });
      }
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

    lspCompletionOverrideRef.current = lspLang ? [lspCompletionSource] : undefined;

    const initialAutocompleteExt = autoCompleteRef.current
      ? autocompletion({
          activateOnTyping: autoCompleteOnTypingRef.current,
          maxRenderedOptions: autoCompleteMaxRenderedRef.current,
          override: lspCompletionOverrideRef.current,
        })
      : [];

    const initialTabSize = tabSizeRef.current;
    const extensions = [
      gitGutterExtension,
      workspaceSearchHighlightField,
      EditorView.contentAttributes.of({
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
        spellcheck: "false",
      }),
      search(),
      lineNumbers({
        domEventHandlers: {
          mousedown(targetView, line) {
            return toggleGitPeekAtPos(targetView, line.from);
          },
        },
      }),
      highlightActiveLineGutter(),
      mergeConflictsExtension,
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
      rulerCompartment.of(createRulerExtension(rulerEnabledRef.current, rulerColumnRef.current)),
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
      autocompleteCompartment.of(initialAutocompleteExt),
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
    ];

    const cached = editorSnapshotCache.get(filePath);
    let state: EditorState;
    let restoredScroll: { top: number; left: number } | null = null;
    if (cached && cached.version === version && cached.doc === content) {
      try {
        state = EditorState.fromJSON(cached.json, { extensions }, { history: historyField });
        restoredScroll = { top: cached.scrollTop, left: cached.scrollLeft };
      } catch {
        state = EditorState.create({ doc: content, extensions });
      }
    } else {
      state = EditorState.create({ doc: content, extensions });
    }

    view = new EditorView({ state, parent });
    viewRef.current = view;

    if (restoredScroll) {
      const { top, left } = restoredScroll;
      requestAnimationFrame(() => {
        if (viewRef.current === view) {
          view.scrollDOM.scrollTop = top;
          view.scrollDOM.scrollLeft = left;
        }
      });
    }

    const sel = view.state.selection.main;
    const headLine = view.state.doc.lineAt(sel.head);
    const initialInfo: CursorSelectionInfo = {
      line: headLine.number,
      col: sel.head - headLine.from + 1,
      startLine: view.state.doc.lineAt(sel.from).number,
      endLine: view.state.doc.lineAt(sel.to).number,
      selectedText: sel.empty
        ? ""
        : view.state.sliceDoc(sel.from, Math.min(sel.to, sel.from + 4000)),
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
        editorSnapshotCache.delete(filePath);
      } else {
        flushPendingChange(onChangeForFileRef.current.fn);
        if (view) {
          saveEditorSnapshot(filePath, version, view);
        }
      }
      view?.destroy();
      viewRef.current = null;
    };
  }, [filePath, version]);

  // Receive native macOS menu Undo / Redo events directly into the focused CodeMirror instance
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<string>("menu-action", (event) => {
      const view = viewRef.current;
      if (!view) return;
      const isFocused =
        view.hasFocus ||
        (document.activeElement instanceof Node && view.dom.contains(document.activeElement));
      if (!isFocused) return;
      if (event.payload === "undo") {
        undo(view);
      } else if (event.payload === "redo") {
        redo(view);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);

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

  // Reconfigure editor ruler live without recreating EditorView
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: rulerCompartment.reconfigure(createRulerExtension(rulerEnabled, rulerColumn)),
    });
  }, [rulerEnabled, rulerColumn]);

  // Reconfigure autocompletion live when settings.json / SettingsModal changes
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const ext = autoComplete
      ? autocompletion({
          activateOnTyping: autoCompleteOnTyping,
          maxRenderedOptions: autoCompleteMaxRendered,
          override: lspCompletionOverrideRef.current,
        })
      : [];
    view.dispatch({
      effects: autocompleteCompartment.reconfigure(ext),
    });
  }, [autoComplete, autoCompleteOnTyping, autoCompleteMaxRendered]);

  // Sync formatted buffer back into CodeMirror on save (e.g. EOF newline / trim trailing spaces) without resetting cursor.
  // Track content in a ref and guard by lastSyncedSeqRef so normal keystrokes never trigger a redundant full doc.toString() compare.
  const latestContentPropRef = useRef(content);
  latestContentPropRef.current = content;
  const lastSyncedSeqRef = useRef(0);
  useEffect(() => {
    if (!contentSyncSeq || contentSyncSeq === lastSyncedSeqRef.current) return;
    lastSyncedSeqRef.current = contentSyncSeq;
    const view = viewRef.current;
    if (!view) return;
    const nextContent = latestContentPropRef.current;
    const curDoc = view.state.doc.toString();
    if (curDoc === nextContent) return;
    if (nextContent === `${curDoc}\n`) {
      view.dispatch({
        changes: { from: view.state.doc.length, to: view.state.doc.length, insert: "\n" },
      });
      return;
    }
    const sel = view.state.selection.main;
    const anchor = Math.min(sel.anchor, nextContent.length);
    const head = Math.min(sel.head, nextContent.length);
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: nextContent },
      selection: { anchor, head },
    });
  }, [contentSyncSeq]);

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

  // Highlight workspace search matches inside the active editor & sync CodeMirror SearchQuery
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const effects: StateEffect<unknown>[] = [
      setWorkspaceSearchEffect.of(searchHighlight || null),
    ];
    if (searchHighlight && searchHighlight.query.trim()) {
      effects.push(
        setSearchQuery.of(
          new SearchQuery({
            search: searchHighlight.query,
            caseSensitive: searchHighlight.caseSensitive,
            regexp: searchHighlight.useRegex,
            wholeWord: searchHighlight.wholeWord,
            literal: !searchHighlight.useRegex,
          })
        )
      );
    }
    view.dispatch({ effects });
  }, [searchHighlight, filePath, version]);

  // Jump to line (and select the matched search text on that line when coming from Search)
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !jumpTarget) return;
    const rawLine = Number.isFinite(jumpTarget.line) ? Math.floor(jumpTarget.line) : 1;
    const clamped = Math.max(1, Math.min(rawLine, view.state.doc.lines));
    const lineObj = view.state.doc.line(clamped);
    const activeSearch = searchHighlightRef.current;
    let selection: { anchor: number; head?: number } = { anchor: lineObj.from };
    let scrollPos = lineObj.from;
    if (activeSearch && activeSearch.query.trim()) {
      const hits = findMatchesInLineText(lineObj.text, activeSearch);
      if (hits.length > 0) {
        const [start, end] = hits[0];
        selection = { anchor: lineObj.from + start, head: lineObj.from + end };
        scrollPos = lineObj.from + start;
      }
    }
    view.dispatch({
      selection,
      effects: EditorView.scrollIntoView(scrollPos, { y: "center" }),
    });
    view.focus();
  }, [jumpTarget, filePath, version]);

  // Explicitly focus editor when requested (e.g. after Quick Open / opening a file)
  useEffect(() => {
    if (!focusSeq) return;
    const view = viewRef.current;
    if (!view) return;
    view.focus();
    const raf = requestAnimationFrame(() => {
      if (viewRef.current === view) {
        view.focus();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [focusSeq, filePath, version]);

  // Clamp right-click context menu inside viewport bounds & dismiss on click/Esc/blur
  useLayoutEffect(() => {
    if (!ctxMenu) return;
    const pad = 8;
    const el = ctxMenuRef.current;
    const w = el ? el.offsetWidth : 265;
    const h = el ? el.offsetHeight : 420;
    const left = Math.max(pad, Math.min(ctxMenu.x, window.innerWidth - w - pad));
    const top = Math.max(pad, Math.min(ctxMenu.y, window.innerHeight - h - pad));
    setCtxMenuPos({ left, top });
  }, [ctxMenu]);

  useEffect(() => {
    if (!ctxMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (ctxMenuRef.current && ctxMenuRef.current.contains(e.target as Node)) return;
      setCtxMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCtxMenu(null);
    };
    const onDismiss = () => setCtxMenu(null);
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onDismiss);
    return () => {
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onDismiss);
    };
  }, [ctxMenu]);

  const copyTextWithToast = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotifyRef.current(`Copied ${label}`);
    } catch (err) {
      onNotifyRef.current(`Copy failed: ${String(err)}`);
    }
  };

  const handleCtxCopy = async () => {
    const view = viewRef.current;
    setCtxMenu(null);
    if (!view) return;
    const sel = view.state.selection.main;
    const text = sel.empty
      ? view.state.doc.lineAt(sel.head).text + "\n"
      : view.state.sliceDoc(sel.from, sel.to);
    await copyTextWithToast(text, sel.empty ? "line" : "selection");
    view.focus();
  };

  const handleCtxCut = async () => {
    const view = viewRef.current;
    setCtxMenu(null);
    if (!view) return;
    const sel = view.state.selection.main;
    if (sel.empty) {
      const line = view.state.doc.lineAt(sel.head);
      const from = line.from;
      const to = line.to < view.state.doc.length ? line.to + 1 : line.to;
      await copyTextWithToast(view.state.sliceDoc(from, to), "line");
      view.dispatch({ changes: { from, to, insert: "" }, userEvent: "delete.cut" });
    } else {
      const text = view.state.sliceDoc(sel.from, sel.to);
      await copyTextWithToast(text, "selection");
      view.dispatch({ changes: { from: sel.from, to: sel.to, insert: "" }, userEvent: "delete.cut" });
    }
    view.focus();
  };

  const handleCtxPaste = async () => {
    const view = viewRef.current;
    setCtxMenu(null);
    if (!view) return;
    try {
      const text = await readClipboardText();
      if (text) {
        const sel = view.state.selection.main;
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: text },
          selection: { anchor: sel.from + text.length },
          scrollIntoView: true,
          userEvent: "input.paste",
        });
      }
    } catch (err) {
      onNotifyRef.current(`Paste failed: ${String(err)}`);
    }
    view.focus();
  };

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
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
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

      {ctxMenu && (() => {
        const view = viewRef.current;
        const blame = ctxMenu.blame;
        const committedHash =
          blame && blame.hash && blame.hash !== "uncommitted" ? blame.hash : null;
        const committedFullHash = committedHash ? blame?.fullHash || committedHash : null;
        const searchSeed = (ctxMenu.selectedText.trim().split(/\r?\n/)[0] || ctxMenu.word).trim();
        const rangeLabel =
          ctxMenu.startLine === ctxMenu.endLine
            ? `L${ctxMenu.lineNo}`
            : `L${ctxMenu.startLine}-L${ctxMenu.endLine}`;
        const relFile = workspaceDir ? relativePathFrom(filePath, workspaceDir) : pathBasename(filePath);
        const pathWithLine =
          ctxMenu.startLine === ctxMenu.endLine
            ? `${relFile}:${ctxMenu.lineNo}`
            : `${relFile}:${ctxMenu.startLine}-${ctxMenu.endLine}`;

        return (
          <div
            ref={ctxMenuRef}
            className="context-menu editor-context-menu"
            style={{ left: `${ctxMenuPos.left}px`, top: `${ctxMenuPos.top}px` }}
            onContextMenu={(e) => e.preventDefault()}
          >
            {/* Code Navigation & AI */}
            <button
              type="button"
              className="context-menu-item"
              disabled={!ctxMenu.word || !view}
              onClick={() => {
                const pos = ctxMenu.pos;
                setCtxMenu(null);
                if (view) void triggerDefinitionAtPos(view, pos);
              }}
            >
              <Code2 size={13} />
              <span>
                Go to Definition{ctxMenu.word ? ` (${ctxMenu.word.slice(0, 22)})` : ""}
              </span>
              <span className="context-menu-shortcut">F12</span>
            </button>

            {onFindInProject && (
              <button
                type="button"
                className="context-menu-item"
                disabled={!searchSeed}
                onClick={() => {
                  setCtxMenu(null);
                  onFindInProject(searchSeed);
                }}
              >
                <Search size={13} />
                <span>
                  Find in Project{searchSeed ? ` "${searchSeed.slice(0, 18)}"` : ""}
                </span>
                <span className="context-menu-shortcut">{MOD_SYMBOL}{SHIFT_SYMBOL}F</span>
              </button>
            )}

            <button
              type="button"
              className="context-menu-item"
              onClick={() => {
                setCtxMenu(null);
                setInlineOpen(true);
                setTimeout(() => inlineInputRef.current?.focus(), 15);
              }}
            >
              <Sparkles size={13} />
              <span>Ask AI / Inline Edit ({rangeLabel})</span>
              <span className="context-menu-shortcut">{MOD_SYMBOL}I</span>
            </button>

            {onSendToChat && (
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const s = ctxMenu.startLine;
                  const e = ctxMenu.endLine;
                  setCtxMenu(null);
                  onSendToChat(filePath, s, e);
                }}
              >
                <AtSign size={13} />
                <span>Add to Agent Chat ({rangeLabel})</span>
                <span className="context-menu-shortcut">{MOD_SYMBOL}L</span>
              </button>
            )}

            <div className="context-menu-sep" />

            {/* Git Blame & Diff Section */}
            <div className="editor-ctx-blame-card">
              <div className="editor-ctx-blame-top">
                <GitCommitHorizontal size={12} />
                {ctxMenu.blameLoading ? (
                  <span className="editor-ctx-blame-muted">Loading git blame L{ctxMenu.lineNo}...</span>
                ) : blame ? (
                  <>
                    <span className="editor-ctx-blame-hash">{blame.hash}</span>
                    <span className="editor-ctx-blame-meta">
                      {blame.author}
                      {blame.date ? ` · ${blame.date}` : ""}
                    </span>
                  </>
                ) : (
                  <span className="editor-ctx-blame-muted">Not tracked in Git</span>
                )}
              </div>
              {blame?.summary && (
                <div className="editor-ctx-blame-summary" title={blame.summary}>
                  {blame.summary}
                </div>
              )}
            </div>

            {ctxMenu.hasHunk && (
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const pos = ctxMenu.pos;
                  setCtxMenu(null);
                  if (view) toggleGitPeekAtPos(view, pos);
                }}
              >
                <Undo2 size={13} />
                <span>Peek Inline Diff / Revert Hunk</span>
              </button>
            )}

            {onShowFileDiff && (
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  setCtxMenu(null);
                  onShowFileDiff(filePath);
                }}
              >
                <GitCompare size={13} />
                <span>Show Working Diff (File)</span>
              </button>
            )}

            {onShowCommitDiff && committedHash && committedFullHash && (
              <>
                <button
                  type="button"
                  className="context-menu-item"
                  onClick={() => {
                    const subtitle = `${blame?.author || ""}${blame?.date ? ` · ${blame.date}` : ""}${blame?.summary ? ` — ${blame.summary}` : ""}`;
                    setCtxMenu(null);
                    onShowCommitDiff(filePath, committedFullHash, {
                      fileOnly: true,
                      subtitle,
                    });
                  }}
                >
                  <History size={13} />
                  <span>Show Commit Diff ({committedHash} · File)</span>
                </button>
                <button
                  type="button"
                  className="context-menu-item"
                  onClick={() => {
                    const subtitle = `${blame?.author || ""}${blame?.date ? ` · ${blame.date}` : ""}${blame?.summary ? ` — ${blame.summary}` : ""}`;
                    setCtxMenu(null);
                    onShowCommitDiff(filePath, committedFullHash, {
                      fileOnly: false,
                      subtitle,
                    });
                  }}
                >
                  <GitCommitHorizontal size={13} />
                  <span>Show Full Commit ({committedHash})</span>
                </button>
              </>
            )}

            {committedHash && (
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const hashToCopy = committedHash;
                  setCtxMenu(null);
                  void copyTextWithToast(hashToCopy, `commit ${hashToCopy}`);
                }}
              >
                <Copy size={13} />
                <span>Copy Commit Hash ({committedHash})</span>
              </button>
            )}

            {blame && (
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const detail = `${blame.hash} • ${blame.author}${blame.date ? ` (${blame.date})` : ""}${blame.summary ? ` — ${blame.summary}` : ""}`;
                  setCtxMenu(null);
                  void copyTextWithToast(detail, "git blame info");
                }}
              >
                <Copy size={13} />
                <span>Copy Git Blame Info</span>
              </button>
            )}

            <div className="context-menu-sep" />

            {/* Standard Edit & Copy Actions */}
            <button type="button" className="context-menu-item" onClick={() => void handleCtxCut()}>
              <Scissors size={13} />
              <span>Cut</span>
              <span className="context-menu-shortcut">{MOD_SYMBOL}X</span>
            </button>
            <button type="button" className="context-menu-item" onClick={() => void handleCtxCopy()}>
              <Copy size={13} />
              <span>Copy</span>
              <span className="context-menu-shortcut">{MOD_SYMBOL}C</span>
            </button>
            <button type="button" className="context-menu-item" onClick={() => void handleCtxPaste()}>
              <ClipboardPaste size={13} />
              <span>Paste</span>
              <span className="context-menu-shortcut">{MOD_SYMBOL}V</span>
            </button>
            <button
              type="button"
              className="context-menu-item"
              onClick={() => {
                setCtxMenu(null);
                if (view) {
                  toggleComment(view);
                  view.focus();
                }
              }}
            >
              <Code2 size={13} />
              <span>Toggle Comment</span>
              <span className="context-menu-shortcut">{MOD_SYMBOL}/</span>
            </button>

            <div className="context-menu-sep" />

            <button
              type="button"
              className="context-menu-item"
              onClick={() => {
                setCtxMenu(null);
                void copyTextWithToast(pathWithLine, pathWithLine);
              }}
            >
              <FileCode2 size={13} />
              <span>Copy Relative Path:{ctxMenu.lineNo}</span>
            </button>
            <button
              type="button"
              className="context-menu-item"
              onClick={() => {
                setCtxMenu(null);
                void copyTextWithToast(filePath, "absolute path");
              }}
            >
              <Copy size={13} />
              <span>Copy Absolute Path</span>
            </button>
          </div>
        );
      })()}
    </div>
  );
});
