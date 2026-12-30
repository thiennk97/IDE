import { type EditorState, type Extension, type Text } from "@codemirror/state";
import { type EditorView } from "@codemirror/view";
import {
  codeFolding,
  foldAll,
  foldCode,
  foldEffect,
  foldGutter,
  foldNodeProp,
  foldService,
  foldable,
  foldedRanges,
  syntaxTree,
  toggleFold,
  unfoldAll,
  unfoldCode,
  unfoldEffect,
} from "@codemirror/language";

export type EditorFoldAction =
  | "toggle"
  | "fold"
  | "unfold"
  | "fold-all"
  | "unfold-all"
  | "fold-level-1"
  | "fold-level-2"
  | "fold-level-3";

const PURE_CLOSING_LINE_RE = /^(?:end\b|\}|\)|\]|\},|\],|\),|\};|\);|\];)$/;
const REGION_COMMENT_RE = /^(?:#|\/\/|--)\s*#?region\b/i;

export interface FoldRange {
  from: number;
  to: number;
}

export function measureIndentCols(
  text: string,
  tabSize = 2
): { cols: number; isBlank: boolean; trimmed: string } {
  const safeTab = Math.max(1, tabSize);
  let cols = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 32) {
      cols += 1;
      i += 1;
    } else if (ch === 9) {
      cols += safeTab - (cols % safeTab);
      i += 1;
    } else {
      break;
    }
  }
  const trimmed = text.slice(i).trim();
  return { cols, isBlank: trimmed.length === 0, trimmed };
}

/**
 * Computes an indentation-based fold range starting at the end of `lineStart`'s line
 * and ending at the last non-blank line indented deeper than the opener.
 * Leaves trailing blank lines and closing lines (`end`, `}`, `)`, `]`) visible.
 */
export function computeIndentFoldRange(
  doc: Text,
  lineStart: number,
  _lineEnd: number,
  tabSize = 2
): FoldRange | null {
  const startLine = doc.lineAt(Math.max(0, Math.min(lineStart, doc.length)));
  if (startLine.number >= doc.lines) return null;

  const { cols: baseIndent, isBlank, trimmed } = measureIndentCols(startLine.text, tabSize);
  if (isBlank) return null;
  if (PURE_CLOSING_LINE_RE.test(trimmed)) return null;

  const isSingleLineComment =
    trimmed.startsWith("#") || trimmed.startsWith("//") || trimmed.startsWith("--");
  if (isSingleLineComment && !REGION_COMMENT_RE.test(trimmed)) {
    return null;
  }

  // Peek ahead for the next non-blank line
  const peekLimit = Math.min(doc.lines, startLine.number + 50);
  let firstChildLine = -1;
  for (let n = startLine.number + 1; n <= peekLimit; n++) {
    const info = measureIndentCols(doc.line(n).text, tabSize);
    if (!info.isBlank) {
      if (info.cols > baseIndent) {
        firstChildLine = n;
      }
      break;
    }
  }
  if (firstChildLine === -1) return null;

  const scanLimit = Math.min(doc.lines, startLine.number + 5000);
  let lastNonBlankLine = firstChildLine;
  for (let n = firstChildLine + 1; n <= scanLimit; n++) {
    const info = measureIndentCols(doc.line(n).text, tabSize);
    if (info.isBlank) continue;
    if (info.cols > baseIndent) {
      lastNonBlankLine = n;
    } else {
      break;
    }
  }

  if (lastNonBlankLine <= startLine.number) return null;
  const from = startLine.to;
  const to = doc.line(lastNonBlankLine).to;
  return to > from ? { from, to } : null;
}

/**
 * Mirrors CodeMirror's internal `syntaxFolding` check so AST languages keep exact
 * delimiter folding while StreamLanguage/Ruby/plain text fall back to indentation folding.
 */
