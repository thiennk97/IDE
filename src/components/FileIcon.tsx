import React, { useId } from "react";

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
  top: string;
  bottom: string;
  accent?: string;
}

function getFolderPalette(folderName: string, dirty?: boolean): FolderPalette {
  if (dirty) {
    return { tab: "#9c7026", top: "#e3b354", bottom: "#c48d32" };
  }
  const lower = folderName.toLowerCase();
  if (lower === "src" || lower === "src-tauri" || lower === "lib") {
    return { tab: "#3c66a8", top: "#699df0", bottom: "#477ad1" };
  }
  if (lower === "app" || lower === "ruby") {
    return { tab: "#943546", top: "#df6678", bottom: "#be4557" };
  }
  if (lower === "components" || lower === "views" || lower === "frontend" || lower === "ui") {
    return { tab: "#2d7c6e", top: "#53baa7", bottom: "#359685" };
  }
  if (lower === "models" || lower === "db" || lower === "database" || lower === "migrations") {
    return { tab: "#2b7385", top: "#54b4c9", bottom: "#3790a6" };
  }
  if (lower === "controllers" || lower === "services" || lower === "jobs" || lower === "workers") {
    return { tab: "#9b562b", top: "#e38f57", bottom: "#c26c36" };
  }
  if (lower === "spec" || lower === "test" || lower === "tests" || lower === "__tests__") {
    return { tab: "#347d4a", top: "#5ec27c", bottom: "#3f9c5d" };
  }
  if (
    lower === "config" ||
    lower === ".agents" ||
    lower === ".github" ||
    lower === ".vscode" ||
    lower === "locales"
  ) {
    return { tab: "#634ba3", top: "#9b83e0", bottom: "#7960c4" };
  }
  if (
    lower === "public" ||
    lower === "assets" ||
    lower === "images" ||
    lower === "icons" ||
    lower === "media" ||
    lower === "videos"
  ) {
    return { tab: "#8c4679", top: "#cd7ab7", bottom: "#aa5894" };
  }
  if (lower === "docs" || lower === "documentation") {
    return { tab: "#32729c", top: "#62b1e6", bottom: "#418ec2" };
  }
  if (lower === "docker" || lower === ".docker") {
    return { tab: "#1e679e", top: "#42a4eb", bottom: "#2782c9" };
  }
  if (
    lower === "node_modules" ||
    lower === "vendor" ||
    lower === "target" ||
    lower === "dist" ||
    lower === "build" ||
    lower === "tmp" ||
    lower === "log"
  ) {
    return { tab: "#495260", top: "#737e8f", bottom: "#586272" };
  }
  // Default refined steel-slate folder (modern IDE look)
  return { tab: "#526884", top: "#859fbf", bottom: "#637d9e" };
}

export const FolderIcon: React.FC<FolderIconProps> = ({
  name,
  open = false,
  dirty = false,
  size = 16,
}) => {
  const uid = useId().replace(/:/g, "");
  const gradId = `fld-${uid}`;
  const { tab, top, bottom } = getFolderPalette(name, dirty);

  if (open) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        className="file-type-svg"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={top} />
            <stop offset="100%" stopColor={bottom} />
          </linearGradient>
        </defs>
        {/* Back tab plate */}
        <path
          d="M2.2 6.4C2.2 5.07 3.27 4 4.6 4H9.15C9.75 4 10.33 4.26 10.73 4.72L12.05 6.2H19.2C20.53 6.2 21.6 7.27 21.6 8.6V10.4H2.2V6.4Z"
          fill={tab}
        />
        {/* Crisp inner paper sheet peeking out */}
        <rect
          x="4.5"
          y="7.6"
          width="15"
          height="4.4"
          rx="1.2"
          fill="#eef4fc"
          fillOpacity="0.82"
        />
        {/* Open front flap with subtle depth */}
        <path
          d="M2.05 10.5C1.92 9.83 2.43 9.2 3.12 9.2H20.88C21.57 9.2 22.08 9.83 21.95 10.5L20.42 18.25C20.22 19.27 19.33 20 18.29 20H5.71C4.67 20 3.78 19.27 3.58 18.25L2.05 10.5Z"
          fill={`url(#${gradId})`}
        />
        {/* Subtle top rim highlight */}
        <path
          d="M3.3 9.7H20.7"
          stroke="#ffffff"
          strokeOpacity="0.32"
          strokeWidth="0.9"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className="file-type-svg"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={top} />
          <stop offset="100%" stopColor={bottom} />
        </linearGradient>
      </defs>
      {/* Back tab plate */}
      <path
        d="M2.2 6.4C2.2 5.07 3.27 4 4.6 4H9.15C9.75 4 10.33 4.26 10.73 4.72L12.05 6.2H19.4C20.73 6.2 21.8 7.27 21.8 8.6V10H2.2V6.4Z"
        fill={tab}
      />
      {/* Front folder body */}
      <rect x="2.2" y="7.4" width="19.6" height="12.6" rx="2.3" fill={`url(#${gradId})`} />
      {/* Delicate top edge highlight */}
      <path
        d="M4.2 8.1H19.8"
        stroke="#ffffff"
        strokeOpacity="0.28"
        strokeWidth="0.9"
        strokeLinecap="round"
      />
      {/* Subtle bottom inner shadow */}
      <path
        d="M4.4 19.3H19.6"
        stroke="#000000"
        strokeOpacity="0.2"
        strokeWidth="0.9"
        strokeLinecap="round"
      />
    </svg>
  );
};

