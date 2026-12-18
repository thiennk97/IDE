import type { CustomPackageFile } from "./tauri";

export interface CustomEditorPalette {
  bg: string;
  fg: string;
  activeLine: string;
  selection: string;
  caret: string;
  gutterFg: string;
  gutterActiveFg: string;
  panelBg: string;
  border: string;
  tooltipBg: string;
  indentGuide: string;
  indentGuideActive: string;
}

export interface CustomSyntaxPalette {
  keyword: string;
  function: string;
  type: string;
  property: string;
  variable: string;
  self: string;
  atom: string;
  number: string;
  bool: string;
  string: string;
  regexp: string;
  operator: string;
  punctuation: string;
  comment: string;
  meta: string;
  tag: string;
  attribute: string;
  label: string;
  deleted: string;
  invalid: string;
}

export interface ParsedCustomTheme {
  id: string;
  label: string;
  fileName: string;
  path: string;
  dark: boolean;
  swatches: [string, string, string];
  uiVars: Record<string, string>;
  editor: CustomEditorPalette;
  syntax: CustomSyntaxPalette;
}

export const MANAGED_UI_CSS_VARS = [
  "--bg-chrome",
  "--bg-tabbar",
  "--bg-sidebar",
  "--bg-editor",
  "--bg-elevated",
  "--bg-hover",
  "--bg-active",
  "--border",
  "--border-light",
  "--text",
  "--text-muted",
  "--accent",
  "--accent-strong",
  "--blue",
  "--green",
  "--cyan",
  "--red",
  "--yellow",
] as const;

