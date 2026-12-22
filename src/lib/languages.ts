import { type Extension } from "@codemirror/state";
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import type { ParsedCustomTheme } from "./customThemes";
import { EditorView } from "@codemirror/view";
import { javascript } from "@codemirror/lang-javascript";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { sass } from "@codemirror/lang-sass";
import { vue } from "@codemirror/lang-vue";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { sql } from "@codemirror/lang-sql";
import { yaml } from "@codemirror/lang-yaml";
import { ruby } from "@codemirror/legacy-modes/mode/ruby";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { go } from "@codemirror/legacy-modes/mode/go";
import { swift } from "@codemirror/legacy-modes/mode/swift";
import { c, cpp, csharp, java, kotlin, objectiveC } from "@codemirror/legacy-modes/mode/clike";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { diff } from "@codemirror/legacy-modes/mode/diff";
import { xml } from "@codemirror/legacy-modes/mode/xml";
import { nginx } from "@codemirror/legacy-modes/mode/nginx";
import { lua } from "@codemirror/legacy-modes/mode/lua";
import { perl } from "@codemirror/legacy-modes/mode/perl";

export type BuiltinThemeName =
  | "daylight"
  | "mariana"
  | "monokai"
  | "one-dark"
  | "tokyo-night"
  | "dracula";

export type EditorThemeName = BuiltinThemeName | (string & {});

export interface EditorThemeOption {
  id: EditorThemeName;
  label: string;
  swatches: [string, string, string];
  custom?: boolean;
  fileName?: string;
  path?: string;
}

export const EDITOR_THEMES: EditorThemeOption[] = [
  { id: "daylight", label: "Daylight (Light)", swatches: ["#ffffff", "#e85d04", "#0969da"] },
  { id: "mariana", label: "Mariana", swatches: ["#303841", "#f9ae58", "#6699cc"] },
  { id: "monokai", label: "Monokai", swatches: ["#272822", "#a6e22e", "#f92672"] },
  { id: "one-dark", label: "One Dark Pro", swatches: ["#282c34", "#61afef", "#c678dd"] },
  { id: "tokyo-night", label: "Tokyo Night", swatches: ["#1a1b26", "#7aa2f7", "#bb9af7"] },
  { id: "dracula", label: "Dracula", swatches: ["#282a36", "#ff79c6", "#50fa7b"] },
];

const customThemeRegistry = new Map<string, ParsedCustomTheme>();
const customThemeExtensionCache = new Map<string, [Extension, Extension]>();

export function registerCustomThemes(themes: ParsedCustomTheme[]): void {
  customThemeRegistry.clear();
  customThemeExtensionCache.clear();
  for (const theme of themes) {
    customThemeRegistry.set(theme.id, theme);
  }
}

export function getCustomThemeById(id: string): ParsedCustomTheme | null {
  return customThemeRegistry.get(id) ?? null;
}

export function getAllEditorThemes(): EditorThemeOption[] {
  const customOpts: EditorThemeOption[] = [];
  for (const theme of customThemeRegistry.values()) {
    customOpts.push({
      id: theme.id,
      label: theme.label,
      swatches: theme.swatches,
      custom: true,
      fileName: theme.fileName,
      path: theme.path,
    });
  }
  return [...EDITOR_THEMES, ...customOpts];
}

export function isBuiltinThemeName(value: string | null): value is BuiltinThemeName {
  return !!value && EDITOR_THEMES.some((t) => t.id === value);
}

export function isEditorThemeName(value: string | null): value is EditorThemeName {
  if (!value) return false;
  return isBuiltinThemeName(value) || value.startsWith("custom:");
}

export interface LspLanguageInfo {
  serverKey: "ruby" | "typescript";
  languageId: string;
}

export function detectLspLanguage(filePath: string): LspLanguageInfo | null {
  const lower = filePath.toLowerCase();
  const name = lower.split(/[\\/]/).pop() || "";

  if (
    lower.endsWith(".rb") ||
    lower.endsWith(".rake") ||
    lower.endsWith(".gemspec") ||
    lower.endsWith(".ru") ||
    name === "gemfile" ||
    name === "rakefile"
  ) {
    return { serverKey: "ruby", languageId: "ruby" };
  }
  if (lower.endsWith(".tsx")) return { serverKey: "typescript", languageId: "typescriptreact" };
  if (lower.endsWith(".ts")) return { serverKey: "typescript", languageId: "typescript" };
  if (lower.endsWith(".jsx")) return { serverKey: "typescript", languageId: "javascriptreact" };
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return { serverKey: "typescript", languageId: "javascript" };
  }
  return null;
}

