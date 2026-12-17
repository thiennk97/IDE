import React, { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { SymbolDefinition } from "../lib/tauri";
import { FileIcon } from "./FileIcon";
import { pathBasename } from "../lib/pathUtils";

interface DefinitionPickerModalProps {
  symbol: string | null;
  definitions: SymbolDefinition[];
  onClose: () => void;
  onSelect: (path: string, line: number) => void;
}

export const DefinitionPickerModal: React.FC<DefinitionPickerModalProps> = ({
  symbol,
  definitions,
  onClose,
  onSelect,
}) => {
  const [selectedIdx, setSelectedIdx] = useState(0);
  const selectedIdxRef = useRef(0);
  selectedIdxRef.current = selectedIdx;

  useEffect(() => {
    setSelectedIdx(0);
  }, [symbol, definitions]);

  useEffect(() => {
    if (!symbol || definitions.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIdx((i) => Math.min(i + 1, definitions.length - 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIdx((i) => Math.max(i - 1, 0));
      } else if (e.key === "Enter") {
        const item = definitions[selectedIdxRef.current];
        if (item) {
          e.preventDefault();
          onSelect(item.path, item.line);
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [symbol, definitions, onClose, onSelect]);

  if (!symbol || definitions.length === 0) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="def-picker-modal" onClick={(e) => e.stopPropagation()}>
        <div className="def-picker-header">
          <span>
            Definitions for <strong>{symbol}</strong> ({definitions.length})
          </span>
          <button type="button" className="icon-btn" onClick={onClose}>
            <X size={13} />
          </button>
        </div>
        <div className="def-picker-list">
          {definitions.map((d, idx) => {
            const base = pathBasename(d.relPath) || d.relPath;
            return (
              <div
                key={`${d.path}:${d.line}:${idx}`}
                className={`def-picker-item ${idx === selectedIdx ? "selected" : ""}`}
                onMouseEnter={() => setSelectedIdx(idx)}
                onClick={() => {
                  onSelect(d.path, d.line);
                  onClose();
                }}
              >
                <div className="def-picker-top">
                  <FileIcon name={base} size={13} />
                  <span className="def-picker-path">{d.relPath}</span>
                  <span className="def-picker-line">:{d.line}</span>
                </div>
                <div className="def-picker-code">{d.text}</div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
