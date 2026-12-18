import React from "react";
import { useActiveIconPack, type IconOverrideSpec } from "../lib/iconPacks";

interface FileIconProps {
  name: string;
  size?: number;
}

interface FolderIconProps {
  name: string;
  open?: boolean;
  dirty?: boolean;
  size?: number;
}

interface FolderPalette {
  tab: string;
  body: string;
}

const DIRTY_FOLDER_PALETTE: FolderPalette = { tab: "#a87a28", body: "#e0b050" };
const DEFAULT_FOLDER_PALETTE: FolderPalette = { tab: "#556c87", body: "#7f9bb8" };

const FOLDER_PALETTE_MAP: Record<string, FolderPalette> = Object.assign(Object.create(null), {
  src: { tab: "#3868a8", body: "#5c95e6" },
  "src-tauri": { tab: "#3868a8", body: "#5c95e6" },
  lib: { tab: "#3868a8", body: "#5c95e6" },
  app: { tab: "#9c394a", body: "#d95d70" },
  ruby: { tab: "#9c394a", body: "#d95d70" },
  components: { tab: "#2b7e70", body: "#45b39f" },
  views: { tab: "#2b7e70", body: "#45b39f" },
  frontend: { tab: "#2b7e70", body: "#45b39f" },
  ui: { tab: "#2b7e70", body: "#45b39f" },
  models: { tab: "#2a758a", body: "#47a8c2" },
  db: { tab: "#2a758a", body: "#47a8c2" },
  database: { tab: "#2a758a", body: "#47a8c2" },
  migrations: { tab: "#2a758a", body: "#47a8c2" },
  controllers: { tab: "#a1582a", body: "#df864c" },
  services: { tab: "#a1582a", body: "#df864c" },
  jobs: { tab: "#a1582a", body: "#df864c" },
  workers: { tab: "#a1582a", body: "#df864c" },
  spec: { tab: "#337d4a", body: "#52b870" },
  test: { tab: "#337d4a", body: "#52b870" },
  tests: { tab: "#337d4a", body: "#52b870" },
  __tests__: { tab: "#337d4a", body: "#52b870" },
  config: { tab: "#654ea6", body: "#9278db" },
  ".agents": { tab: "#654ea6", body: "#9278db" },
  ".github": { tab: "#654ea6", body: "#9278db" },
  ".vscode": { tab: "#654ea6", body: "#9278db" },
  locales: { tab: "#654ea6", body: "#9278db" },
  public: { tab: "#8f447a", body: "#c970b0" },
  assets: { tab: "#8f447a", body: "#c970b0" },
  images: { tab: "#8f447a", body: "#c970b0" },
  icons: { tab: "#8f447a", body: "#c970b0" },
  media: { tab: "#8f447a", body: "#c970b0" },
  videos: { tab: "#8f447a", body: "#c970b0" },
  docs: { tab: "#2f74a3", body: "#54a8e0" },
  documentation: { tab: "#2f74a3", body: "#54a8e0" },
  docker: { tab: "#1f6ca6", body: "#3d9ee6" },
  ".docker": { tab: "#1f6ca6", body: "#3d9ee6" },
  node_modules: { tab: "#4d5664", body: "#6f7b8c" },
  vendor: { tab: "#4d5664", body: "#6f7b8c" },
  target: { tab: "#4d5664", body: "#6f7b8c" },
  dist: { tab: "#4d5664", body: "#6f7b8c" },
  build: { tab: "#4d5664", body: "#6f7b8c" },
  tmp: { tab: "#4d5664", body: "#6f7b8c" },
  log: { tab: "#4d5664", body: "#6f7b8c" },
});