// Forgiving HTML + Embedded Ruby (ERB) tokenizer — handles <%= ... %> inside HTML attributes cleanly with zero false error highlights
const erbStreamParser = StreamLanguage.define<{
  inErb: boolean;
  inErbComment: boolean;
  inHtmlComment: boolean;
  inTag: boolean;
  expectTagName: boolean;
  inAttrQuote: string | null;
  rubyState: unknown;
}>({
  name: "erb",
  startState(indentUnit) {
    return {
      inErb: false,
      inErbComment: false,
      inHtmlComment: false,
      inTag: false,
      expectTagName: false,
      inAttrQuote: null,
      rubyState: ruby.startState ? ruby.startState(indentUnit) : {},
    };
  },
  copyState(state) {
    const rb = state.rubyState as { tokenize?: unknown[] } | null | undefined;
    const copiedRuby = ruby.copyState
      ? ruby.copyState(state.rubyState as never)
      : rb && typeof rb === "object"
        ? {
            ...rb,
            tokenize: Array.isArray(rb.tokenize) ? rb.tokenize.slice() : [],
          }
        : {};
    return {
      ...state,
      rubyState: copiedRuby,
    };
  },
  token(stream, state) {
    // ERB comment <%# ... %>
    if (state.inErbComment) {
      while (!stream.eol()) {
        if (stream.match(/^-?%>/)) {
          state.inErbComment = false;
          return "comment";
        }
        stream.next();
      }
      return "comment";
    }

    // HTML comment <!-- ... -->
    if (state.inHtmlComment) {
      while (!stream.eol()) {
        if (stream.match(/^-->/)) {
          state.inHtmlComment = false;
          return "comment";
        }
        stream.next();
      }
      return "comment";
    }

    // Inside Ruby <% ... %>
    if (state.inErb) {
      if (stream.match(/^-?%>/)) {
        state.inErb = false;
        return "meta";
      }
      const start = stream.pos;
      const tok = ruby.token(stream, state.rubyState as never);
      const consumed = stream.string.slice(start, stream.pos);
      const closeIdx = consumed.search(/-?%>/);
      if (closeIdx > 0) {
        stream.backUp(consumed.length - closeIdx);
      } else if (closeIdx === 0) {
        stream.backUp(consumed.length);
        stream.match(/^-?%>/);
        state.inErb = false;
        return "meta";
      }
      if (tok === "tag") return "typeName";
      if (tok === "error") return null;
      return tok;
    }

    // Enter ERB comment or code anywhere (even inside HTML attribute strings!)
    if (stream.match(/^<%#/)) {
      state.inErbComment = true;
      return "comment";
    }
    if (stream.match(/^<%[=-]?/)) {
      state.inErb = true;
      state.rubyState = ruby.startState ? ruby.startState(2) : {};
      return "meta";
    }

    // Inside HTML attribute string "..." or '...'
    if (state.inAttrQuote) {
      const q = state.inAttrQuote;
      while (!stream.eol()) {
        if (stream.peek() === "<" && stream.match(/^<%/, false)) {
          return "string";
        }
        const ch = stream.next();
        if (ch === q) {
          state.inAttrQuote = null;
          return "string";
        }
      }
      return "string";
    }

    // Inside HTML tag <div class="...">
    if (state.inTag) {
      if (stream.eatSpace()) return null;
      if (state.expectTagName) {
        state.expectTagName = false;
        if (stream.match(/^[a-zA-Z][\w:-]*/)) {
          return "tagName";
        }
      }
      if (stream.match(/^\/?>/)) {
        state.inTag = false;
        return "bracket";
      }
      const ch = stream.peek();
      if (ch === '"' || ch === "'") {
        stream.next();
        state.inAttrQuote = ch;
        return "string";
      }
      if (stream.eat("=")) {
        return "operator";
      }
      if (stream.match(/^[a-zA-Z_@:][\w.:-]*/)) {
        return "attributeName";
      }
      stream.next();
      return null;
    }

    // HTML outside tag
    if (stream.match(/^<!--/)) {
      state.inHtmlComment = true;
      return "comment";
    }
    if (stream.match(/^<!DOCTYPE\b[^>]*>/i)) {
      return "meta";
    }
    if (stream.match(/^<\/?/)) {
      state.inTag = true;
      state.expectTagName = true;
      return "bracket";
    }

    // Plain HTML text until next <
    stream.eatWhile(/[^<]/);
    return null;
  },
});

// Enhanced Ruby wrapper: map Capitalized constants from "tag" -> "typeName" and suppress harsh error bg
const enhancedRubyLanguage = StreamLanguage.define({
  ...ruby,
  token(stream, state) {
    const tok = ruby.token(stream, state);
    if (tok === "tag") return "typeName";
    if (tok === "error") return null;
    return tok;
  },
});

const EMPTY_EXTENSIONS: Extension[] = [];
const languageExtensionCache = new Map<string, Extension[]>();

function getCachedLanguage(key: string, factory: () => Extension[]): Extension[] {
  let cached = languageExtensionCache.get(key);
  if (!cached) {
    cached = factory();
    languageExtensionCache.set(key, cached);
  }
  return cached;
}

export function detectLanguageExtension(filePath: string): Extension[] {
  const lower = filePath.toLowerCase();
  const name = lower.split(/[\\/]/).pop() || "";

  if (
    lower.endsWith(".rb") ||
    lower.endsWith(".rake") ||
    lower.endsWith(".gemspec") ||
    lower.endsWith(".ru") ||
    lower.endsWith(".jbuilder") ||
    name === "gemfile" ||
    name === "rakefile" ||
    name === "capfile"
  ) {
    return getCachedLanguage("ruby", () => [enhancedRubyLanguage]);
  }
  if (lower.endsWith(".erb")) return getCachedLanguage("erb", () => [erbStreamParser]);
  if (lower.endsWith(".vue")) return getCachedLanguage("vue", () => [vue()]);
  if (lower.endsWith(".ts")) return getCachedLanguage("ts", () => [javascript({ typescript: true })]);
  if (lower.endsWith(".tsx")) {
    return getCachedLanguage("tsx", () => [javascript({ typescript: true, jsx: true })]);
  }
  if (lower.endsWith(".jsx")) return getCachedLanguage("jsx", () => [javascript({ jsx: true })]);
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return getCachedLanguage("js", () => [javascript()]);
  }
  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    return getCachedLanguage("html", () => [html()]);
  }
  if (lower.endsWith(".scss")) return getCachedLanguage("scss", () => [sass()]);
  if (lower.endsWith(".sass")) return getCachedLanguage("sass", () => [sass({ indented: true })]);
  if (lower.endsWith(".css")) return getCachedLanguage("css", () => [css()]);
  if (lower.endsWith(".json") || lower.endsWith(".jsonc")) {
    return getCachedLanguage("json", () => [json()]);
  }
  if (lower.endsWith(".md") || lower.endsWith(".mdx")) {
    return getCachedLanguage("markdown", () => [markdown()]);
  }
  if (lower.endsWith(".py")) return getCachedLanguage("python", () => [python()]);
  if (lower.endsWith(".rs")) return getCachedLanguage("rust", () => [rust()]);
  if (lower.endsWith(".sql")) return getCachedLanguage("sql", () => [sql()]);
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) {
    return getCachedLanguage("yaml", () => [yaml()]);
  }
  if (lower.endsWith(".go")) return getCachedLanguage("go", () => [StreamLanguage.define(go)]);
  if (lower.endsWith(".swift")) {
    return getCachedLanguage("swift", () => [StreamLanguage.define(swift)]);
  }
  if (lower.endsWith(".java")) return getCachedLanguage("java", () => [StreamLanguage.define(java)]);
  if (lower.endsWith(".kt") || lower.endsWith(".kts")) {
    return getCachedLanguage("kotlin", () => [StreamLanguage.define(kotlin)]);
  }
  if (lower.endsWith(".c") || lower.endsWith(".h")) {
    return getCachedLanguage("c", () => [StreamLanguage.define(c)]);
  }
  if (lower.endsWith(".cpp") || lower.endsWith(".cc") || lower.endsWith(".hpp")) {
    return getCachedLanguage("cpp", () => [StreamLanguage.define(cpp)]);
  }
  if (lower.endsWith(".m") || lower.endsWith(".mm")) {
    return getCachedLanguage("objc", () => [StreamLanguage.define(objectiveC)]);
  }
  if (lower.endsWith(".cs")) {
    return getCachedLanguage("csharp", () => [StreamLanguage.define(csharp)]);
  }
  if (name === "dockerfile" || lower.endsWith(".dockerfile")) {
    return getCachedLanguage("dockerfile", () => [StreamLanguage.define(dockerFile)]);
  }
  if (lower.endsWith(".toml")) {
    return getCachedLanguage("toml", () => [StreamLanguage.define(toml)]);
  }
  if (lower.endsWith(".diff") || lower.endsWith(".patch")) {
    return getCachedLanguage("diff", () => [StreamLanguage.define(diff)]);
  }
  if (lower.endsWith(".xml") || lower.endsWith(".svg") || lower.endsWith(".plist")) {
    return getCachedLanguage("xml", () => [StreamLanguage.define(xml)]);
  }
  if (lower.endsWith(".conf") || name.includes("nginx")) {
    return getCachedLanguage("nginx", () => [StreamLanguage.define(nginx)]);
  }
  if (lower.endsWith(".lua")) return getCachedLanguage("lua", () => [StreamLanguage.define(lua)]);
  if (lower.endsWith(".pl") || lower.endsWith(".pm")) {
    return getCachedLanguage("perl", () => [StreamLanguage.define(perl)]);
  }
  if (
    lower.endsWith(".sh") ||
    lower.endsWith(".zsh") ||
    lower.endsWith(".bash") ||
    name === ".zshrc" ||
    name === ".bashrc" ||
    name === ".env" ||
    name.startsWith(".env.")
  ) {
    return getCachedLanguage("shell", () => [StreamLanguage.define(shell)]);
  }
  return EMPTY_EXTENSIONS;
}

