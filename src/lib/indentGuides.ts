import { type Extension, RangeSetBuilder } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";

const FOUR_SPACE_EXTS = [
  ".py",
  ".rs",
  ".go",
  ".java",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".cs",
  ".php",
  ".sql",
];

function defaultIndentWidthForFile(filePath: string): number {
  const lower = filePath.toLowerCase();
  if (FOUR_SPACE_EXTS.some((ext) => lower.endsWith(ext))) {
    return 4;
  }
  return 2;
}

function measureLeadingSpaces(text: string, tabSize: number): { cols: number; isBlank: boolean } {
  let cols = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 32) {
      cols += 1;
    } else if (ch === 9) {
      cols += tabSize - (cols % tabSize);
    } else {
      return { cols, isBlank: false };
    }
  }
  return { cols, isBlank: true };
}

function detectIndentWidth(view: EditorView, filePath: string): number {
  const fallback = defaultIndentWidthForFile(filePath);
  const doc = view.state.doc;
  const maxLines = Math.min(doc.lines, 160);
  let twoSpaceHits = 0;
  let fourSpaceHits = 0;
  let prevIndent = 0;

  for (let n = 1; n <= maxLines; n++) {
    const text = doc.line(n).text;
    const { cols, isBlank } = measureLeadingSpaces(text, fallback);
    if (isBlank) continue;

    if (cols > 0) {
      const diff = Math.abs(cols - prevIndent);
      if (diff === 2 || cols % 4 === 2) {
        twoSpaceHits += 1;
      } else if (diff === 4 && cols % 4 === 0) {
        fourSpaceHits += 1;
      }
    }
    prevIndent = cols;
  }

  if (twoSpaceHits > 0 && twoSpaceHits >= fourSpaceHits / 2) return 2;
  if (fourSpaceHits > 0 && twoSpaceHits === 0) return 4;
  return fallback;
}

interface LineIndentInfo {
  cols: number;
  isBlank: boolean;
}

function getEffectiveIndent(
  doc: EditorView["state"]["doc"],
  lineNumber: number,
  indentWidth: number,
  cache: Map<number, LineIndentInfo>
): number {
  const info = getRawIndent(doc, lineNumber, indentWidth, cache);
  if (!info.isBlank) return info.cols;

  // For blank lines, bridge indentation between surrounding non-blank lines
  let prevCols = 0;
  for (let n = lineNumber - 1; n >= Math.max(1, lineNumber - 40); n--) {
    const cur = getRawIndent(doc, n, indentWidth, cache);
    if (!cur.isBlank) {
      prevCols = cur.cols;
      break;
    }
  }

  let nextCols = 0;
  for (let n = lineNumber + 1; n <= Math.min(doc.lines, lineNumber + 40); n++) {
    const cur = getRawIndent(doc, n, indentWidth, cache);
    if (!cur.isBlank) {
      nextCols = cur.cols;
      break;
    }
  }

  if (prevCols === 0 || nextCols === 0) return 0;
  return Math.max(prevCols, nextCols);
}

function getRawIndent(
  doc: EditorView["state"]["doc"],
  lineNumber: number,
  indentWidth: number,
  cache: Map<number, LineIndentInfo>
): LineIndentInfo {
  let cached = cache.get(lineNumber);
  if (!cached) {
    cached = measureLeadingSpaces(doc.line(lineNumber).text, indentWidth);
    cache.set(lineNumber, cached);
  }
  return cached;
}

interface ActiveBlockRange {
  col: number;
  startLine: number;
  endLine: number;
}

const ACTIVE_BLOCK_SCAN_MARGIN = 400;

function findActiveBlock(
  view: EditorView,
  indentWidth: number,
  cache: Map<number, LineIndentInfo>
): ActiveBlockRange | null {
  const doc = view.state.doc;
  const cursorLineNo = doc.lineAt(view.state.selection.main.head).number;

  let visibleFromLine = cursorLineNo;
  let visibleToLine = cursorLineNo;
  if (view.visibleRanges.length > 0) {
    visibleFromLine = doc.lineAt(view.visibleRanges[0].from).number;
    visibleToLine = doc.lineAt(view.visibleRanges[view.visibleRanges.length - 1].to).number;
  }

  const minLine = Math.max(1, visibleFromLine - ACTIVE_BLOCK_SCAN_MARGIN);
  const maxLine = Math.min(doc.lines, visibleToLine + ACTIVE_BLOCK_SCAN_MARGIN);

  if (cursorLineNo < minLine || cursorLineNo > maxLine) {
    return null;
  }

  const cursorCols = getEffectiveIndent(doc, cursorLineNo, indentWidth, cache);

  let targetCol = -1;

  // If cursor is on a block header line (next non-blank line is indented deeper), highlight its block
  for (let n = cursorLineNo + 1; n <= Math.min(maxLine, cursorLineNo + 10); n++) {
    const nextInfo = getRawIndent(doc, n, indentWidth, cache);
    if (!nextInfo.isBlank) {
      if (nextInfo.cols >= cursorCols + indentWidth) {
        targetCol = Math.floor(cursorCols / indentWidth) * indentWidth;
      }
      break;
    }
  }

  // Otherwise highlight the innermost enclosing indent guide of the cursor line
  if (targetCol < 0) {
    if (cursorCols < indentWidth) return null;
    targetCol = Math.floor((cursorCols - 1) / indentWidth) * indentWidth;
  }

  let startLine = cursorLineNo;
  while (startLine > minLine) {
    const prevCols = getEffectiveIndent(doc, startLine - 1, indentWidth, cache);
    if (prevCols > targetCol) {
      startLine -= 1;
    } else {
      break;
    }
  }

  let endLine = cursorLineNo;
  while (endLine < maxLine) {
    const nextCols = getEffectiveIndent(doc, endLine + 1, indentWidth, cache);
    if (nextCols > targetCol) {
      endLine += 1;
    } else {
      break;
    }
  }

  // If cursor started on the header line itself, shift startLine to the first inner line
  if (getEffectiveIndent(doc, startLine, indentWidth, cache) <= targetCol) {
    startLine += 1;
  }

  if (startLine > endLine) return null;
  return { col: targetCol, startLine, endLine };
}

