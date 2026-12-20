import { useSyncExternalStore } from "react";
import type { CustomPackageFile } from "./tauri";
import aFileIconRaw from "./aFileIconData.json";

export const DEFAULT_ICON_PACK_ID = "a-file-icon";

export interface FolderColorSpec {
  tab: string;
  body: string;
}

export interface BadgeIconSpec {
  label: string;
  bg?: string;
  fg?: string;
  border?: string;
}

export type IconOverrideSpec =
  | { kind: "alias"; key: string }
  | { kind: "badge"; badge: BadgeIconSpec }
  | { kind: "image"; dataUrl: string };

export interface IconPackDefinition {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  monochrome?: boolean;
  fileName?: string;
  path?: string;
  defaultFolder?: FolderColorSpec;
  dirtyFolder?: FolderColorSpec;
  folders: Record<string, FolderColorSpec>;
  files: Record<string, IconOverrideSpec>;
  extensions: Record<string, IconOverrideSpec>;
}

function buildAFileIconPack(): IconPackDefinition {
  const data = aFileIconRaw as {
    svgs: Record<string, string>;
    files: Record<string, string>;
    extensions: Record<string, string>;
  };
  const specByIconId: Record<string, IconOverrideSpec> = Object.create(null);
  for (const [id, svg] of Object.entries(data.svgs)) {
    const dataUrl = sanitizeSvgToDataUrl(svg);
    if (dataUrl) {
      specByIconId[id] = { kind: "image", dataUrl };
    }
  }
  const files: Record<string, IconOverrideSpec> = Object.create(null);
  for (const [fileName, iconId] of Object.entries(data.files)) {
    const spec = specByIconId[iconId];
    if (spec) files[fileName] = spec;
  }
  const extensions: Record<string, IconOverrideSpec> = Object.create(null);
  for (const [ext, iconId] of Object.entries(data.extensions)) {
    const spec = specByIconId[iconId];
    if (spec) extensions[ext] = spec;
  }
  return {
    id: DEFAULT_ICON_PACK_ID,
    name: "A File Icon (Sublime)",
    description: "Bộ icon mặc định từ Sublime Text A File Icon (249 SVG vector, 1.000+ đuôi file)",
    builtin: true,
    defaultFolder: { tab: "#5e6a78", body: "#8593a3" },
    dirtyFolder: { tab: "#b0822d", body: "#e0b050" },
    folders: {},
    files,
    extensions,
  };
}

const BUILTIN_ICON_PACKS: IconPackDefinition[] = [
  buildAFileIconPack(),
  {
    id: "default",
    name: "MatchBox Default",
    description: "Bộ icon màu sắc chuẩn (Ruby, TS, Vue, Docker, Git...)",
    builtin: true,
    folders: {},
    files: {},
    extensions: {},
  },
  {
    id: "minimal",
    name: "Minimal Monochrome",
    description: "Phong cách Sublime tối giản, đơn sắc gọn mắt",
    builtin: true,
    monochrome: true,
    defaultFolder: { tab: "#5c6773", body: "#7d8896" },
    dirtyFolder: { tab: "#a88339", body: "#d9b061" },
    folders: {},
    files: {},
    extensions: {},
  },
];