export function detectLanguageLabel(filePath: string): string {
  const lower = filePath.toLowerCase();
  const name = lower.split(/[\\/]/).pop() || "";
  if (
    lower.endsWith(".rb") ||
    lower.endsWith(".rake") ||
    lower.endsWith(".ru") ||
    lower.endsWith(".jbuilder") ||
    name === "gemfile" ||
    name === "rakefile"
  ) {
    return "Ruby";
  }
  if (lower.endsWith(".erb")) return "Ruby (ERB)";
  if (lower.endsWith(".vue")) return "Vue";
  if (lower.endsWith(".tsx")) return "TypeScript JSX";
  if (lower.endsWith(".ts")) return "TypeScript";
  if (lower.endsWith(".jsx")) return "JavaScript JSX";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "JavaScript";
  if (lower.endsWith(".scss")) return "SCSS";
  if (lower.endsWith(".sass")) return "Sass";
  if (lower.endsWith(".css")) return "CSS";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "HTML";
  if (lower.endsWith(".json")) return "JSON";
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) return "YAML";
  if (lower.endsWith(".md") || lower.endsWith(".mdx")) return "Markdown";
  if (lower.endsWith(".py")) return "Python";
  if (lower.endsWith(".rs")) return "Rust";
  if (lower.endsWith(".go")) return "Go";
  if (lower.endsWith(".swift")) return "Swift";
  if (lower.endsWith(".java")) return "Java";
  if (lower.endsWith(".kt")) return "Kotlin";
  if (lower.endsWith(".c") || lower.endsWith(".h")) return "C";
  if (lower.endsWith(".cpp") || lower.endsWith(".hpp")) return "C++";
  if (lower.endsWith(".sql")) return "SQL";
  if (lower.endsWith(".toml")) return "TOML";
  if (lower.endsWith(".xml") || lower.endsWith(".svg")) return "XML";
  if (name === "dockerfile") return "Dockerfile";
  if (lower.endsWith(".sh") || lower.endsWith(".zsh") || lower.endsWith(".bash")) return "Shell";
  return "Plain Text";
}

