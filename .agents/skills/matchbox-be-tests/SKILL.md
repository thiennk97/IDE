---
name: matchbox-be-tests
description: >-
  Mandatory local regression test workflow for MatchBoxIDE. Always activate when
  adding, modifying, or fixing any backend (src-tauri/) or frontend (src/) feature
  in this repository: run the full local Rust backend spec suite (`npm run test:be`)
  and frontend type-check/build (`npm run build`), and add regression specs in
  `src-tauri/tests/` for every new backend behavior or bug fix.
---

# MatchBoxIDE Regression Testing Skill (RSpec-Style BE Suite)

Whenever you implement a new feature, refactor, or fix a bug in MatchBoxIDE, you **MUST** verify that no existing functionality regressed before finishing your task.

## 1. Mandatory Verification Commands (Local Only)

Run these commands from the repository root (`C:\Users\admin\Documents\IDE` or workspace root):

```bash
# Run the full Rust backend unit + integration spec suite
npm run test:be

# Run frontend TypeScript check + Vite bundle check
npm run build
```

> On Windows PowerShell where `npm.ps1` execution policy is restricted, invoke `npm.cmd run test:be` and `npm.cmd run build` (or `node scripts/test-be.mjs` directly).
> `scripts/test-be.mjs` automatically puts WinLibs `mingw64/bin` ahead of any conflicting `LLVM-MinGW` toolchain on Windows and runs `cargo test --lib --tests` in `src-tauri/`.

### Running a Single Spec File or Test Example (like `rspec spec/...`)

```bash
# Run one integration spec file
npm run test:be -- --test git_ops_spec
npm run test:be -- --test fs_ops_spec
npm run test:be -- --test acp_spec
npm run test:be -- --test mcp_packages_spec
npm run test:be -- --test watcher_lsp_spec

# Filter by test name
npm run test:be -- selective_rollback
```

## 2. Backend Spec Suite Layout (`src-tauri/tests/`)

- `src-tauri/tests/support/mod.rs` — Isolated `TempWorkspace` and `TempGitRepo` fixtures (never mutate the user's real `~/.matchbox-ide`, `~/.claude`, `~/.codex`, or live project repos).
- `src-tauri/tests/git_ops_spec.rs` — Git status/changed files (`-z`, UTF-8, spaces, monorepo subfolders), stage/unstage/discard/commit, live in-memory Git gutter + EOF newline + commit OID cache invalidation, line blame, commit diff, checkpoints & selective rollback.
- `src-tauri/tests/fs_ops_spec.rs` — File CRUD & `mtime`, binary/image base64, `WalkParallel` workspace file listing (gitignored included, `node_modules`/`.git` skipped), whole-word/glob/regex workspace search, and Go-to-Definition source ranking.
- `src-tauri/tests/acp_spec.rs` — Session title sanitization (`[Focus project: ...]`, `[MatchBox Context]`, `@[file:L1-L10]`), workspace & `$HOME` umbrella filtering, Claude/Codex/AGY auth/quota/tool/plan parsers, base64 & attachment helpers.
- `src-tauri/tests/mcp_packages_spec.rs` — JSON & Codex TOML MCP sync (preserving unrelated user keys), drop-in MCP & plugin scanning, isolated `settings.json` load/save, JSONC stripping & theme package import.
- `src-tauri/tests/watcher_lsp_spec.rs` — Watcher path classification (`.git/HEAD`, `packed-refs`, ignored dirs), `content_overflow` (>64 modified files), external `.git` watching for monorepos, LSP URI/diagnostics/locations/completion, streaming PTY UTF-8 decoding, and deps command env scrubbing + bounded line reader.

## 3. Rules for New Features & Bug Fixes

1. **Always add a regression spec** in the corresponding `src-tauri/tests/*_spec.rs` file (or a new `<feature>_spec.rs`) whenever you add or fix backend behavior.
2. **Keep tests isolated & deterministic**: always use `TempWorkspace` / `TempGitRepo` (`tempfile::TempDir`). Never call live AI CLIs or modify user home configs.
3. **Keep `#[tauri::command]` wrappers thin**: when adding a command that takes `tauri::State<'_, T>`, expose a `pub async fn <name>_with_state(state: &T, ...)` helper so integration specs can test it directly.
4. **Always run the full suite (`npm run test:be`) before reporting done** — passing only a single filtered test is not enough.
