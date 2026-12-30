import type { AgentSkillInfo } from "./tauri";

export interface SlashMenuItem {
  kind: "builtin" | "skill";
  id: string;
  label: string;
  description: string;
  badge: string;
  skill?: AgentSkillInfo;
}

export interface SlashTriggerMatch {
  query: string;
  tokenStart: number;
  tokenEnd: number;
  tokenKey: string;
}

export const BUILTIN_SLASH_COMMANDS: SlashMenuItem[] = [
  {
    kind: "builtin",
    id: "clear",
    label: "/clear",
    description: "Xóa lịch sử tab hiện tại & tạo session mới",
    badge: "CMD",
  },
  {
    kind: "builtin",
    id: "new",
    label: "/new",
    description: "Mở thread song song mới",
    badge: "CMD",
  },
];

export function matchSlashTrigger(
  input: string,
  caretPos: number
): SlashTriggerMatch | null {
  if (!input) return null;
  const safeCaret = Math.max(0, Math.min(caretPos, input.length));
  const before = input.slice(0, safeCaret);
  const m = before.match(/(?:^|\s)\/([^\s/]*)$/);
  if (!m) return null;
  const query = m[1];
  const tokenStart = safeCaret - query.length - 1;
  return {
    query,
    tokenStart,
    tokenEnd: safeCaret,
    tokenKey: `${tokenStart}:${query}`,
  };
}

export function applySlashReplacement(
  input: string,
  tokenStart: number,
  tokenEnd: number
): { nextInput: string; nextCaret: number } {
  const before = input.slice(0, tokenStart);
  let after = input.slice(tokenEnd);
  if (before.length === 0) {
    after = after.replace(/^\s+/, "");
  } else if (before.endsWith(" ") && after.startsWith(" ")) {
    after = after.slice(1);
  }
  const nextInput = before + after;
  const nextCaret = Math.min(before.length, nextInput.length);
  return { nextInput, nextCaret };
}

export function filterSlashMenuItems(
  query: string,
  skills: AgentSkillInfo[],
  builtins: SlashMenuItem[] = BUILTIN_SLASH_COMMANDS,
  limit = 30
): SlashMenuItem[] {
  const q = query.trim().toLowerCase();
  const skillItems: SlashMenuItem[] = skills.map((sk) => ({
    kind: "skill",
    id: sk.id,
    label: `/${sk.id}`,
    description: sk.description || sk.name,
    badge:
      sk.scope === "workspace"
        ? "Workspace"
        : sk.scope === "packages"
          ? "Packages"
          : sk.scope === "plugin"
            ? sk.sourceLabel || "Plugin"
            : sk.sourceLabel || "Global",
    skill: sk,
  }));
  const all = [...skillItems, ...builtins];
  if (!q) return all.slice(0, limit);
  return all
    .filter(
      (item) =>
        item.id.toLowerCase().includes(q) ||
        item.label.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.badge.toLowerCase().includes(q) ||
        (item.skill?.name.toLowerCase().includes(q) ?? false)
    )
    .slice(0, limit);
}
