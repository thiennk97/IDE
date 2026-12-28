import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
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