export const FolderIcon: React.FC<FolderIconProps> = React.memo(
  ({ name, open = false, dirty = false, size = 16 }) => {
    const pack = useActiveIconPack();
    const lower = name.toLowerCase();
    const { tab, body } = dirty
      ? pack.dirtyFolder ?? DIRTY_FOLDER_PALETTE
      : pack.folders[lower] ??
        (pack.monochrome
          ? pack.defaultFolder ?? DEFAULT_FOLDER_PALETTE
          : FOLDER_PALETTE_MAP[lower] ?? pack.defaultFolder ?? DEFAULT_FOLDER_PALETTE);

    if (open) {
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          className="file-type-svg"
          aria-hidden="true"
        >
          <path
            d="M1 3.2C1 2.54 1.54 2 2.2 2H6.1L7.4 3.5H13.5C14.16 3.5 14.7 4.04 14.7 4.7V13.2H1V3.2Z"
            fill={tab}
          />
          <path
            d="M2.15 6.5H14.5C15.08 6.5 15.5 7.03 15.36 7.6L14.08 13.15C13.96 13.65 13.52 14 13 14H1.9C1.34 14 0.93 13.48 1.06 12.93L2.15 6.5Z"
            fill={body}
          />
        </svg>
      );
    }

    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <path
          d="M1 3.2C1 2.54 1.54 2 2.2 2H6.1L7.4 3.5H13.8C14.46 3.5 15 4.04 15 4.7V6H1V3.2Z"
          fill={tab}
        />
        <rect x="1" y="5" width="14" height="9" rx="1.2" fill={body} />
      </svg>
    );
  }
);

function TypeScriptIcon({ size, outline = false }: { size: number; outline?: boolean }) {
  const color = outline ? "#38bdf8" : "#ffffff";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="file-type-svg"
      aria-hidden="true"
    >
      {outline ? (
        <rect
          x="1.5"
          y="1.5"
          width="13"
          height="13"
          rx="1.5"
          fill="none"
          stroke="#38bdf8"
          strokeWidth="1.2"
        />
      ) : (
        <rect x="1" y="1" width="14" height="14" rx="1.6" fill="#3178c6" />
      )}
      <path d="M2.8 5H7.8V6.3H6.05V11.6H4.55V6.3H2.8V5Z" fill={color} />
      <path
        d="M12.55 6.35C12.15 5.95 11.65 5.75 11.05 5.75C10.4 5.75 10 6.05 10 6.5C10 6.95 10.35 7.15 11.2 7.4C12.4 7.75 13.1 8.25 13.1 9.35C13.1 10.65 12.1 11.65 10.7 11.65C9.65 11.65 8.85 11.25 8.35 10.65L9.15 9.65C9.55 10.15 10.15 10.45 10.75 10.45C11.4 10.45 11.8 10.1 11.8 9.55C11.8 9.05 11.5 8.8 10.55 8.55C9.35 8.2 8.65 7.7 8.65 6.6C8.65 5.45 9.65 4.9 11 4.9C11.9 4.9 12.65 5.15 13.15 5.6L12.55 6.35Z"
        fill={color}
      />
    </svg>
  );
}

function JavaScriptIcon({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="file-type-svg"
      aria-hidden="true"
    >
      <rect x="1" y="1" width="14" height="14" rx="1.6" fill="#e8c547" />
      <path
        d="M6.4 5H7.8V9.45C7.8 10.9 6.95 11.65 5.6 11.65C4.55 11.65 3.85 11.2 3.45 10.45L4.55 9.7C4.8 10.15 5.1 10.4 5.55 10.4C6.1 10.4 6.4 10.05 6.4 9.35V5Z"
        fill="#16181d"
      />
      <path
        d="M12.55 6.35C12.15 5.95 11.65 5.75 11.05 5.75C10.4 5.75 10 6.05 10 6.5C10 6.95 10.35 7.15 11.2 7.4C12.4 7.75 13.1 8.25 13.1 9.35C13.1 10.65 12.1 11.65 10.7 11.65C9.65 11.65 8.85 11.25 8.35 10.65L9.15 9.65C9.55 10.15 10.15 10.45 10.75 10.45C11.4 10.45 11.8 10.1 11.8 9.55C11.8 9.05 11.5 8.8 10.55 8.55C9.35 8.2 8.65 7.7 8.65 6.6C8.65 5.45 9.65 4.9 11 4.9C11.9 4.9 12.65 5.15 13.15 5.6L12.55 6.35Z"
        fill="#16181d"
      />
    </svg>
  );
}

function ReactAtomIcon({ size, color }: { size: number; color: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="file-type-svg"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="1.45" fill={color} />
      <g fill="none" stroke={color} strokeWidth="1.15">
        <ellipse cx="8" cy="8" rx="6.4" ry="2.5" />
        <ellipse cx="8" cy="8" rx="6.4" ry="2.5" transform="rotate(60 8 8)" />
        <ellipse cx="8" cy="8" rx="6.4" ry="2.5" transform="rotate(120 8 8)" />
      </g>
    </svg>
  );
}