function hasSyntaxFold(state: EditorState, start: number, end: number): boolean {
  const tree = syntaxTree(state);
  if (tree.length < end) return false;
  let stack: ReturnType<typeof tree.resolveStack> | null = tree.resolveStack(end, 1);
  let found = false;
  while (stack) {
    const cur = stack.node;
    if (cur.to > end && cur.from <= end) {
      if (found && cur.from < start) break;
      const prop = cur.type.prop(foldNodeProp);
      if (prop) {
        const lastChild = cur.lastChild;
        const unfinished = Boolean(
          lastChild && lastChild.to === cur.to && lastChild.type.isError
        );
        if (cur.to < tree.length - 50 || tree.length === state.doc.length || !unfinished) {
          const val = prop(cur, state);
          if (val && val.from <= end && val.from >= start && val.to > end) {
            found = true;
          }
        }
      }
    }
    stack = stack.next;
  }
  return found;
}

const indentFallbackFoldService = foldService.of((state, lineStart, lineEnd) => {
  if (hasSyntaxFold(state, lineStart, lineEnd)) {
    return null;
  }
  return computeIndentFoldRange(state.doc, lineStart, lineEnd, state.tabSize);
});

/**
 * Computes foldable ranges at the given 1-based nesting depth (`1` = top-level blocks).
 */
export function computeFoldRangesAtLevel(
  doc: Text,
  getFoldable: (lineStart: number, lineEnd: number) => FoldRange | null,
  targetLevel: number
): FoldRange[] {
  if (targetLevel < 1) return [];
  const results: FoldRange[] = [];
  const activeEnds: number[] = [];
  const maxLines = Math.min(doc.lines, 20000);

  for (let n = 1; n <= maxLines; n++) {
    const line = doc.line(n);
    while (activeEnds.length > 0 && line.from > activeEnds[activeEnds.length - 1]) {
      activeEnds.pop();
    }
    const range = getFoldable(line.from, line.to);
    if (range && range.to > line.to) {
      const depth = activeEnds.length + 1;
      if (depth === targetLevel) {
        results.push(range);
      }
      activeEnds.push(range.to);
    }
  }
  return results;
}

function createFoldChevronDOM(open: boolean): HTMLElement {
  const span = document.createElement("span");
  span.className = `cm-fold-chevron ${open ? "open" : "closed"}`;
  span.title = open ? "Fold block" : "Unfold block";
  span.setAttribute("aria-label", open ? "Fold block" : "Unfold block");
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("width", "12");
  svg.setAttribute("height", "12");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svgNS, "path");
  path.setAttribute("d", open ? "M3 4.5L6 7.5L9 4.5" : "M4.5 3L7.5 6L4.5 9");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.6");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);
  span.appendChild(svg);
  return span;
}

export const codeFoldingExtension: Extension = [
  indentFallbackFoldService,
  codeFolding({
    preparePlaceholder(state, range) {
      return Math.max(
        1,
        state.doc.lineAt(range.to).number - state.doc.lineAt(range.from).number
      );
    },
    placeholderDOM(_view, onclick, prepared) {
      const count = typeof prepared === "number" && prepared > 0 ? prepared : 1;
      const el = document.createElement("span");
      el.className = "cm-foldPlaceholder";
      el.setAttribute("role", "button");
      el.setAttribute("aria-label", `Unfold ${count} lines`);
      el.title = `Click to unfold (${count} ${count === 1 ? "line" : "lines"})`;
      el.textContent = `⋯ ${count} ${count === 1 ? "line" : "lines"}`;
      el.onclick = onclick;
      return el;
    },
  }),
  foldGutter({
    markerDOM: createFoldChevronDOM,
  }),
];

export function findFoldOnRange(state: EditorState, from: number, to: number): FoldRange | null {
  let found: FoldRange | null = null;
  foldedRanges(state).between(from, to, (a, b) => {
    if (!found || found.from > a) {
      found = { from: a, to: b };
    }
  });
  return found;
}

export function isLineFolded(state: EditorState, lineNo: number): boolean {
  if (lineNo < 1 || lineNo > state.doc.lines) return false;
  const line = state.doc.line(lineNo);
  return findFoldOnRange(state, line.from, line.to) !== null;
}

