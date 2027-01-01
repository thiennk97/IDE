import React, { useEffect, useRef, useState } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import { Plus, Terminal as TerminalIcon, Trash2, X } from "lucide-react";
import { onTermExit, onTermOutput, readClipboardText, termKill, termResize, termSpawn, termWrite } from "../lib/tauri";
import { pathBasename } from "../lib/pathUtils";

import type { UiStyle } from "../lib/ideSettings";

interface TerminalPanelProps {
  open: boolean;
  workspaceDir: string;
  height: number;
  fontSize: number;
  uiStyle?: UiStyle;
  themeName?: string;
  onClose: () => void;
  onStartResize: (e: React.MouseEvent) => void;
}

interface TermTab {
  id: string;
  title: string;
  cwd: string;
  exited: boolean;
}

interface TermInstance {
  xterm: XTerm;
  fit: FitAddon;
  webgl?: WebglAddon | null;
  container: HTMLDivElement;
}

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

const CLASSIC_XTERM_THEME = {
  background: "#13171e",
  foreground: "#d8dee9",
  cursor: "#ff8a4c",
  selectionBackground: "rgba(102, 153, 204, 0.35)",
  black: "#1b212a",
  red: "#ec5f67",
  green: "#99c794",
  yellow: "#fac863",
  blue: "#6699cc",
  magenta: "#c594c5",
  cyan: "#5fb3b3",
  white: "#d8dee9",
  brightBlack: "#65737e",
  brightRed: "#f97b58",
  brightGreen: "#a9dc76",
  brightYellow: "#ffd866",
  brightBlue: "#78dce8",
  brightMagenta: "#ab9df2",
  brightCyan: "#78dce8",
  brightWhite: "#ffffff",
};

function resolveXtermTheme(uiStyle: UiStyle, hostEl: HTMLElement | null) {
  if (uiStyle !== "modern" || !hostEl || typeof window === "undefined") {
    return CLASSIC_XTERM_THEME;
  }
  const shell = hostEl.closest(".ide-shell") || document.documentElement;
  const cs = window.getComputedStyle(shell);
  const bg = cs.getPropertyValue("--bg-chrome").trim() || "#13171e";
  const fg = cs.getPropertyValue("--text").trim() || "#d8dee9";
  const cursor = cs.getPropertyValue("--accent-strong").trim() || "#ff8a4c";
  const isLight = shell.getAttribute("data-theme") === "daylight";
  return {
    ...CLASSIC_XTERM_THEME,
    background: bg,
    foreground: fg,
    cursor,
    selectionBackground: isLight ? "rgba(9, 105, 218, 0.2)" : "rgba(102, 153, 204, 0.32)",
    black: isLight ? "#1f2328" : "#1b212a",
    white: isLight ? "#59636e" : "#d8dee9",
    brightBlack: isLight ? "#6e7781" : "#65737e",
    brightWhite: isLight ? "#0f172a" : "#ffffff",
  };
}