function createSublimeEditorTheme(
  palette: {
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
  },
  dark = true
): Extension {
  return EditorView.theme(
    {
      "&": {
        color: palette.fg,
        backgroundColor: palette.bg,
        height: "100%",
        lineHeight: "1.55",
        fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, monospace',
        fontWeight: "400",
        WebkitFontSmoothing: "antialiased",
        "--cm-indent-guide": palette.indentGuide,
        "--cm-indent-guide-active": palette.indentGuideActive,
      },
      ".cm-content": {
        caretColor: palette.caret,
        padding: "10px 0 48px 8px",
      },
      ".cm-cursor, .cm-dropCursor": {
        borderLeftColor: palette.caret,
        borderLeftWidth: "2px",
      },
      ".cm-selectionBackground, .cm-content ::selection": {
        backgroundColor: palette.selection,
      },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
        backgroundColor: palette.selection,
      },
      ".cm-activeLine": {
        backgroundColor: palette.activeLine,
      },
      ".cm-gutters": {
        backgroundColor: palette.bg,
        color: palette.gutterFg,
        border: "none",
        borderRight: `1px solid ${palette.border}`,
        paddingLeft: "6px",
        paddingRight: "10px",
      },
      ".cm-activeLineGutter": {
        backgroundColor: palette.activeLine,
        color: palette.gutterActiveFg,
        fontWeight: "500",
      },
      ".cm-git-gutter": {
        width: "4px",
        marginRight: "4px",
      },
      ".cm-git-marker": {
        width: "3px",
        height: "100%",
        borderRadius: "1px",
      },
      ".cm-git-marker.added": {
        backgroundColor: "#8be07e",
      },
      ".cm-git-marker.modified": {
        backgroundColor: "#ffb85c",
      },
      ".cm-git-marker.deleted": {
        backgroundColor: "#ff6b72",
        height: "3px",
        marginTop: "8px",
      },
      ".cm-tooltip": {
        backgroundColor: palette.tooltipBg,
        border: `1px solid ${palette.border}`,
        borderRadius: "5px",
        color: palette.fg,
        fontSize: "12.5px",
        boxShadow: "0 8px 24px rgba(0, 0, 0, 0.48)",
      },
      ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
        backgroundColor: palette.selection,
        color: "#ffffff",
      },
      ".cm-lsp-hover": {
        padding: "8px 10px",
        maxWidth: "560px",
        maxHeight: "300px",
        overflow: "auto",
        whiteSpace: "normal",
        fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Inter, sans-serif',
        fontSize: "12px",
        lineHeight: "1.5",
        color: palette.fg,
        display: "flex",
        flexDirection: "column",
        gap: "6px",
      },
      ".cm-hover-code": {
        margin: "0",
        padding: "6px 8px",
        borderRadius: "4px",
        backgroundColor: "rgba(0, 0, 0, 0.28)",
        border: `1px solid ${palette.border}`,
        fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace',
        fontSize: "11.5px",
        lineHeight: "1.45",
        whiteSpace: "pre-wrap",
        wordBreak: "break-word",
        color: palette.fg,
      },
      ".cm-hover-code code": {
        fontFamily: "inherit",
        backgroundColor: "transparent",
        padding: "0",
      },
      ".cm-hover-inline-code": {
        fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace',
        fontSize: "11.5px",
        padding: "1px 4px",
        borderRadius: "3px",
        backgroundColor: "rgba(255, 255, 255, 0.08)",
        color: palette.fg,
      },
      ".cm-hover-p": {
        margin: "0",
        wordBreak: "break-word",
      },
      ".cm-hover-heading": {
        fontWeight: "600",
        color: palette.fg,
      },
      ".cm-hover-hr": {
        border: "none",
        borderTop: `1px solid ${palette.border}`,
        margin: "2px 0",
      },
      ".cm-hover-list-item": {
        display: "flex",
        alignItems: "flex-start",
        gap: "6px",
      },
      ".cm-hover-bullet": {
        opacity: "0.65",
        flexShrink: "0",
      },
      ".cm-hover-list-body": {
        minWidth: "0",
        wordBreak: "break-word",
      },
      ".cm-hover-link": {
        color: "#6cb6ff",
        textDecoration: "underline",
        cursor: "pointer",
        background: "none",
        border: "none",
        padding: "0",
        font: "inherit",
        textAlign: "left",
      },
      ".cm-hover-ref": {
        color: "#6cb6ff",
        fontWeight: "500",
      },
      ".cm-diagnostic-error": {
        borderLeft: "3px solid #ff6b72",
      },
      ".cm-diagnostic-warning": {
        borderLeft: "3px solid #ffd166",
      },
      ".cm-foldPlaceholder": {
        backgroundColor: palette.activeLine,
        border: `1px solid ${palette.border}`,
        color: palette.gutterActiveFg,
        borderRadius: "3px",
        padding: "0 5px",
      },
      ".cm-matchingBracket": {
        backgroundColor: palette.selection,
        outline: "1px solid #ffb85c",
      },
      ".cm-searchMatch": {
        backgroundColor: "rgba(255, 184, 92, 0.24)",
        outline: "1px solid #ffb85c",
      },
      ".cm-searchMatch.cm-searchMatch-selected": {
        backgroundColor: "rgba(255, 184, 92, 0.45)",
      },
      ".cm-panels": {
        backgroundColor: palette.panelBg,
        color: palette.fg,
        borderTop: `1px solid ${palette.border}`,
      },
    },
    { dark }
  );
}