function RubyGemIcon({ size, isSpec = false }: { size: number; isSpec?: boolean }) {
  const main = isSpec ? "#f43f5e" : "#e0445a";
  const light = isSpec ? "#fda4af" : "#f57587";
  const dark = isSpec ? "#be123c" : "#a8243a";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="file-type-svg"
      aria-hidden="true"
    >
      <polygon points="3.5,2 12.5,2 15,6 8,14 1,6" fill={main} />
      <polygon points="3.5,2 12.5,2 10.5,6 5.5,6" fill={light} />
      <polygon points="5.5,6 10.5,6 8,14" fill={dark} />
      {isSpec && (
        <circle cx="12.5" cy="12.5" r="2.5" fill="#22c55e" stroke="#181c22" strokeWidth="1" />
      )}
    </svg>
  );
}

function RustCogIcon({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="file-type-svg"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="3.8" fill="none" stroke="#e06c43" strokeWidth="2.1" />
      <g stroke="#e06c43" strokeWidth="2" strokeLinecap="square">
        <line x1="8" y1="1.6" x2="8" y2="3.1" />
        <line x1="8" y1="12.9" x2="8" y2="14.4" />
        <line x1="1.6" y1="8" x2="3.1" y2="8" />
        <line x1="12.9" y1="8" x2="14.4" y2="8" />
        <line x1="3.5" y1="3.5" x2="4.6" y2="4.6" />
        <line x1="11.4" y1="11.4" x2="12.5" y2="12.5" />
        <line x1="12.5" y1="3.5" x2="11.4" y2="4.6" />
        <line x1="4.6" y1="11.4" x2="3.5" y2="12.5" />
      </g>
    </svg>
  );
}

function LockFileIcon({ size, color = "#94a3b8" }: { size: number; color?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="file-type-svg"
      aria-hidden="true"
    >
      <path
        d="M5 7V5.2C5 3.45 6.35 2 8 2C9.65 2 11 3.45 11 5.2V7"
        fill="none"
        stroke={color}
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <rect x="3" y="7" width="10" height="7" rx="1.3" fill={color} />
      <circle cx="8" cy="10.5" r="1.15" fill="#181c22" />
    </svg>
  );
}