function BadgeSquareIcon({
  size,
  bg,
  fg,
  label,
  outline = false,
}: {
  size: number;
  bg: string;
  fg: string;
  label: string;
  outline?: boolean;
}) {
  const fontSize = label.length >= 3 ? 5.9 : 7.4;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="file-type-svg"
      aria-hidden="true"
    >
      <rect
        x="1.2"
        y="1.2"
        width="13.6"
        height="13.6"
        rx="3"
        fill={outline ? "transparent" : bg}
        stroke={bg}
        strokeWidth={outline ? "1.3" : "0"}
      />
      {!outline && (
        <rect
          x="1.6"
          y="1.6"
          width="12.8"
          height="5.5"
          rx="2.4"
          fill="#ffffff"
          fillOpacity="0.1"
        />
      )}
      <text
        x="8"
        y="10.8"
        textAnchor="middle"
        fill={outline ? bg : fg}
        fontFamily="-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', Inter, sans-serif"
        fontWeight="800"
        fontSize={fontSize}
        letterSpacing="-0.3"
      >
        {label}
      </text>
    </svg>
  );
}

function DocumentBadgeIcon({
  size,
  accent,
  label,
}: {
  size: number;
  accent: string;
  label: string;
}) {
  const fontSize = label.length >= 3 ? 4.4 : 5.4;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="file-type-svg"
      aria-hidden="true"
    >
      <path
        d="M3.2 1.4H9.6L13 4.8V13.8C13 14.35 12.55 14.8 12 14.8H3.2C2.65 14.8 2.2 14.35 2.2 13.8V2.4C2.2 1.85 2.65 1.4 3.2 1.4Z"
        fill={accent}
        fillOpacity="0.18"
        stroke={accent}
        strokeWidth="1.15"
        strokeLinejoin="round"
      />
      <path
        d="M9.4 1.6V5H12.8"
        fill="none"
        stroke={accent}
        strokeWidth="1.1"
        strokeLinejoin="round"
      />
      <rect x="2.8" y="8" width="10.4" height="5.2" rx="1.2" fill={accent} />
      <text
        x="8"
        y="12.1"
        textAnchor="middle"
        fill="#ffffff"
        fontFamily="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif"
        fontWeight="800"
        fontSize={fontSize}
        letterSpacing="-0.2"
      >
        {label}
      </text>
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
      <circle cx="8" cy="8" r="1.55" fill={color} />
      <g fill="none" stroke={color} strokeWidth="1.15">
        <ellipse cx="8" cy="8" rx="6.4" ry="2.55" />
        <ellipse cx="8" cy="8" rx="6.4" ry="2.55" transform="rotate(60 8 8)" />
        <ellipse cx="8" cy="8" rx="6.4" ry="2.55" transform="rotate(120 8 8)" />
      </g>
    </svg>
  );
}

