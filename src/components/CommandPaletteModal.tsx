import React, { useEffect, useMemo, useRef, useState } from "react";
import { Command, Search } from "lucide-react";

export interface PaletteCommand {
  id: string;
  label: string;
  category: string;
  shortcut?: string;
  keywords?: string;
  action: () => void;
}

interface CommandPaletteModalProps {
  open: boolean;
  commands: PaletteCommand[];
  onClose: () => void;
}

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  open,
  commands,
  onClose,
}) => {
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setSelectedIdx(0);
      setTimeout(() => inputRef.current?.focus(), 15);
    }
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    const tokens = q.split(/\s+/).filter(Boolean);
    return commands.filter((cmd) => {
      const hay = `${cmd.category} ${cmd.label} ${cmd.keywords || ""}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }, [commands, query]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  if (!open) return null;

  const runCommand = (cmd: PaletteCommand) => {
    onClose();
    cmd.action();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIdx((i) => Math.min(i + 1, Math.max(0, filtered.length - 1)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter" && filtered[selectedIdx]) {
      e.preventDefault();
      runCommand(filtered[selectedIdx]);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="command-palette-modal" onClick={(e) => e.stopPropagation()}>
        <div className="command-palette-input-wrap">
          <Command size={14} className="accent-icon" />
          <input
            ref={inputRef}
            className="command-palette-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="Command Palette — gõ tên lệnh, theme, cài đặt..."
          />
          <Search size={13} className="muted-icon" />
        </div>
        <div className="command-palette-list">
          {filtered.map((cmd, idx) => (
            <button
              key={cmd.id}
              type="button"
              className={`command-palette-item ${idx === selectedIdx ? "selected" : ""}`}
              onMouseEnter={() => setSelectedIdx(idx)}
              onClick={() => runCommand(cmd)}
            >
              <span className="command-palette-cat">{cmd.category}</span>
              <span className="command-palette-label">{cmd.label}</span>
              {cmd.shortcut && <kbd className="command-palette-kbd">{cmd.shortcut}</kbd>}
            </button>
          ))}
          {filtered.length === 0 && (
            <div className="quick-open-empty">Không tìm thấy lệnh phù hợp</div>
          )}
        </div>
      </div>
    </div>
  );
};
