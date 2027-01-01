import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  foldAll,
  foldKeymap,
  foldedRanges,
  indentOnInput,
  indentUnit,
  unfoldAll,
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
  ChevronsDownUp,
  ChevronsUpDown,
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
  hasLoadedLanguageExtension,
  loadLanguageExtension,
  type EditorThemeName,
} from "../lib/languages";
import { createIndentGuidesExtension } from "../lib/indentGuides";
import { mergeConflictsExtension } from "../lib/mergeConflicts";
import {
  canFoldAtLine,
  codeFoldingExtension,
  foldAtOrEnclosing,
  isLineFolded,
  runEditorFoldAction,
  unfoldAtLineOrCursor,
  type EditorFoldAction,
} from "../lib/codeFolding";
import { renderLspHoverDom } from "../lib/hoverMarkdown";
import { isMac, isSamePath, MOD_SYMBOL, pathBasename, relativePathFrom, SHIFT_SYMBOL } from "../lib/pathUtils";
import {
  findSymbolDefinitions,
  gitLineBlame,
  lspCompletion,
  lspDefinition,
  lspHover,
  readClipboardText,
  type GitBlameInfo,
  type GitLineHunk,
  type LspContentChange,
  type LspDiagnostic,
  type SymbolDefinition,
} from "../lib/tauri";
import {
  changeSetToLspChanges,
  shouldEnableLargeFileMode,
} from "../lib/lspSyncUtils";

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

function buildViewportSearchDecorations(
  view: EditorView,
  spec: SearchHighlightSpec | null
): DecorationSet {
  if (!spec || !spec.query.trim()) return Decoration.none;
  const mark = Decoration.mark({ class: "cm-workspace-search-match" });
  const builder = new RangeSetBuilder<Decoration>();
  const doc = view.state.doc;
  const MAX_HIGHLIGHTS = 1000;
  const seenLines = new Set<number>();
  let count = 0;

  for (const { from, to } of view.visibleRanges) {
    if (count >= MAX_HIGHLIGHTS) break;
    let pos = from;
    while (pos <= to && count < MAX_HIGHLIGHTS) {
      const lineObj = doc.lineAt(pos);
      if (!seenLines.has(lineObj.number)) {
        seenLines.add(lineObj.number);
        const hits = findMatchesInLineText(lineObj.text, spec);
        for (const [s, e] of hits) {
          if (count >= MAX_HIGHLIGHTS) break;
          builder.add(lineObj.from + s, lineObj.from + e, mark);
          count++;
        }
      }
      if (lineObj.to >= to) break;
      pos = lineObj.to + 1;
    }
  }
  return builder.finish();
}

const setWorkspaceSearchEffect = StateEffect.define<SearchHighlightSpec | null>();

const workspaceSearchSpecField = StateField.define<SearchHighlightSpec | null>({
  create() {
    return null;
  },
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setWorkspaceSearchEffect)) return e.value;
    }
    return value;
  },
});

const workspaceSearchHighlightPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildViewportSearchDecorations(
        view,
        view.state.field(workspaceSearchSpecField)
      );
    }
    update(update: ViewUpdate) {
      const prevSpec = update.startState.field(workspaceSearchSpecField);
      const nextSpec = update.state.field(workspaceSearchSpecField);
      if (prevSpec !== nextSpec) {
        this.decorations = buildViewportSearchDecorations(update.view, nextSpec);
        return;
      }
      if (nextSpec && (update.docChanged || update.viewportChanged)) {
        this.decorations = buildViewportSearchDecorations(update.view, nextSpec);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  }
);

const workspaceSearchHighlightExtension = [
  workspaceSearchSpecField,
  workspaceSearchHighlightPlugin,
];

// Keep live EditorState objects in RAM per EditorPane instance so tab switching is 0ms
// (no JSON serialization/deserialization, no EditorView DOM teardown, preserves parse tree & history)
interface CachedEditorStateEntry {
  version: number;
  state: EditorState;
  scrollTop: number;
  scrollLeft: number;
  themeKey: string;
  tabSize: number;
  wordWrap: boolean;
  rulerKey: string;
  acKey: string;
  langLoaded: boolean;
  largeMode: boolean;
}
const MAX_CACHED_EDITOR_STATES = 30;
const MAX_CACHED_DOC_LENGTH = 2_000_000;

// Fallback serialized snapshot cache populated ONLY when EditorPane unmounts
// (e.g. viewing Git Diff / Find Results / Image / Preview) so undo history & scroll survive remount
interface UnmountEditorSnapshot {
  version: number;
  doc: string;
  json: unknown;
  scrollTop: number;
  scrollLeft: number;
}
const MAX_UNMOUNT_SNAPSHOTS = 30;
const MAX_UNMOUNT_SNAPSHOT_DOC_LENGTH = 1_000_000;
const unmountSnapshotCache = new Map<string, UnmountEditorSnapshot>();
let lastConsumedJumpSeq = 0;

const mountedEditorFlushers = new Set<() => boolean>();
const mountedCachePruners = new Set<(predicate: (filePath: string) => boolean) => void>();
const mountedFoldRunners = new Map<"primary" | "split", (action: EditorFoldAction) => boolean>();
let lastFocusedPaneId: "primary" | "split" = "primary";

export type { EditorFoldAction } from "../lib/codeFolding";

export function runActiveEditorFoldAction(action: EditorFoldAction): boolean {
  const order: Array<"primary" | "split"> =
    lastFocusedPaneId === "split" ? ["split", "primary"] : ["primary", "split"];
  for (const id of order) {
    const runner = mountedFoldRunners.get(id);
    if (runner) {
      return runner(action);
    }
  }
  return false;
}

function makeUnmountSnapshotKey(paneId: "primary" | "split", filePath: string): string {
  return `${paneId}:${filePath}`;
}

export function flushAllPendingEditorChanges(): void {
  for (const flush of mountedEditorFlushers) {
    flush();
  }
}

export function evictEditorSnapshotsWhere(predicate: (filePath: string) => boolean): void {
  for (const key of Array.from(unmountSnapshotCache.keys())) {
    const colonIdx = key.indexOf(":");
    const rawPath = colonIdx >= 0 ? key.slice(colonIdx + 1) : key;
    if (predicate(rawPath)) {
      unmountSnapshotCache.delete(key);
    }
  }
  for (const prune of mountedCachePruners) {
    prune(predicate);
  }
}