function RubyGemIcon({ size, isSpec = false }: { size: number; isSpec?: boolean }) {
  const main = isSpec ? "#f43f5e" : "#e11d48";
  const light = isSpec ? "#fda4af" : "#fb7185";
  const dark = isSpec ? "#be123c" : "#9f1239";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="file-type-svg"
      aria-hidden="true"
    >
      <polygon points="3.5,2 12.5,2 15,5.8 8,14.2 1,5.8" fill={main} />
      <polygon points="3.5,2 12.5,2 10.6,5.8 5.4,5.8" fill={light} />
      <polygon points="5.4,5.8 10.6,5.8 8,14.2" fill={dark} fillOpacity="0.65" />
      <polygon points="1,5.8 5.4,5.8 8,14.2" fill="#ffffff" fillOpacity="0.14" />
      {isSpec && (
        <circle cx="12.6" cy="12.4" r="2.7" fill="#22c55e" stroke="#181c22" strokeWidth="1" />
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
      <path
        d="M8 1.4L9.1 2.9L11 2.3L11.2 4.2L13.1 4.6L12.4 6.4L14 7.5L12.5 8.8L13.3 10.6L11.4 11.1L11.2 13L9.3 12.6L8 14.1L6.7 12.6L4.8 13L4.6 11.1L2.7 10.6L3.5 8.8L2 7.5L3.6 6.4L2.9 4.6L4.8 4.2L5 2.3L6.9 2.9L8 1.4Z"
        fill="#e56b38"
      />
      <circle cx="8" cy="7.8" r="3.4" fill="#1b212a" />
      <text
        x="8"
        y="9.7"
        textAnchor="middle"
        fill="#fb923c"
        fontFamily="Georgia, serif"
        fontWeight="800"
        fontSize="5.4"
      >
        R
      </text>
    </svg>
  );
}

function LockFileIcon({ size, color = "#90a4ae" }: { size: number; color?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="file-type-svg"
      aria-hidden="true"
    >
      <path
        d="M5 7V5.2C5 3.55 6.34 2.2 8 2.2C9.66 2.2 11 3.55 11 5.2V7"
        fill="none"
        stroke={color}
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <rect x="3" y="6.8" width="10" height="7.4" rx="1.8" fill={color} />
      <circle cx="8" cy="10.4" r="1.2" fill="#181c22" />
    </svg>
  );
}

export const FileIcon: React.FC<FileIconProps> = ({ name, size = 16 }) => {
  const lower = name.toLowerCase();

  // Lock files
  if (lower === "gemfile.lock") {
    return <LockFileIcon size={size} color="#ef6c78" />;
  }
  if (
    lower === "package-lock.json" ||
    lower === "yarn.lock" ||
    lower === "pnpm-lock.yaml" ||
    lower === "cargo.lock" ||
    lower.endsWith(".lock")
  ) {
    return <LockFileIcon size={size} color="#94a3b8" />;
  }

  // Ruby specs & Ruby files
  if (lower.endsWith("_spec.rb") || lower.endsWith("_test.rb")) {
    return <RubyGemIcon size={size} isSpec />;
  }
  if (
    lower.endsWith(".rb") ||
    lower.endsWith(".rake") ||
    lower.endsWith(".gemspec") ||
    lower.endsWith(".ru") ||
    lower.endsWith(".jbuilder") ||
    lower === "gemfile" ||
    lower === "rakefile" ||
    lower === "capfile" ||
    lower === "guardfile"
  ) {
    return <RubyGemIcon size={size} />;
  }

  // ERB templates
  if (lower.endsWith(".erb")) {
    return <BadgeSquareIcon size={size} bg="#ea580c" fg="#ffffff" label="ERB" />;
  }

  // TypeScript & TSX
  if (lower.endsWith(".d.ts")) {
    return <BadgeSquareIcon size={size} bg="#38bdf8" fg="#ffffff" label="TS" outline />;
  }
  if (lower.endsWith(".tsx")) {
    return <ReactAtomIcon size={size} color="#38bdf8" />;
  }
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) {
    return <BadgeSquareIcon size={size} bg="#3178c6" fg="#ffffff" label="TS" />;
  }

  // JavaScript & JSX
  if (lower.endsWith(".jsx")) {
    return <ReactAtomIcon size={size} color="#61dafb" />;
  }
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return <BadgeSquareIcon size={size} bg="#f0db4f" fg="#16181d" label="JS" />;
  }

  // Vue
  if (lower.endsWith(".vue")) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <polygon points="1,2 4.6,2 8,8.1 11.4,2 15,2 8,14.5" fill="#41b883" />
        <polygon points="4.6,2 6.8,2 8,4.2 9.2,2 11.4,2 8,8.1" fill="#35495e" />
      </svg>
    );
  }

  // HTML
  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <path d="M2 1.8H14L12.9 12.8L8 14.4L3.1 12.8L2 1.8Z" fill="#e44d26" />
        <path
          d="M5.2 5.2H10.8L10.6 7H6.8L7 8.7H10.5L10.1 11.6L8 12.2L5.9 11.6L5.7 10H7.3L7.4 10.7L8 10.9L8.6 10.7L8.7 9.9H5.6L5.2 5.2Z"
          fill="#ffffff"
        />
      </svg>
    );
  }

  // CSS
  if (lower.endsWith(".css")) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <path d="M2 1.8H14L12.9 12.8L8 14.4L3.1 12.8L2 1.8Z" fill="#2965f1" />
        <path
          d="M5.2 5.2H10.8L10.6 7H6.8L6.95 8.5H10.45L10.1 11.6L8 12.2L5.9 11.6L5.7 10H7.3L7.4 10.7L8 10.9L8.6 10.7L8.7 9.8H5.6L5.2 5.2Z"
          fill="#ffffff"
        />
      </svg>
    );
  }

  // SCSS / Sass
  if (lower.endsWith(".scss") || lower.endsWith(".sass")) {
    return <BadgeSquareIcon size={size} bg="#cf649a" fg="#ffffff" label="S" />;
  }

  // package.json (npm)
  if (lower === "package.json") {
    return <BadgeSquareIcon size={size} bg="#cb3837" fg="#ffffff" label="npm" />;
  }

  // JSON
  if (lower.endsWith(".json") || lower.endsWith(".jsonc")) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <path
          d="M5.8 2.4C4.3 2.4 3.8 3.2 3.8 4.4V6.2C3.8 7 3.2 7.5 2.3 7.6V8.4C3.2 8.5 3.8 9 3.8 9.8V11.6C3.8 12.8 4.3 13.6 5.8 13.6"
          fill="none"
          stroke="#f5c542"
          strokeWidth="1.65"
          strokeLinecap="round"
        />
        <path
          d="M10.2 2.4C11.7 2.4 12.2 3.2 12.2 4.4V6.2C12.2 7 12.8 7.5 13.7 7.6V8.4C12.8 8.5 12.2 9 12.2 9.8V11.6C12.2 12.8 11.7 13.6 10.2 13.6"
          fill="none"
          stroke="#f5c542"
          strokeWidth="1.65"
          strokeLinecap="round"
        />
        <circle cx="8" cy="8" r="1.15" fill="#f5c542" />
      </svg>
    );
  }

  // Docker
  if (
    lower === "dockerfile" ||
    lower.endsWith(".dockerfile") ||
    lower.startsWith("docker-compose") ||
    lower === ".dockerignore"
  ) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <rect x="4" y="4.2" width="2.1" height="1.9" rx="0.3" fill="#2496ed" />
        <rect x="6.5" y="4.2" width="2.1" height="1.9" rx="0.3" fill="#2496ed" />
        <rect x="9" y="4.2" width="2.1" height="1.9" rx="0.3" fill="#2496ed" />
        <rect x="6.5" y="2" width="2.1" height="1.9" rx="0.3" fill="#38bdf8" />
        <rect x="1.5" y="6.5" width="2.1" height="1.9" rx="0.3" fill="#2496ed" />
        <rect x="4" y="6.5" width="2.1" height="1.9" rx="0.3" fill="#2496ed" />
        <rect x="6.5" y="6.5" width="2.1" height="1.9" rx="0.3" fill="#2496ed" />
        <rect x="9" y="6.5" width="2.1" height="1.9" rx="0.3" fill="#2496ed" />
        <path
          d="M1.2 9.2H12.4C13 8.1 13.9 7.8 14.8 8.3C14.7 9.4 14 10.1 13.2 10.3C12.3 12.3 10.2 13.6 7.1 13.6C3.5 13.6 1.5 11.9 1.2 9.2Z"
          fill="#2496ed"
        />
      </svg>
    );
  }

  // YAML
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <rect x="1.5" y="2.2" width="13" height="11.6" rx="2.2" fill="#9333ea" fillOpacity="0.22" stroke="#c084fc" strokeWidth="1.2" />
        <path d="M4.2 5.4H7.2M5.8 8H11.6M5.8 10.6H9.8" stroke="#e9d5ff" strokeWidth="1.45" strokeLinecap="round" />
        <circle cx="4.2" cy="8" r="0.85" fill="#f472b6" />
        <circle cx="4.2" cy="10.6" r="0.85" fill="#f472b6" />
      </svg>
    );
  }

  // Markdown
  if (lower.endsWith(".md") || lower.endsWith(".mdx")) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <rect x="1.2" y="3" width="13.6" height="10" rx="2.2" fill="#2563eb" />
        <path
          d="M3.4 10.6V5.6H4.7L6.2 7.8L7.7 5.6H9V10.6H7.7V7.7L6.2 9.8L4.7 7.7V10.6H3.4Z"
          fill="#ffffff"
        />
        <path d="M11.6 5.6V8.6H10.3L12.2 10.8L14.1 8.6H12.8V5.6H11.6Z" fill="#ffffff" />
      </svg>
    );
  }

  // Rust
  if (lower.endsWith(".rs")) {
    return <RustCogIcon size={size} />;
  }

  // TOML
  if (lower.endsWith(".toml")) {
    return <BadgeSquareIcon size={size} bg="#9c4221" fg="#fef3c7" label="TML" />;
  }

  // Python
  if (lower.endsWith(".py")) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <path
          d="M7.9 1.6C5.1 1.6 5.3 2.8 5.3 2.8V4.4H8V4.9H4.2C4.2 4.9 2.2 4.7 2.2 7.6C2.2 10.5 3.9 10.4 3.9 10.4H5V8.9C5 8.9 4.9 7.2 6.7 7.2H9.3C9.3 7.2 10.8 7.2 10.8 5.7V3.2C10.8 3.2 11 1.6 7.9 1.6ZM6.4 2.6C6.75 2.6 7 2.85 7 3.2C7 3.55 6.75 3.8 6.4 3.8C6.05 3.8 5.8 3.55 5.8 3.2C5.8 2.85 6.05 2.6 6.4 2.6Z"
          fill="#3b82f6"
        />
        <path
          d="M8.1 14.4C10.9 14.4 10.7 13.2 10.7 13.2V11.6H8V11.1H11.8C11.8 11.1 13.8 11.3 13.8 8.4C13.8 5.5 12.1 5.6 12.1 5.6H11V7.1C11 7.1 11.1 8.8 9.3 8.8H6.7C6.7 8.8 5.2 8.8 5.2 10.3V12.8C5.2 12.8 5 14.4 8.1 14.4ZM9.6 13.4C9.25 13.4 9 13.15 9 12.8C9 12.45 9.25 12.2 9.6 12.2C9.95 12.2 10.2 12.45 10.2 12.8C10.2 13.15 9.95 13.4 9.6 13.4Z"
          fill="#facc15"
        />
      </svg>
    );
  }

  // Go
  if (lower.endsWith(".go")) {
    return <BadgeSquareIcon size={size} bg="#00add8" fg="#ffffff" label="GO" />;
  }

  // Java / Kotlin / Swift / C# / C++ / PHP
  if (lower.endsWith(".java")) {
    return <BadgeSquareIcon size={size} bg="#e76f00" fg="#ffffff" label="JV" />;
  }
  if (lower.endsWith(".kt") || lower.endsWith(".kts")) {
    return <BadgeSquareIcon size={size} bg="#7f52ff" fg="#ffffff" label="KT" />;
  }
  if (lower.endsWith(".swift")) {
    return <BadgeSquareIcon size={size} bg="#f05138" fg="#ffffff" label="SW" />;
  }
  if (lower.endsWith(".cs")) {
    return <BadgeSquareIcon size={size} bg="#68217a" fg="#ffffff" label="C#" />;
  }
  if (lower.endsWith(".cpp") || lower.endsWith(".cc") || lower.endsWith(".cxx") || lower.endsWith(".hpp")) {
    return <BadgeSquareIcon size={size} bg="#00599c" fg="#ffffff" label="C++" />;
  }
  if (lower.endsWith(".c") || lower.endsWith(".h")) {
    return <BadgeSquareIcon size={size} bg="#555599" fg="#ffffff" label="C" />;
  }
  if (lower.endsWith(".php")) {
    return <BadgeSquareIcon size={size} bg="#777bb4" fg="#ffffff" label="PHP" />;
  }

  // SQL / Database
  if (lower.endsWith(".sql") || lower.endsWith(".sqlite") || lower.endsWith(".db")) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <ellipse cx="8" cy="3.6" rx="5.2" ry="2.1" fill="#2dd4bf" />
        <path
          d="M2.8 3.6V7.6C2.8 8.75 5.1 9.7 8 9.7C10.9 9.7 13.2 8.75 13.2 7.6V3.6"
          fill="#14b8a6"
        />
        <path
          d="M2.8 7.6V12C2.8 13.15 5.1 14.1 8 14.1C10.9 14.1 13.2 13.15 13.2 12V7.6"
          fill="#0d9488"
        />
        <ellipse cx="8" cy="3.6" rx="5.2" ry="2.1" fill="#5eead4" />
      </svg>
    );
  }

  // Shell / PowerShell / Batch scripts
  if (
    lower.endsWith(".sh") ||
    lower.endsWith(".zsh") ||
    lower.endsWith(".bash") ||
    lower.endsWith(".ps1") ||
    lower.endsWith(".bat") ||
    lower.endsWith(".cmd") ||
    lower === ".zshrc" ||
    lower === ".bashrc"
  ) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <rect x="1.4" y="2.4" width="13.2" height="11.2" rx="2.4" fill="#14532d" stroke="#4ade80" strokeWidth="1.2" />
        <path d="M4.2 6.2L6.8 8.2L4.2 10.2" fill="none" stroke="#86efac" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M8.4 10.2H11.8" stroke="#86efac" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }

  // Git files
  if (lower.startsWith(".git")) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <rect
          x="3"
          y="3"
          width="10"
          height="10"
          rx="1.8"
          transform="rotate(45 8 8)"
          fill="#f05032"
        />
        <circle cx="8" cy="5.5" r="1.15" fill="#ffffff" />
        <circle cx="8" cy="10.8" r="1.15" fill="#ffffff" />
        <circle cx="10.6" cy="8.1" r="1.15" fill="#ffffff" />
        <path d="M8 6.5V9.8M8.7 6.2L10 7.5" stroke="#ffffff" strokeWidth="1.1" />
      </svg>
    );
  }

  // Environment / Secrets
  if (lower.startsWith(".env")) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <circle cx="5.4" cy="8" r="3" fill="none" stroke="#facc15" strokeWidth="1.6" />
        <path
          d="M8.4 8H14.2M11.6 8V10.4M13.6 8V10"
          stroke="#facc15"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  // SVG vector image
  if (lower.endsWith(".svg")) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <polygon points="8,1.8 14.2,13.2 1.8,13.2" fill="none" stroke="#fbbf24" strokeWidth="1.5" strokeLinejoin="round" />
        <circle cx="8" cy="2.4" r="1.4" fill="#f59e0b" />
        <circle cx="2.2" cy="13" r="1.4" fill="#f59e0b" />
        <circle cx="13.8" cy="13" r="1.4" fill="#f59e0b" />
      </svg>
    );
  }

  // Raster Images
  if (
    lower.endsWith(".png") ||
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".gif") ||
    lower.endsWith(".webp") ||
    lower.endsWith(".bmp") ||
    lower.endsWith(".avif") ||
    lower.endsWith(".ico") ||
    lower.endsWith(".icns")
  ) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <rect x="1.4" y="2.4" width="13.2" height="11.2" rx="2.2" fill="#7e22ce" fillOpacity="0.25" stroke="#c084fc" strokeWidth="1.2" />
        <circle cx="5.2" cy="5.8" r="1.25" fill="#fde047" />
        <path d="M2.6 12L6.2 8.2L8.9 10.8L10.8 8.8L13.5 12H2.6Z" fill="#c084fc" />
      </svg>
    );
  }

  // Video files
  if (
    lower.endsWith(".mp4") ||
    lower.endsWith(".webm") ||
    lower.endsWith(".mov") ||
    lower.endsWith(".m4v") ||
    lower.endsWith(".mkv") ||
    lower.endsWith(".avi") ||
    lower.endsWith(".ogv")
  ) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <rect x="1.4" y="2.6" width="13.2" height="10.8" rx="2.4" fill="#db2777" fillOpacity="0.24" stroke="#f472b6" strokeWidth="1.2" />
        <polygon points="6.4,5.4 11.4,8 6.4,10.6" fill="#f9a8d4" />
      </svg>
    );
  }

  // Audio files
  if (
    lower.endsWith(".mp3") ||
    lower.endsWith(".wav") ||
    lower.endsWith(".ogg") ||
    lower.endsWith(".m4a") ||
    lower.endsWith(".flac") ||
    lower.endsWith(".aac") ||
    lower.endsWith(".opus")
  ) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <rect x="1.4" y="2.2" width="13.2" height="11.6" rx="2.4" fill="#0891b2" fillOpacity="0.22" stroke="#22d3ee" strokeWidth="1.2" />
        <path
          d="M4.2 9.6V6.4M6.7 11V5M9.3 10.2V5.8M11.8 9V7"
          stroke="#67e8f9"
          strokeWidth="1.45"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  // Fonts
  if (
    lower.endsWith(".ttf") ||
    lower.endsWith(".otf") ||
    lower.endsWith(".woff") ||
    lower.endsWith(".woff2")
  ) {
    return <BadgeSquareIcon size={size} bg="#6366f1" fg="#ffffff" label="Aa" />;
  }

  // PDF
  if (lower.endsWith(".pdf")) {
    return <DocumentBadgeIcon size={size} accent="#ef4444" label="PDF" />;
  }

  // Office documents & CSV
  if (lower.endsWith(".doc") || lower.endsWith(".docx")) {
    return <DocumentBadgeIcon size={size} accent="#2563eb" label="DOC" />;
  }
  if (lower.endsWith(".xls") || lower.endsWith(".xlsx") || lower.endsWith(".csv")) {
    return <DocumentBadgeIcon size={size} accent="#16a34a" label={lower.endsWith(".csv") ? "CSV" : "XLS"} />;
  }
  if (lower.endsWith(".ppt") || lower.endsWith(".pptx")) {
    return <DocumentBadgeIcon size={size} accent="#ea580c" label="PPT" />;
  }

  // XML / Plist
  if (lower.endsWith(".xml") || lower.endsWith(".plist")) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <path d="M5.4 4.2L2 8L5.4 11.8" fill="none" stroke="#fb923c" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M10.6 4.2L14 8L10.6 11.8" fill="none" stroke="#fb923c" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M9.1 3.5L6.9 12.5" stroke="#fdba74" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  }

  // Executables / Installers
  if (lower.endsWith(".exe") || lower.endsWith(".msi") || lower.endsWith(".dmg") || lower.endsWith(".app")) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <rect x="1.8" y="2" width="12.4" height="12" rx="2.6" fill="#f97316" fillOpacity="0.22" stroke="#fb923c" strokeWidth="1.2" />
        <path d="M5.2 6.2L8 4.6L10.8 6.2V9.8L8 11.4L5.2 9.8V6.2Z" fill="none" stroke="#fdba74" strokeWidth="1.2" strokeLinejoin="round" />
      </svg>
    );
  }

  // Packages / Archives
  if (
    lower.endsWith(".zip") ||
    lower.endsWith(".rar") ||
    lower.endsWith(".7z") ||
    lower.endsWith(".tar") ||
    lower.endsWith(".gz")
  ) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="file-type-svg"
        aria-hidden="true"
      >
        <rect x="2" y="2.2" width="12" height="11.6" rx="2.2" fill="#d97706" fillOpacity="0.26" stroke="#f59e0b" strokeWidth="1.2" />
        <path d="M8 2.8V13.2" stroke="#fbbf24" strokeWidth="1.5" strokeDasharray="1.8 1.5" />
      </svg>
    );
  }

  // Default crisp document icon
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="file-type-svg"
      aria-hidden="true"
    >
      <path
        d="M3.2 1.6H9.6L13 5V13.6C13 14.15 12.55 14.6 12 14.6H3.2C2.65 14.6 2.2 14.15 2.2 13.6V2.6C2.2 2.05 2.65 1.6 3.2 1.6Z"
        fill="#475569"
        fillOpacity="0.34"
        stroke="#94a3b8"
        strokeWidth="1.15"
        strokeLinejoin="round"
      />
      <path d="M9.4 1.8V5.2H12.8" fill="none" stroke="#94a3b8" strokeWidth="1.15" strokeLinejoin="round" />
      <path d="M4.8 8.3H10.4M4.8 10.9H8.8" stroke="#cbd5e1" strokeWidth="1.15" strokeLinecap="round" />
    </svg>
  );
};
