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

function findMergeConflicts(doc: Text): ConflictBlock[] {
  const blocks: ConflictBlock[] = [];
  let lineNo = 1;
  const total = doc.lines;

  while (lineNo <= total && blocks.length < MAX_CONFLICT_BLOCKS) {
    const startText = doc.line(lineNo).text;
    if (!startText.startsWith("<<<<<<<")) {
      lineNo++;
      continue;
    }

    const currentLabel = startText.slice(7).trim() || "Current";
    let baseLine: number | null = null;
    let sepLine: number | null = null;
    let endLine: number | null = null;

    for (let j = lineNo + 1; j <= total; j++) {
      const t = doc.line(j).text;
      if (t.startsWith("<<<<<<<")) {
        // Nested/broken start marker; restart scanning from j
        break;
      }
      if (sepLine === null && baseLine === null && t.startsWith("|||||||")) {
        baseLine = j;
      } else if (sepLine === null && t.startsWith("=======")) {
        sepLine = j;
      } else if (sepLine !== null && t.startsWith(">>>>>>>")) {
        endLine = j;
        break;
      }
    }

    if (sepLine !== null && endLine !== null) {
      const incomingLabel = doc.line(endLine).text.slice(7).trim() || "Incoming";
      blocks.push({
        startLine: lineNo,
        baseLine,
        sepLine,
        endLine,
        currentLabel,
        incomingLabel,
      });
      lineNo = endLine + 1;
    } else {
      lineNo++;
    }
  }

  return blocks;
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

function buildConflictDecorations(doc: Text): DecorationSet {
  const blocks = findMergeConflicts(doc);
  if (blocks.length === 0) return Decoration.none;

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

  return builder.finish();
}

const mergeConflictsField = StateField.define<DecorationSet>({
  create(state) {
    return buildConflictDecorations(state.doc);
  },
  update(value, tr) {
    if (!tr.docChanged) return value;
    return buildConflictDecorations(tr.state.doc);
  },
  provide: (f) => EditorView.decorations.from(f),
});

export const mergeConflictsExtension: Extension = mergeConflictsField;