// High-contrast crisp Sublime Text 4 Mariana color scheme
const marianaHighlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.definitionKeyword], color: "#d69ef0" },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.variableName), t.definition(t.propertyName)], color: "#73b8ff" },
    { tag: [t.typeName, t.className, t.namespace, t.annotation], color: "#ffd166" },
    { tag: [t.propertyName], color: "#7ee0f0" },
    { tag: [t.variableName, t.local(t.variableName)], color: "#eef2f7" },
    { tag: [t.special(t.variableName), t.self], color: "#ff7582", fontStyle: "italic" },
    { tag: [t.atom], color: "#68d8d6" },
    { tag: [t.number, t.integer, t.float, t.color, t.constant(t.name)], color: "#ffa260" },
    { tag: [t.bool, t.null], color: "#ff7582" },
    { tag: [t.string, t.special(t.string), t.inserted], color: "#a3e09b" },
    { tag: [t.regexp, t.escape], color: "#68d8d6" },
    { tag: [t.operator, t.operatorKeyword, t.derefOperator, t.compareOperator, t.logicOperator], color: "#ff8c66" },
    { tag: [t.punctuation, t.separator, t.bracket, t.paren, t.brace, t.squareBracket], color: "#aab7c8" },
    { tag: [t.comment, t.lineComment, t.blockComment], color: "#92a2b6", fontStyle: "italic" },
    { tag: [t.meta, t.processingInstruction], color: "#ffb85c" },
    { tag: [t.tagName], color: "#ff6e78" },
    { tag: [t.attributeName], color: "#d69ef0" },
    { tag: [t.attributeValue], color: "#a3e09b" },
    { tag: [t.labelName], color: "#73b8ff" },
    { tag: t.heading, fontWeight: "bold", color: "#73b8ff" },
    { tag: t.strong, fontWeight: "bold", color: "#ffffff" },
    { tag: t.emphasis, fontStyle: "italic" },
    { tag: t.link, color: "#73b8ff", textDecoration: "underline" },
    { tag: t.deleted, color: "#ff6e78" },
    { tag: t.invalid, color: "#ff8c94" },
  ])
);

// High-contrast crisp Sublime Text Monokai color scheme
const monokaiHighlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.definitionKeyword], color: "#ff3b82" },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.variableName), t.definition(t.propertyName)], color: "#b4f23c" },
    { tag: [t.typeName, t.className, t.namespace, t.annotation], color: "#72e3ff", fontStyle: "italic" },
    { tag: [t.propertyName], color: "#b4f23c" },
    { tag: [t.variableName, t.local(t.variableName)], color: "#ffffff" },
    { tag: [t.special(t.variableName), t.self], color: "#ffaa33", fontStyle: "italic" },
    { tag: [t.atom], color: "#bd93ff" },
    { tag: [t.number, t.integer, t.float, t.bool, t.null, t.constant(t.name)], color: "#bd93ff" },
    { tag: [t.string, t.special(t.string), t.inserted], color: "#f1e67e" },
    { tag: [t.regexp, t.escape], color: "#bd93ff" },
    { tag: [t.operator, t.operatorKeyword, t.derefOperator, t.compareOperator, t.logicOperator], color: "#ff3b82" },
    { tag: [t.punctuation, t.separator, t.bracket, t.paren, t.brace, t.squareBracket], color: "#d4d4c8" },
    { tag: [t.comment, t.lineComment, t.blockComment], color: "#96927c", fontStyle: "italic" },
    { tag: [t.meta, t.processingInstruction], color: "#ffaa33" },
    { tag: [t.tagName], color: "#ff3b82" },
    { tag: [t.attributeName], color: "#b4f23c" },
    { tag: [t.attributeValue], color: "#f1e67e" },
    { tag: [t.labelName], color: "#b4f23c" },
    { tag: t.heading, fontWeight: "bold", color: "#b4f23c" },
    { tag: t.strong, fontWeight: "bold", color: "#ffffff" },
    { tag: t.emphasis, fontStyle: "italic" },
    { tag: t.link, color: "#72e3ff", textDecoration: "underline" },
    { tag: t.deleted, color: "#ff3b82" },
    { tag: t.invalid, color: "#ff7582" },
  ])
);

