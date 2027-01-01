export interface LspRangePos {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspRangePos;
  end: LspRangePos;
}

export interface LspContentChange {
  range?: LspRange;
  text: string;
}

export interface LargeFileCheckResult {
  isLarge: boolean;
  bytes: number;
  lines: number;
}

export const LARGE_FILE_MODE_BYTES = 500_000;
export const LARGE_FILE_MODE_LINES = 10_000;

export function shouldEnableLargeFileMode(content: string): LargeFileCheckResult {
  const bytes = content.length;
  let lines = 1;
  if (bytes > LARGE_FILE_MODE_BYTES) {
    // Still count lines quickly only up to a sensible display estimate if needed
    for (let i = 0; i < bytes; i++) {
      if (content.charCodeAt(i) === 10) lines++;
    }
    return { isLarge: true, bytes, lines };
  }
  for (let i = 0; i < bytes; i++) {
    if (content.charCodeAt(i) === 10) {
      lines++;
      if (lines > LARGE_FILE_MODE_LINES) {
        for (let j = i + 1; j < bytes; j++) {
          if (content.charCodeAt(j) === 10) lines++;
        }
        return { isLarge: true, bytes, lines };
      }
    }
  }
  return { isLarge: false, bytes, lines };
}

export interface MinimalTextDoc {
  lineAt: (pos: number) => { number: number; from: number };
}

export interface MinimalChangeSet {
  iterChanges: (
    f: (
      fromA: number,
      toA: number,
      fromB: number,
      toB: number,
      inserted: { toString: () => string }
    ) => void
  ) => void;
}

/**
 * Converts a CodeMirror ChangeSet against `startDoc` into LSP `contentChanges`
 * ordered end-to-start so multi-cursor/multi-range edits apply accurately.
 * Both CodeMirror offsets and LSP characters are UTF-16 code units.
 */
export function changeSetToLspChanges(
  startDoc: MinimalTextDoc,
  changes: MinimalChangeSet
): LspContentChange[] {
  const out: LspContentChange[] = [];
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const startLine = startDoc.lineAt(fromA);
    const endLine = startDoc.lineAt(toA);
    out.push({
      range: {
        start: { line: startLine.number - 1, character: fromA - startLine.from },
        end: { line: endLine.number - 1, character: toA - endLine.from },
      },
      text: inserted.toString(),
    });
  });
  out.reverse();
  return out;
}
