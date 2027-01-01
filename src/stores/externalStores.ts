import { useSyncExternalStore } from "react";
import type { GitLineHunk, LspDiagnostic } from "../lib/tauri";
import type { GitDecorStatus } from "../components/FileTree";
import { isMac } from "../lib/pathUtils";
import { EMPTY_DIAGNOSTICS, EMPTY_HUNKS, type ProjectGitState } from "../app/appUtils";

export function lookupGitDecorFromSnapshot(
  byProject: Record<string, ProjectGitState>,
  absPath: string
): GitDecorStatus | undefined {
  const lower = isMac ? "" : absPath.toLowerCase();
  for (const st of Object.values(byProject)) {
    const direct = st.fileMap[absPath];
    if (direct) return direct;
    if (!isMac) {
      for (const [k, v] of Object.entries(st.fileMap)) {
        if (k.toLowerCase() === lower) return v;
      }
    }
  }
  return undefined;
}

export function mergeGitFileMapFromSnapshot(
  byProject: Record<string, ProjectGitState>
): Record<string, GitDecorStatus> {
  const out: Record<string, GitDecorStatus> = {};
  for (const st of Object.values(byProject)) {
    for (const [k, v] of Object.entries(st.fileMap)) {
      out[k] = v;
    }
  }
  return out;
}

export interface GitStoreSnapshot {
  byProject: Record<string, ProjectGitState>;
  hunksByPath: Record<string, GitLineHunk[]>;
}

export interface GitStore {
  get: () => GitStoreSnapshot;
  setByProject: (next: Record<string, ProjectGitState>) => void;
  setFileHunks: (path: string, hunks: GitLineHunk[]) => void;
  removeHunksWhere: (predicate: (path: string) => boolean) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createGitStore(): GitStore {
  let state: GitStoreSnapshot = {
    byProject: {},
    hunksByPath: {},
  };
  const listeners = new Set<() => void>();
  const notify = () => {
    listeners.forEach((l) => l());
  };

  return {
    get: () => state,
    setByProject: (next) => {
      if (state.byProject === next) return;
      state = { ...state, byProject: next };
      notify();
    },
    setFileHunks: (path, hunks) => {
      if (state.hunksByPath[path] === hunks) return;
      state = {
        ...state,
        hunksByPath: { ...state.hunksByPath, [path]: hunks },
      };
      notify();
    },
    removeHunksWhere: (predicate) => {
      let changed = false;
      const nextHunks: Record<string, GitLineHunk[]> = {};
      for (const [k, v] of Object.entries(state.hunksByPath)) {
        if (predicate(k)) {
          changed = true;
        } else {
          nextHunks[k] = v;
        }
      }
      if (!changed) return;
      state = { ...state, hunksByPath: nextHunks };
      notify();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function useGitStore<T>(
  store: GitStore,
  selector: (snap: GitStoreSnapshot) => T
): T {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.get()),
    () => selector(store.get())
  );
}

export function useGitHunksForPath(store: GitStore, path: string | null): GitLineHunk[] {
  return useSyncExternalStore(
    store.subscribe,
    () => (path ? store.get().hunksByPath[path] || EMPTY_HUNKS : EMPTY_HUNKS),
    () => (path ? store.get().hunksByPath[path] || EMPTY_HUNKS : EMPTY_HUNKS)
  );
}

export interface DiagnosticsStore {
  get: () => Record<string, LspDiagnostic[]>;
  setFileDiagnostics: (path: string, diags: LspDiagnostic[]) => void;
  replaceAll: (next: Record<string, LspDiagnostic[]>) => void;
  clearAll: () => void;
  subscribe: (listener: () => void) => () => void;
}

export function createDiagnosticsStore(): DiagnosticsStore {
  let state: Record<string, LspDiagnostic[]> = {};
  const listeners = new Set<() => void>();
  const notify = () => {
    listeners.forEach((l) => l());
  };

  return {
    get: () => state,
    setFileDiagnostics: (path, diags) => {
      if (state[path] === diags) return;
      state = { ...state, [path]: diags };
      notify();
    },
    replaceAll: (next) => {
      if (state === next) return;
      state = next;
      notify();
    },
    clearAll: () => {
      if (Object.keys(state).length === 0) return;
      state = {};
      notify();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function useDiagnosticsForPath(
  store: DiagnosticsStore,
  path: string | null
): LspDiagnostic[] {
  return useSyncExternalStore(
    store.subscribe,
    () => (path ? store.get()[path] || EMPTY_DIAGNOSTICS : EMPTY_DIAGNOSTICS),
    () => (path ? store.get()[path] || EMPTY_DIAGNOSTICS : EMPTY_DIAGNOSTICS)
  );
}