function saveUnmountSnapshot(
  paneId: "primary" | "split",
  filePath: string,
  version: number,
  state: EditorState,
  scrollTop: number,
  scrollLeft: number
) {
  try {
    if (state.doc.length > MAX_UNMOUNT_SNAPSHOT_DOC_LENGTH) return;
    const doc = state.doc.toString();
    const json = state.toJSON({ history: historyField });
    const cacheKey = makeUnmountSnapshotKey(paneId, filePath);
    if (unmountSnapshotCache.has(cacheKey)) {
      unmountSnapshotCache.delete(cacheKey);
    }
    unmountSnapshotCache.set(cacheKey, {
      version,
      doc,
      json,
      scrollTop,
      scrollLeft,
    });
    if (unmountSnapshotCache.size > MAX_UNMOUNT_SNAPSHOTS) {
      const oldestKey = unmountSnapshotCache.keys().next().value;
      if (oldestKey) unmountSnapshotCache.delete(oldestKey);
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
  if (hunk.oldCount > oldLines.length) {
    // Guard against silently truncating hunks whose preview was capped at MAX_HUNK_PREVIEW_LINES
    view.dispatch({ effects: setGitPeekEffect.of(null) });
    return;
  }
  const oldText = oldLines.join("\n");
  const baseHasNl = hunk.baseHasTrailingNewline !== false;
  const docHasNl = doc.length > 0 && doc.sliceString(doc.length - 1) === "\n";

  if (hunk.newCount === 0) {
    // Pure deletion: re-insert deleted lines preserving exact EOF trailing newline
    if (oldLines.length === 0) {
      view.dispatch({ effects: setGitPeekEffect.of(null) });
      return;
    }
    if (doc.length === 0) {
      view.dispatch({
        changes: { from: 0, to: 0, insert: baseHasNl ? `${oldText}\n` : oldText },
        effects: setGitPeekEffect.of(null),
      });
    } else if (hunk.newStart === 0) {
      view.dispatch({
        changes: { from: 0, to: 0, insert: `${oldText}\n` },
        effects: setGitPeekEffect.of(null),
      });
    } else {
      const anchor = doc.line(Math.max(1, Math.min(hunk.newStart, doc.lines)));
      const insert =
        anchor.to === doc.length && baseHasNl ? `\n${oldText}\n` : `\n${oldText}`;
      view.dispatch({
        changes: { from: anchor.to, to: anchor.to, insert },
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
  const touchesLastContentLine = docHasNl
    ? endLine.number >= doc.lines - 1 && doc.line(doc.lines).length === 0
    : endLine.number === doc.lines;

  if (hunk.oldCount === 0) {
    // Pure addition: remove added lines while preserving base EOF newline
    if (startLine.number === 1 && touchesLastContentLine) {
      view.dispatch({
        changes: { from: 0, to: doc.length, insert: "" },
        effects: setGitPeekEffect.of(null),
      });
    } else if (!touchesLastContentLine) {
      view.dispatch({
        changes: { from: startLine.from, to: Math.min(doc.length, endLine.to + 1), insert: "" },
        effects: setGitPeekEffect.of(null),
      });
    } else {
      view.dispatch({
        changes: { from: startLine.from - 1, to: doc.length, insert: baseHasNl ? "\n" : "" },
        effects: setGitPeekEffect.of(null),
      });
    }
  } else {
    // Modified lines: restore old lines preserving base EOF newline
    if (touchesLastContentLine) {
      view.dispatch({
        changes: {
          from: startLine.from,
          to: doc.length,
          insert: baseHasNl ? `${oldText}\n` : oldText,
        },
        effects: setGitPeekEffect.of(null),
      });
    } else {
      view.dispatch({
        changes: { from: startLine.from, to: endLine.to, insert: oldText },
        effects: setGitPeekEffect.of(null),
      });
    }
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

    const newLines = this.hunk.newLines ?? [];
    const isOldTruncated = this.hunk.oldCount > oldLines.length;
    const isNewTruncated = this.hunk.newCount > newLines.length;

    const revertBtn = document.createElement("button");
    revertBtn.type = "button";
    revertBtn.className = "cm-git-peek-btn revert";
    revertBtn.textContent = "Revert hunk";
    if (isOldTruncated) {
      revertBtn.disabled = true;
      revertBtn.title = "Hunk quá lớn (>120 dòng) — hãy dùng Git Panel để discard toàn bộ file";
    } else {
      revertBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        revertGitHunk(view, this.hunk);
      });
    }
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
      if (isOldTruncated || isNewTruncated) {
        const omittedOld = Math.max(0, this.hunk.oldCount - oldLines.length);
        const omittedNew = Math.max(0, this.hunk.newCount - newLines.length);
        const note = document.createElement("div");
        note.className = "cm-git-peek-line empty";
        note.textContent = `… (${omittedOld} dòng cũ / ${omittedNew} dòng mới đã rút gọn)`;
        body.appendChild(note);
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
      mousedown(view, line, event) {
        if (event instanceof MouseEvent && event.button !== 0) return false;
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
const languageCompartment = new Compartment();

function createRulerExtension(enabled: boolean, column: number) {
  if (!enabled || !Number.isFinite(column) || column < 20) return [];
  const safeCol = Math.max(20, Math.min(300, Math.round(column)));
  return ViewPlugin.fromClass(
    class {
      private view: EditorView;
      private measureScheduled = false;
      private destroyed = false;
      private lastX: number | null = null;

      constructor(view: EditorView) {
        this.view = view;
        this.view.scrollDOM.classList.add("cm-has-ruler");
        this.scheduleMeasure();
      }

      update(update: ViewUpdate) {
        if (update.geometryChanged || (update.viewportChanged && this.lastX === null)) {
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
            if (!view.scrollDOM.classList.contains("cm-has-ruler")) {
              view.scrollDOM.classList.add("cm-has-ruler");
            }
            if (x !== this.lastX) {
              this.lastX = x;
              view.scrollDOM.style.setProperty("--cm-ruler-x", `${x}px`);
            }
          },
        });
      }

      destroy() {
        this.destroyed = true;
        this.view.scrollDOM.classList.remove("cm-has-ruler");
        this.view.scrollDOM.style.removeProperty("--cm-ruler-x");
      }
    }
  );
}

const LARGE_FILE_THRESHOLD = 50 * 1024;
const LARGE_FILE_DEBOUNCE_MS = 120;
const DEFAULT_COMPLETION_DEBOUNCE_MS = 120;

export interface EditorJumpTarget {
  path?: string;
  line: number;
  endLine?: number;
  col?: number;
  seq: number;
}

interface EditorPaneProps {
  paneId?: "primary" | "split";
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
  jumpTarget: EditorJumpTarget | null;
  focusSeq?: number;
  searchHighlight?: SearchHighlightSpec | null;
  gitHunks: GitLineHunk[];
  diagnostics: LspDiagnostic[];
  lspReady: boolean;
  lspServerKeys?: string[];
  onChange: (value: string, targetFilePath?: string) => void;
  onLspChanges?: (filePath: string, changes: LspContentChange[]) => void;
  largeFileOverride?: boolean;
  onEnableFullLargeFile?: (filePath: string) => void;
  onSave: () => void;
  onBlurSave: () => void;
  onCursorChange: (info: CursorSelectionInfo) => void;
  onInlineAgentPrompt: (prompt: string, selection: CursorSelectionInfo) => void;
  onNavigateToLocation: (path: string, line?: number, endLine?: number, col?: number) => void;
  onShowDefinitions: (symbol: string, defs: SymbolDefinition[]) => void;
  onFlushLsp?: (filePath: string, content: string) => Promise<void>;
  onConsumeJumpTarget?: (seq: number) => void;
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
  insideSelection: boolean;
  hasHunk: boolean;
  isFolded: boolean;
  canFold: boolean;
  hasAnyFold: boolean;
  blameLoading: boolean;
  blame: GitBlameInfo | null;
}

export const EditorPane: React.FC<EditorPaneProps> = React.memo(({
  paneId = "primary",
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
  lspServerKeys,
  onChange,
  onLspChanges,
  largeFileOverride = false,
  onEnableFullLargeFile,
  onSave,
  onBlurSave,
  onCursorChange,
  onInlineAgentPrompt,
  onNavigateToLocation,
  onShowDefinitions,
  onFlushLsp,
  onConsumeJumpTarget,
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
  const onLspChangesRef = useRef(onLspChanges);
  const onSaveRef = useRef(onSave);
  const onBlurSaveRef = useRef(onBlurSave);
  const onCursorChangeRef = useRef(onCursorChange);
  const onNavigateRef = useRef(onNavigateToLocation);
  const onShowDefinitionsRef = useRef(onShowDefinitions);
  const onFlushLspRef = useRef(onFlushLsp);
  const onConsumeJumpTargetRef = useRef(onConsumeJumpTarget);
  const paneIdRef = useRef(paneId);
  const onNotifyRef = useRef(onNotify);
  const onClearSearchHighlightRef = useRef(onClearSearchHighlight);
  const searchHighlightRef = useRef<SearchHighlightSpec | null>(searchHighlight);
  const workspaceDirRef = useRef(workspaceDir);
  const lspReadyRef = useRef(lspReady);
  const lspServerKeysRef = useRef<string[] | undefined>(lspServerKeys);
  const themeNameRef = useRef(themeName);
  const themeRevisionRef = useRef(themeRevision);
  const fontSizeRef = useRef(fontSize);
  const tabSizeRef = useRef(tabSize);
  const wordWrapRef = useRef(wordWrap);
  const rulerEnabledRef = useRef(rulerEnabled);
  const rulerColumnRef = useRef(rulerColumn);
  const autoCompleteRef = useRef(autoComplete);
  const autoCompleteOnTypingRef = useRef(autoCompleteOnTyping);
  const autoCompleteDelayMsRef = useRef(autoCompleteDelayMs);
  const autoCompleteMaxRenderedRef = useRef(autoCompleteMaxRendered);
  const jumpTargetRef = useRef<EditorJumpTarget | null>(jumpTarget);
  const lastAppliedJumpSeqRef = useRef<number>(lastConsumedJumpSeq);
  const stateCacheRef = useRef<Map<string, CachedEditorStateEntry>>(new Map());
  const activeLoadedRef = useRef<{
    filePath: string;
    version: number;
    langLoaded: boolean;
    largeMode: boolean;
  } | null>(null);
  const suppressLspChangesRef = useRef(false);
  const pendingChangeRef = useRef<{
    filePath: string;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const pendingLspDeltasRef = useRef<LspContentChange[]>([]);
  const lspCompletionOverrideRef = useRef<
    ((context: CompletionContext) => Promise<CompletionResult | null>)[] | undefined
  >(undefined);
  const latestFilePathRef = useRef(filePath);
  const latestVersionRef = useRef(version);
  const searchPanelOpenByViewRef = useRef<boolean>(false);

  const [inlineOpen, setInlineOpen] = useState(false);
  const [inlineInput, setInlineInput] = useState("");
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const [ctxMenu, setCtxMenu] = useState<EditorContextMenuState | null>(null);
  const [ctxMenuPos, setCtxMenuPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const ctxMenuRef = useRef<HTMLDivElement>(null);
  const blameReqSeqRef = useRef(0);
  const preContextMenuSelRef = useRef<{
    anchor: number;
    head: number;
    from: number;
    to: number;
    empty: boolean;
    at: number;
  } | null>(null);
  const rightClickGuardSeqRef = useRef(0);
  const latestSelectionRef = useRef<CursorSelectionInfo>({
    line: 1,
    col: 1,
    startLine: 1,
    endLine: 1,
    selectedText: "",
  });

  const [largeFileOverrideByPath, setLargeFileOverrideByPath] = useState<Record<string, boolean>>({});
  const [largeBannerDismissedByPath, setLargeBannerDismissedByPath] = useState<Record<string, boolean>>({});
  const latestContentForLoadRef = useRef(content);
  latestContentForLoadRef.current = content;
  const largeFileInfo = useMemo(
    () => shouldEnableLargeFileMode(latestContentForLoadRef.current),
    [filePath, version]
  );
  const isLargeFileMode =
    largeFileInfo.isLarge && !largeFileOverride && !largeFileOverrideByPath[filePath];
  const isLargeFileModeRef = useRef(isLargeFileMode);
  isLargeFileModeRef.current = isLargeFileMode;

  onChangeRef.current = onChange;
  onLspChangesRef.current = onLspChanges;
  onSaveRef.current = onSave;
  onBlurSaveRef.current = onBlurSave;
  onCursorChangeRef.current = onCursorChange;
  onNavigateRef.current = onNavigateToLocation;
  onShowDefinitionsRef.current = onShowDefinitions;
  onFlushLspRef.current = onFlushLsp;
  onConsumeJumpTargetRef.current = onConsumeJumpTarget;
  paneIdRef.current = paneId;
  onNotifyRef.current = onNotify;
  onClearSearchHighlightRef.current = onClearSearchHighlight;
  searchHighlightRef.current = searchHighlight;
  workspaceDirRef.current = workspaceDir;
  lspReadyRef.current = lspReady;
  lspServerKeysRef.current = lspServerKeys;
  themeNameRef.current = themeName;
  themeRevisionRef.current = themeRevision;
  fontSizeRef.current = fontSize;
  tabSizeRef.current = tabSize;
  wordWrapRef.current = wordWrap;
  rulerEnabledRef.current = rulerEnabled;
  rulerColumnRef.current = rulerColumn;
  autoCompleteRef.current = autoComplete;
  autoCompleteOnTypingRef.current = autoCompleteOnTyping;
  autoCompleteDelayMsRef.current = autoCompleteDelayMs;
  autoCompleteMaxRenderedRef.current = autoCompleteMaxRendered;
  jumpTargetRef.current = jumpTarget;
  latestFilePathRef.current = filePath;
  latestVersionRef.current = version;

  const isRubyLikeFile = (p: string): boolean => {
    const lower = p.toLowerCase();
    const base = lower.split(/[\\/]/).pop() || "";
    return (
      lower.endsWith(".rb") ||
      lower.endsWith(".rake") ||
      lower.endsWith(".gemspec") ||
      lower.endsWith(".ru") ||
      lower.endsWith(".erb") ||
      base === "gemfile" ||
      base === "rakefile"
    );
  };

  const getWordRangeAtPos = (view: EditorView, pos: number, targetPath = latestFilePathRef.current) => {
    const lineObj = view.state.doc.lineAt(pos);
    const text = lineObj.text;
    const offset = pos - lineObj.from;
    // Only Ruby allows `?` / `!` as part of method names; in JS/TS `foo?.bar` and `foo!.bar` are operators!
    const allowRubySuffix = isRubyLikeFile(targetPath);
    const isWordChar = allowRubySuffix
      ? (ch: string) => /[\w!?]/.test(ch)
      : (ch: string) => /[\w$]/.test(ch);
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

  const extractWordAtPos = (view: EditorView, pos: number, targetPath = latestFilePathRef.current): string =>
    getWordRangeAtPos(view, pos, targetPath).word;

  const flushPendingEditorChange = (expectedView?: EditorView | null): boolean => {
    const pending = pendingChangeRef.current;
    if (!pending) return false;
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    const targetPath = pending.filePath;
    pendingChangeRef.current = null;
    const queuedDeltas = pendingLspDeltasRef.current;
    pendingLspDeltasRef.current = [];
    const activeView = expectedView ?? viewRef.current;
    if (activeView && viewRef.current === activeView) {
      if (queuedDeltas.length > 0 && onLspChangesRef.current) {
        onLspChangesRef.current(targetPath, queuedDeltas);
      }
      onChangeRef.current(activeView.state.doc.toString(), targetPath);
      return true;
    }
    return false;
  };

  const triggerDefinitionAtPos = async (view: EditorView, pos: number) => {
    const activePath = latestFilePathRef.current;
    const lspLang = detectLspLanguage(activePath);
    const activeLspKeys =
      lspServerKeysRef.current !== undefined
        ? lspServerKeysRef.current
        : lspLang && lspReadyRef.current
          ? [lspLang.serverKey]
          : [];
    const safePos = Math.max(0, Math.min(pos, view.state.doc.length));
    const lineObj = view.state.doc.lineAt(safePos);
    const wordRange = getWordRangeAtPos(view, safePos, activePath);
    const symbol = wordRange.word;
    const wordStartCol = wordRange.from - lineObj.from + 1;
    const wordEndCol = wordRange.to - lineObj.from + 1;

    // 1. Try LSP Go to Definition first across all ready LSP servers (ignoring -32601 from spellcheckers)
    if (activeLspKeys.length > 0) {
      try {
        // Flush any buffered/debounced edits to the LSP server so line numbers are 100% up-to-date
        flushPendingEditorChange(view);
        if (onFlushLspRef.current) {
          await onFlushLspRef.current(activePath, view.state.doc.toString());
        }
        if (viewRef.current !== view || latestFilePathRef.current !== activePath) return;

        const settled = await Promise.allSettled(
          activeLspKeys.map((key) =>
            lspDefinition(key, activePath, lineObj.number - 1, safePos - lineObj.from)
          )
        );
        if (viewRef.current !== view || latestFilePathRef.current !== activePath) return;

        const locs: Array<{ path: string; line: number; col: number }> = [];
        for (const res of settled) {
          if (res.status !== "fulfilled" || !res.value?.length) continue;
          for (const loc of res.value) {
            if (
              !locs.some(
                (x) =>
                  isSamePath(x.path, loc.path) && x.line === loc.line && x.col === loc.col
              )
            ) {
              locs.push(loc);
            }
          }
        }

        // Ignore self-hits (e.g. tsserver resolving cursor on an import specifier to the exact same token),
        // while still allowing definitions earlier/later on the same line (e.g. `(x) => x + 1`).
        const nonSelf = locs.filter(
          (loc) =>
            !(
              isSamePath(loc.path, activePath) &&
              loc.line === lineObj.number &&
              loc.col >= wordStartCol &&
              loc.col <= wordEndCol
            )
        );
        if (nonSelf.length === 1) {
          onNavigateRef.current(nonSelf[0].path, nonSelf[0].line, undefined, nonSelf[0].col);
          return;
        }
        if (nonSelf.length > 1) {
          const root = workspaceDirRef.current;
          const mapped: SymbolDefinition[] = nonSelf.map((loc) => ({
            path: loc.path,
            relPath: root ? relativePathFrom(loc.path, root) : pathBasename(loc.path),
            line: loc.line,
            text: `${pathBasename(loc.path)}:${loc.line}:${loc.col}`,
          }));
          onShowDefinitionsRef.current(symbol || pathBasename(activePath), mapped);
          return;
        }
        // Cursor is already on the true definition (unless it's an import/re-export/require line where
        // tsserver can echo back an unresolved specifier and Ripgrep may still locate the target).
        if (locs.length > 0 && nonSelf.length === 0) {
          const isImportLike = /^\s*(import|export)\b|\bfrom\s+['"]|\brequire\s*\(/.test(
            lineObj.text
          );
          if (!isImportLike) {
            onNavigateRef.current(locs[0].path, locs[0].line, undefined, locs[0].col);
            return;
          }
        }
      } catch {
        if (viewRef.current !== view || latestFilePathRef.current !== activePath) return;
        // fallback to ripgrep below
      }
    }

    // 2. Instant Sublime-style Ripgrep symbol definition fallback
    if (viewRef.current !== view || latestFilePathRef.current !== activePath) return;
    const root = workspaceDirRef.current;
    if (!symbol || symbol.length < 2 || !root) return;

    try {
      const defs = await findSymbolDefinitions(root, symbol);
      if (viewRef.current !== view || latestFilePathRef.current !== activePath) return;
      const filtered = defs.filter(
        (d) => !(isSamePath(d.path, activePath) && d.line === lineObj.number)
      );
      const candidates = filtered.length > 0 ? filtered : defs;

      if (candidates.length === 1) {
        onNavigateRef.current(candidates[0].path, candidates[0].line);
      } else if (candidates.length > 1) {
        onShowDefinitionsRef.current(symbol, candidates);
      } else {
        onNotifyRef.current(`No definition found for "${symbol}"`);
      }
    } catch {
      if (viewRef.current !== view || latestFilePathRef.current !== activePath) return;
      onNotifyRef.current(`Definition search failed for "${symbol}"`);
    }
  };

  // Destroy the single reusable EditorView only when EditorPane unmounts,
  // preserving undo/redo history, selection & scroll across Diff/Find/Image/Preview unmounts
  useEffect(() => {
    const flusher = () => flushPendingEditorChange(viewRef.current);
    const pruner = (predicate: (p: string) => boolean) => {
      for (const cachedPath of Array.from(stateCacheRef.current.keys())) {
        if (predicate(cachedPath)) {
          stateCacheRef.current.delete(cachedPath);
        }
      }
      if (pendingChangeRef.current && predicate(pendingChangeRef.current.filePath)) {
        if (pendingChangeRef.current.timer !== null) {
          clearTimeout(pendingChangeRef.current.timer);
        }
        pendingChangeRef.current = null;
        pendingLspDeltasRef.current = [];
      }
      setLargeFileOverrideByPath((prev) => {
        let changed = false;
        const next: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (predicate(k)) {
            changed = true;
          } else {
            next[k] = v;
          }
        }
        return changed ? next : prev;
      });
      setLargeBannerDismissedByPath((prev) => {
        let changed = false;
        const next: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (predicate(k)) {
            changed = true;
          } else {
            next[k] = v;
          }
        }
        return changed ? next : prev;
      });
    };
    const paneKey = paneIdRef.current;
    const foldRunner = (action: EditorFoldAction) => {
      const activeView = viewRef.current;
      if (!activeView) return false;
      return runEditorFoldAction(activeView, action);
    };
    mountedEditorFlushers.add(flusher);
    mountedCachePruners.add(pruner);
    mountedFoldRunners.set(paneKey, foldRunner);
    return () => {
      mountedEditorFlushers.delete(flusher);
      mountedCachePruners.delete(pruner);
      if (mountedFoldRunners.get(paneKey) === foldRunner) {
        mountedFoldRunners.delete(paneKey);
      }
      flushPendingEditorChange(viewRef.current);
      const currentPaneId = paneIdRef.current;
      for (const [cachedPath, entry] of stateCacheRef.current.entries()) {
        saveUnmountSnapshot(
          currentPaneId,
          cachedPath,
          entry.version,
          entry.state,
          entry.scrollTop,
          entry.scrollLeft
        );
      }
      const curView = viewRef.current;
      const curLoaded = activeLoadedRef.current;
      if (curView && curLoaded) {
        saveUnmountSnapshot(
          currentPaneId,
          curLoaded.filePath,
          curLoaded.version,
          curView.state,
          curView.scrollDOM.scrollTop,
          curView.scrollDOM.scrollLeft
        );
      }
      curView?.destroy();
      viewRef.current = null;
      stateCacheRef.current.clear();
      activeLoadedRef.current = null;
    };
  }, []);

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;

    let cancelled = false;
    const currentThemeKey = `${themeNameRef.current}:${fontSizeRef.current}:${themeRevisionRef.current}`;
    const currentRulerKey = `${rulerEnabledRef.current}:${rulerColumnRef.current}`;
    const currentAcKey = `${autoCompleteRef.current}:${autoCompleteOnTypingRef.current}:${autoCompleteMaxRenderedRef.current}`;

    // Save outgoing tab's live EditorState in RAM (0ms switch back, no JSON serialization)
    const prevLoaded = activeLoadedRef.current;
    const existingView = viewRef.current;
    let sameFileModeToggleDoc: {
      doc: string;
      selection: EditorState["selection"];
      scrollTop: number;
      scrollLeft: number;
      json?: unknown;
    } | null = null;
    if (existingView && prevLoaded) {
      const isExternalReload =
        prevLoaded.filePath === filePath && prevLoaded.version !== version;
      if (isExternalReload) {
        if (pendingChangeRef.current?.filePath === filePath) {
          if (pendingChangeRef.current.timer !== null) {
            clearTimeout(pendingChangeRef.current.timer);
          }
          pendingChangeRef.current = null;
          pendingLspDeltasRef.current = [];
        }
        stateCacheRef.current.delete(filePath);
        unmountSnapshotCache.delete(makeUnmountSnapshotKey(paneIdRef.current, filePath));
      } else if (
        prevLoaded.filePath === filePath &&
        prevLoaded.version === version &&
        prevLoaded.largeMode !== isLargeFileModeRef.current
      ) {
        flushPendingEditorChange(existingView);
        let serializedJson: unknown;
        if (existingView.state.doc.length <= 8_000_000) {
          try {
            serializedJson = existingView.state.toJSON({ history: historyField });
          } catch {
            serializedJson = undefined;
          }
        }
        sameFileModeToggleDoc = {
          doc: existingView.state.doc.toString(),
          selection: existingView.state.selection,
          scrollTop: existingView.scrollDOM.scrollTop,
          scrollLeft: existingView.scrollDOM.scrollLeft,
          json: serializedJson,
        };
        stateCacheRef.current.delete(filePath);
      } else if (prevLoaded.filePath !== filePath) {
        flushPendingEditorChange(existingView);
        if (existingView.state.doc.length <= MAX_CACHED_DOC_LENGTH) {
          const cache = stateCacheRef.current;
          if (cache.has(prevLoaded.filePath)) {
            cache.delete(prevLoaded.filePath);
          }
          cache.set(prevLoaded.filePath, {
            version: prevLoaded.version,
            state: existingView.state,
            scrollTop: existingView.scrollDOM.scrollTop,
            scrollLeft: existingView.scrollDOM.scrollLeft,
            themeKey: currentThemeKey,
            tabSize: tabSizeRef.current,
            wordWrap: !prevLoaded.largeMode && wordWrapRef.current,
            rulerKey: currentRulerKey,
            acKey: prevLoaded.largeMode ? "off" : currentAcKey,
            langLoaded: prevLoaded.langLoaded,
            largeMode: prevLoaded.largeMode,
          });
          if (cache.size > MAX_CACHED_EDITOR_STATES) {
            const oldestKey = cache.keys().next().value;
            if (oldestKey) cache.delete(oldestKey);
          }
        }
      }
    }

    const getActiveLspKeys = (targetFilePath: string): string[] => {
      if (lspServerKeysRef.current !== undefined) return lspServerKeysRef.current;
      const fallback = detectLspLanguage(targetFilePath);
      return fallback && lspReadyRef.current ? [fallback.serverKey] : [];
    };

    const lspCompletionSource = async (
      context: CompletionContext
    ): Promise<CompletionResult | null> => {
      const keys = getActiveLspKeys(filePath);
      if (keys.length === 0 || context.aborted) return null;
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
          if (context.aborted) return null;
        }
      }

      const activeKeys = getActiveLspKeys(filePath);
      if (activeKeys.length === 0 || context.aborted) return null;

      const lineObj = context.state.doc.lineAt(context.pos);
      try {
        const settled = await Promise.allSettled(
          activeKeys.map((key) =>
            lspCompletion(key, filePath, lineObj.number - 1, context.pos - lineObj.from)
          )
        );
        if (context.aborted) return null;
        const options: Array<{
          label: string;
          detail?: string;
          type?: string;
          apply: string;
        }> = [];
        const seenLabels = new Set<string>();
        for (const res of settled) {
          if (res.status !== "fulfilled" || !res.value?.length) continue;
          for (const item of res.value) {
            const dedupeKey = `${item.label}::${item.kind || ""}`;
            if (seenLabels.has(dedupeKey)) continue;
            seenLabels.add(dedupeKey);
            options.push({
              label: item.label,
              detail: item.detail,
              type: item.kind,
              apply: item.insertText || item.label,
            });
          }
        }
        if (!options.length) return null;
        return {
          from: word ? word.from : context.pos,
          options,
        };
      } catch {
        return null;
      }
    };

    const lspHoverExtension = hoverTooltip(
      async (hoverView, pos) => {
        const keys = getActiveLspKeys(filePath);
        if (keys.length === 0) return null;
        const safePos = Math.max(0, Math.min(pos, hoverView.state.doc.length));
        const lineObj = hoverView.state.doc.lineAt(safePos);
        const wordRange = getWordRangeAtPos(hoverView, safePos, filePath);
        try {
          const settled = await Promise.allSettled(
            keys.map((key) =>
              lspHover(key, filePath, lineObj.number - 1, safePos - lineObj.from)
            )
          );
          if (viewRef.current !== hoverView || latestFilePathRef.current !== filePath) {
            return null;
          }
          const sections: string[] = [];
          for (const res of settled) {
            if (res.status === "fulfilled" && res.value && res.value.trim()) {
              sections.push(res.value.trim());
            }
          }
          const text = sections.join("\n\n---\n\n");
          if (!text) return null;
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

        const doc = targetView.state.doc;
        const snap = preContextMenuSelRef.current;
        preContextMenuSelRef.current = null;
        const currentMainSel = targetView.state.selection.main;
        const priorSel =
          snap && Date.now() - snap.at < 800
            ? {
                anchor: Math.min(snap.anchor, doc.length),
                head: Math.min(snap.head, doc.length),
                from: Math.min(snap.from, doc.length),
                to: Math.min(snap.to, doc.length),
                empty: snap.empty,
              }
            : {
                anchor: currentMainSel.anchor,
                head: currentMainSel.head,
                from: currentMainSel.from,
                to: currentMainSel.to,
                empty: currentMainSel.empty,
              };

        const rawPos = targetView.posAtCoords({ x: event.clientX, y: event.clientY });
        const clickPos = rawPos !== null ? rawPos : priorSel.head;
        const insideSelection =
          !priorSel.empty &&
          rawPos !== null &&
          clickPos >= priorSel.from &&
          clickPos <= priorSel.to;

        const restorePriorSelection = () => {
          if (viewRef.current !== targetView) return;
          const docLen = targetView.state.doc.length;
          const targetAnchor = Math.min(priorSel.anchor, docLen);
          const targetHead = Math.min(priorSel.head, docLen);
          const liveSel = targetView.state.selection.main;
          if (liveSel.anchor !== targetAnchor || liveSel.head !== targetHead) {
            targetView.dispatch({
              selection: { anchor: targetAnchor, head: targetHead },
            });
          }
          if (priorSel.empty) {
            const domSel = window.getSelection();
            if (
              domSel &&
              !domSel.isCollapsed &&
              ((domSel.anchorNode && targetView.contentDOM.contains(domSel.anchorNode)) ||
                (domSel.focusNode && targetView.contentDOM.contains(domSel.focusNode)))
            ) {
              domSel.removeAllRanges();
              if (targetView.hasFocus) {
                targetView.dispatch({ selection: { anchor: targetAnchor } });
              }
            }
          }
        };

        restorePriorSelection();
        const guardSeq = ++rightClickGuardSeqRef.current;
        queueMicrotask(() => {
          if (rightClickGuardSeqRef.current !== guardSeq) return;
          restorePriorSelection();
        });
        window.setTimeout(() => {
          if (rightClickGuardSeqRef.current !== guardSeq) return;
          restorePriorSelection();
        }, 0);

        const lineObj = doc.lineAt(clickPos);
        const startLine = insideSelection ? doc.lineAt(priorSel.from).number : lineObj.number;
        const endLine = insideSelection ? doc.lineAt(priorSel.to).number : lineObj.number;
        const selectedText = insideSelection
          ? targetView.state.sliceDoc(priorSel.from, Math.min(priorSel.to, priorSel.from + 4000))
          : "";
        const word = extractWordAtPos(targetView, clickPos, latestFilePathRef.current);
        const hasHunk = Boolean(
          findAnchorHunkForLine(targetView.state.field(gitHunksDataField), lineObj.number)
        );
        const isFolded = isLineFolded(targetView.state, lineObj.number);
        const canFold = canFoldAtLine(targetView.state, lineObj.number);
        const hasAnyFold = foldedRanges(targetView.state).size > 0;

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
          insideSelection,
          hasHunk,
          isFolded,
          canFold,
          hasAnyFold,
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
      focus() {
        lastFocusedPaneId = paneIdRef.current;
        return false;
      },
      keydown() {
        rightClickGuardSeqRef.current += 1;
        return false;
      },
      mousedown(event, targetView) {
        lastFocusedPaneId = paneIdRef.current;
        rightClickGuardSeqRef.current += 1;
        const isContextMouseDown =
          event.button === 2 || (isMac && event.ctrlKey && event.button === 0);
        if (isContextMouseDown) {
          const sel = targetView.state.selection.main;
          preContextMenuSelRef.current = {
            anchor: sel.anchor,
            head: sel.head,
            from: sel.from,
            to: sel.to,
            empty: sel.empty,
            at: Date.now(),
          };
          event.preventDefault();
          return true;
        }
        preContextMenuSelRef.current = null;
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
      blur(_event, targetView) {
        flushPendingEditorChange(targetView);
        onBlurSaveRef.current();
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
          run: (targetView) => {
            flushPendingEditorChange(targetView);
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
          key: "Ctrl-Shift-[",
          mac: "Cmd-Alt-[",
          preventDefault: true,
          run: (targetView) => foldAtOrEnclosing(targetView),
        },
        {
          key: "Ctrl-Shift-]",
          mac: "Cmd-Alt-]",
          preventDefault: true,
          run: (targetView) => unfoldAtLineOrCursor(targetView),
        },
        {
          key: "Mod-Alt-Shift-[",
          preventDefault: true,
          run: foldAll,
        },
        {
          key: "Mod-Alt-Shift-]",
          preventDefault: true,
          run: unfoldAll,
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
            if (targetView.state.field(workspaceSearchSpecField)) {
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

    const disableSearchPanelAutocorrect = (targetView: EditorView) => {
      const searchInputs = targetView.dom.querySelectorAll<HTMLInputElement>(
        ".cm-panel.cm-search input.cm-textfield:not([data-no-ac])"
      );
      searchInputs.forEach((inp) => {
        inp.setAttribute("data-no-ac", "1");
        inp.setAttribute("autocomplete", "off");
        inp.setAttribute("autocorrect", "off");
        inp.setAttribute("autocapitalize", "off");
        inp.setAttribute("spellcheck", "false");
      });
    };

    const updateListener = EditorView.updateListener.of((update) => {
      // Only touch DOM when CodeMirror search panel transitions closed -> open on the live EditorView
      const isSearchOpen = searchPanelOpen(update.state);
      if (isSearchOpen && !searchPanelOpenByViewRef.current) {
        disableSearchPanelAutocorrect(update.view);
      }
      searchPanelOpenByViewRef.current = isSearchOpen;

      if (update.docChanged) {
        if (suppressLspChangesRef.current) {
          if (pendingChangeRef.current?.filePath === filePath) {
            if (pendingChangeRef.current.timer !== null) {
              clearTimeout(pendingChangeRef.current.timer);
            }
            pendingChangeRef.current = null;
            pendingLspDeltasRef.current = [];
          }
        } else {
          const deltas =
            !isLargeFileModeRef.current && onLspChangesRef.current
              ? changeSetToLspChanges(update.startState.doc, update.changes)
              : [];
          if (update.state.doc.length > LARGE_FILE_THRESHOLD) {
            if (pendingChangeRef.current && pendingChangeRef.current.filePath !== filePath) {
              if (pendingChangeRef.current.timer !== null) {
                clearTimeout(pendingChangeRef.current.timer);
              }
              pendingChangeRef.current = null;
              pendingLspDeltasRef.current = [];
            }
            if (deltas.length > 0) {
              pendingLspDeltasRef.current.push(...deltas);
            }
            const prev = pendingChangeRef.current;
            if (prev?.timer !== null && prev?.timer !== undefined) {
              clearTimeout(prev.timer);
            }
            const timer = setTimeout(() => {
              flushPendingEditorChange(update.view);
            }, LARGE_FILE_DEBOUNCE_MS);
            pendingChangeRef.current = { filePath, timer };
          } else {
            let combinedDeltas = deltas;
            if (pendingChangeRef.current?.filePath === filePath) {
              if (pendingChangeRef.current.timer !== null) {
                clearTimeout(pendingChangeRef.current.timer);
              }
              pendingChangeRef.current = null;
              if (pendingLspDeltasRef.current.length > 0) {
                combinedDeltas = [...pendingLspDeltasRef.current, ...deltas];
                pendingLspDeltasRef.current = [];
              }
            }
            if (combinedDeltas.length > 0 && onLspChangesRef.current) {
              onLspChangesRef.current(filePath, combinedDeltas);
            }
            onChangeRef.current(update.state.doc.toString(), filePath);
          }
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

    // Always register LSP completion source so custom LSPs (Python, Rust, Go, etc.) work without rebuilding.
    // Returns null immediately when no LSP servers are ready for this file.
    lspCompletionOverrideRef.current = [lspCompletionSource];

    const initialAutocompleteExt = autoCompleteRef.current
      ? autocompletion({
          activateOnTyping: autoCompleteOnTypingRef.current,
          maxRenderedOptions: autoCompleteMaxRenderedRef.current,
          override: lspCompletionOverrideRef.current,
        })
      : [];

    const wantLargeMode = isLargeFileModeRef.current;
    const cached = stateCacheRef.current.get(filePath);
    let view = viewRef.current;
    let restoredScroll: { top: number; left: number } | null = null;
    let langLoaded = wantLargeMode ? true : hasLoadedLanguageExtension(filePath);

    if (
      cached &&
      cached.version === version &&
      cached.largeMode === wantLargeMode &&
      cached.state.doc.length === content.length &&
      cached.state.doc.toString() === content
    ) {
      stateCacheRef.current.delete(filePath);
      unmountSnapshotCache.delete(makeUnmountSnapshotKey(paneIdRef.current, filePath));
      if (!view) {
        view = new EditorView({ state: cached.state, parent });
        viewRef.current = view;
      } else {
        view.setState(cached.state);
      }

      // Sync only compartments that changed while this tab was inactive
      const reconfigureEffects: StateEffect<unknown>[] = [];
      if (cached.themeKey !== currentThemeKey) {
        reconfigureEffects.push(
          themeCompartment.reconfigure(
            getSublimeThemeExtensions(themeNameRef.current, fontSizeRef.current)
          )
        );
      }
      if (cached.tabSize !== tabSizeRef.current) {
        reconfigureEffects.push(
          tabSizeCompartment.reconfigure([
            EditorState.tabSize.of(tabSizeRef.current),
            indentUnit.of(" ".repeat(tabSizeRef.current)),
          ])
        );
      }
      const effectiveWrap = !wantLargeMode && wordWrapRef.current;
      if (cached.wordWrap !== effectiveWrap) {
        reconfigureEffects.push(
          wordWrapCompartment.reconfigure(effectiveWrap ? EditorView.lineWrapping : [])
        );
      }
      if (cached.rulerKey !== currentRulerKey) {
        reconfigureEffects.push(
          rulerCompartment.reconfigure(
            createRulerExtension(rulerEnabledRef.current, rulerColumnRef.current)
          )
        );
      }
      const effectiveAcKey = wantLargeMode ? "off" : currentAcKey;
      if (cached.acKey !== effectiveAcKey) {
        reconfigureEffects.push(
          autocompleteCompartment.reconfigure(wantLargeMode ? [] : initialAutocompleteExt)
        );
      }
      if (!cached.langLoaded && langLoaded) {
        reconfigureEffects.push(languageCompartment.reconfigure(detectLanguageExtension(filePath)));
      }
      langLoaded = cached.langLoaded || langLoaded;
      if (reconfigureEffects.length > 0) {
        view.dispatch({ effects: reconfigureEffects });
      }
      restoredScroll = { top: cached.scrollTop, left: cached.scrollLeft };
    } else {
      const initialTabSize = tabSizeRef.current;
      const extensions = wantLargeMode
        ? [
            gitGutterExtension,
            workspaceSearchHighlightExtension,
            EditorView.contentAttributes.of({
              autocomplete: "off",
              autocorrect: "off",
              autocapitalize: "off",
              spellcheck: "false",
            }),
            search(),
            lineNumbers(),
            highlightActiveLineGutter(),
            highlightSpecialChars(),
            history(),
            drawSelection(),
            dropCursor(),
            EditorState.allowMultipleSelections.of(true),
            tabSizeCompartment.of([
              EditorState.tabSize.of(initialTabSize),
              indentUnit.of(" ".repeat(initialTabSize)),
            ]),
            wordWrapCompartment.of([]),
            rulerCompartment.of(createRulerExtension(rulerEnabledRef.current, rulerColumnRef.current)),
            rectangularSelection(),
            crosshairCursor(),
            highlightActiveLine(),
            themeCompartment.of(getSublimeThemeExtensions(themeNameRef.current, fontSizeRef.current)),
            languageCompartment.of([]),
            autocompleteCompartment.of([]),
            cmdClickDefHandler,
            customKeymap,
            keymap.of([indentWithTab, ...defaultKeymap, ...searchKeymap, ...historyKeymap]),
            updateListener,
          ]
        : [
            gitGutterExtension,
            workspaceSearchHighlightExtension,
            EditorView.contentAttributes.of({
              autocomplete: "off",
              autocorrect: "off",
              autocapitalize: "off",
              spellcheck: "false",
            }),
            search(),
            lineNumbers({
              domEventHandlers: {
                mousedown(targetView, line, event) {
                  if (event instanceof MouseEvent && event.button !== 0) return false;
                  return toggleGitPeekAtPos(targetView, line.from);
                },
              },
            }),
            highlightActiveLineGutter(),
            codeFoldingExtension,
            mergeConflictsExtension,
            highlightSpecialChars(),
            history(),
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
            languageCompartment.of(detectLanguageExtension(filePath)),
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

      let state: EditorState;
      const unmountSnapKey = makeUnmountSnapshotKey(paneIdRef.current, filePath);
      const unmountSnap = unmountSnapshotCache.get(unmountSnapKey);
      if (sameFileModeToggleDoc) {
        if (sameFileModeToggleDoc.json !== undefined) {
          try {
            state = EditorState.fromJSON(
              sameFileModeToggleDoc.json,
              { extensions },
              { history: historyField }
            );
          } catch {
            state = EditorState.create({
              doc: sameFileModeToggleDoc.doc,
              selection: sameFileModeToggleDoc.selection,
              extensions,
            });
          }
        } else {
          state = EditorState.create({
            doc: sameFileModeToggleDoc.doc,
            selection: sameFileModeToggleDoc.selection,
            extensions,
          });
        }
        restoredScroll = {
          top: sameFileModeToggleDoc.scrollTop,
          left: sameFileModeToggleDoc.scrollLeft,
        };
      } else if (
        unmountSnap &&
        unmountSnap.version === version &&
        unmountSnap.doc.length === content.length &&
        unmountSnap.doc === content
      ) {
        unmountSnapshotCache.delete(unmountSnapKey);
        try {
          state = EditorState.fromJSON(unmountSnap.json, { extensions }, { history: historyField });
          restoredScroll = { top: unmountSnap.scrollTop, left: unmountSnap.scrollLeft };
        } catch {
          state = EditorState.create({ doc: content, extensions });
        }
      } else {
        if (unmountSnap) unmountSnapshotCache.delete(unmountSnapKey);
        state = EditorState.create({ doc: content, extensions });
      }
      if (!view) {
        view = new EditorView({ state, parent });
        viewRef.current = view;
      } else {
        view.setState(state);
      }
    }

    activeLoadedRef.current = { filePath, version, langLoaded, largeMode: wantLargeMode };

    // Sync search panel autocorrect attributes whenever a cached state with an open search panel is restored
    const restoredSearchOpen = searchPanelOpen(view.state);
    searchPanelOpenByViewRef.current = restoredSearchOpen;
    if (restoredSearchOpen) {
      const activeView = view;
      disableSearchPanelAutocorrect(activeView);
      requestAnimationFrame(() => {
        if (!cancelled && viewRef.current === activeView) {
          disableSearchPanelAutocorrect(activeView);
        }
      });
    }

    // Lazy-load language grammar chunk on demand if not yet cached
    if (!wantLargeMode && !langLoaded) {
      const activeView = view;
      void loadLanguageExtension(filePath).then((exts) => {
        if (cancelled) return;
        if (viewRef.current !== activeView || latestFilePathRef.current !== filePath) return;
        if (exts.length > 0) {
          activeView.dispatch({ effects: languageCompartment.reconfigure(exts) });
        }
        if (activeLoadedRef.current?.filePath === filePath) {
          activeLoadedRef.current.langLoaded = true;
        }
      });
    }

    // Only restore cached scroll position when there is NO pending jumpTarget for this file
    // (fixes race where restoredScroll overwrote Go-to-Definition scroll on the next rAF!)
    const pendingJump = jumpTargetRef.current;
    const hasPendingJumpForFile = Boolean(
      pendingJump &&
        pendingJump.seq !== lastAppliedJumpSeqRef.current &&
        pendingJump.seq !== lastConsumedJumpSeq &&
        (!pendingJump.path || isSamePath(pendingJump.path, filePath))
    );
    if (restoredScroll && !hasPendingJumpForFile) {
      const { top, left } = restoredScroll;
      const activeView = view;
      const appliedJumpSeqBefore = lastAppliedJumpSeqRef.current;
      requestAnimationFrame(() => {
        if (cancelled || viewRef.current !== activeView || latestFilePathRef.current !== filePath) {
          return;
        }
        if (lastAppliedJumpSeqRef.current !== appliedJumpSeqBefore) {
          return;
        }
        activeView.scrollDOM.scrollTop = top;
        activeView.scrollDOM.scrollLeft = left;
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
      cancelled = true;
    };
  }, [filePath, version, isLargeFileMode]);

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

  // Reconfigure word wrap without recreating EditorView (always disabled in Large File Mode)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const enableWrap = wordWrap && !isLargeFileMode;
    view.dispatch({
      effects: wordWrapCompartment.reconfigure(enableWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap, isLargeFileMode]);

  // Reconfigure editor ruler live without recreating EditorView
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: rulerCompartment.reconfigure(createRulerExtension(rulerEnabled, rulerColumn)),
    });
  }, [rulerEnabled, rulerColumn]);

  // Reconfigure autocompletion live when settings.json / SettingsModal changes (disabled in Large File Mode)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const ext =
      autoComplete && !isLargeFileMode
        ? autocompletion({
            activateOnTyping: autoCompleteOnTyping,
            maxRenderedOptions: autoCompleteMaxRendered,
            override: lspCompletionOverrideRef.current,
          })
        : [];
    view.dispatch({
      effects: autocompleteCompartment.reconfigure(ext),
    });
  }, [autoComplete, autoCompleteOnTyping, autoCompleteMaxRendered, isLargeFileMode]);

  // Sync formatted buffer back into CodeMirror on save (e.g. EOF newline / trim trailing spaces) without resetting cursor.
  // Track content in a ref and guard by lastSyncedSeqRef so normal keystrokes never trigger a redundant full doc.toString() compare.
  const latestContentPropRef = useRef(content);
  latestContentPropRef.current = content;
  const lastSyncedSeqRef = useRef(contentSyncSeq);
  useEffect(() => {
    if (!contentSyncSeq || contentSyncSeq === lastSyncedSeqRef.current) return;
    lastSyncedSeqRef.current = contentSyncSeq;
    const view = viewRef.current;
    if (!view) return;
    const nextContent = latestContentPropRef.current;
    const curDoc = view.state.doc.toString();
    if (curDoc === nextContent) return;
    suppressLspChangesRef.current = true;
    try {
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
    } finally {
      suppressLspChangesRef.current = false;
    }
  }, [contentSyncSeq]);

  // Apply Git gutter hunks
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: setGitHunksEffect.of(gitHunks) });
  }, [gitHunks, filePath, version, isLargeFileMode]);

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
  }, [diagnostics, filePath, version, isLargeFileMode]);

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
  }, [searchHighlight, filePath, version, isLargeFileMode]);

  // Jump to line / line range / column (and select matched search text when coming from Search)
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !jumpTarget) return;
    if (jumpTarget.path && !isSamePath(jumpTarget.path, filePath)) return;
    if (jumpTarget.seq === lastAppliedJumpSeqRef.current || jumpTarget.seq === lastConsumedJumpSeq) {
      return;
    }
    lastAppliedJumpSeqRef.current = jumpTarget.seq;
    lastConsumedJumpSeq = jumpTarget.seq;
    onConsumeJumpTargetRef.current?.(jumpTarget.seq);

    const rawLine = Number.isFinite(jumpTarget.line) ? Math.floor(jumpTarget.line) : 1;
    const clampedStart = Math.max(1, Math.min(rawLine, view.state.doc.lines));
    const lineObj = view.state.doc.line(clampedStart);
    const rawEnd =
      jumpTarget.endLine && Number.isFinite(jumpTarget.endLine)
        ? Math.floor(jumpTarget.endLine)
        : undefined;
    const clampedEnd =
      rawEnd && rawEnd > clampedStart
        ? Math.max(clampedStart, Math.min(rawEnd, view.state.doc.lines))
        : undefined;

    const activeSearch = searchHighlightRef.current;
    let selection: { anchor: number; head?: number };
    let scrollPos = lineObj.from;

    if (clampedEnd) {
      const endLineObj = view.state.doc.line(clampedEnd);
      selection = { anchor: lineObj.from, head: endLineObj.to };
      scrollPos = lineObj.from;
    } else if (jumpTarget.col && Number.isFinite(jumpTarget.col) && jumpTarget.col > 1) {
      const colOffset = Math.min(Math.floor(jumpTarget.col) - 1, lineObj.length);
      scrollPos = lineObj.from + colOffset;
      selection = { anchor: scrollPos };
    } else if (activeSearch && activeSearch.query.trim()) {
      const hits = findMatchesInLineText(lineObj.text, activeSearch);
      if (hits.length > 0) {
        const [start, end] = hits[0];
        selection = { anchor: lineObj.from + start, head: lineObj.from + end };
        scrollPos = lineObj.from + start;
      } else {
        selection = { anchor: lineObj.from };
      }
    } else {
      selection = { anchor: lineObj.from };
    }

    view.dispatch({
      selection,
      effects: EditorView.scrollIntoView(scrollPos, { y: "center" }),
    });
    view.focus();

    // Re-center once after CodeMirror finishes measuring newly mounted / wrapped lines
    const targetSeq = jumpTarget.seq;
    const rafId = requestAnimationFrame(() => {
      if (
        viewRef.current !== view ||
        latestFilePathRef.current !== filePath ||
        lastAppliedJumpSeqRef.current !== targetSeq
      ) {
        return;
      }
      const safePos = Math.max(0, Math.min(scrollPos, view.state.doc.length));
      view.dispatch({
        effects: EditorView.scrollIntoView(safePos, { y: "center" }),
      });
    });
    return () => cancelAnimationFrame(rafId);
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
    const menu = ctxMenu;
    const view = viewRef.current;
    setCtxMenu(null);
    if (!view) return;
    if (menu && !menu.insideSelection) {
      const pos = Math.min(menu.pos, view.state.doc.length);
      const text = view.state.doc.lineAt(pos).text + "\n";
      await copyTextWithToast(text, "line");
      view.focus();
      return;
    }
    const sel = view.state.selection.main;
    const text = sel.empty
      ? view.state.doc.lineAt(sel.head).text + "\n"
      : view.state.sliceDoc(sel.from, sel.to);
    await copyTextWithToast(text, sel.empty ? "line" : "selection");
    view.focus();
  };

  const handleCtxCut = async () => {
    const menu = ctxMenu;
    const view = viewRef.current;
    setCtxMenu(null);
    if (!view) return;
    rightClickGuardSeqRef.current += 1;
    if (menu && !menu.insideSelection) {
      const pos = Math.min(menu.pos, view.state.doc.length);
      const line = view.state.doc.lineAt(pos);
      const from = line.from;
      const to = line.to < view.state.doc.length ? line.to + 1 : line.to;
      await copyTextWithToast(view.state.sliceDoc(from, to), "line");
      view.dispatch({ changes: { from, to, insert: "" }, userEvent: "delete.cut" });
      view.focus();
      return;
    }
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
    const menu = ctxMenu;
    const view = viewRef.current;
    setCtxMenu(null);
    if (!view) return;
    rightClickGuardSeqRef.current += 1;
    try {
      const text = await readClipboardText();
      if (text) {
        if (menu && !menu.insideSelection) {
          const pos = Math.min(menu.pos, view.state.doc.length);
          view.dispatch({
            changes: { from: pos, to: pos, insert: text },
            selection: { anchor: pos + text.length },
            scrollIntoView: true,
            userEvent: "input.paste",
          });
        } else {
          const sel = view.state.selection.main;
          view.dispatch({
            changes: { from: sel.from, to: sel.to, insert: text },
            selection: { anchor: sel.from + text.length },
            scrollIntoView: true,
            userEvent: "input.paste",
          });
        }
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
      {isLargeFileMode && !largeBannerDismissedByPath[filePath] && (
        <div className="large-file-banner">
          <span>
            Large File Mode ({Math.round(largeFileInfo.bytes / 1024).toLocaleString()} KB ·{" "}
            {largeFileInfo.lines.toLocaleString()} dòng) — Tạm tắt syntax highlight, folding &amp; LSP
            để giữ 60fps
          </span>
          <div className="large-file-banner-actions">
            <button
              type="button"
              className="large-file-enable-btn"
              onClick={() => {
                stateCacheRef.current.delete(filePath);
                setLargeFileOverrideByPath((prev) => ({ ...prev, [filePath]: true }));
                onEnableFullLargeFile?.(filePath);
              }}
            >
              Bật đầy đủ
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() =>
                setLargeBannerDismissedByPath((prev) => ({ ...prev, [filePath]: true }))
              }
              title="Ẩn thông báo"
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}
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
                const menu = ctxMenu;
                setCtxMenu(null);
                if (menu && !menu.insideSelection && view) {
                  rightClickGuardSeqRef.current += 1;
                  const pos = Math.min(menu.pos, view.state.doc.length);
                  const line = view.state.doc.lineAt(pos);
                  view.dispatch({ selection: { anchor: pos } });
                  latestSelectionRef.current = {
                    line: menu.lineNo,
                    col: pos - line.from + 1,
                    startLine: menu.lineNo,
                    endLine: menu.lineNo,
                    selectedText: "",
                  };
                }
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
                const menu = ctxMenu;
                setCtxMenu(null);
                if (view) {
                  if (menu && !menu.insideSelection) {
                    rightClickGuardSeqRef.current += 1;
                    const pos = Math.min(menu.pos, view.state.doc.length);
                    view.dispatch({ selection: { anchor: pos } });
                  }
                  toggleComment(view);
                  view.focus();
                }
              }}
            >
              <Code2 size={13} />
              <span>Toggle Comment</span>
              <span className="context-menu-shortcut">{MOD_SYMBOL}/</span>
            </button>

            {(ctxMenu.isFolded || ctxMenu.canFold || ctxMenu.hasAnyFold) && (
              <>
                <div className="context-menu-sep" />
                {ctxMenu.isFolded ? (
                  <button
                    type="button"
                    className="context-menu-item"
                    onClick={() => {
                      const targetLine = ctxMenu.lineNo;
                      setCtxMenu(null);
                      if (view) {
                        unfoldAtLineOrCursor(view, targetLine);
                        view.focus();
                      }
                    }}
                  >
                    <ChevronsUpDown size={13} />
                    <span>Unfold Block</span>
                    <span className="context-menu-shortcut">{isMac ? "⌘⌥]" : "Ctrl+Shift+]"}</span>
                  </button>
                ) : ctxMenu.canFold ? (
                  <button
                    type="button"
                    className="context-menu-item"
                    onClick={() => {
                      const targetLine = ctxMenu.lineNo;
                      setCtxMenu(null);
                      if (view) {
                        foldAtOrEnclosing(view, targetLine);
                        view.focus();
                      }
                    }}
                  >
                    <ChevronsDownUp size={13} />
                    <span>Fold Block</span>
                    <span className="context-menu-shortcut">{isMac ? "⌘⌥[" : "Ctrl+Shift+["}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="context-menu-item"
                  onClick={() => {
                    setCtxMenu(null);
                    if (view) {
                      foldAll(view);
                      view.focus();
                    }
                  }}
                >
                  <ChevronsDownUp size={13} />
                  <span>Fold All</span>
                  <span className="context-menu-shortcut">{isMac ? "⌘⌥⇧[" : "Ctrl+Alt+["}</span>
                </button>
                {ctxMenu.hasAnyFold && (
                  <button
                    type="button"
                    className="context-menu-item"
                    onClick={() => {
                      setCtxMenu(null);
                      if (view) {
                        unfoldAll(view);
                        view.focus();
                      }
                    }}
                  >
                    <ChevronsUpDown size={13} />
                    <span>Unfold All</span>
                    <span className="context-menu-shortcut">{isMac ? "⌘⌥⇧]" : "Ctrl+Alt+]"}</span>
                  </button>
                )}
              </>
            )}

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
