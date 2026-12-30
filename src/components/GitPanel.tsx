import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  FileCode2,
  GitCommit,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import {
  confirmDialog,
  gitChangedFiles,
  gitCommit,
  gitDiscardFile,
  gitStageAll,
  gitStageFile,
  gitUnstageFile,
  type GitChangedFile,
} from "../lib/tauri";
import { FileIcon } from "./FileIcon";
import { MOD_LABEL, pathBasename } from "../lib/pathUtils";

interface GitPanelProps {
  rootPath: string;
  refreshTrigger: number;
  onSelectDiff: (relPath: string, absPath: string, staged: boolean) => void;
  onOpenFile: (absPath: string) => void;
  onGitMutated: (toastMsg?: string) => void;
}

function statusTag(f: GitChangedFile, isStaged: boolean): string {
  if (f.untracked) return "U";
  return isStaged ? f.indexStatus : f.worktreeStatus;
}

interface GitChangedListsProps {
  stagedFiles: GitChangedFile[];
  unstagedFiles: GitChangedFile[];
  totalFiles: number;
  busy: boolean;
  onSelectDiff: (relPath: string, absPath: string, staged: boolean) => void;
  onOpenFile: (absPath: string) => void;
  onUnstage: (relPath: string) => void;
  onDiscard: (relPath: string, untracked: boolean, base: string) => void;
  onStage: (relPath: string) => void;
}

const GitChangedLists: React.FC<GitChangedListsProps> = React.memo(
  ({
    stagedFiles,
    unstagedFiles,
    totalFiles,
    busy,
    onSelectDiff,
    onOpenFile,
    onUnstage,
    onDiscard,
    onStage,
  }) => {
    return (
      <div className="git-lists">
        <div className="git-section-title">Staged Changes ({stagedFiles.length})</div>
        {stagedFiles.map((f) => {
          const base = pathBasename(f.path) || f.path;
          return (
            <div
              key={`staged-${f.path}`}
              className="git-row"
              onClick={() => onSelectDiff(f.path, f.absPath, true)}
              title={f.path}
            >
              <FileIcon name={base} size={13} />
              <span className="git-file-label git-staged">{base}</span>
              <span className="git-status-badge staged">{statusTag(f, true)}</span>
              <div className="git-row-actions">
                <button
                  type="button"
                  className="icon-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenFile(f.absPath);
                  }}
                  title="Open File"
                >
                  <FileCode2 size={12} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  disabled={busy}
                  onClick={(e) => {
                    e.stopPropagation();
                    onUnstage(f.path);
                  }}
                  title="Unstage"
                >
                  <Minus size={12} />
                </button>
              </div>
            </div>
          );
        })}

        <div className="git-section-title">Changes ({unstagedFiles.length})</div>
        {unstagedFiles.map((f) => {
          const base = pathBasename(f.path) || f.path;
          return (
            <div
              key={`unstaged-${f.path}`}
              className="git-row"
              onClick={() => onSelectDiff(f.path, f.absPath, false)}
              title={f.path}
            >
              <FileIcon name={base} size={13} />
              <span className={`git-file-label ${f.untracked ? "git-untracked" : "git-modified"}`}>
                {base}
              </span>
              <span className={`git-status-badge ${f.untracked ? "untracked" : "modified"}`}>
                {statusTag(f, false)}
              </span>
              <div className="git-row-actions">
                <button
                  type="button"
                  className="icon-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenFile(f.absPath);
                  }}
                  title="Open File"
                >
                  <FileCode2 size={12} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  disabled={busy}
                  onClick={(e) => {
                    e.stopPropagation();
                    onDiscard(f.path, f.untracked, base);
                  }}
                  title="Discard Changes"
                >
                  <RotateCcw size={12} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  disabled={busy}
                  onClick={(e) => {
                    e.stopPropagation();
                    onStage(f.path);
                  }}
                  title="Stage"
                >
                  <Plus size={12} />
                </button>
              </div>
            </div>
          );
        })}

        {totalFiles === 0 && <div className="tree-muted">Working tree clean</div>}
      </div>
    );
  }
);

