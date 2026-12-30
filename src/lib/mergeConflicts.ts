import {
  type Extension,
  RangeSetBuilder,
  StateField,
  type Text,
} from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";

interface ConflictBlock {
  startLine: number;
  baseLine: number | null;
  sepLine: number;
  endLine: number;
  currentLabel: string;
  incomingLabel: string;
}

type ConflictChoice = "current" | "incoming" | "both" | "base";

const MAX_CONFLICT_BLOCKS = 100;

function isConflictMarkerLine(text: string): boolean {
  if (text.length < 7) return false;
  const c = text.charCodeAt(0);
  // '<' (60), '|' (124), '=' (61), '>' (62)
  if (c === 60) return text.startsWith("<<<<<<<");
  if (c === 61) return text.startsWith("=======");
  if (c === 62) return text.startsWith(">>>>>>>");
  if (c === 124) return text.startsWith("|||||||");
  return false;
}

interface ConflictScanResult {
  blocks: ConflictBlock[];
  hasAnyMarker: boolean;
}

function findMergeConflicts(doc: Text): ConflictScanResult {
  const blocks: ConflictBlock[] = [];
  let hasAnyMarker = false;
  let pendingStart: {
    lineNo: number;
    currentLabel: string;
    baseLine: number | null;
    sepLine: number | null;
  } | null = null;

  let lineNo = 0;
  const iter = doc.iterLines();
  while (!iter.next().done) {
    lineNo++;
    const text = iter.value;
    if (text.length < 7) continue;
    const c = text.charCodeAt(0);
    if (c === 60 && text.startsWith("<<<<<<<")) {
      hasAnyMarker = true;
      // Start (or restart after nested/broken) conflict block
      pendingStart = {
        lineNo,
        currentLabel: text.slice(7).trim() || "Current",
        baseLine: null,
        sepLine: null,
      };
      continue;
    }
    if (c === 124 && text.startsWith("|||||||")) {
      hasAnyMarker = true;
      if (pendingStart !== null && pendingStart.sepLine === null && pendingStart.baseLine === null) {
        pendingStart.baseLine = lineNo;
      }
      continue;
    }
    if (c === 61 && text.startsWith("=======")) {
      hasAnyMarker = true;
      if (pendingStart !== null && pendingStart.sepLine === null) {
        pendingStart.sepLine = lineNo;
      }
      continue;
    }
    if (c === 62 && text.startsWith(">>>>>>>")) {
      hasAnyMarker = true;
      if (pendingStart !== null && pendingStart.sepLine !== null) {
        const incomingLabel = text.slice(7).trim() || "Incoming";
        blocks.push({
          startLine: pendingStart.lineNo,
          baseLine: pendingStart.baseLine,
          sepLine: pendingStart.sepLine,
          endLine: lineNo,
          currentLabel: pendingStart.currentLabel,
          incomingLabel,
        });
        pendingStart = null;
        if (blocks.length >= MAX_CONFLICT_BLOCKS) {
          break;
        }
      }
    }
  }

  return { blocks, hasAnyMarker };
}

function sliceLineRange(doc: Text, fromLine: number, toLine: number): string[] {
  if (fromLine > toLine) return [];
  const out: string[] = [];
  for (let n = fromLine; n <= toLine; n++) {
    out.push(doc.line(n).text);
  }
  return out;
}

function resolveConflict(view: EditorView, block: ConflictBlock, choice: ConflictChoice) {
  const doc = view.state.doc;
  if (block.endLine > doc.lines || block.startLine < 1) return;

  const currentEnd = (block.baseLine ?? block.sepLine) - 1;
  const currentLines = sliceLineRange(doc, block.startLine + 1, currentEnd);
  const incomingLines = sliceLineRange(doc, block.sepLine + 1, block.endLine - 1);
  const baseLines =
    block.baseLine !== null ? sliceLineRange(doc, block.baseLine + 1, block.sepLine - 1) : [];

  let chosen: string[];
  switch (choice) {
    case "current":
      chosen = currentLines;
      break;
    case "incoming":
      chosen = incomingLines;
      break;
    case "base":
      chosen = baseLines;
      break;
    case "both":
      chosen = [...currentLines, ...incomingLines];
      break;
  }

  const startObj = doc.line(block.startLine);
  const endObj = doc.line(block.endLine);

  if (chosen.length === 0) {
    // Delete the entire conflict block cleanly without leaving an extra blank line
    if (endObj.number < doc.lines) {
      view.dispatch({ changes: { from: startObj.from, to: endObj.to + 1, insert: "" } });
    } else if (startObj.number > 1) {
      view.dispatch({ changes: { from: startObj.from - 1, to: endObj.to, insert: "" } });
    } else {
      view.dispatch({ changes: { from: 0, to: doc.length, insert: "" } });
    }
  } else {
    view.dispatch({
      changes: {
        from: startObj.from,
        to: endObj.to,
        insert: chosen.join("\n"),
      },
    });
  }
  view.focus();
}