function DocumentOutlineIcon({
  size,
  stroke,
  lineColor,
  barColor,
}: {
  size: number;
  stroke: string;
  lineColor?: string;
  barColor?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="file-type-svg"
      aria-hidden="true"
    >
      <path
        d="M3.5 1.5H9.5L13 5V14.5H3.5V1.5Z"
        fill="none"
        stroke={stroke}
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
      <path
        d="M9.5 1.5V5H13"
        fill="none"
        stroke={stroke}
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
      {barColor ? (
        <rect x="5" y="8.2" width="6.5" height="3.8" rx="0.8" fill={barColor} />
      ) : (
        <path
          d="M5.5 8.5H10.5M5.5 11H9"
          stroke={lineColor ?? stroke}
          strokeWidth="1.25"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
}

type FileIconKey =
  | "gemfile-lock"
  | "lock"
  | "ruby-spec"
  | "ruby"
  | "erb"
  | "ts-decl"
  | "tsx"
  | "ts"
  | "jsx"
  | "js"
  | "vue"
  | "html"
  | "css"
  | "scss"
  | "package-json"
  | "json"
  | "docker"
  | "yaml"
  | "markdown"
  | "rust"
  | "toml"
  | "python"
  | "go"
  | "java"
  | "kotlin"
  | "swift"
  | "csharp"
  | "cpp"
  | "c"
  | "php"
  | "sql"
  | "shell"
  | "git"
  | "env"
  | "svg"
  | "image"
  | "video"
  | "audio"
  | "font"
  | "pdf"
  | "doc"
  | "sheet"
  | "ppt"
  | "xml"
  | "exec"
  | "archive"
  | "default";

const EXACT_FILENAME_ICONS: Record<string, FileIconKey> = Object.assign(Object.create(null), {
  "gemfile.lock": "gemfile-lock",
  "package-lock.json": "lock",
  "yarn.lock": "lock",
  "pnpm-lock.yaml": "lock",
  "cargo.lock": "lock",
  gemfile: "ruby",
  rakefile: "ruby",
  capfile: "ruby",
  guardfile: "ruby",
  "package.json": "package-json",
  dockerfile: "docker",
  ".dockerignore": "docker",
  ".zshrc": "shell",
  ".bashrc": "shell",
});

const EXTENSION_ICONS: Record<string, FileIconKey> = Object.assign(Object.create(null), {
  lock: "lock",
  rb: "ruby",
  rake: "ruby",
  gemspec: "ruby",
  ru: "ruby",
  jbuilder: "ruby",
  erb: "erb",
  tsx: "tsx",
  ts: "ts",
  mts: "ts",
  cts: "ts",
  jsx: "jsx",
  js: "js",
  mjs: "js",
  cjs: "js",
  vue: "vue",
  html: "html",
  htm: "html",
  css: "css",
  scss: "scss",
  sass: "scss",
  json: "json",
  jsonc: "json",
  dockerfile: "docker",
  yml: "yaml",
  yaml: "yaml",
  md: "markdown",
  mdx: "markdown",
  rs: "rust",
  toml: "toml",
  py: "python",
  go: "go",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  cs: "csharp",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  c: "c",
  h: "c",
  php: "php",
  sql: "sql",
  sqlite: "sql",
  db: "sql",
  sh: "shell",
  zsh: "shell",
  bash: "shell",
  ps1: "shell",
  bat: "shell",
  cmd: "shell",
  svg: "svg",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  bmp: "image",
  avif: "image",
  ico: "image",
  icns: "image",
  mp4: "video",
  webm: "video",
  mov: "video",
  m4v: "video",
  mkv: "video",
  avi: "video",
  ogv: "video",
  mp3: "audio",
  wav: "audio",
  ogg: "audio",
  m4a: "audio",
  flac: "audio",
  aac: "audio",
  opus: "audio",
  ttf: "font",
  otf: "font",
  woff: "font",
  woff2: "font",
  pdf: "pdf",
  doc: "doc",
  docx: "doc",
  xls: "sheet",
  xlsx: "sheet",
  csv: "sheet",
  ppt: "ppt",
  pptx: "ppt",
  xml: "xml",
  plist: "xml",
  exe: "exec",
  msi: "exec",
  dmg: "exec",
  app: "exec",
  zip: "archive",
  rar: "archive",
  "7z": "archive",
  tar: "archive",
  gz: "archive",
});

function resolveFileIconKey(name: string): FileIconKey {
  const lower = name.toLowerCase();

  const exact = EXACT_FILENAME_ICONS[lower];
  if (exact) return exact;

  if (lower.endsWith("_spec.rb") || lower.endsWith("_test.rb")) return "ruby-spec";
  if (lower.endsWith(".d.ts")) return "ts-decl";
  if (lower.startsWith("docker-compose")) return "docker";

  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx >= 0) {
    const ext = lower.slice(dotIdx + 1);
    const byExt = EXTENSION_ICONS[ext];
    if (byExt) return byExt;
  }

  if (lower.startsWith(".git")) return "git";
  if (lower.startsWith(".env")) return "env";

  return "default";
}

function renderIconByKey(key: FileIconKey, size: number): React.ReactElement {
  switch (key) {
    case "gemfile-lock":
      return <LockFileIcon size={size} color="#e05c6c" />;
    case "lock":
      return <LockFileIcon size={size} color="#8e9eb3" />;
    case "ruby-spec":
      return <RubyGemIcon size={size} isSpec />;
    case "ruby":
      return <RubyGemIcon size={size} />;
    case "erb":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M5.5 4.2L2 8L5.5 11.8"
            fill="none"
            stroke="#e86a33"
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M13 4.2L8.5 11.8"
            fill="none"
            stroke="#e86a33"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <circle cx="9.2" cy="5.2" r="1.2" fill="#e86a33" />
          <circle cx="12.6" cy="10.8" r="1.2" fill="#e86a33" />
        </svg>
      );
    case "ts-decl":
      return <TypeScriptIcon size={size} outline />;
    case "tsx":
      return <ReactAtomIcon size={size} color="#38bdf8" />;
    case "ts":
      return <TypeScriptIcon size={size} />;
    case "jsx":
      return <ReactAtomIcon size={size} color="#61dafb" />;
    case "js":
      return <JavaScriptIcon size={size} />;
    case "vue":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <polygon points="1,2.5 4.6,2.5 8,8.5 11.4,2.5 15,2.5 8,14.5" fill="#41b883" />
          <polygon points="4.6,2.5 6.8,2.5 8,4.6 9.2,2.5 11.4,2.5 8,8.5" fill="#35495e" />
        </svg>
      );
    case "html":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M5 4.5L1.5 8L5 11.5M11 4.5L14.5 8L11 11.5M9.2 3.2L6.8 12.8"
            fill="none"
            stroke="#e5532d"
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "css":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M6.2 2.5L4.8 13.5M11.2 2.5L9.8 13.5M2.5 5.8H13.8M2.2 10.2H13.5"
            fill="none"
            stroke="#42a5f5"
            strokeWidth="1.55"
            strokeLinecap="round"
          />
        </svg>
      );
    case "scss":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M11.5 4.6C10.9 3.6 9.7 3 8.1 3C6 3 4.5 4.1 4.5 5.6C4.5 7 5.6 7.7 7.8 8.2C10.2 8.75 11.6 9.5 11.6 11.1C11.6 12.7 10 13.8 7.8 13.8C6 13.8 4.6 13 3.9 11.8"
            fill="none"
            stroke="#d6659e"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
        </svg>
      );
    case "package-json":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <rect x="1" y="1" width="14" height="14" rx="1.6" fill="#cb3837" />
          <path d="M3.5 12.5V3.5H12.5V12.5H9.8V6.2H6.5V12.5H3.5Z" fill="#ffffff" />
        </svg>
      );
    case "json":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M6 2.5C4.5 2.5 4 3.2 4 4.5V6.2C4 7.1 3.3 7.7 2.2 8C3.3 8.3 4 8.9 4 9.8V11.5C4 12.8 4.5 13.5 6 13.5"
            fill="none"
            stroke="#e8c547"
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M10 2.5C11.5 2.5 12 3.2 12 4.5V6.2C12 7.1 12.7 7.7 13.8 8C12.7 8.3 12 8.9 12 9.8V11.5C12 12.8 11.5 13.5 10 13.5"
            fill="none"
            stroke="#e8c547"
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "docker":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <rect x="4" y="4" width="2" height="2" fill="#38a5f5" />
          <rect x="6.5" y="4" width="2" height="2" fill="#38a5f5" />
          <rect x="9" y="4" width="2" height="2" fill="#38a5f5" />
          <rect x="6.5" y="1.6" width="2" height="2" fill="#60bdf8" />
          <rect x="1.5" y="6.5" width="2" height="2" fill="#38a5f5" />
          <rect x="4" y="6.5" width="2" height="2" fill="#38a5f5" />
          <rect x="6.5" y="6.5" width="2" height="2" fill="#38a5f5" />
          <rect x="9" y="6.5" width="2" height="2" fill="#38a5f5" />
          <path
            d="M1 9.2H12.4C13 8.1 13.9 7.8 14.9 8.3C14.7 9.4 14 10.1 13.2 10.3C12.3 12.3 10.2 13.6 7 13.6C3.4 13.6 1.3 11.9 1 9.2Z"
            fill="#2496ed"
          />
        </svg>
      );
    case "yaml":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <circle cx="3" cy="4" r="1.25" fill="#f472b6" />
          <circle cx="5.5" cy="8" r="1.25" fill="#f472b6" />
          <circle cx="5.5" cy="12" r="1.25" fill="#f472b6" />
          <path
            d="M6 4H13.5M8.5 8H13.5M8.5 12H12"
            stroke="#c084fc"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      );
    case "markdown":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M1.2 11.8V4.2H2.8L5 7.4L7.2 4.2H8.8V11.8H7.3V6.9L5 10.1L2.7 6.9V11.8H1.2Z"
            fill="#58a6ff"
          />
          <path d="M12 4.2V9.2H10.3L12.7 12L15.1 9.2H13.4V4.2H12Z" fill="#58a6ff" />
        </svg>
      );
    case "rust":
      return <RustCogIcon size={size} />;
    case "toml":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M4.5 2.5H2.5V13.5H4.5M11.5 2.5H13.5V13.5H11.5"
            fill="none"
            stroke="#9aa6b8"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M5.5 5H10.5M8 5V11.5"
            fill="none"
            stroke="#e07a47"
            strokeWidth="1.55"
            strokeLinecap="round"
          />
        </svg>
      );
    case "python":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M7.9 1.6C5.1 1.6 5.3 2.8 5.3 2.8V4.4H8V4.9H4.2C4.2 4.9 2.2 4.7 2.2 7.6C2.2 10.5 3.9 10.4 3.9 10.4H5V8.9C5 8.9 4.9 7.2 6.7 7.2H9.3C9.3 7.2 10.8 7.2 10.8 5.7V3.2C10.8 3.2 11 1.6 7.9 1.6ZM6.4 2.6C6.75 2.6 7 2.85 7 3.2C7 3.55 6.75 3.8 6.4 3.8C6.05 3.8 5.8 3.55 5.8 3.2C5.8 2.85 6.05 2.6 6.4 2.6Z"
            fill="#4b8bbe"
          />
          <path
            d="M8.1 14.4C10.9 14.4 10.7 13.2 10.7 13.2V11.6H8V11.1H11.8C11.8 11.1 13.8 11.3 13.8 8.4C13.8 5.5 12.1 5.6 12.1 5.6H11V7.1C11 7.1 11.1 8.8 9.3 8.8H6.7C6.7 8.8 5.2 8.8 5.2 10.3V12.8C5.2 12.8 5 14.4 8.1 14.4ZM9.6 13.4C9.25 13.4 9 13.15 9 12.8C9 12.45 9.25 12.2 9.6 12.2C9.95 12.2 10.2 12.45 10.2 12.8C10.2 13.15 9.95 13.4 9.6 13.4Z"
            fill="#f0c93d"
          />
        </svg>
      );
    case "go":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M7.2 6.2C6.8 5.1 5.8 4.4 4.5 4.4C2.7 4.4 1.5 5.9 1.5 8C1.5 10.1 2.7 11.6 4.6 11.6C6.2 11.6 7.3 10.5 7.4 8.7H4.8"
            fill="none"
            stroke="#29beb0"
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <ellipse cx="12" cy="8" rx="2.6" ry="3.6" fill="none" stroke="#29beb0" strokeWidth="1.55" />
        </svg>
      );
    case "java":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M3 6.5H11V10.5C11 12.1 9.7 13.2 8 13.2H6C4.3 13.2 3 12.1 3 10.5V6.5Z"
            fill="none"
            stroke="#e87d35"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
          <path
            d="M11 7.5H12.4C13.3 7.5 14 8.2 14 9C14 9.8 13.3 10.5 12.4 10.5H11"
            fill="none"
            stroke="#e87d35"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
          <path
            d="M5.5 4.2C5.5 3.3 6.2 3 6.2 2.2M8.5 4.2C8.5 3.3 9.2 3 9.2 2.2"
            fill="none"
            stroke="#f59e56"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      );
    case "kotlin":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <polygon points="2,2 14,2 8,8 14,14 2,14" fill="#8b5cf6" />
          <polygon points="2,2 8.5,2 2,8.5" fill="#f97316" />
        </svg>
      );
    case "swift":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M13.5 11.3C14.2 9.4 13.7 6.5 11.4 4.2C10.4 3.2 9.2 2.5 8.1 2.1C9.5 3.8 10.1 5.9 9.5 7.9C7.9 6.8 6 5.2 4.6 3.5C5.4 5.5 6.6 7.3 8.1 8.7C6.4 8 4.6 6.8 3.1 5.2C4.3 7.6 6.4 9.7 8.9 10.6C7.1 11.3 4.8 11.1 2.6 9.8C4.4 12.2 7.5 13.7 10.7 13C11.7 12.8 12.4 12.6 13.5 13.4C13.9 12.7 13.9 11.9 13.5 11.3Z"
            fill="#f05138"
          />
        </svg>
      );
    case "csharp":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M7.5 5.4C6.9 4.5 6 4 4.9 4C3.1 4 1.8 5.6 1.8 8C1.8 10.4 3.1 12 4.9 12C6 12 6.9 11.5 7.5 10.6"
            fill="none"
            stroke="#9b6bdf"
            strokeWidth="1.65"
            strokeLinecap="round"
          />
          <path
            d="M10.5 5.2L9.8 10.8M13.2 5.2L12.5 10.8M8.8 7H14.2M8.5 9.2H13.9"
            fill="none"
            stroke="#9b6bdf"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
        </svg>
      );
    case "cpp":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M7.3 5.4C6.7 4.5 5.8 4 4.7 4C3 4 1.7 5.6 1.7 8C1.7 10.4 3 12 4.7 12C5.8 12 6.7 11.5 7.3 10.6"
            fill="none"
            stroke="#4d94db"
            strokeWidth="1.65"
            strokeLinecap="round"
          />
          <path
            d="M9.6 6.5V9.5M8.1 8H11.1M13.1 6.5V9.5M11.6 8H14.6"
            fill="none"
            stroke="#4d94db"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
        </svg>
      );
    case "c":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M11.6 5C10.9 3.8 9.6 3.1 8.1 3.1C5.4 3.1 3.5 5.1 3.5 8C3.5 10.9 5.4 12.9 8.1 12.9C9.6 12.9 10.9 12.2 11.6 11"
            fill="none"
            stroke="#6b8cce"
            strokeWidth="1.9"
            strokeLinecap="round"
          />
        </svg>
      );
    case "php":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <ellipse cx="8" cy="8" rx="6.5" ry="4.3" fill="none" stroke="#8892bf" strokeWidth="1.45" />
          <path
            d="M6.2 10.2V5.8H8.3C9.3 5.8 9.9 6.3 9.9 7.2C9.9 8.1 9.3 8.6 8.3 8.6H6.2"
            fill="none"
            stroke="#a5aed4"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "sql":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <ellipse cx="8" cy="3.8" rx="5" ry="1.8" fill="none" stroke="#2dd4bf" strokeWidth="1.35" />
          <path
            d="M3 3.8V12.2C3 13.2 5.24 14 8 14C10.76 14 13 13.2 13 12.2V3.8"
            fill="none"
            stroke="#2dd4bf"
            strokeWidth="1.35"
          />
          <path
            d="M3 8C3 9 5.24 9.8 8 9.8C10.76 9.8 13 9 13 8"
            fill="none"
            stroke="#2dd4bf"
            strokeWidth="1.35"
          />
        </svg>
      );
    case "shell":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M2.5 4.5L6.5 8L2.5 11.5M8 11.5H13.5"
            fill="none"
            stroke="#4ade80"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "git":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M4.5 5V11M11.5 6.8C11.5 9.2 9 9.5 4.5 10.5"
            fill="none"
            stroke="#f05032"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <circle cx="4.5" cy="3.5" r="1.7" fill="none" stroke="#f05032" strokeWidth="1.4" />
          <circle cx="4.5" cy="12.5" r="1.7" fill="none" stroke="#f05032" strokeWidth="1.4" />
          <circle cx="11.5" cy="5.2" r="1.7" fill="none" stroke="#f05032" strokeWidth="1.4" />
        </svg>
      );
    case "env":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <circle cx="5.2" cy="8" r="2.8" fill="none" stroke="#e8c547" strokeWidth="1.55" />
          <path
            d="M8 8H14M11.5 8V10.4M13.6 8V10"
            fill="none"
            stroke="#e8c547"
            strokeWidth="1.55"
            strokeLinecap="round"
          />
        </svg>
      );
    case "svg":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <polygon
            points="8,2.4 13.8,13 2.2,13"
            fill="none"
            stroke="#f59e0b"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="2.6" r="1.35" fill="#fbbf24" />
          <circle cx="2.4" cy="12.8" r="1.35" fill="#fbbf24" />
          <circle cx="13.6" cy="12.8" r="1.35" fill="#fbbf24" />
        </svg>
      );
    case "image":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="#c084fc" strokeWidth="1.3" />
          <circle cx="5.2" cy="5.8" r="1.1" fill="#fde047" />
          <path
            d="M2.8 12L6.2 8.4L8.8 10.8L10.8 8.8L13.4 12"
            fill="none"
            stroke="#c084fc"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "video":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="#f472b6" strokeWidth="1.3" />
          <polygon points="6.5,5.3 11.4,8 6.5,10.7" fill="#f472b6" />
        </svg>
      );
    case "audio":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M3 10V6M6.3 12.5V3.5M9.7 11V5M13 9.5V6.5"
            fill="none"
            stroke="#22d3ee"
            strokeWidth="1.65"
            strokeLinecap="round"
          />
        </svg>
      );
    case "font":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M3.2 13L7.5 3H8.5L12.8 13M4.9 9.5H11.1"
            fill="none"
            stroke="#818cf8"
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "pdf":
      return <DocumentOutlineIcon size={size} stroke="#ef4444" barColor="#ef4444" />;
    case "doc":
      return <DocumentOutlineIcon size={size} stroke="#3b82f6" lineColor="#60a5fa" />;
    case "sheet":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <rect x="2" y="2.5" width="12" height="11" rx="1.2" fill="none" stroke="#22c55e" strokeWidth="1.3" />
          <path d="M2 6H14M2 9.5H14M6.5 2.5V13.5" fill="none" stroke="#22c55e" strokeWidth="1.2" />
        </svg>
      );
    case "ppt":
      return <DocumentOutlineIcon size={size} stroke="#f97316" barColor="#f97316" />;
    case "xml":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M5 4.5L1.5 8L5 11.5M11 4.5L14.5 8L11 11.5M9.2 3.2L6.8 12.8"
            fill="none"
            stroke="#fb923c"
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "exec":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <path
            d="M8 1.8L13.5 5V11L8 14.2L2.5 11V5L8 1.8Z"
            fill="none"
            stroke="#fb923c"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
          <path
            d="M2.5 5L8 8.2L13.5 5M8 8.2V14.2"
            fill="none"
            stroke="#fb923c"
            strokeWidth="1.25"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "archive":
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
          <rect x="2.5" y="2" width="11" height="12" rx="1.4" fill="none" stroke="#eab308" strokeWidth="1.3" />
          <path
            d="M8 2.5V13.5"
            fill="none"
            stroke="#eab308"
            strokeWidth="1.45"
            strokeDasharray="1.8 1.5"
          />
        </svg>
      );
    default:
      return <DocumentOutlineIcon size={size} stroke="#8c9bb0" lineColor="#b0becf" />;
  }
}

