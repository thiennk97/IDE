const DEFAULT_MAX_DISPLAY_CHARS = 24_000;

function finalizeDisplayString(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keep = Math.max(64, maxChars);
  return `${text.slice(0, keep)}\n… [truncated ${text.length - keep} chars]`;
}

export function hasToolDetailContent(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === "string") return val.trim().length > 0;
  if (Array.isArray(val)) {
    if (val.length === 0) return false;
    const hasTextBlock = val.some(
      (b) =>
        typeof b === "object" &&
        b !== null &&
        "text" in b &&
        typeof (b as { text?: unknown }).text === "string"
    );
    if (hasTextBlock) {
      return val.some((b) => {
        if (
          typeof b === "object" &&
          b !== null &&
          "text" in b &&
          typeof (b as { text?: unknown }).text === "string"
        ) {
          return (b as { text: string }).text.trim().length > 0;
        }
        return true;
      });
    }
    return true;
  }
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length === 0) return false;
    const isExecOnly = keys.every(
      (k) =>
        k === "output" ||
        k === "stdout" ||
        k === "aggregatedOutput" ||
        k === "stderr" ||
        k === "exitCode" ||
        k === "exit_code"
    );
    if (!isExecOnly) return true;
    return keys.some((k) => {
      const v = obj[k];
      if (v === undefined || v === null) return false;
      if (typeof v === "string") return v.trim().length > 0;
      return true;
    });
  }
  return true;
}

export function capToolPayload(val: unknown, maxChars = 12_000): unknown {
  if (val === undefined || val === null) return val;
  let remaining = Math.max(64, maxChars);
  const seen = new WeakSet<object>();

  const walk = (node: unknown, depth: number): unknown => {
    if (depth > 6) return "…";
    if (node === null || node === undefined) return node;
    if (typeof node === "string") {
      if (remaining <= 0) return "…";
      if (node.length <= remaining) {
        remaining -= node.length;
        return node;
      }
      const keep = remaining;
      remaining = 0;
      return `${node.slice(0, keep)}… [truncated ${node.length - keep} chars]`;
    }
    if (typeof node === "number" || typeof node === "boolean") {
      if (remaining <= 0) return "…";
      remaining -= String(node).length + 1;
      return node;
    }
    if (Array.isArray(node)) {
      if (seen.has(node)) return "[Circular]";
      seen.add(node);
      const out: unknown[] = [];
      for (let i = 0; i < node.length; i++) {
        if (i >= 64 || remaining <= 0) {
          out.push(`… [${node.length - i} more items]`);
          break;
        }
        remaining -= 2;
        out.push(walk(node[i], depth + 1));
      }
      seen.delete(node);
      return out;
    }
    if (typeof node === "object") {
      const obj = node as object;
      if (seen.has(obj)) return "[Circular]";
      seen.add(obj);
      const entries = Object.entries(node as Record<string, unknown>);
      const out: Record<string, unknown> = {};
      for (let i = 0; i < entries.length; i++) {
        if (i >= 48 || remaining <= 0) {
          out._truncated = `${entries.length - i} more keys`;
          break;
        }
        const [k, v] = entries[i];
        remaining -= k.length + 3;
        out[k] = walk(v, depth + 1);
      }
      seen.delete(obj);
      return out;
    }
    const s = String(node);
    remaining -= s.length;
    return s;
  };

  return walk(val, 0);
}

function safeStringify(val: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(
      val,
      (_k, v) => {
        if (typeof v === "object" && v !== null) {
          if (seen.has(v)) return "[Circular]";
          seen.add(v);
        }
        return v;
      },
      2
    );
  } catch {
    return String(val);
  }
}

function normalizeCommandValue(cmd: unknown): string | null {
  if (typeof cmd === "string" && cmd.trim()) {
    return cmd.trim();
  }
  if (Array.isArray(cmd)) {
    const parts = cmd.filter((p): p is string => typeof p === "string" && p.length > 0);
    if (parts.length > 0) {
      return parts.join(" ");
    }
  }
  return null;
}