class ConflictActionWidget extends WidgetType {
  constructor(private readonly block: ConflictBlock) {
    super();
  }

  eq(other: ConflictActionWidget): boolean {
    return (
      this.block.startLine === other.block.startLine &&
      this.block.baseLine === other.block.baseLine &&
      this.block.sepLine === other.block.sepLine &&
      this.block.endLine === other.block.endLine &&
      this.block.currentLabel === other.block.currentLabel &&
      this.block.incomingLabel === other.block.incomingLabel
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const bar = document.createElement("div");
    bar.className = "cm-conflict-actions";

    const addBtn = (label: string, choice: ConflictChoice, cls: string) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.tabIndex = -1;
      btn.className = `cm-conflict-btn ${cls}`;
      btn.textContent = label;
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        resolveConflict(view, this.block, choice);
      });
      bar.appendChild(btn);
    };

    const addSep = () => {
      const sep = document.createElement("span");
      sep.className = "cm-conflict-sep";
      sep.textContent = "|";
      bar.appendChild(sep);
    };

    addBtn(`Accept Current (${this.block.currentLabel})`, "current", "current");
    addSep();
    addBtn(`Accept Incoming (${this.block.incomingLabel})`, "incoming", "incoming");
    addSep();
    addBtn("Accept Both", "both", "both");
    if (this.block.baseLine !== null) {
      addSep();
      addBtn("Accept Base", "base", "base");
    }

    return bar;
  }

  get estimatedHeight(): number {
    return 26;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

const decoMarkerCurrent = Decoration.line({ class: "cm-conflict-marker-current" });
const decoCurrent = Decoration.line({ class: "cm-conflict-current" });
const decoMarkerBase = Decoration.line({ class: "cm-conflict-marker-base" });
const decoBase = Decoration.line({ class: "cm-conflict-base" });
const decoMarkerSep = Decoration.line({ class: "cm-conflict-marker-sep" });
const decoIncoming = Decoration.line({ class: "cm-conflict-incoming" });
const decoMarkerIncoming = Decoration.line({ class: "cm-conflict-marker-incoming" });

interface MergeConflictsState {
  decorations: DecorationSet;
  hasAnyMarker: boolean;
}

function buildConflictState(doc: Text): MergeConflictsState {
  const { blocks, hasAnyMarker } = findMergeConflicts(doc);
  if (blocks.length === 0) return { decorations: Decoration.none, hasAnyMarker };

  const builder = new RangeSetBuilder<Decoration>();
  for (const block of blocks) {
    const startObj = doc.line(block.startLine);
    builder.add(
      startObj.from,
      startObj.from,
      Decoration.widget({
        widget: new ConflictActionWidget(block),
        block: true,
        side: -1,
      })
    );
    builder.add(startObj.from, startObj.from, decoMarkerCurrent);

    const currentEnd = (block.baseLine ?? block.sepLine) - 1;
    for (let n = block.startLine + 1; n <= currentEnd; n++) {
      const pos = doc.line(n).from;
      builder.add(pos, pos, decoCurrent);
    }

    if (block.baseLine !== null) {
      const basePos = doc.line(block.baseLine).from;
      builder.add(basePos, basePos, decoMarkerBase);
      for (let n = block.baseLine + 1; n < block.sepLine; n++) {
        const pos = doc.line(n).from;
        builder.add(pos, pos, decoBase);
      }
    }

    const sepPos = doc.line(block.sepLine).from;
    builder.add(sepPos, sepPos, decoMarkerSep);

    for (let n = block.sepLine + 1; n < block.endLine; n++) {
      const pos = doc.line(n).from;
      builder.add(pos, pos, decoIncoming);
    }

    const endPos = doc.line(block.endLine).from;
    builder.add(endPos, endPos, decoMarkerIncoming);
  }

  return { decorations: builder.finish(), hasAnyMarker: true };
}

const mergeConflictsField = StateField.define<MergeConflictsState>({
  create(state) {
    return buildConflictState(state.doc);
  },
  update(value, tr) {
    if (!tr.docChanged) return value;
    // Fast path: if the document had zero conflict markers before this edit,
    // only inspect lines touched by the transaction.
    if (!value.hasAnyMarker) {
      let touchedMarker = false;
      const doc = tr.state.doc;
      tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
        if (touchedMarker) return;
        const startLine = doc.lineAt(fromB).number;
        const endLine = doc.lineAt(toB).number;
        const iter = doc.iterLines(startLine, endLine + 1);
        while (!iter.next().done) {
          if (isConflictMarkerLine(iter.value)) {
            touchedMarker = true;
            break;
          }
        }
      });
      if (!touchedMarker) return value;
    }
    return buildConflictState(tr.state.doc);
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.decorations),
});

export const mergeConflictsExtension: Extension = mergeConflictsField;
