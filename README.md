# MatchBoxIDE

Lightweight Sublime-inspired desktop IDE (Tauri 2 + CodeMirror 6) with **Git Source Control**, **LSP (`ruby-lsp` / `typescript-language-server`)**, and native **Antigravity ACP (`agy acp`) / Codex / Claude** parallel multi-thread agent integration — works on both **macOS** and **Windows**.

## Run in Development
```bash
npm install
npm run tauri:dev
```

## Build & Package

### macOS (`.app` & `.dmg`)
```bash
npm run release:mac
```
Output: `MatchBoxIDE_0.1.0_aarch64.dmg` (and `src-tauri/target/release/bundle/dmg/`).

### Windows (`.exe` NSIS Installer)
```bash
npm run release:win
```
Output: `src-tauri/target/release/bundle/nsis/MatchBoxIDE_0.1.0_x64-setup.exe` (copied to `MatchBoxIDE_0.1.0_x64-setup.exe`).

### Automated Cross-Platform Build (macOS + Windows)
GitHub Actions workflow [`.github/workflows/build.yml`](.github/workflows/build.yml) builds both macOS (`.dmg`) and Windows (`-setup.exe` / `.msi`) on `v*` tags or manual workflow dispatch.

## Keyboard Shortcuts
- `Cmd+P` / `Ctrl+P`: Goto Anything (fuzzy file open, supports `file:line`)
- `Cmd+Shift+F` / `Ctrl+Shift+F`: Ripgrep search across workspace
- `Cmd+Shift+G` / `Ctrl+Shift+G`: Open Git Source Control & Diff panel
- `Cmd+S` / `Ctrl+S`: Save active file
- `Cmd+W` / `Ctrl+W`: Close active tab
- `Cmd+D` / `Ctrl+D`: Multi-cursor select next occurrence
- `Cmd+/` / `Ctrl+/`: Toggle comment
- `F12` or `Cmd+Click` / `Ctrl+Click`: Go to Definition (LSP)
- `Cmd+I` / `Ctrl+I`: Inline Antigravity prompt on active line / selection
- `Cmd+B` / `Ctrl+B`: Toggle left sidebar (Files / Search / Git)
- `Cmd+L` / `Ctrl+L`: Attach active file/line to Agent sidebar
- `Ctrl+-` / `Ctrl+Shift+-` (macOS) or `Alt+Left` / `Alt+Right` (Windows): Navigate Back / Forward
