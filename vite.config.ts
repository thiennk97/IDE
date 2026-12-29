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
          if (id.includes("aFileIconData.json")) {
            return "data-file-icons";
          }
          if (id.includes("node_modules")) {
            if (id.includes("@codemirror") || id.includes("@lezer") || id.includes("codemirror")) {
              return "vendor-codemirror";
            }
            if (id.includes("@xterm")) {
              return "vendor-xterm";
            }
            if (id.includes("lucide-react")) {
              return "vendor-icons";
            }
            if (id.includes("react-dom") || id.includes("react/") || id.includes("scheduler")) {
              return "vendor-react";
            }
          }
          return undefined;
        },
      },
    },
  },
});
