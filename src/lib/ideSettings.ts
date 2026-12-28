import type { EditorThemeName } from "./languages";
import { DEFAULT_ICON_PACK_ID } from "./iconPacks";

export interface IdeSettings {
  themeName: EditorThemeName;
  iconPackId: string;
  editorFontSize: number;
  sidebarFontSize: number;
  chatFontSize: number;
  terminalFontSize: number;
  tabSize: 2 | 4;
  wordWrap: boolean;
  autoSaveOnBlur: boolean;
  ensureNewlineAtEofOnSave: boolean;
  trimTrailingWhitespaceOnSave: boolean;
  autoApproveAgent: boolean;
}

export const DEFAULT_IDE_SETTINGS: IdeSettings = {
  themeName: "mariana",
  iconPackId: DEFAULT_ICON_PACK_ID,
  editorFontSize: 14,
  sidebarFontSize: 13.5,
  chatFontSize: 14.5,
  terminalFontSize: 13,
  tabSize: 2,
  wordWrap: false,
  autoSaveOnBlur: true,
  ensureNewlineAtEofOnSave: true,
  trimTrailingWhitespaceOnSave: false,
  autoApproveAgent: true,
};

export type SettingsTab = "general" | "packages" | "mcp" | "plugins" | "setup";