export function findFoldableContainerAtLine(
  state: EditorState,
  lineNo: number
): FoldRange | null {
  const doc = state.doc;
  if (lineNo < 1 || lineNo > doc.lines) return null;
  const targetLine = doc.line(lineNo);
  const direct = foldable(state, targetLine.from, targetLine.to);
  if (direct && direct.to > targetLine.to) return direct;

  const minLine = Math.max(1, lineNo - 500);
  for (let n = lineNo - 1; n >= minLine; n--) {
    const line = doc.line(n);
    const range = foldable(state, line.from, line.to);
    if (range && range.to >= targetLine.from) {
      return range;
    }
  }
  return null;
}

export function canFoldAtLine(state: EditorState, lineNo: number): boolean {
  return findFoldableContainerAtLine(state, lineNo) !== null;
}

export function foldAtOrEnclosing(view: EditorView, targetLineNo?: number): boolean {
  if (targetLineNo !== undefined) {
    const range = findFoldableContainerAtLine(view.state, targetLineNo);
    if (!range) return false;
    view.dispatch({ effects: foldEffect.of(range) });
    return true;
  }
  if (foldCode(view)) return true;
  const lineNo = view.state.doc.lineAt(view.state.selection.main.head).number;
  const range = findFoldableContainerAtLine(view.state, lineNo);
  if (!range) return false;
  view.dispatch({ effects: foldEffect.of(range) });
  return true;
}

export function unfoldAtLineOrCursor(view: EditorView, targetLineNo?: number): boolean {
  if (targetLineNo !== undefined) {
    if (targetLineNo < 1 || targetLineNo > view.state.doc.lines) return false;
    const line = view.state.doc.line(targetLineNo);
    const folded = findFoldOnRange(view.state, line.from, line.to);
    if (!folded) return false;
    view.dispatch({ effects: unfoldEffect.of(folded) });
    return true;
  }
  if (unfoldCode(view)) return true;
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const folded = findFoldOnRange(view.state, line.from, line.to);
  if (!folded) return false;
  view.dispatch({ effects: unfoldEffect.of(folded) });
  return true;
}

export function toggleFoldAtLine(view: EditorView, targetLineNo?: number): boolean {
  if (targetLineNo !== undefined) {
    if (isLineFolded(view.state, targetLineNo)) {
      return unfoldAtLineOrCursor(view, targetLineNo);
    }
    return foldAtOrEnclosing(view, targetLineNo);
  }
  if (toggleFold(view)) return true;
  return foldAtOrEnclosing(view);
}

export function foldToLevel(view: EditorView, level: number): boolean {
  const { state } = view;
  const effects: ReturnType<typeof foldEffect.of>[] = [];
  foldedRanges(state).between(0, state.doc.length, (from, to) => {
    effects.push(unfoldEffect.of({ from, to }));
  });
  const targets = computeFoldRangesAtLevel(
    state.doc,
    (from, to) => foldable(state, from, to),
    level
  );
  for (const r of targets) {
    effects.push(foldEffect.of(r));
  }
  if (effects.length === 0) return false;
  view.dispatch({ effects });
  return true;
}

export function runEditorFoldAction(view: EditorView, action: EditorFoldAction): boolean {
  let ok = false;
  switch (action) {
    case "toggle":
      ok = toggleFoldAtLine(view);
      break;
    case "fold":
      ok = foldAtOrEnclosing(view);
      break;
    case "unfold":
      ok = unfoldAtLineOrCursor(view);
      break;
    case "fold-all":
      ok = foldAll(view);
      break;
    case "unfold-all":
      ok = unfoldAll(view);
      break;
    case "fold-level-1":
      ok = foldToLevel(view, 1);
      break;
    case "fold-level-2":
      ok = foldToLevel(view, 2);
      break;
    case "fold-level-3":
      ok = foldToLevel(view, 3);
      break;
  }
  view.focus();
  return ok;
}
