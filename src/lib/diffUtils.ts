export type DiffRowKind = "add" | "del" | "context" | "hunk" | "meta";

export interface DiffRow {
  kind: DiffRowKind;
  oldLineNo: number | null;
  newLineNo: number | null;
  sign: "+" | "-" | " " | "";
  text: string;
}

export interface ParsedDiff {
  rows: DiffRow[];
  addedCount: number;
  removedCount: number;
  totalLines: number;
  truncated: boolean;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;

function isSkippableGitHeader(line: string): boolean {
  return (
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ")
  );
}

/**
 * Parses unified git diff output into structured rows with real old/new line numbers,
 * separate +/- signs for pixel-aligned indentation, and summary counts.
 */
export function parseUnifiedDiff(
  diffText: string,
  maxRows = 20000
): ParsedDiff {
  if (!diffText) {
    return {
      rows: [],
      addedCount: 0,
      removedCount: 0,
      totalLines: 0,
      truncated: false,
    };
  }

  const rawLines = diffText.replace(/\r\n/g, "\n").split("\n");
  // Git diff normally terminates with a trailing newline; drop the empty phantom line.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const rows: DiffRow[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let inHunk = false;
  let fileBlocks = 0;
  let oldLine = 0;
  let newLine = 0;
  let totalMeaningful = 0;
  let truncated = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];

    if (line.startsWith("diff --git ")) {
      inHunk = false;
      fileBlocks++;
      if (fileBlocks > 1) {
        const parts = line.split(" ");
        const fileLabel = (parts[parts.length - 1] || line).replace(/^b\//, "");
        totalMeaningful++;
        if (rows.length < maxRows) {
          rows.push({
            kind: "meta",
            oldLineNo: null,
            newLineNo: null,
            sign: "",
            text: `File: ${fileLabel}`,
          });
        } else {
          truncated = true;
        }
      }
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      inHunk = true;
      oldLine = Number.parseInt(hunkMatch[1], 10);
      newLine = Number.parseInt(hunkMatch[3], 10);
      totalMeaningful++;
      if (rows.length < maxRows) {
        rows.push({
          kind: "hunk",
          oldLineNo: null,
          newLineNo: null,
          sign: "",
          text: line,
        });
      } else {
        truncated = true;
      }
      continue;
    }

    if (!inHunk) {
      if (isSkippableGitHeader(line)) {
        continue;
      }
      totalMeaningful++;
      if (rows.length < maxRows) {
        rows.push({
          kind: "meta",
          oldLineNo: null,
          newLineNo: null,
          sign: "",
          text: line,
        });
      } else {
        truncated = true;
      }
      continue;
    }

    if (line.startsWith("+")) {
      addedCount++;
      totalMeaningful++;
      if (rows.length < maxRows) {
        rows.push({
          kind: "add",
          oldLineNo: null,
          newLineNo: newLine,
          sign: "+",
          text: line.slice(1),
        });
      } else {
        truncated = true;
      }
      newLine++;
    } else if (line.startsWith("-")) {
      removedCount++;
      totalMeaningful++;
      if (rows.length < maxRows) {
        rows.push({
          kind: "del",
          oldLineNo: oldLine,
          newLineNo: null,
          sign: "-",
          text: line.slice(1),
        });
      } else {
        truncated = true;
      }
      oldLine++;
    } else if (line.startsWith("\\")) {
      totalMeaningful++;
      if (rows.length < maxRows) {
        rows.push({
          kind: "meta",
          oldLineNo: null,
          newLineNo: null,
          sign: "",
          text: line,
        });
      } else {
        truncated = true;
      }
    } else {
      const content = line.startsWith(" ") ? line.slice(1) : line;
      totalMeaningful++;
      if (rows.length < maxRows) {
        rows.push({
          kind: "context",
          oldLineNo: oldLine,
          newLineNo: newLine,
          sign: " ",
          text: content,
        });
      } else {
        truncated = true;
      }
      oldLine++;
      newLine++;
    }
  }

  return {
    rows,
    addedCount,
    removedCount,
    totalLines: totalMeaningful,
    truncated,
  };
}
