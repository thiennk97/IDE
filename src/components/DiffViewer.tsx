import React from "react";
import { FileCode2, X } from "lucide-react";

interface DiffViewerProps {
  relPath: string;
  absPath: string;
  staged: boolean;
  diffText: string;
  onOpenFile: (absPath: string) => void;
  onClose: () => void;
}

export const DiffViewer: React.FC<DiffViewerProps> = ({
  relPath,
  absPath,
  staged,
  diffText,
  onOpenFile,
  onClose,
}) => {
  const lines = diffText ? diffText.split("\n") : [];

  return (
    <div className="diff-viewer">
      <div className="diff-header">
        <div className="diff-title">
          <span className={`diff-pill ${staged ? "staged" : "working"}`}>
            {staged ? "STAGED DIFF" : "WORKING DIFF"}
          </span>
          <span className="diff-path">{relPath}</span>
        </div>
        <div className="diff-actions">
          <button className="topbar-btn" onClick={() => onOpenFile(absPath)}>
            <FileCode2 size={13} />
            <span>Open File</span>
          </button>
          <button className="icon-btn" onClick={onClose} title="Close Diff">
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="diff-body">
        {lines.length === 0 ? (
          <div className="tree-muted">No diff output for this file.</div>
        ) : (
          lines.map((line, i) => {
            let cls = "diff-line";
            if (line.startsWith("+++") || line.startsWith("---")) cls += " meta";
            else if (line.startsWith("@@")) cls += " hunk";
            else if (line.startsWith("+")) cls += " add";
            else if (line.startsWith("-")) cls += " del";
            return (
              <div key={i} className={cls}>
                <span className="diff-line-no">{i + 1}</span>
                <span className="diff-line-text">{line || " "}</span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
