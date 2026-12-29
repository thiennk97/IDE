import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/**
 * Workaround for xtermjs/xterm.js#5800:
 * @xterm/xterm@6.0.0 ships pre-minified ESM (`xterm.mjs`) containing a dead local enum IIFE
 * inside `InputHandler.requestMode`: `let r;(P=>(...NOT_RECOGNIZED...))(r||={});`.
 * Rollup strips `let r;` as unread and emits `(void 0||(i={}))`, throwing `ReferenceError`
 * in strict-mode production builds whenever `vi`/`vim` sends DECRQM (`CSI ? ... $ p`),
 * crashing xterm's input parser. Removing the unused enum IIFE prevents the crash cleanly.
 */
function fixXtermV6RequestMode(): Plugin {
  const deadEnumRe =
    /let\s+([a-zA-Z_$][\w$]*);\(\s*[a-zA-Z_$][\w$]*\s*=>\s*\([^)]*NOT_RECOGNIZED[^)]*PERMANENTLY_RESET[^)]*\)\)\(\s*\1\s*\|\|=\s*\{\}\s*\);/;
  return {
    name: "fix-xterm-v6-request-mode",
    enforce: "pre",
    transform(code, id) {
      if (!id.includes("@xterm/xterm")) return null;
      if (!code.includes("NOT_RECOGNIZED")) return null;
      const patched = code.replace(deadEnumRe, "");
      if (patched === code) return null;
      return { code: patched, map: null };
    },
  };
}

export default defineConfig({
  plugins: [fixXtermV6RequestMode(), react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normId = id.replace(/\\/g, "/");
          if (normId.includes("aFileIconData.json")) {
            return "data-file-icons";
          }
          if (normId.includes("node_modules")) {
            // Keep language grammars, legacy modes & Lezer language parsers split into on-demand async chunks
            if (
              normId.includes("@codemirror/lang-") ||
              normId.includes("@codemirror/legacy-modes") ||
              (normId.includes("@lezer/") &&
                !normId.includes("@lezer/common") &&
                !normId.includes("@lezer/highlight") &&
                !normId.includes("@lezer/lr"))
            ) {
              return undefined;
            }
            if (
              normId.includes("@codemirror") ||
              normId.includes("@lezer") ||
              normId.includes("codemirror")
            ) {
              return "vendor-codemirror";
            }
            if (normId.includes("@xterm")) {
              return "vendor-xterm";
            }
            if (normId.includes("lucide-react")) {
              return "vendor-icons";
            }
            if (
              normId.includes("react-dom") ||
              normId.includes("react/") ||
              normId.includes("scheduler")
            ) {
              return "vendor-react";
            }
          }
          return undefined;
        },
      },
    },
  },
});