export function formatToolPayloadForDisplay(
  val: unknown,
  maxChars = DEFAULT_MAX_DISPLAY_CHARS
): string | null {
  if (val === undefined || val === null) return null;
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed.length > 0 ? finalizeDisplayString(trimmed, maxChars) : null;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return null;
    // Handle Claude tool_result content blocks: [{ type: "text", text: "..." }]
    // including mixed arrays that also contain non-text blocks.
    const hasTextBlock = val.some(
      (b) =>
        typeof b === "object" &&
        b !== null &&
        "text" in b &&
        typeof (b as { text?: unknown }).text === "string"
    );
    if (hasTextBlock) {
      const parts: string[] = [];
      for (const b of val) {
        if (
          typeof b === "object" &&
          b !== null &&
          "text" in b &&
          typeof (b as { text?: unknown }).text === "string"
        ) {
          const t = (b as { text: string }).text;
          if (t.trim()) parts.push(t);
        } else {
          parts.push(safeStringify(b));
        }
      }
      const joined = parts.join("\n").trim();
      return joined.length > 0 ? finalizeDisplayString(joined, maxChars) : null;
    }
    return finalizeDisplayString(safeStringify(val), maxChars);
  }
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length === 0) return null;

    const handledKeys = new Set<string>();
    const lines: string[] = [];
    const rawCmd = obj.command ?? obj.cmd;
    const cmdText = normalizeCommandValue(rawCmd);
    if (cmdText) {
      lines.push(`$ ${cmdText}`);
      if ("command" in obj) handledKeys.add("command");
      if ("cmd" in obj) handledKeys.add("cmd");
    }

    const filePath = obj.path ?? obj.file_path ?? obj.filePath;
    if (typeof filePath === "string" && filePath.trim() && lines.length === 0 && keys.length <= 2) {
      const restKeys = keys.filter((k) => k !== "path" && k !== "file_path" && k !== "filePath");
      if (restKeys.length === 0) {
        return finalizeDisplayString(filePath.trim(), maxChars);
      }
    }

    const exitCode = obj.exitCode ?? obj.exit_code;
    const output = obj.output ?? obj.stdout ?? obj.aggregatedOutput;
    const stderr = obj.stderr;
    const hasExecMeta =
      output !== undefined || stderr !== undefined || exitCode !== undefined;

    if (hasExecMeta) {
      if (exitCode !== undefined && exitCode !== null) {
        lines.push(`Exit code: ${String(exitCode)}`);
        handledKeys.add("exitCode");
        handledKeys.add("exit_code");
      }
      if (output !== undefined && output !== null) {
        if (typeof output === "string") {
          if (output.trim()) lines.push(output.trimEnd());
        } else {
          lines.push(safeStringify(output));
        }
        handledKeys.add("output");
        handledKeys.add("stdout");
        handledKeys.add("aggregatedOutput");
      }
      if (stderr !== undefined && stderr !== null) {
        if (typeof stderr === "string") {
          if (stderr.trim()) lines.push(`stderr:\n${stderr.trimEnd()}`);
        } else {
          lines.push(`stderr:\n${safeStringify(stderr)}`);
        }
        handledKeys.add("stderr");
      }
      // Preserve any extra fields (e.g. error, diff, changes, cwd) rather than dropping them
      const extra: Record<string, unknown> = {};
      for (const k of keys) {
        if (!handledKeys.has(k) && obj[k] !== undefined && obj[k] !== null) {
          extra[k] = obj[k];
        }
      }
      if (Object.keys(extra).length > 0) {
        lines.push(safeStringify(extra));
      }
      if (lines.length > 0) return finalizeDisplayString(lines.join("\n"), maxChars);
    }

    if (cmdText && keys.length === 1) {
      return finalizeDisplayString(lines[0], maxChars);
    }

    // Avoid repeating `$ cmd` directly above JSON containing the same `command` field
    if (cmdText && keys.length > 1) {
      const rest: Record<string, unknown> = {};
      for (const k of keys) {
        if (!handledKeys.has(k)) rest[k] = obj[k];
      }
      if (Object.keys(rest).length > 0) {
        return finalizeDisplayString(`${lines[0]}\n${safeStringify(rest)}`, maxChars);
      }
      return finalizeDisplayString(lines[0], maxChars);
    }

    return finalizeDisplayString(safeStringify(obj), maxChars);
  }
  return finalizeDisplayString(String(val), maxChars);
}
