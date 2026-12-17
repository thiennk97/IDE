import React, { useEffect, useState } from "react";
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

export const GitPanel: React.FC<GitPanelProps> = ({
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

  const loadFiles = async () => {
    if (!rootPath) return;
    try {
      const list = await gitChangedFiles(rootPath);
      setFiles(list);
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  };

  useEffect(() => {
    void loadFiles();
  }, [rootPath, refreshTrigger]);

  const stagedFiles = files.filter((f) => f.staged);
  const unstagedFiles = files.filter((f) => f.unstaged || f.untracked);

  const runAction = async (fn: () => Promise<unknown>, toast?: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await loadFiles();
      onGitMutated(toast);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCommit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!commitMsg.trim()) return;
    await runAction(async () => {
      await gitCommit(rootPath, commitMsg);
      setCommitMsg("");
    }, "Committed changes");
  };

  const statusTag = (f: GitChangedFile, isStaged: boolean) => {
    if (f.untracked) return "U";
    return isStaged ? f.indexStatus : f.worktreeStatus;
  };

  return (
    <div className="git-panel">
      <form className="git-commit-box" onSubmit={handleCommit}>
        <textarea
          className="git-commit-input"
          rows={2}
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
                  className="icon-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    void runAction(() => gitUnstageFile(rootPath, f.path));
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
                  className="icon-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (window.confirm(`Discard changes in ${f.path}?`)) {
                      void runAction(
                        () => gitDiscardFile(rootPath, f.path, f.untracked),
                        `Discarded ${base}`
                      );
                    }
                  }}
                  title="Discard Changes"
                >
                  <RotateCcw size={12} />
                </button>
                <button
                  className="icon-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    void runAction(() => gitStageFile(rootPath, f.path));
                  }}
                  title="Stage"
                >
                  <Plus size={12} />
                </button>
              </div>
            </div>
          );
        })}

        {files.length === 0 && (
          <div className="tree-muted">Working tree clean</div>
        )}
      </div>
    </div>
  );
};