export const TerminalPanel: React.FC<TerminalPanelProps> = React.memo(({
  open,
  workspaceDir,
  height,
  fontSize,
  uiStyle = "classic",
  themeName,
  onClose,
  onStartResize,
}) => {
  const [tabs, setTabs] = useState<TermTab[]>([]);
  const [activeId, setActiveId] = useState<string>("");
  const [spawnError, setSpawnError] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const instancesRef = useRef<Record<string, TermInstance>>({});
  const activeIdRef = useRef<string>("");
  const fontSizeRef = useRef<number>(fontSize);
  const uiStyleRef = useRef<UiStyle>(uiStyle);
  const openRef = useRef<boolean>(open);
  const tabsRef = useRef<TermTab[]>(tabs);
  const pendingOutputRef = useRef<Record<string, string[]>>({});
  const closedIdsRef = useRef<Set<string>>(new Set());
  const isSpawningRef = useRef<boolean>(false);
  const unmountedRef = useRef<boolean>(false);

  openRef.current = open;
  tabsRef.current = tabs;
  uiStyleRef.current = uiStyle;

  const attachWebgl = (id: string) => {
    const inst = instancesRef.current[id];
    if (!inst || inst.webgl || !inst.container.parentElement || !openRef.current) return;
    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => {
        try {
          addon.dispose();
        } catch {
          // ignore
        }
        const cur = instancesRef.current[id];
        if (cur && cur.webgl === addon) {
          cur.webgl = null;
        }
      });
      inst.xterm.loadAddon(addon);
      inst.webgl = addon;
    } catch {
      inst.webgl = null;
    }
  };

  const detachWebgl = (id: string) => {
    const inst = instancesRef.current[id];
    if (!inst || !inst.webgl) return;
    const addon = inst.webgl;
    inst.webgl = null;
    try {
      addon.dispose();
    } catch {
      // ignore
    }
  };

  const fitAndSync = (id: string) => {
    if (!openRef.current) return;
    const inst = instancesRef.current[id];
    if (!inst) return;
    if (inst.container.clientWidth < 20 || inst.container.clientHeight < 20) return;
    try {
      inst.fit.fit();
      const cols = inst.xterm.cols;
      const rows = inst.xterm.rows;
      if (cols > 0 && rows > 0) {
        void termResize(id, cols, rows);
      }
    } catch {
      // ignore if hidden
    }
  };

  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);

  useEffect(() => {
    fontSizeRef.current = fontSize;
    for (const inst of Object.values(instancesRef.current)) {
      inst.xterm.options.fontSize = fontSize;
    }
    if (openRef.current && activeIdRef.current) {
      fitAndSync(activeIdRef.current);
    }
  }, [fontSize]);

  useEffect(() => {
    const raf = window.requestAnimationFrame(() => {
      const nextTheme = resolveXtermTheme(uiStyle, stageRef.current);
      for (const inst of Object.values(instancesRef.current)) {
        inst.xterm.options.theme = nextTheme;
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [uiStyle, themeName]);

  // Global PTY output & exit listeners
  useEffect(() => {
    let disposed = false;
    let unlistenOut: (() => void) | null = null;
    let unlistenExit: (() => void) | null = null;

    const setup = async () => {
      const fnOut = await onTermOutput(({ id, data }) => {
        if (closedIdsRef.current.has(id)) return;
        const inst = instancesRef.current[id];
        if (inst) {
          inst.xterm.write(data);
        } else {
          const buf = pendingOutputRef.current[id] || (pendingOutputRef.current[id] = []);
          if (buf.length >= 200) {
            buf.shift();
          }
          buf.push(data);
        }
      });
      if (disposed) {
        fnOut();
        return;
      }
      unlistenOut = fnOut;

      const fnExit = await onTermExit(({ id }) => {
        if (closedIdsRef.current.has(id)) return;
        const inst = instancesRef.current[id];
        if (inst) {
          inst.xterm.writeln("\r\n\x1b[90m[Process exited]\x1b[0m");
        }
        setTabs((prev) => prev.map((t) => (t.id === id ? { ...t, exited: true } : t)));
      });
      if (disposed) {
        fnExit();
        return;
      }
      unlistenExit = fnExit;
    };

    void setup();
    return () => {
      disposed = true;
      unlistenOut?.();
      unlistenExit?.();
    };
  }, []);

  // Dispose all terminal instances and kill backing PTYs on unmount
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      for (const [id, inst] of Object.entries(instancesRef.current)) {
        closedIdsRef.current.add(id);
        inst.webgl = null;
        inst.xterm.dispose();
        inst.container.remove();
        void termKill(id).catch(() => {});
      }
      instancesRef.current = {};
      pendingOutputRef.current = {};
    };
  }, []);

  const createTerminalTab = async (cwd: string) => {
    setSpawnError(null);
    try {
      const id = await termSpawn(cwd || undefined, 100, 22);
      if (unmountedRef.current) {
        closedIdsRef.current.add(id);
        delete pendingOutputRef.current[id];
        void termKill(id).catch(() => {});
        return;
      }

      const container = document.createElement("div");
      container.className = "terminal-instance-host";

      const xterm = new XTerm({
        cursorBlink: true,
        macOptionClickForcesSelection: true,
        fontSize: fontSizeRef.current,
        fontFamily:
          '"Cascadia Code", "JetBrains Mono", "Fira Code", Menlo, Monaco, Consolas, monospace',
        lineHeight: 1.3,
        scrollback: 5000,
        theme: resolveXtermTheme(uiStyleRef.current, stageRef.current),
      });
      const fit = new FitAddon();
      xterm.loadAddon(fit);
      xterm.onData((data) => {
        void termWrite(id, data);
      });

      // Full native terminal keyboard shortcuts (macOS & Windows/Linux)
      // All standard Ctrl+<key> combinations go directly to the PTY so vim, nano,
      // git commit --amend, less, tmux, fzf, and zsh behave identically to a native terminal.
      xterm.attachCustomKeyEventHandler((ev) => {
        if (ev.type !== "keydown") return true;
        const key = ev.key.toLowerCase();

        // Toggle Terminal Drawer (Cmd+` / Ctrl+`) -> pass through to window
        if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && (ev.key === "`" || ev.code === "Backquote")) {
          return false;
        }

        // Pass selected IDE-level shortcuts through to window without blocking Ctrl+keys needed by vim/nano/shell
        if (
          IS_MAC &&
          ev.metaKey &&
          !ev.ctrlKey &&
          !ev.altKey &&
          (key === "p" ||
            key === "," ||
            key === "b" ||
            ev.key === "\\" ||
            (ev.shiftKey && (key === "f" || key === "g")))
        ) {
          return false;
        }
        if (
          !IS_MAC &&
          ev.ctrlKey &&
          !ev.altKey &&
          (key === "," || (ev.shiftKey && (key === "p" || key === "f" || key === "g")))
        ) {
          return false;
        }

        // Clear terminal: Cmd+K / Cmd+L (macOS) or Ctrl+Shift+K / Ctrl+Shift+L (Win/Linux)
        // (Plain Ctrl+K and Ctrl+L always pass through to shell/vim/nano)
        if (
          (IS_MAC &&
            ev.metaKey &&
            !ev.ctrlKey &&
            !ev.altKey &&
            !ev.shiftKey &&
            (key === "k" || key === "l")) ||
          (!IS_MAC && ev.ctrlKey && ev.shiftKey && !ev.altKey && (key === "k" || key === "l"))
        ) {
          ev.preventDefault();
          ev.stopPropagation();
          xterm.clear();
          if (key === "l") {
            void termWrite(id, "\x0c");
          }
          return false;
        }

        // Copy: Cmd+C (macOS), Ctrl+Shift+C (Win/Linux), or Ctrl+C when text is selected (Win/Linux)
        if (
          !ev.altKey &&
          key === "c" &&
          ((IS_MAC && ev.metaKey && !ev.ctrlKey && !ev.shiftKey) ||
            (!IS_MAC && ev.ctrlKey && ev.shiftKey) ||
            (!IS_MAC && ev.ctrlKey && !ev.shiftKey && xterm.hasSelection()))
        ) {
          if (xterm.hasSelection()) {
            const sel = xterm.getSelection();
            if (sel) {
              void navigator.clipboard.writeText(sel).catch(() => {});
            }
            xterm.clearSelection();
            ev.preventDefault();
            ev.stopPropagation();
            return false;
          }
          // On macOS Cmd+C with no selection: don't send anything to PTY
          if (IS_MAC && ev.metaKey) {
            ev.preventDefault();
            ev.stopPropagation();
            return false;
          }
          return true;
        }

        // Paste: Cmd+V (macOS) or Ctrl+V / Ctrl+Shift+V (Win/Linux)
        if (
          !ev.altKey &&
          key === "v" &&
          ((IS_MAC && ev.metaKey && !ev.ctrlKey && !ev.shiftKey) ||
            (!IS_MAC && ev.ctrlKey))
        ) {
          ev.preventDefault();
          ev.stopPropagation();
          void readClipboardText()
            .then((text) => {
              if (text) xterm.paste(text);
            })
            .catch(() => {});
          return false;
        }

        // Select All: Cmd+A (macOS) or Ctrl+Shift+A (Win/Linux) — keep Ctrl+A for shell beginning-of-line
        if (
          !ev.altKey &&
          key === "a" &&
          ((IS_MAC && ev.metaKey && !ev.ctrlKey && !ev.shiftKey) ||
            (!IS_MAC && ev.ctrlKey && ev.shiftKey))
        ) {
          ev.preventDefault();
          ev.stopPropagation();
          xterm.selectAll();
          return false;
        }

        // macOS line editing & navigation shortcuts (Cmd+Backspace, Cmd+Left/Right)
        if (IS_MAC && ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey) {
          if (ev.key === "Backspace") {
            ev.preventDefault();
            ev.stopPropagation();
            void termWrite(id, "\x15");
            return false;
          }
          if (ev.key === "ArrowLeft") {
            ev.preventDefault();
            ev.stopPropagation();
            void termWrite(id, "\x01");
            return false;
          }
          if (ev.key === "ArrowRight") {
            ev.preventDefault();
            ev.stopPropagation();
            void termWrite(id, "\x05");
            return false;
          }
        }

        // Word navigation & word delete (Option/Alt + Left/Right/Backspace)
        if (ev.altKey && !ev.metaKey && !ev.ctrlKey && !ev.shiftKey) {
          if (ev.key === "ArrowLeft") {
            ev.preventDefault();
            ev.stopPropagation();
            void termWrite(id, "\x1bb");
            return false;
          }
          if (ev.key === "ArrowRight") {
            ev.preventDefault();
            ev.stopPropagation();
            void termWrite(id, "\x1bf");
            return false;
          }
          if (ev.key === "Backspace") {
            ev.preventDefault();
            ev.stopPropagation();
            void termWrite(id, "\x17");
            return false;
          }
        }

        return true;
      });

      for (const [otherId, other] of Object.entries(instancesRef.current)) {
        other.container.style.display = "none";
        detachWebgl(otherId);
      }
      const inst: TermInstance = { xterm, fit, webgl: null, container };
      instancesRef.current[id] = inst;
      if (stageRef.current && openRef.current) {
        container.style.display = "block";
        stageRef.current.appendChild(container);
        xterm.open(container);
        attachWebgl(id);
        window.requestAnimationFrame(() => fitAndSync(id));
      } else {
        container.style.display = "none";
      }

      const buffered = pendingOutputRef.current[id];
      if (buffered && buffered.length > 0) {
        for (const chunk of buffered) xterm.write(chunk);
        delete pendingOutputRef.current[id];
      }

      const label = cwd ? pathBasename(cwd) || "shell" : "shell";
      const newTab: TermTab = { id, title: label, cwd, exited: false };
      tabsRef.current = [...tabsRef.current, newTab];
      setTabs((prev) => [...prev, newTab]);
      activeIdRef.current = id;
      setActiveId(id);
    } catch (err) {
      if (!unmountedRef.current) {
        setSpawnError(String(err));
      }
    }
  };

  // Auto-spawn first terminal when opened for the first time
  useEffect(() => {
    if (open && tabsRef.current.length === 0 && !isSpawningRef.current) {
      isSpawningRef.current = true;
      void createTerminalTab(workspaceDir).finally(() => {
        isSpawningRef.current = false;
      });
    }
  }, [open]);

  // Show active terminal container, hide others, manage single active WebGL context, fit & focus
  useEffect(() => {
    if (!open) {
      for (const id of Object.keys(instancesRef.current)) {
        detachWebgl(id);
      }
      return;
    }
    for (const [id, inst] of Object.entries(instancesRef.current)) {
      const isCur = id === activeId;
      inst.container.style.display = isCur ? "block" : "none";
      if (!isCur) {
        detachWebgl(id);
        continue;
      }
      if (stageRef.current && !inst.container.parentElement) {
        stageRef.current.appendChild(inst.container);
        inst.xterm.open(inst.container);
      }
      attachWebgl(id);
    }
    if (activeId) {
      const timer = setTimeout(() => {
        fitAndSync(activeId);
        instancesRef.current[activeId]?.xterm.focus();
      }, 30);
      return () => clearTimeout(timer);
    }
  }, [open, activeId, height]);

  // Fit active terminal on window resize AND container resize (sidebar toggle / pane drag)
  useEffect(() => {
    if (!open) return;
    let rafId = 0;
    let throttleTimer: number | null = null;
    const scheduleImmediateFit = () => {
      if (throttleTimer !== null) {
        window.clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        if (activeIdRef.current) fitAndSync(activeIdRef.current);
      });
    };
    const scheduleFit = () => {
      if (document.body.classList.contains("pane-resizing")) {
        if (throttleTimer !== null) return;
        throttleTimer = window.setTimeout(() => {
          throttleTimer = null;
          if (activeIdRef.current) fitAndSync(activeIdRef.current);
        }, 90);
        return;
      }
      scheduleImmediateFit();
    };
    window.addEventListener("resize", scheduleFit);
    window.addEventListener("matchbox-pane-resize-end", scheduleImmediateFit);
    let ro: ResizeObserver | null = null;
    if (stageRef.current && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(scheduleFit);
      ro.observe(stageRef.current);
    }
    return () => {
      window.removeEventListener("resize", scheduleFit);
      window.removeEventListener("matchbox-pane-resize-end", scheduleImmediateFit);
      ro?.disconnect();
      if (rafId) window.cancelAnimationFrame(rafId);
      if (throttleTimer !== null) window.clearTimeout(throttleTimer);
    };
  }, [open]);

  const closeTerminalTab = (id: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    closedIdsRef.current.add(id);
    delete pendingOutputRef.current[id];
    const inst = instancesRef.current[id];
    if (inst) {
      inst.webgl = null;
      inst.xterm.dispose();
      inst.container.remove();
      delete instancesRef.current[id];
    }
    void termKill(id).catch(() => {});

    const next = tabsRef.current.filter((t) => t.id !== id);
    tabsRef.current = next;
    setTabs(next);
    if (activeIdRef.current === id) {
      const nextActive = next[next.length - 1]?.id || "";
      activeIdRef.current = nextActive;
      setActiveId(nextActive);
    }
    if (next.length === 0) {
      onClose();
    }
  };

  const clearActiveTerminal = () => {
    if (!activeId) return;
    instancesRef.current[activeId]?.xterm.clear();
  };

  return (
    <div
      className="terminal-drawer"
      style={{
        height: open ? `var(--terminal-drawer-height, ${height}px)` : "0px",
        display: open ? "flex" : "none",
      }}
    >
      <div
        className="terminal-resizer"
        onMouseDown={onStartResize}
        title="Kéo để thay đổi chiều cao Terminal"
      />
      <div className="terminal-header">
        <div className="terminal-tabs">
          <span className="terminal-header-label">
            <TerminalIcon size={12} />
            <span>TERMINAL</span>
          </span>
          {tabs.map((t, idx) => (
            <div
              key={t.id}
              className={`terminal-tab ${t.id === activeId ? "active" : ""}`}
              onClick={() => setActiveId(t.id)}
              title={t.cwd || t.title}
            >
              <span className={`terminal-tab-dot ${t.exited ? "exited" : ""}`} />
              <span>
                {t.title} #{idx + 1}
              </span>
              <button
                type="button"
                className="terminal-tab-close"
                onClick={(e) => closeTerminalTab(t.id, e)}
                title="Đóng terminal"
              >
                <X size={10} />
              </button>
            </div>
          ))}
        </div>
        <div className="terminal-actions">
          <button
            type="button"
            className="icon-btn"
            onClick={() => void createTerminalTab(workspaceDir)}
            title="Mở thêm tab Terminal mới"
          >
            <Plus size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={clearActiveTerminal}
            title={`Xoá màn hình Terminal (${IS_MAC ? "⌘K" : "Ctrl+K"})`}
          >
            <Trash2 size={12} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            title="Ẩn Terminal (Ctrl+`)"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {spawnError && <div className="terminal-error">{spawnError}</div>}
      <div
        className="terminal-stage"
        ref={stageRef}
        onMouseDown={(e) => {
          if (e.target === stageRef.current && activeIdRef.current) {
            instancesRef.current[activeIdRef.current]?.xterm.focus();
          }
        }}
      />
    </div>
  );
});