// One Dark Pro syntax highlight
const oneDarkHighlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.definitionKeyword], color: "#c678dd" },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.variableName), t.definition(t.propertyName)], color: "#61afef" },
    { tag: [t.typeName, t.className, t.namespace, t.annotation], color: "#e5c07b" },
    { tag: [t.propertyName], color: "#e06c75" },
    { tag: [t.variableName, t.local(t.variableName)], color: "#dce2ec" },
    { tag: [t.special(t.variableName), t.self], color: "#e06c75", fontStyle: "italic" },
    { tag: [t.atom], color: "#56b6c2" },
    { tag: [t.number, t.integer, t.float, t.bool, t.null, t.constant(t.name)], color: "#d19a66" },
    { tag: [t.string, t.special(t.string), t.inserted], color: "#98c379" },
    { tag: [t.regexp, t.escape], color: "#56b6c2" },
    { tag: [t.operator, t.operatorKeyword, t.derefOperator, t.compareOperator, t.logicOperator], color: "#56b6c2" },
    { tag: [t.punctuation, t.separator, t.bracket, t.paren, t.brace, t.squareBracket], color: "#abb2bf" },
    { tag: [t.comment, t.lineComment, t.blockComment], color: "#7f848e", fontStyle: "italic" },
    { tag: [t.meta, t.processingInstruction], color: "#e5c07b" },
    { tag: [t.tagName], color: "#e06c75" },
    { tag: [t.attributeName], color: "#d19a66" },
    { tag: [t.attributeValue], color: "#98c379" },
    { tag: [t.labelName], color: "#61afef" },
    { tag: t.heading, fontWeight: "bold", color: "#61afef" },
    { tag: t.strong, fontWeight: "bold", color: "#ffffff" },
    { tag: t.emphasis, fontStyle: "italic" },
    { tag: t.link, color: "#61afef", textDecoration: "underline" },
    { tag: t.deleted, color: "#e06c75" },
    { tag: t.invalid, color: "#ff7a85" },
  ])
);

// Tokyo Night syntax highlight
const tokyoNightHighlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.definitionKeyword], color: "#bb9af7" },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.variableName), t.definition(t.propertyName)], color: "#7aa2f7" },
    { tag: [t.typeName, t.className, t.namespace, t.annotation], color: "#2ac3de" },
    { tag: [t.propertyName], color: "#73daca" },
    { tag: [t.variableName, t.local(t.variableName)], color: "#c0caf5" },
    { tag: [t.special(t.variableName), t.self], color: "#f7768e", fontStyle: "italic" },
    { tag: [t.atom], color: "#7dcfff" },
    { tag: [t.number, t.integer, t.float, t.bool, t.null, t.constant(t.name)], color: "#ff9e64" },
    { tag: [t.string, t.special(t.string), t.inserted], color: "#9ece6a" },
    { tag: [t.regexp, t.escape], color: "#b4f9f8" },
    { tag: [t.operator, t.operatorKeyword, t.derefOperator, t.compareOperator, t.logicOperator], color: "#89ddff" },
    { tag: [t.punctuation, t.separator, t.bracket, t.paren, t.brace, t.squareBracket], color: "#9aa5ce" },
    { tag: [t.comment, t.lineComment, t.blockComment], color: "#636da6", fontStyle: "italic" },
    { tag: [t.meta, t.processingInstruction], color: "#e0af68" },
    { tag: [t.tagName], color: "#f7768e" },
    { tag: [t.attributeName], color: "#bb9af7" },
    { tag: [t.attributeValue], color: "#9ece6a" },
    { tag: [t.labelName], color: "#7aa2f7" },
    { tag: t.heading, fontWeight: "bold", color: "#7aa2f7" },
    { tag: t.strong, fontWeight: "bold", color: "#ffffff" },
    { tag: t.emphasis, fontStyle: "italic" },
    { tag: t.link, color: "#7dcfff", textDecoration: "underline" },
    { tag: t.deleted, color: "#f7768e" },
    { tag: t.invalid, color: "#ff757f" },
  ])
);

// Dracula syntax highlight
const draculaHighlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.definitionKeyword], color: "#ff79c6" },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.variableName), t.definition(t.propertyName)], color: "#50fa7b" },
    { tag: [t.typeName, t.className, t.namespace, t.annotation], color: "#8be9fd", fontStyle: "italic" },
    { tag: [t.propertyName], color: "#50fa7b" },
    { tag: [t.variableName, t.local(t.variableName)], color: "#f8f8f2" },
    { tag: [t.special(t.variableName), t.self], color: "#bd93f9", fontStyle: "italic" },
    { tag: [t.atom], color: "#bd93f9" },
    { tag: [t.number, t.integer, t.float, t.bool, t.null, t.constant(t.name)], color: "#bd93f9" },
    { tag: [t.string, t.special(t.string), t.inserted], color: "#f1fa8c" },
    { tag: [t.regexp, t.escape], color: "#ff5555" },
    { tag: [t.operator, t.operatorKeyword, t.derefOperator, t.compareOperator, t.logicOperator], color: "#ff79c6" },
    { tag: [t.punctuation, t.separator, t.bracket, t.paren, t.brace, t.squareBracket], color: "#d6d6e2" },
    { tag: [t.comment, t.lineComment, t.blockComment], color: "#7c88b2", fontStyle: "italic" },
    { tag: [t.meta, t.processingInstruction], color: "#ffb86c" },
    { tag: [t.tagName], color: "#ff79c6" },
    { tag: [t.attributeName], color: "#50fa7b" },
    { tag: [t.attributeValue], color: "#f1fa8c" },
    { tag: [t.labelName], color: "#8be9fd" },
    { tag: t.heading, fontWeight: "bold", color: "#bd93f9" },
    { tag: t.strong, fontWeight: "bold", color: "#ffffff" },
    { tag: t.emphasis, fontStyle: "italic" },
    { tag: t.link, color: "#8be9fd", textDecoration: "underline" },
    { tag: t.deleted, color: "#ff5555" },
    { tag: t.invalid, color: "#ff6e6e" },
  ])
);