function sanitizeSvgToDataUrl(rawSvg: string): string | null {
  const trimmed = rawSvg.trim();
  if (!trimmed.toLowerCase().startsWith("<svg") || !trimmed.toLowerCase().includes("</svg>")) {
    return null;
  }
  // Strip any active tags / event handlers before encoding into an <img> data URL
  const cleaned = trimmed
    .replace(/<(script|iframe|object|embed|foreignObject)[\s\S]*?<\/\1>/gi, "")
    .replace(/<(script|iframe|object|embed|foreignObject)[^>]*\/?>/gi, "")
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/javascript:/gi, "");
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(cleaned)}`;
}

function parseIconOverride(raw: unknown): IconOverrideSpec | null {
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) return null;
    if (s.toLowerCase().startsWith("<svg")) {
      const dataUrl = sanitizeSvgToDataUrl(s);
      return dataUrl ? { kind: "image", dataUrl } : null;
    }
    if (/^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml);/i.test(s)) {
      return { kind: "image", dataUrl: s };
    }
    return { kind: "alias", key: s.toLowerCase() };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.svg === "string") {
      const dataUrl = sanitizeSvgToDataUrl(obj.svg);
      if (dataUrl) return { kind: "image", dataUrl };
    }
    if (typeof obj.dataUrl === "string" && /^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml);/i.test(obj.dataUrl.trim())) {
      return { kind: "image", dataUrl: obj.dataUrl.trim() };
    }
    if (typeof obj.label === "string" && obj.label.trim()) {
      return {
        kind: "badge",
        badge: {
          label: obj.label.trim().slice(0, 4),
          bg: typeof obj.bg === "string" ? obj.bg.trim() : undefined,
          fg: typeof obj.fg === "string" ? obj.fg.trim() : undefined,
          border: typeof obj.border === "string" ? obj.border.trim() : undefined,
        },
      };
    }
  }
  return null;
}

function parseFolderColor(raw: unknown): FolderColorSpec | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.tab === "string" && typeof obj.body === "string") {
    return { tab: obj.tab.trim(), body: obj.body.trim() };
  }
  return null;
}

export function parseCustomIconPackPackage(pkg: CustomPackageFile): IconPackDefinition | null {
  try {
    const root = JSON.parse(pkg.rawJson);
    if (!root || typeof root !== "object" || Array.isArray(root)) return null;
    const obj = root as Record<string, unknown>;
    const fallbackName = pkg.fileName.replace(/\.json$/i, "");
    const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : fallbackName;
    const description =
      typeof obj.description === "string" && obj.description.trim()
        ? obj.description.trim()
        : `Custom icon pack (${pkg.fileName})`;

    const folders: Record<string, FolderColorSpec> = Object.create(null);
    if (obj.folders && typeof obj.folders === "object" && !Array.isArray(obj.folders)) {
      for (const [k, v] of Object.entries(obj.folders as Record<string, unknown>)) {
        const fc = parseFolderColor(v);
        if (fc) folders[k.toLowerCase()] = fc;
      }
    }

    const files: Record<string, IconOverrideSpec> = Object.create(null);
    if (obj.files && typeof obj.files === "object" && !Array.isArray(obj.files)) {
      for (const [k, v] of Object.entries(obj.files as Record<string, unknown>)) {
        const spec = parseIconOverride(v);
        if (spec) files[k.toLowerCase()] = spec;
      }
    }

    const extensions: Record<string, IconOverrideSpec> = Object.create(null);
    if (obj.extensions && typeof obj.extensions === "object" && !Array.isArray(obj.extensions)) {
      for (const [k, v] of Object.entries(obj.extensions as Record<string, unknown>)) {
        const cleanExt = k.toLowerCase().replace(/^\./, "");
        const spec = parseIconOverride(v);
        if (cleanExt && spec) extensions[cleanExt] = spec;
      }
    }

    return {
      id: pkg.id,
      name,
      description,
      builtin: false,
      monochrome: obj.monochrome === true,
      fileName: pkg.fileName,
      path: pkg.path,
      defaultFolder: parseFolderColor(obj.defaultFolder) || undefined,
      dirtyFolder: parseFolderColor(obj.dirtyFolder) || undefined,
      folders,
      files,
      extensions,
    };
  } catch {
    return null;
  }
}

// Reactive store so FileIcon & FolderIcon update live across the entire IDE without prop drilling
let customPacks: IconPackDefinition[] = [];
let activePackId = DEFAULT_ICON_PACK_ID;
let cachedActivePack: IconPackDefinition = BUILTIN_ICON_PACKS[0];
const listeners = new Set<() => void>();

function recomputeAndNotify() {
  const all = [...BUILTIN_ICON_PACKS, ...customPacks];
  cachedActivePack = all.find((p) => p.id === activePackId) ?? BUILTIN_ICON_PACKS[0];
  for (const fn of listeners) fn();
}

export function registerCustomIconPacks(packages: CustomPackageFile[]): IconPackDefinition[] {
  const parsed: IconPackDefinition[] = [];
  for (const pkg of packages) {
    const def = parseCustomIconPackPackage(pkg);
    if (def) parsed.push(def);
  }
  customPacks = parsed;
  recomputeAndNotify();
  return parsed;
}

export function setActiveIconPackId(id: string): void {
  const next = id.trim() || DEFAULT_ICON_PACK_ID;
  if (next === activePackId) return;
  activePackId = next;
  recomputeAndNotify();
}

export function getAllIconPacks(): IconPackDefinition[] {
  return [...BUILTIN_ICON_PACKS, ...customPacks];
}

export function getActiveIconPack(): IconPackDefinition {
  return cachedActivePack;
}

function subscribeIconPack(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useActiveIconPack(): IconPackDefinition {
  return useSyncExternalStore(subscribeIconPack, getActiveIconPack, getActiveIconPack);
}