function asStr(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function asObj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function parseHexRgb(color: string): [number, number, number] | null {
  const m = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (!m) return null;
  const h = m[1];
  if (h.length === 3) {
    return [
      parseInt(h[0] + h[0], 16),
      parseInt(h[1] + h[1], 16),
      parseInt(h[2] + h[2], 16),
    ];
  }
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function mixHex(base: string, target: string, ratio: number): string {
  const a = parseHexRgb(base);
  const b = parseHexRgb(target);
  if (!a || !b) return base;
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  const r = clamp(a[0] + (b[0] - a[0]) * ratio);
  const g = clamp(a[1] + (b[1] - a[1]) * ratio);
  const bl = clamp(a[2] + (b[2] - a[2]) * ratio);
  return `#${[r, g, bl].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}

function isDarkHex(color: string): boolean {
  const rgb = parseHexRgb(color);
  if (!rgb) return true;
  const luminance = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
  return luminance < 0.52;
}

function resolveSublimeVar(raw: unknown, vars: Record<string, string>): string | undefined {
  const s = asStr(raw);
  if (!s) return undefined;
  const m = s.match(/^var\(([^)]+)\)$/);
  if (m) {
    const key = m[1].trim();
    return vars[key] || undefined;
  }
  return s;
}

function extractVsCodeTokenColor(
  tokenColors: unknown[],
  wantedScopes: string[]
): string | undefined {
  for (const raw of tokenColors) {
    const entry = asObj(raw);
    if (!entry) continue;
    const settings = asObj(entry.settings);
    const fg = asStr(settings?.foreground);
    if (!fg) continue;
    const scopeVal = entry.scope;
    const scopes: string[] = Array.isArray(scopeVal)
      ? scopeVal.filter((x): x is string => typeof x === "string")
      : typeof scopeVal === "string"
        ? scopeVal.split(",").map((x) => x.trim())
        : [];
    for (const sc of scopes) {
      const lower = sc.toLowerCase();
      if (wantedScopes.some((w) => lower === w || lower.startsWith(`${w}.`))) {
        return fg;
      }
    }
  }
  return undefined;
}

function extractSublimeRuleColor(
  rules: unknown[],
  vars: Record<string, string>,
  wantedScopes: string[]
): string | undefined {
  for (const raw of rules) {
    const entry = asObj(raw);
    if (!entry) continue;
    const fg = resolveSublimeVar(entry.foreground, vars);
    if (!fg) continue;
    const scopeStr = asStr(entry.scope);
    if (!scopeStr) continue;
    const scopes = scopeStr.split(",").map((x) => x.trim().toLowerCase());
    for (const sc of scopes) {
      if (wantedScopes.some((w) => sc === w || sc.startsWith(`${w}.`))) {
        return fg;
      }
    }
  }
  return undefined;
}

export function parseCustomThemePackage(pkg: CustomPackageFile): ParsedCustomTheme | null {
  try {
    const root = asObj(JSON.parse(pkg.rawJson));
    if (!root) return null;

    const fallbackName = pkg.fileName.replace(/\.(json|sublime-color-scheme)$/i, "");
    const label = asStr(root.name) || fallbackName;

    const uiObj = asObj(root.ui);
    const edObj = asObj(root.editor);
    const synObj = asObj(root.syntax);

    // VS Code theme support
    const vsColors = asObj(root.colors);
    const vsTokens = Array.isArray(root.tokenColors) ? root.tokenColors : [];

    // Sublime .sublime-color-scheme support
    const subVarsRaw = asObj(root.variables);
    const subVars: Record<string, string> = {};
    if (subVarsRaw) {
      for (const [k, v] of Object.entries(subVarsRaw)) {
        const sv = asStr(v);
        if (sv) subVars[k] = sv;
      }
    }
    const subGlobals = asObj(root.globals);
    const subRules = Array.isArray(root.rules) ? root.rules : [];

    const bgEditor =
      asStr(edObj?.bg) ||
      asStr(uiObj?.bgEditor) ||
      asStr(vsColors?.["editor.background"]) ||
      resolveSublimeVar(subGlobals?.background, subVars) ||
      "#282f37";

    const fgEditor =
      asStr(edObj?.fg) ||
      asStr(uiObj?.text) ||
      asStr(vsColors?.["editor.foreground"]) ||
      asStr(vsColors?.foreground) ||
      resolveSublimeVar(subGlobals?.foreground, subVars) ||
      (isDarkHex(bgEditor) ? "#e6edf3" : "#1f2328");

    const explicitType = asStr(root.type)?.toLowerCase();
    const dark =
      explicitType === "light"
        ? false
        : explicitType === "dark"
          ? true
          : isDarkHex(bgEditor);

    const shadeTarget = dark ? "#000000" : "#000000";
    const liftTarget = dark ? "#ffffff" : "#ffffff";

    const bgSidebar =
      asStr(uiObj?.bgSidebar) ||
      asStr(vsColors?.["sideBar.background"]) ||
      mixHex(bgEditor, shadeTarget, dark ? 0.16 : 0.04);
    const bgChrome =
      asStr(uiObj?.bgChrome) ||
      asStr(vsColors?.["activityBar.background"]) ||
      asStr(vsColors?.["titleBar.activeBackground"]) ||
      mixHex(bgEditor, shadeTarget, dark ? 0.24 : 0.07);
    const bgTabbar =
      asStr(uiObj?.bgTabbar) ||
      asStr(vsColors?.["editorGroupHeader.tabsBackground"]) ||
      mixHex(bgEditor, shadeTarget, dark ? 0.2 : 0.06);
    const bgElevated =
      asStr(uiObj?.bgElevated) ||
      asStr(vsColors?.["editorWidget.background"]) ||
      mixHex(bgEditor, liftTarget, dark ? 0.05 : 0.04);
    const bgHover =
      asStr(uiObj?.bgHover) ||
      asStr(vsColors?.["list.hoverBackground"]) ||
      mixHex(bgEditor, liftTarget, dark ? 0.09 : 0.06);
    const bgActive =
      asStr(uiObj?.bgActive) ||
      asStr(vsColors?.["list.activeSelectionBackground"]) ||
      mixHex(bgEditor, liftTarget, dark ? 0.15 : 0.1);
    const border =
      asStr(uiObj?.border) ||
      asStr(vsColors?.["panel.border"]) ||
      mixHex(bgEditor, shadeTarget, dark ? 0.35 : 0.14);
    const borderLight =
      asStr(uiObj?.borderLight) ||
      asStr(edObj?.border) ||
      asStr(vsColors?.["editorGroup.border"]) ||
      mixHex(bgEditor, dark ? liftTarget : shadeTarget, dark ? 0.16 : 0.18);
    const textMuted =
      asStr(uiObj?.textMuted) ||
      asStr(vsColors?.["descriptionForeground"]) ||
      mixHex(fgEditor, bgEditor, 0.42);

    const keyword =
      asStr(synObj?.keyword) ||
      extractVsCodeTokenColor(vsTokens, ["keyword", "storage.type", "storage.modifier"]) ||
      extractSublimeRuleColor(subRules, subVars, ["keyword", "storage"]) ||
      (dark ? "#c678dd" : "#8250df");
    const fnColor =
      asStr(synObj?.function) ||
      extractVsCodeTokenColor(vsTokens, ["entity.name.function", "support.function"]) ||
      extractSublimeRuleColor(subRules, subVars, ["entity.name.function", "support.function"]) ||
      (dark ? "#61afef" : "#0550ae");
    const typeColor =
      asStr(synObj?.type) ||
      extractVsCodeTokenColor(vsTokens, ["entity.name.type", "entity.name.class", "support.class"]) ||
      extractSublimeRuleColor(subRules, subVars, ["entity.name.class", "entity.name.type", "support.type"]) ||
      (dark ? "#e5c07b" : "#953800");
    const propertyColor =
      asStr(synObj?.property) ||
      extractVsCodeTokenColor(vsTokens, ["support.type.property-name", "variable.other.property"]) ||
      extractSublimeRuleColor(subRules, subVars, ["meta.property-name", "variable.other.member"]) ||
      (dark ? "#56b6c2" : "#0a3069");
    const stringColor =
      asStr(synObj?.string) ||
      extractVsCodeTokenColor(vsTokens, ["string"]) ||
      extractSublimeRuleColor(subRules, subVars, ["string"]) ||
      (dark ? "#98c379" : "#116329");
    const numberColor =
      asStr(synObj?.number) ||
      extractVsCodeTokenColor(vsTokens, ["constant.numeric"]) ||
      extractSublimeRuleColor(subRules, subVars, ["constant.numeric"]) ||
      (dark ? "#d19a66" : "#0550ae");
    const boolColor =
      asStr(synObj?.bool) ||
      extractVsCodeTokenColor(vsTokens, ["constant.language"]) ||
      extractSublimeRuleColor(subRules, subVars, ["constant.language"]) ||
      numberColor;
    const commentColor =
      asStr(synObj?.comment) ||
      extractVsCodeTokenColor(vsTokens, ["comment"]) ||
      extractSublimeRuleColor(subRules, subVars, ["comment"]) ||
      textMuted;
    const tagColor =
      asStr(synObj?.tag) ||
      extractVsCodeTokenColor(vsTokens, ["entity.name.tag"]) ||
      extractSublimeRuleColor(subRules, subVars, ["entity.name.tag"]) ||
      (dark ? "#e06c75" : "#116329");
    const operatorColor =
      asStr(synObj?.operator) ||
      extractVsCodeTokenColor(vsTokens, ["keyword.operator"]) ||
      extractSublimeRuleColor(subRules, subVars, ["keyword.operator"]) ||
      keyword;
    const variableColor =
      asStr(synObj?.variable) ||
      extractVsCodeTokenColor(vsTokens, ["variable"]) ||
      fgEditor;

    const accent =
      asStr(uiObj?.accent) ||
      asStr(vsColors?.focusBorder) ||
      asStr(vsColors?.["button.background"]) ||
      resolveSublimeVar(subGlobals?.caret, subVars) ||
      fnColor;
    const accentStrong = asStr(uiObj?.accentStrong) || keyword;
    const blue = asStr(uiObj?.blue) || fnColor;
    const green = asStr(uiObj?.green) || stringColor;
    const cyan = asStr(uiObj?.cyan) || propertyColor;
    const red = asStr(uiObj?.red) || tagColor;
    const yellow = asStr(uiObj?.yellow) || typeColor;

    const uiVars: Record<string, string> = {
      "--bg-chrome": bgChrome,
      "--bg-tabbar": bgTabbar,
      "--bg-sidebar": bgSidebar,
      "--bg-editor": bgEditor,
      "--bg-elevated": bgElevated,
      "--bg-hover": bgHover,
      "--bg-active": bgActive,
      "--border": border,
      "--border-light": borderLight,
      "--text": fgEditor,
      "--text-muted": textMuted,
      "--accent": accent,
      "--accent-strong": accentStrong,
      "--blue": blue,
      "--green": green,
      "--cyan": cyan,
      "--red": red,
      "--yellow": yellow,
    };

    const editor: CustomEditorPalette = {
      bg: bgEditor,
      fg: fgEditor,
      activeLine:
        asStr(edObj?.activeLine) ||
        asStr(vsColors?.["editor.lineHighlightBackground"]) ||
        resolveSublimeVar(subGlobals?.line_highlight, subVars) ||
        (dark ? "rgba(255, 255, 255, 0.055)" : "rgba(0, 0, 0, 0.04)"),
      selection:
        asStr(edObj?.selection) ||
        asStr(vsColors?.["editor.selectionBackground"]) ||
        resolveSublimeVar(subGlobals?.selection, subVars) ||
        (dark ? "#3e4d66" : "#b6d7ff"),
      caret:
        asStr(edObj?.caret) ||
        asStr(vsColors?.["editorCursor.foreground"]) ||
        resolveSublimeVar(subGlobals?.caret, subVars) ||
        accent,
      gutterFg:
        asStr(edObj?.gutterFg) ||
        asStr(vsColors?.["editorLineNumber.foreground"]) ||
        resolveSublimeVar(subGlobals?.gutter_foreground, subVars) ||
        textMuted,
      gutterActiveFg:
        asStr(edObj?.gutterActiveFg) ||
        asStr(vsColors?.["editorLineNumber.activeForeground"]) ||
        fgEditor,
      panelBg: asStr(edObj?.panelBg) || bgSidebar,
      border: asStr(edObj?.border) || borderLight,
      tooltipBg: asStr(edObj?.tooltipBg) || bgElevated,
      indentGuide:
        asStr(edObj?.indentGuide) ||
        (dark ? "rgba(255, 255, 255, 0.10)" : "rgba(0, 0, 0, 0.10)"),
      indentGuideActive:
        asStr(edObj?.indentGuideActive) ||
        (dark ? "rgba(255, 255, 255, 0.30)" : "rgba(0, 0, 0, 0.28)"),
    };

    const syntax: CustomSyntaxPalette = {
      keyword,
      function: fnColor,
      type: typeColor,
      property: propertyColor,
      variable: variableColor,
      self: asStr(synObj?.self) || tagColor,
      atom: asStr(synObj?.atom) || cyan,
      number: numberColor,
      bool: boolColor,
      string: stringColor,
      regexp: asStr(synObj?.regexp) || cyan,
      operator: operatorColor,
      punctuation: asStr(synObj?.punctuation) || mixHex(fgEditor, bgEditor, 0.28),
      comment: commentColor,
      meta: asStr(synObj?.meta) || accentStrong,
      tag: tagColor,
      attribute: asStr(synObj?.attribute) || typeColor,
      label: asStr(synObj?.label) || fnColor,
      deleted: asStr(synObj?.deleted) || red,
      invalid: asStr(synObj?.invalid) || red,
    };

    return {
      id: pkg.id,
      label,
      fileName: pkg.fileName,
      path: pkg.path,
      dark,
      swatches: [bgEditor, accent, fnColor],
      uiVars,
      editor,
      syntax,
    };
  } catch {
    return null;
  }
}

export function applyCustomThemeCssVars(
  el: HTMLElement | null,
  theme: ParsedCustomTheme | null
): void {
  if (!el) return;
  if (!theme) {
    for (const k of MANAGED_UI_CSS_VARS) {
      el.style.removeProperty(k);
    }
    return;
  }
  for (const [k, v] of Object.entries(theme.uiVars)) {
    el.style.setProperty(k, v);
  }
}

export function applyUserCustomCss(cssText: string): void {
  if (typeof document === "undefined") return;
  const id = "matchbox-user-custom-css";
  let styleEl = document.getElementById(id) as HTMLStyleElement | null;
  const trimmed = cssText.trim();
  if (!trimmed) {
    if (styleEl) styleEl.remove();
    return;
  }
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = id;
    document.head.appendChild(styleEl);
  }
  styleEl.textContent = trimmed;
}