function buildLineDecoration(guideCount: number, indentWidth: number, activeIndex: number): Decoration {
  const images: string[] = [];
  const positions: string[] = [];

  for (let i = 0; i < guideCount; i++) {
    const color =
      i === activeIndex
        ? "var(--cm-indent-guide-active, rgba(255, 255, 255, 0.28))"
        : "var(--cm-indent-guide, rgba(255, 255, 255, 0.1))";
    images.push(`linear-gradient(to right, ${color} 0, ${color} 1px, transparent 1px)`);
    positions.push(`${i * indentWidth}ch 0`);
  }

  const style = [
    `background-image: ${images.join(", ")}`,
    `background-position: ${positions.join(", ")}`,
    `background-size: 1px 100%`,
    `background-repeat: no-repeat`,
    `background-origin: content-box`,
  ].join("; ");

  return Decoration.line({ attributes: { style } });
}

export function createIndentGuidesExtension(filePath: string): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private indentWidth: number;
      private lastDetectedLines: number;
      private lastDetectedLength: number;

      constructor(view: EditorView) {
        this.indentWidth = detectIndentWidth(view, filePath);
        this.lastDetectedLines = view.state.doc.lines;
        this.lastDetectedLength = view.state.doc.length;
        this.decorations = this.buildDecorations(view);
      }

      update(update: ViewUpdate) {
        if (update.docChanged) {
          const doc = update.state.doc;
          const lineDelta = Math.abs(doc.lines - this.lastDetectedLines);
          const lengthDelta = Math.abs(doc.length - this.lastDetectedLength);
          if (
            (this.lastDetectedLines <= 10 && lineDelta > 0) ||
            lineDelta >= 20 ||
            lengthDelta >= 1000
          ) {
            this.indentWidth = detectIndentWidth(update.view, filePath);
            this.lastDetectedLines = doc.lines;
            this.lastDetectedLength = doc.length;
          }
        }
        if (update.docChanged || update.viewportChanged || update.selectionSet) {
          this.decorations = this.buildDecorations(update.view);
        }
      }

      private buildDecorations(view: EditorView): DecorationSet {
        const builder = new RangeSetBuilder<Decoration>();
        const doc = view.state.doc;
        const indentWidth = this.indentWidth;
        const cache = new Map<number, LineIndentInfo>();
        const activeBlock = findActiveBlock(view, indentWidth, cache);
        const decoCache = new Map<string, Decoration>();
        const seenLines = new Set<number>();

        for (const { from, to } of view.visibleRanges) {
          let pos = from;
          while (pos <= to) {
            const line = doc.lineAt(pos);
            if (!seenLines.has(line.number)) {
              seenLines.add(line.number);
              const raw = getRawIndent(doc, line.number, indentWidth, cache);
              const effectiveCols = raw.isBlank
                ? getEffectiveIndent(doc, line.number, indentWidth, cache)
                : raw.cols;

              const normalizedCount = raw.isBlank
                ? Math.min(Math.floor(effectiveCols / indentWidth), 24)
                : Math.min(Math.ceil(effectiveCols / indentWidth), 24);

              if (normalizedCount > 0) {
                let activeIndex = -1;
                if (
                  activeBlock &&
                  line.number >= activeBlock.startLine &&
                  line.number <= activeBlock.endLine
                ) {
                  const idx = Math.floor(activeBlock.col / indentWidth);
                  if (idx >= 0 && idx < normalizedCount) {
                    activeIndex = idx;
                  }
                }

                const key = `${normalizedCount}:${activeIndex}`;
                let deco = decoCache.get(key);
                if (!deco) {
                  deco = buildLineDecoration(normalizedCount, indentWidth, activeIndex);
                  decoCache.set(key, deco);
                }
                builder.add(line.from, line.from, deco);
              }
            }

            if (line.to >= to) break;
            pos = line.to + 1;
          }
        }

        return builder.finish();
      }
    },
    {
      decorations: (v) => v.decorations,
    }
  );
}