const monokaiEditorTheme = createSublimeEditorTheme({
  bg: "#23241f",
  fg: "#f8f8f2",
  activeLine: "rgba(255, 255, 255, 0.06)",
  selection: "#5c5b4d",
  caret: "#ffffff",
  gutterFg: "#8a8672",
  gutterActiveFg: "#f8f8f2",
  panelBg: "#1b1c18",
  border: "#3f3e34",
  tooltipBg: "#1b1c18",
  indentGuide: "rgba(248, 248, 242, 0.09)",
  indentGuideActive: "rgba(248, 248, 242, 0.28)",
});

const oneDarkEditorTheme = createSublimeEditorTheme({
  bg: "#282c34",
  fg: "#dce2ec",
  activeLine: "rgba(255, 255, 255, 0.048)",
  selection: "#3e485c",
  caret: "#528bff",
  gutterFg: "#636d83",
  gutterActiveFg: "#dce2ec",
  panelBg: "#21252b",
  border: "#383e4a",
  tooltipBg: "#21252b",
  indentGuide: "rgba(171, 178, 191, 0.12)",
  indentGuideActive: "rgba(171, 178, 191, 0.34)",
});

const tokyoNightEditorTheme = createSublimeEditorTheme({
  bg: "#1a1b26",
  fg: "#c0caf5",
  activeLine: "rgba(122, 162, 247, 0.08)",
  selection: "#33467c",
  caret: "#7aa2f7",
  gutterFg: "#565f89",
  gutterActiveFg: "#c0caf5",
  panelBg: "#16161e",
  border: "#292e42",
  tooltipBg: "#16161e",
  indentGuide: "rgba(122, 162, 247, 0.13)",
  indentGuideActive: "rgba(122, 162, 247, 0.36)",
});

const draculaEditorTheme = createSublimeEditorTheme({
  bg: "#282a36",
  fg: "#f8f8f2",
  activeLine: "rgba(189, 147, 249, 0.08)",
  selection: "#44475a",
  caret: "#ff79c6",
  gutterFg: "#6272a4",
  gutterActiveFg: "#f8f8f2",
  panelBg: "#21222c",
  border: "#3c3f52",
  tooltipBg: "#21222c",
  indentGuide: "rgba(248, 248, 242, 0.10)",
  indentGuideActive: "rgba(189, 147, 249, 0.36)",
});

const marianaEditorTheme = createSublimeEditorTheme({
  bg: "#282f37",
  fg: "#eef2f7",
  activeLine: "rgba(255, 255, 255, 0.055)",
  selection: "#4d6785",
  caret: "#ffb85c",
  gutterFg: "#7d8c9e",
  gutterActiveFg: "#eef2f7",
  panelBg: "#1f252c",
  border: "#3e4957",
  tooltipBg: "#1f252c",
  indentGuide: "rgba(216, 222, 233, 0.10)",
  indentGuideActive: "rgba(216, 222, 233, 0.28)",
});

// Crisp Daylight (Light) syntax highlight (Sublime Celeste / GitHub Light inspired)
const daylightHighlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.definitionKeyword], color: "#cf222e" },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.variableName), t.definition(t.propertyName)], color: "#6639ba" },
    { tag: [t.typeName, t.className, t.namespace, t.annotation], color: "#953800", fontStyle: "italic" },
    { tag: [t.propertyName], color: "#0550ae" },
    { tag: [t.variableName, t.local(t.variableName)], color: "#1f2328" },
    { tag: [t.special(t.variableName), t.self], color: "#cf222e", fontStyle: "italic" },
    { tag: [t.atom], color: "#0550ae" },
    { tag: [t.number, t.integer, t.float, t.bool, t.null, t.constant(t.name)], color: "#0550ae" },
    { tag: [t.string, t.special(t.string), t.inserted], color: "#0a3069" },
    { tag: [t.regexp, t.escape], color: "#116329" },
    { tag: [t.operator, t.operatorKeyword, t.derefOperator, t.compareOperator, t.logicOperator], color: "#cf222e" },
    { tag: [t.punctuation, t.separator, t.bracket, t.paren, t.brace, t.squareBracket], color: "#57606a" },
    { tag: [t.comment, t.lineComment, t.blockComment], color: "#6e7781", fontStyle: "italic" },
    { tag: [t.meta, t.processingInstruction], color: "#953800" },
    { tag: [t.tagName], color: "#116329" },
    { tag: [t.attributeName], color: "#0550ae" },
    { tag: [t.attributeValue], color: "#0a3069" },
    { tag: [t.labelName], color: "#0550ae" },
    { tag: t.heading, fontWeight: "bold", color: "#0550ae" },
    { tag: t.strong, fontWeight: "bold", color: "#1f2328" },
    { tag: t.emphasis, fontStyle: "italic" },
    { tag: t.link, color: "#0969da", textDecoration: "underline" },
    { tag: t.deleted, color: "#cf222e" },
    { tag: t.invalid, color: "#a40e26" },
  ])
);