export const GitPanel: React.FC<GitPanelProps> = React.memo(({
  rootPath,
  refreshTrigger,
  onSelectDiff,
  onOpenFile,
  onGitMutated,
}) => {
  const [files, setFiles] = useState<GitChangedFile[]>([]);
  const [commitMsg, setCommitMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const loadReqIdRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadReqIdRef.current += 1;
    };
  }, []);

  const loadFiles = useCallback(async () => {
    if (!rootPath) return;
    const reqId = ++loadReqIdRef.current;
    try {
      const list = await gitChangedFiles(rootPath);
      if (!mountedRef.current || reqId !== loadReqIdRef.current) return;
      setFiles(list);
      setError(null);
    } catch (err) {
      if (!mountedRef.current || reqId !== loadReqIdRef.current) return;
      setError(String(err));
    }
  }, [rootPath]);

  useEffect(() => {
    void loadFiles();
    return () => {
      loadReqIdRef.current += 1;
    };
  }, [rootPath, refreshTrigger, loadFiles]);

  const stagedFiles = useMemo(() => files.filter((f) => f.staged), [files]);
  const unstagedFiles = useMemo(() => files.filter((f) => f.unstaged || f.untracked), [files]);

  const runAction = useCallback(
    async (fn: () => Promise<unknown>, toast?: string) => {
      setBusy(true);
      setError(null);
      try {
        await fn();
        await loadFiles();
        if (mountedRef.current) {
          onGitMutated(toast);
        }
      } catch (err) {
        if (mountedRef.current) {
          setError(String(err));
        }
      } finally {
        if (mountedRef.current) {
          setBusy(false);
        }
      }
    },
    [loadFiles, onGitMutated]
  );

  const handleCommit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !commitMsg.trim() || stagedFiles.length === 0) return;
    await runAction(async () => {
      await gitCommit(rootPath, commitMsg);
      if (mountedRef.current) {
        setCommitMsg("");
      }
    }, "Committed changes");
  };

  const handleUnstage = useCallback(
    (relPath: string) => {
      void runAction(() => gitUnstageFile(rootPath, relPath));
    },
    [rootPath, runAction]
  );

  const handleDiscard = useCallback(
    (relPath: string, untracked: boolean, base: string) => {
      void (async () => {
        const confirmed = await confirmDialog(`Discard changes in ${relPath}?`, {
          title: "Discard Changes",
          kind: "warning",
          okLabel: "Discard",
          cancelLabel: "Cancel",
        });
        if (confirmed) {
          await runAction(() => gitDiscardFile(rootPath, relPath, untracked), `Discarded ${base}`);
        }
      })();
    },
    [rootPath, runAction]
  );

  const handleStage = useCallback(
    (relPath: string) => {
      void runAction(() => gitStageFile(rootPath, relPath));
    },
    [rootPath, runAction]
  );

  return (
    <div className="git-panel">
      <form className="git-commit-box" onSubmit={handleCommit}>
        <textarea
          className="git-commit-input"
          rows={2}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          value={commitMsg}
          onChange={(e) => setCommitMsg(e.target.value)}
          placeholder={`Commit message (${MOD_LABEL}+Enter to commit)`}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              void handleCommit(e);
            }
          }}
        />
        <div className="git-commit-actions">
          <button
            type="submit"
            className="git-btn primary"
            disabled={busy || !commitMsg.trim() || stagedFiles.length === 0}
          >
            <GitCommit size={13} />
            <span>Commit ({stagedFiles.length})</span>
          </button>
          <button
            type="button"
            className="git-btn"
            disabled={busy || unstagedFiles.length === 0}
            onClick={() => runAction(() => gitStageAll(rootPath), "Staged all changes")}
            title="Stage All"
          >
            <Check size={13} />
            <span>Stage All</span>
          </button>
          <button
            type="button"
            className="icon-btn ml-auto"
            onClick={() => void loadFiles()}
            title="Refresh Git Status"
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </form>

      {error && <div className="git-error">{error}</div>}

      <GitChangedLists
        stagedFiles={stagedFiles}
        unstagedFiles={unstagedFiles}
        totalFiles={files.length}
        busy={busy}
        onSelectDiff={onSelectDiff}
        onOpenFile={onOpenFile}
        onUnstage={handleUnstage}
        onDiscard={handleDiscard}
        onStage={handleStage}
      />
    </div>
  );
});
