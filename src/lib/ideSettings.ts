import type { EditorThemeName } from "./languages";
import { DEFAULT_ICON_PACK_ID } from "./iconPacks";

export type UiStyle = "classic" | "modern";

export interface IdeSettings {
  themeName: EditorThemeName;
  iconPackId: string;
  uiStyle: UiStyle;
  editorFontSize: number;
  sidebarFontSize: number;
  chatFontSize: number;
  terminalFontSize: number;
  tabSize: 2 | 4;
  wordWrap: boolean;
  rulerEnabled: boolean;
  rulerColumn: number;
  autoComplete: boolean;
  autoCompleteOnTyping: boolean;
  autoCompleteDelayMs: number;
  autoCompleteMaxRendered: number;
  autoSaveOnBlur: boolean;
  ensureNewlineAtEofOnSave: boolean;
  trimTrailingWhitespaceOnSave: boolean;
  autoApproveAgent: boolean;
}

export const DEFAULT_IDE_SETTINGS: IdeSettings = {
  themeName: "mariana",
  iconPackId: DEFAULT_ICON_PACK_ID,
  uiStyle: "modern",
  editorFontSize: 14,
  sidebarFontSize: 11,
  chatFontSize: 14.5,
  terminalFontSize: 13,
  tabSize: 2,
  wordWrap: false,
  rulerEnabled: false,
  rulerColumn: 120,
  autoComplete: true,
  autoCompleteOnTyping: true,
  autoCompleteDelayMs: 120,
  autoCompleteMaxRendered: 100,
  autoSaveOnBlur: true,
  ensureNewlineAtEofOnSave: true,
  trimTrailingWhitespaceOnSave: false,
  autoApproveAgent: true,
};

export type SettingsTab = "general" | "packages" | "mcp" | "plugins" | "setup" | "guide";