const daylightEditorTheme = createSublimeEditorTheme(
  {
    bg: "#ffffff",
    fg: "#1f2328",
    activeLine: "rgba(9, 105, 218, 0.055)",
    selection: "rgba(9, 105, 218, 0.18)",
    caret: "#e85d04",
    gutterFg: "#8c959f",
    gutterActiveFg: "#1f2328",
    panelBg: "#f6f8fa",
    border: "#d8dee4",
    tooltipBg: "#ffffff",
    indentGuide: "rgba(31, 35, 40, 0.09)",
    indentGuideActive: "rgba(9, 105, 218, 0.28)",
  },
  false
);

const THEME_SINGLETONS: Record<BuiltinThemeName, [Extension, Extension]> = {
  daylight: [daylightEditorTheme, daylightHighlight],
  monokai: [monokaiEditorTheme, monokaiHighlight],
  "one-dark": [oneDarkEditorTheme, oneDarkHighlight],
  "tokyo-night": [tokyoNightEditorTheme, tokyoNightHighlight],
  dracula: [draculaEditorTheme, draculaHighlight],
  mariana: [marianaEditorTheme, marianaHighlight],
};

function getOrBuildCustomThemePair(theme: ParsedCustomTheme): [Extension, Extension] {
  const cached = customThemeExtensionCache.get(theme.id);
  if (cached) return cached;
  const s = theme.syntax;
  const editorExt = createSublimeEditorTheme(theme.editor, theme.dark);
  const highlightExt = syntaxHighlighting(
    HighlightStyle.define([
      { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.definitionKeyword], color: s.keyword },
      {
        tag: [
          t.function(t.variableName),
          t.function(t.propertyName),
          t.definition(t.variableName),
          t.definition(t.propertyName),
        ],
        color: s.function,
      },
      { tag: [t.typeName, t.className, t.namespace, t.annotation], color: s.type },
      { tag: [t.propertyName], color: s.property },
      { tag: [t.variableName, t.local(t.variableName)], color: s.variable },
      { tag: [t.special(t.variableName), t.self], color: s.self, fontStyle: "italic" },
      { tag: [t.atom], color: s.atom },
      { tag: [t.number, t.integer, t.float, t.color, t.constant(t.name)], color: s.number },
      { tag: [t.bool, t.null], color: s.bool },
      { tag: [t.string, t.special(t.string), t.inserted], color: s.string },
      { tag: [t.regexp, t.escape], color: s.regexp },
      {
        tag: [t.operator, t.operatorKeyword, t.derefOperator, t.compareOperator, t.logicOperator],
        color: s.operator,
      },
      {
        tag: [t.punctuation, t.separator, t.bracket, t.paren, t.brace, t.squareBracket],
        color: s.punctuation,
      },
      { tag: [t.comment, t.lineComment, t.blockComment], color: s.comment, fontStyle: "italic" },
      { tag: [t.meta, t.processingInstruction], color: s.meta },
      { tag: [t.tagName], color: s.tag },
      { tag: [t.attributeName], color: s.attribute },
      { tag: [t.attributeValue], color: s.string },
      { tag: [t.labelName], color: s.label },
      { tag: t.heading, fontWeight: "bold", color: s.function },
      { tag: t.strong, fontWeight: "bold", color: theme.editor.fg },
      { tag: t.emphasis, fontStyle: "italic" },
      { tag: t.link, color: s.function, textDecoration: "underline" },
      { tag: t.deleted, color: s.deleted },
      { tag: t.invalid, color: s.invalid },
    ])
  );
  const pair: [Extension, Extension] = [editorExt, highlightExt];
  customThemeExtensionCache.set(theme.id, pair);
  return pair;
}

const fontSizeThemeCache = new Map<number, Extension>();

function getFontSizeTheme(fontSize: number): Extension {
  let cached = fontSizeThemeCache.get(fontSize);
  if (!cached) {
    cached = EditorView.theme({
      "&": {
        fontSize: `${fontSize}px`,
      },
      ".cm-gutters": {
        fontSize: `${Math.max(12, fontSize - 1)}px`,
      },
    });
    fontSizeThemeCache.set(fontSize, cached);
  }
  return cached;
}

export function getSublimeThemeExtensions(
  themeName: EditorThemeName,
  fontSize: number
): Extension[] {
  const custom = customThemeRegistry.get(themeName);
  if (custom) {
    const [baseTheme, highlight] = getOrBuildCustomThemePair(custom);
    return [baseTheme, highlight, getFontSizeTheme(fontSize)];
  }
  const builtinKey = (isBuiltinThemeName(themeName) ? themeName : "daylight") as BuiltinThemeName;
  const [baseTheme, highlight] = THEME_SINGLETONS[builtinKey];
  return [baseTheme, highlight, getFontSizeTheme(fontSize)];
}