function renderCustomOverride(spec: IconOverrideSpec, size: number): React.ReactElement {
  if (spec.kind === "alias") {
    return renderIconByKey(spec.key as FileIconKey, size);
  }
  if (spec.kind === "image") {
    return (
      <img
        src={spec.dataUrl}
        width={size}
        height={size}
        className="file-type-svg"
        alt=""
        aria-hidden="true"
        draggable={false}
      />
    );
  }
  const { label, bg = "#334155", fg = "#e2e8f0", border } = spec.badge;
  const fontSize = label.length >= 3 ? 5.6 : 6.8;
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" className="file-type-svg" aria-hidden="true">
      <rect
        x="1.2"
        y="2.2"
        width="13.6"
        height="11.6"
        rx="2.4"
        fill={bg}
        stroke={border || "none"}
        strokeWidth={border ? "0.9" : "0"}
      />
      <text
        x="8"
        y="10.4"
        textAnchor="middle"
        fill={fg}
        fontSize={fontSize}
        fontWeight="700"
        fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
      >
        {label}
      </text>
    </svg>
  );
}

export const FileIcon: React.FC<FileIconProps> = React.memo(({ name, size = 16 }) => {
  const pack = useActiveIconPack();
  const lower = name.toLowerCase();
  const dotIdx = lower.lastIndexOf(".");
  const ext = dotIdx > 0 ? lower.slice(dotIdx + 1) : "";

  const override = pack.files[lower] ?? (ext ? pack.extensions[ext] : undefined);
  if (override) {
    return renderCustomOverride(override, size);
  }

  if (pack.monochrome) {
    return (
      <span className="file-icon-mono" style={{ display: "inline-flex", width: size, height: size }}>
        {renderIconByKey(resolveFileIconKey(name), size)}
      </span>
    );
  }

  const key = resolveFileIconKey(name);
  return renderIconByKey(key, size);
});
