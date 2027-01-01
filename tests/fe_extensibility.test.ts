import test from "node:test";
import assert from "node:assert/strict";
import { detectLspTargets, inferLspLanguageId } from "../src/lib/languages";
import { extractUserMessageImages } from "../src/lib/chatImageUtils";
import { getFeatureGuideGroups } from "../src/lib/featureGuide";
import {
  dragDropPositionToCss,
  isImageFilePath,
  isSafeExternalUrl,
  normalizeForCompare,
  splitTrailingUrlPunctuation,
} from "../src/lib/pathUtils";
import {
  applySlashReplacement,
  BUILTIN_SLASH_COMMANDS,
  filterSlashMenuItems,
  matchSlashTrigger,
} from "../src/lib/slashSkillUtils";
import { ChangeSet, Text } from "@codemirror/state";
import { computeFoldRangesAtLevel, computeIndentFoldRange } from "../src/lib/codeFolding";
import {
  changeSetToLspChanges,
  LARGE_FILE_MODE_BYTES,
  LARGE_FILE_MODE_LINES,
  shouldEnableLargeFileMode,
} from "../src/lib/lspSyncUtils";
import {
  capToolPayload,
  formatToolPayloadForDisplay,
  hasToolDetailContent,
} from "../src/lib/toolDetailUtils";
import { computeDragSwapTarget, reorderItemByIndex } from "../src/lib/tabOrderUtils";
import {
  canReuseStartedSession,
  hasBackgroundTabFor,
  hasFocusCwdMismatch,
  isTempSessionId,
  remapContextViewSession,
  restoreUnsentComposerDraft,
  shouldInvalidateCachedView,
  toReplaceableSessionId,
} from "../src/components/agent/agentUtils";
import {
  splitMarkdownChunks,
  splitMarkdownChunksIncremental,
  type IncrementalMarkdownCache,
} from "../src/components/ChatMarkdown";
import {
  UPDATE_REFRESH_BEFORE_INSTALL_MS,
  shouldRefreshBeforeInstall,
  shouldRunBackgroundUpdateCheck,
} from "../src/lib/updateUtils";
import { parseUnifiedDiff } from "../src/lib/diffUtils";
import type { AgentSkillInfo, CustomLspConfig } from "../src/lib/tauri";

function makeLsp(partial: Partial<CustomLspConfig> & Pick<CustomLspConfig, "id">): CustomLspConfig {
  return {
    id: partial.id,
    name: partial.name ?? partial.id,
    command: partial.command ?? partial.id,
    args: partial.args ?? [],
    env: partial.env ?? {},
    extensions: partial.extensions ?? [],
    excludeExtensions: partial.excludeExtensions ?? [],
    filenames: partial.filenames ?? [],
    languageId: partial.languageId ?? null,
    enabled: partial.enabled ?? true,
    sourcePath: partial.sourcePath ?? `/tmp/${partial.id}.json`,
  };
}

test("detectLspTargets skips untitled buffers even with wildcard LSPs", () => {
  const cfgs = [makeLsp({ id: "typos-lsp", name: "Typos", extensions: ["*"] })];
  assert.deepEqual(detectLspTargets("", cfgs), []);
  assert.deepEqual(detectLspTargets("untitled://1", cfgs), []);
});

test("detectLspTargets orders specific LSPs before wildcards and respects excludes", () => {
  const cfgs = [
    makeLsp({
      id: "typos-lsp",
      name: "Typos Spellcheck",
      extensions: ["*"],
      excludeExtensions: [".lock", ".svg"],
    }),
    makeLsp({
      id: "eslint",
      name: "ESLint",
      extensions: [".ts", ".tsx"],
    }),
    makeLsp({
      id: "docker-lsp",
      name: "Dockerfile LSP",
      filenames: ["dockerfile"],
    }),
  ];

  const tsTargets = detectLspTargets("/repo/src/app.tsx", cfgs);
  assert.deepEqual(
    tsTargets.map((t) => t.serverKey),
    ["typescript", "eslint", "typos-lsp"]
  );
  assert.equal(tsTargets[0].languageId, "typescriptreact");
  assert.equal(tsTargets[2].isWildcard, true);

  const dockerTargets = detectLspTargets("/repo/Dockerfile", cfgs);
  assert.deepEqual(
    dockerTargets.map((t) => t.serverKey),
    ["docker-lsp", "typos-lsp"]
  );

  // Built-in wildcard excludes & custom excludeExtensions
  assert.deepEqual(detectLspTargets("/repo/dist/bundle.min.js", cfgs).map((t) => t.serverKey), [
    "typescript",
  ]);
  assert.deepEqual(detectLspTargets("/repo/dist/app.js.map", cfgs), []);
  assert.deepEqual(detectLspTargets("/repo/Cargo.lock", cfgs), []);
  assert.deepEqual(detectLspTargets("/repo/logo.svg", cfgs), []);
});

test("detectLspTargets allows custom JSON to override or disable built-in LSPs", () => {
  const overrideEnabled = [
    makeLsp({
      id: "typescript",
      name: "Custom TS",
      extensions: [".ts", ".tsx"],
      languageId: "typescript",
      enabled: true,
    }),
  ];
  const targets = detectLspTargets("/repo/a.ts", overrideEnabled);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].serverName, "Custom TS");

  const overrideDisabled = [
    makeLsp({
      id: "typescript",
      name: "Disabled TS",
      extensions: [".ts"],
      enabled: false,
    }),
  ];
  assert.deepEqual(detectLspTargets("/repo/a.ts", overrideDisabled), []);
});

test("inferLspLanguageId maps common languages and falls back to plaintext", () => {
  assert.equal(inferLspLanguageId("/repo/main.ts"), "typescript");
  assert.equal(inferLspLanguageId("/repo/App.tsx"), "typescriptreact");
  assert.equal(inferLspLanguageId("/repo/Gemfile"), "ruby");
  assert.equal(inferLspLanguageId("/repo/view.html.erb"), "erb");
  assert.equal(inferLspLanguageId("/repo/app.py"), "python");
  assert.equal(inferLspLanguageId("/repo/lib.rs"), "rust");
  assert.equal(inferLspLanguageId("/repo/main.go"), "go");
  assert.equal(inferLspLanguageId("/repo/Dockerfile"), "dockerfile");
  assert.equal(inferLspLanguageId("/repo/.env.local"), "shellscript");
  assert.equal(inferLspLanguageId("/repo/README.md"), "markdown");
  assert.equal(inferLspLanguageId("/repo/notes.unknownext"), "plaintext");
});

test("matchSlashTrigger detects valid triggers and ignores paths/URLs/mid-word slashes", () => {
  assert.deepEqual(matchSlashTrigger("/", 1), {
    query: "",
    tokenStart: 0,
    tokenEnd: 1,
    tokenKey: "0:",
  });
  assert.deepEqual(matchSlashTrigger("run /rev now", 8), {
    query: "rev",
    tokenStart: 4,
    tokenEnd: 8,
    tokenKey: "4:rev",
  });
  assert.deepEqual(matchSlashTrigger("line1\n/be", 9), {
    query: "be",
    tokenStart: 6,
    tokenEnd: 9,
    tokenKey: "6:be",
  });

  // Must NOT trigger on absolute paths, URLs, or mid-word slashes
  assert.equal(matchSlashTrigger("/Users/thiennk/file.ts", 22), null);
  assert.equal(matchSlashTrigger("/Users/", 7), null);
  assert.equal(matchSlashTrigger("https://example.com/path", 24), null);
  assert.equal(matchSlashTrigger("foo/bar", 7), null);
  assert.equal(matchSlashTrigger("", 0), null);
});

test("applySlashReplacement removes trigger token without double spaces", () => {
  assert.deepEqual(applySlashReplacement("/rev check this", 0, 4), {
    nextInput: "check this",
    nextCaret: 0,
  });
  assert.deepEqual(applySlashReplacement("hãy dùng /skill để test", 9, 15), {
    nextInput: "hãy dùng để test",
    nextCaret: 9,
  });
  assert.deepEqual(applySlashReplacement("run /rev", 4, 8), {
    nextInput: "run ",
    nextCaret: 4,
  });
});

test("filterSlashMenuItems filters by id, Vietnamese description, badge, and caps at 30", () => {
  const skills: AgentSkillInfo[] = [
    {
      id: "matchbox-be-tests",
      name: "MatchBox BE Tests",
      description: "Chạy kiểm thử hồi quy Rust backend",
      scope: "workspace",
      path: "/repo/.agents/skills/matchbox-be-tests/SKILL.md",
      sourceLabel: "Workspace",
    },
    {
      id: "deploy-staging",
      name: "Deploy",
      description: "Triển khai staging an toàn",
      scope: "plugin",
      path: "/home/.matchbox-ide/packages/plugins/ops/skills/deploy-staging/SKILL.md",
      sourceLabel: "ops",
    },
  ];

  const all = filterSlashMenuItems("", skills, BUILTIN_SLASH_COMMANDS);
  assert.equal(all.length, 4);
  assert.equal(all[0].badge, "Workspace");
  assert.equal(all[1].badge, "ops");

  assert.deepEqual(
    filterSlashMenuItems("hồi quy", skills, BUILTIN_SLASH_COMMANDS).map((x) => x.id),
    ["matchbox-be-tests"]
  );
  assert.deepEqual(
    filterSlashMenuItems("ops", skills, BUILTIN_SLASH_COMMANDS).map((x) => x.id),
    ["deploy-staging"]
  );
  assert.deepEqual(
    filterSlashMenuItems("clear", skills, BUILTIN_SLASH_COMMANDS).map((x) => x.id),
    ["clear"]
  );

  const many: AgentSkillInfo[] = Array.from({ length: 45 }, (_, i) => ({
    id: `skill-${i}`,
    name: `Skill ${i}`,
    description: "desc",
    scope: "global",
    path: `/tmp/${i}/SKILL.md`,
    sourceLabel: "Global",
  }));
  assert.equal(filterSlashMenuItems("", many, BUILTIN_SLASH_COMMANDS).length, 30);
});

test("isSafeExternalUrl and splitTrailingUrlPunctuation handle chat links safely", () => {
  assert.equal(isSafeExternalUrl("https://github.com/thiennk97/IDE"), true);
  assert.equal(isSafeExternalUrl("http://localhost:1420"), true);
  assert.equal(isSafeExternalUrl("mailto:dev@example.com"), true);
  assert.equal(isSafeExternalUrl("javascript:alert(1)"), false);
  assert.equal(isSafeExternalUrl("file:///etc/passwd"), false);
  assert.equal(isSafeExternalUrl("https://"), false);
  assert.equal(isSafeExternalUrl("https://example.com/bad url"), false);

  assert.deepEqual(splitTrailingUrlPunctuation("https://example.com/page."), {
    url: "https://example.com/page",
    trailing: ".",
  });
  assert.deepEqual(splitTrailingUrlPunctuation("https://example.com/a),"), {
    url: "https://example.com/a",
    trailing: "),",
  });
  assert.deepEqual(
    splitTrailingUrlPunctuation("https://en.wikipedia.org/wiki/Rust_(programming_language)"),
    {
      url: "https://en.wikipedia.org/wiki/Rust_(programming_language)",
      trailing: "",
    }
  );
  assert.deepEqual(
    splitTrailingUrlPunctuation("https://en.wikipedia.org/wiki/Rust_(programming_language))."),
    {
      url: "https://en.wikipedia.org/wiki/Rust_(programming_language)",
      trailing: ").",
    }
  );
});

test("isImageFilePath recognizes image extensions case-insensitively", () => {
  assert.equal(isImageFilePath("/abs/shot.png"), true);
  assert.equal(isImageFilePath("photo.JPEG"), true);
  assert.equal(isImageFilePath("dir/banner.webp"), true);
  assert.equal(isImageFilePath("icon.svg"), true);
  assert.equal(isImageFilePath("pic.heic"), true);
  assert.equal(isImageFilePath("notes.txt"), false);
  assert.equal(isImageFilePath("doc.pdf"), false);
  assert.equal(isImageFilePath("src/App.tsx"), false);
});

test("extractUserMessageImages handles leading Gemini/Codex refs, Claude headers, and inline refs", () => {
  // Leading mixed image + non-image refs (Gemini/Codex format)
  const mixed = extractUserMessageImages(
    "@[/abs/path/a.png] @[/abs/path/app.ts]\nExplain this UI bug",
    "/repo"
  );
  assert.deepEqual(mixed.images, [{ label: "a.png", absPath: "/abs/path/a.png" }]);
  assert.equal(mixed.cleanedText, "@[/abs/path/app.ts]\nExplain this UI bug");

  // Paths with spaces
  const spaced = extractUserMessageImages(
    "@[/Users/me/My Shot 1.png] Compare layout",
    "/repo"
  );
  assert.deepEqual(spaced.images, [
    { label: "My Shot 1.png", absPath: "/Users/me/My Shot 1.png" },
  ]);
  assert.equal(spaced.cleanedText, "Compare layout");

  // Claude injected header block
  const claude = extractUserMessageImages(
    "Attached image file(s) (please use the Read tool to view them):\n- /abs/a.png\n- /abs/b.webp\n\nPrompt",
    "/repo"
  );
  assert.deepEqual(claude.images, [
    { label: "a.png", absPath: "/abs/a.png" },
    { label: "b.webp", absPath: "/abs/b.webp" },
  ]);
  assert.equal(claude.cleanedText, "Prompt");

  // Image-only prompt returns empty cleanedText
  const imageOnly = extractUserMessageImages("@[/abs/only.png]", "/repo");
  assert.deepEqual(imageOnly.images, [{ label: "only.png", absPath: "/abs/only.png" }]);
  assert.equal(imageOnly.cleanedText, "");

  // Inline image ref extracted while kept in cleanedText and deduplicated
  const inline = extractUserMessageImages(
    "@[/repo/assets/logo.png]\nCheck @[assets/logo.png] and @[assets/banner.jpg] here",
    "/repo"
  );
  assert.deepEqual(inline.images, [
    { label: "logo.png", absPath: "/repo/assets/logo.png" },
    { label: "banner.jpg", absPath: "/repo/assets/banner.jpg" },
  ]);
  assert.equal(inline.cleanedText, "Check @[assets/logo.png] and @[assets/banner.jpg] here");
});

test("dragDropPositionToCss keeps logical points on macOS and scales physical pixels on Windows", () => {
  // macOS (wry WKWebView) emits AppKit logical points even on Retina 2x/3x
  assert.deepEqual(dragDropPositionToCss({ x: 180, y: 320 }, { isMacPlatform: true, dpr: 2 }), {
    x: 180,
    y: 320,
  });
  assert.deepEqual(dragDropPositionToCss({ x: 180, y: 320 }, { isMacPlatform: true, dpr: 3 }), {
    x: 180,
    y: 320,
  });

  // Windows (wry WebView2) emits physical pixels from ScreenToClient
  assert.deepEqual(dragDropPositionToCss({ x: 300, y: 450 }, { isMacPlatform: false, dpr: 1.5 }), {
    x: 200,
    y: 300,
  });
  assert.deepEqual(dragDropPositionToCss({ x: 360, y: 640 }, { isMacPlatform: false, dpr: 2 }), {
    x: 180,
    y: 320,
  });

  // Defensive fallback for invalid DPR
  assert.deepEqual(dragDropPositionToCss({ x: 120, y: 240 }, { isMacPlatform: false, dpr: 0 }), {
    x: 120,
    y: 240,
  });
  assert.deepEqual(
    dragDropPositionToCss({ x: 120, y: 240 }, { isMacPlatform: false, dpr: Number.NaN }),
    {
      x: 120,
      y: 240,
    }
  );
});

test("getFeatureGuideGroups returns 6 complete groups with platform-aware shortcuts", () => {
  const macGroups = getFeatureGuideGroups("Cmd");
  const winGroups = getFeatureGuideGroups("Ctrl");

  assert.equal(macGroups.length, 6);
  const ids = new Set(macGroups.map((g) => g.id));
  assert.equal(ids.size, 6);

  for (const g of macGroups) {
    assert.ok(g.title.trim().length > 0);
    assert.ok(g.summary.trim().length > 0);
    assert.ok(g.items.length >= 3);
    for (const item of g.items) {
      assert.ok(item.title.trim().length > 0);
      assert.ok(item.description.trim().length > 0);
    }
  }

  const macText = JSON.stringify(macGroups);
  const winText = JSON.stringify(winGroups);
  assert.ok(macText.includes("Cmd+P") && macText.includes("Cmd+V"));
  assert.ok(winText.includes("Ctrl+P") && winText.includes("Ctrl+V"));
  assert.ok(macText.includes("Keep-Awake"));
  assert.ok(macText.includes("Multiple Threads"));
  assert.ok(macText.includes("Kéo-thả"));
  assert.ok(macText.includes("History"));
  assert.ok(macText.includes("Multi-LSP"));
});

test("reorderItemByIndex moves items cleanly without mutating the source array", () => {
  const original = ["a", "b", "c", "d"];
  assert.deepEqual(reorderItemByIndex(original, 0, 2), ["b", "c", "a", "d"]);
  assert.deepEqual(reorderItemByIndex(original, 3, 1), ["a", "d", "b", "c"]);
  assert.deepEqual(reorderItemByIndex(original, 2, 2), ["a", "b", "c", "d"]);
  assert.deepEqual(reorderItemByIndex(original, -1, 1), ["a", "b", "c", "d"]);
  assert.deepEqual(reorderItemByIndex(original, 1, 9), ["a", "b", "c", "d"]);
  assert.deepEqual(original, ["a", "b", "c", "d"]);
});

test("computeDragSwapTarget swaps across asymmetric deadzone thresholds and avoids jitter", () => {
  const left = { left: 10, width: 100 }; // 55% threshold = 65
  const right = { left: 210, width: 100 }; // 45% threshold = 255

  // Inside deadzone: no swap
  assert.equal(computeDragSwapTarget(1, 100, left, right, 3), null);
  assert.equal(computeDragSwapTarget(1, 65, left, right, 3), null);
  assert.equal(computeDragSwapTarget(1, 255, left, right, 3), null);

  // Cross left / right thresholds
  assert.equal(computeDragSwapTarget(1, 64.9, left, right, 3), 0);
  assert.equal(computeDragSwapTarget(1, 255.1, left, right, 3), 2);

  // Edge guards & small arrays
  assert.equal(computeDragSwapTarget(0, 0, null, right, 3), null);
  assert.equal(computeDragSwapTarget(2, 999, left, null, 3), null);
  assert.equal(computeDragSwapTarget(0, 50, null, null, 1), null);
});

test("computeIndentFoldRange folds Ruby RSpec blocks while keeping closing and trailing blank lines visible", () => {
  const doc = Text.of([
    "RSpec.describe Order, type: :model do", // 1
    "  # comment", // 2
    "  describe '#total' do", // 3
    "    let(:order) do", // 4
    "      FactoryBot.create(", // 5
    "        :order,", // 6
    "        status: :paid", // 7
    "      )", // 8
    "    end", // 9
    "", // 10
    "    it 'works' do", // 11
    "      expect(order).to be_present", // 12
    "    end", // 13
    "  end", // 14
    "", // 15
    "  # region Helpers", // 16
    "    def helper; end", // 17
    "  # endregion", // 18
    "end", // 19
  ]);

  const foldOf = (lineNo: number) => {
    const l = doc.line(lineNo);
    return computeIndentFoldRange(doc, l.from, l.to, 2);
  };

  // Top-level RSpec.describe folds through line 18 (keeps `end` on line 19 visible)
  const r1 = foldOf(1);
  assert.ok(r1);
  assert.equal(r1.from, doc.line(1).to);
  assert.equal(r1.to, doc.line(18).to);

  // Nested `let(:order) do` folds through line 8 (keeps `end` on line 9 and blank line 10 visible)
  const r4 = foldOf(4);
  assert.ok(r4);
  assert.equal(r4.from, doc.line(4).to);
  assert.equal(r4.to, doc.line(8).to);

  // Multi-line FactoryBot.create( folds lines 6-7 (keeps `)` on line 8 visible)
  const r5 = foldOf(5);
  assert.ok(r5);
  assert.equal(r5.from, doc.line(5).to);
  assert.equal(r5.to, doc.line(7).to);

  // Pure closing lines and normal comments are not foldable
  assert.equal(foldOf(2), null);
  assert.equal(foldOf(8), null);
  assert.equal(foldOf(9), null);
  assert.equal(foldOf(10), null);
  assert.equal(foldOf(14), null);
  assert.equal(foldOf(19), null);

  // # region comments remain foldable
  const r16 = foldOf(16);
  assert.ok(r16);
  assert.equal(r16.from, doc.line(16).to);
  assert.equal(r16.to, doc.line(17).to);
});

test("computeFoldRangesAtLevel returns exact ranges for nesting levels 1, 2, and 3", () => {
  const doc = Text.of([
    "class Order", // 1 (level 1)
    "  def calculate", // 2 (level 2)
    "    items.each do |item|", // 3 (level 3)
    "      sum += item.price", // 4
    "    end", // 5
    "  end", // 6
    "end", // 7
  ]);

  const getFold = (from: number, to: number) => computeIndentFoldRange(doc, from, to, 2);

  const l1 = computeFoldRangesAtLevel(doc, getFold, 1);
  assert.deepEqual(l1, [{ from: doc.line(1).to, to: doc.line(6).to }]);

  const l2 = computeFoldRangesAtLevel(doc, getFold, 2);
  assert.deepEqual(l2, [{ from: doc.line(2).to, to: doc.line(5).to }]);

  const l3 = computeFoldRangesAtLevel(doc, getFold, 3);
  assert.deepEqual(l3, [{ from: doc.line(3).to, to: doc.line(4).to }]);

  assert.deepEqual(computeFoldRangesAtLevel(doc, getFold, 0), []);
});

test("splitMarkdownChunksIncremental matches splitMarkdownChunks at every streaming step", () => {
  const sample = [
    "# Heading One",
    "",
    "Intro paragraph with **bold** and `code`.",
    "Second line of intro.",
    "",
    "- item 1",
    "- item 2",
    "",
    "| Col A | Col B |",
    "| --- | --- |",
    "| 1 | 2 |",
    "",
    "````markdown",
    "Outer fence example",
    "```ts",
    "const nested = true;",
    "```",
    "````",
    "",
    "Paragraph right before fence",
    "```rust",
    "fn main() {",
    "    println!(\"hi\");",
    "}",
    "```",
    "",
    "Trailing partial fence",
    "```js",
    "const incomplete = 1;",
  ].join("\r\n");

  for (const step of [1, 2, 3, 5, 7]) {
    let cache: IncrementalMarkdownCache | null = null;
    for (let i = 0; i <= sample.length; i += step) {
      const prefix = sample.slice(0, i);
      const res = splitMarkdownChunksIncremental(prefix, cache);
      cache = res.nextCache;
      assert.deepEqual(
        res.chunks,
        splitMarkdownChunks(prefix),
        `mismatch at step=${step}, i=${i}`
      );
    }
    const finalRes = splitMarkdownChunksIncremental(sample, cache);
    assert.deepEqual(finalRes.chunks, splitMarkdownChunks(sample));
  }

  // Non-append edit resets cache safely
  const initial = splitMarkdownChunksIncremental("a\n\nb\n\nc\n\nd", null);
  assert.ok(initial.nextCache.stableChunks.length > 0);
  const edited = splitMarkdownChunksIncremental("x\n\ny", initial.nextCache);
  assert.deepEqual(edited.chunks, splitMarkdownChunks("x\n\ny"));
});

test("shouldEnableLargeFileMode detects byte and line thresholds accurately", () => {
  const small = shouldEnableLargeFileMode("const a = 1;\nconst b = 2;\n");
  assert.equal(small.isLarge, false);
  assert.equal(small.lines, 3);

  const manyLines = "x\n".repeat(LARGE_FILE_MODE_LINES);
  assert.equal(shouldEnableLargeFileMode(manyLines).isLarge, true);

  const manyBytes = "a".repeat(LARGE_FILE_MODE_BYTES + 1);
  assert.equal(shouldEnableLargeFileMode(manyBytes).isLarge, true);
});

test("changeSetToLspChanges orders multi-range edits end-to-start with UTF-16 offsets", () => {
  // Include surrogate pair emoji (length 2 in UTF-16) before second edit on same line
  const doc = Text.of(["const x = '😀foo';", "const y = 'bar';"]);
  const changes = ChangeSet.of(
    [
      { from: 13, to: 16, insert: "baz" }, // 'foo' after 2-unit emoji
      { from: doc.line(2).from + 11, to: doc.line(2).from + 14, insert: "qux" }, // 'bar'
    ],
    doc.length
  );
  const lspDeltas = changeSetToLspChanges(doc, changes);
  assert.equal(lspDeltas.length, 2);
  // Reverse order: line 1 edit comes first
  assert.deepEqual(lspDeltas[0], {
    range: {
      start: { line: 1, character: 11 },
      end: { line: 1, character: 14 },
    },
    text: "qux",
  });
  assert.deepEqual(lspDeltas[1], {
    range: {
      start: { line: 0, character: 13 },
      end: { line: 0, character: 16 },
    },
    text: "baz",
  });
});

test("capToolPayload and formatToolPayloadForDisplay handle commands, outputs, and truncation", () => {
  assert.equal(formatToolPayloadForDisplay(null), null);
  assert.equal(formatToolPayloadForDisplay({}), null);
  assert.equal(
    formatToolPayloadForDisplay({ command: "npm test", exitCode: 0, output: "ok" }),
    "$ npm test\nExit code: 0\nok"
  );
  assert.equal(
    formatToolPayloadForDisplay([{ type: "text", text: "line 1" }, { type: "text", text: "line 2" }]),
    "line 1\nline 2"
  );

  const capped = capToolPayload({ stdout: "a".repeat(300) }, 100) as { stdout: string };
  assert.ok(capped.stdout.includes("truncated"));
  assert.ok(capped.stdout.length < 180);

  // Non-string output with exitCode and extra error field must not be dropped
  const objOut = formatToolPayloadForDisplay({
    exitCode: 1,
    output: { items: [1, 2] },
    error: "failed",
  });
  assert.ok(objOut?.includes("Exit code: 1"));
  assert.ok(objOut?.includes("items"));
  assert.ok(objOut?.includes("failed"));

  // Command array support without duplicating JSON command field
  const cmdArr = formatToolPayloadForDisplay({ command: ["git", "status"], cwd: "/repo" });
  assert.ok(cmdArr?.startsWith("$ git status"));
  assert.ok(cmdArr?.includes('"/repo"'));
  assert.equal(cmdArr?.includes('"command"'), false);

  // Numeric array capping & circular reference safety
  const nums = Array.from({ length: 50 }, (_, i) => i);
  const cappedNums = capToolPayload({ a: nums, b: nums, c: nums }, 120) as Record<string, unknown>;
  assert.ok(JSON.stringify(cappedNums).length < 400);
  const circ: Record<string, unknown> = { name: "loop" };
  circ.self = circ;
  assert.doesNotThrow(() => capToolPayload(circ));
  assert.doesNotThrow(() => formatToolPayloadForDisplay(circ));

  // Hard final character cap
  const huge = formatToolPayloadForDisplay("z".repeat(500), 120);
  assert.ok(huge && huge.includes("truncated") && huge.length < 200);

  // Lightweight existence check
  assert.equal(hasToolDetailContent(null), false);
  assert.equal(hasToolDetailContent("   "), false);
  assert.equal(hasToolDetailContent({}), false);
  assert.equal(hasToolDetailContent([]), false);
  assert.equal(hasToolDetailContent([{ type: "text", text: "" }]), false);
  assert.equal(hasToolDetailContent([{ type: "text", text: "   " }]), false);
  assert.equal(hasToolDetailContent([{ type: "text", text: "ok" }]), true);
  assert.equal(hasToolDetailContent({ output: "" }), false);
  assert.equal(hasToolDetailContent({ stdout: "   ", stderr: "" }), false);
  assert.equal(hasToolDetailContent({ command: "ls" }), true);
  assert.equal(hasToolDetailContent([1]), true);
});

test("normalizeForCompare unifies slashes, trailing separators, and Windows drive casing", () => {
  assert.equal(normalizeForCompare("C:\\Repo\\Src\\"), normalizeForCompare("c:/repo/src"));
  assert.equal(normalizeForCompare("/Users/dev/app/"), normalizeForCompare("/Users/dev/app"));
  assert.notEqual(normalizeForCompare("/Users/dev/App"), normalizeForCompare("/Users/dev/app"));
});

test("canReuseStartedSession rejects empty, whitespace, excluded, and already-open session IDs", () => {
  const openThreads = { "sess-a": { sessionId: "sess-a" } };
  assert.equal(canReuseStartedSession("", openThreads), false);
  assert.equal(canReuseStartedSession("   ", openThreads), false);
  assert.equal(canReuseStartedSession(null, openThreads), false);
  assert.equal(canReuseStartedSession(undefined, openThreads), false);
  assert.equal(canReuseStartedSession("sess-a", openThreads), false);
  assert.equal(canReuseStartedSession("sess-b", openThreads, "sess-b"), false);
  assert.equal(canReuseStartedSession("sess-b", openThreads, "sess-old"), true);
});

test("isTempSessionId only flags optimistic new-/clearing- tab ids", () => {
  assert.equal(isTempSessionId("new-123-ab"), true);
  assert.equal(isTempSessionId("clearing-123-ab"), true);
  assert.equal(isTempSessionId("sess-new-1"), false);
  assert.equal(isTempSessionId(""), false);
  assert.equal(isTempSessionId(undefined), false);
});

test("remapContextViewSession resolves or drops a background temp tab without leaving it current", () => {
  const view = { openThreadIds: ["sess-a", "new-1"], currentSessionId: "new-1", label: "x" };
  const resolved = remapContextViewSession(view, "new-1", "sess-b");
  assert.deepEqual(resolved.openThreadIds, ["sess-a", "sess-b"]);
  assert.equal(resolved.currentSessionId, "sess-b");
  assert.equal(resolved.label, "x");

  const deduped = remapContextViewSession(view, "new-1", "sess-a");
  assert.deepEqual(deduped.openThreadIds, ["sess-a"]);
  assert.equal(deduped.currentSessionId, "sess-a");

  const dropped = remapContextViewSession(view, "new-1", null, "sess-a");
  assert.deepEqual(dropped.openThreadIds, ["sess-a"]);
  assert.equal(dropped.currentSessionId, "sess-a");

  const droppedNoFallback = remapContextViewSession(view, "new-1", null, "gone");
  assert.equal(droppedNoFallback.currentSessionId, "sess-a");
  const droppedLast = remapContextViewSession(
    { openThreadIds: ["new-1"], currentSessionId: "new-1" },
    "new-1",
    null
  );
  assert.deepEqual(droppedLast.openThreadIds, []);
  assert.equal(droppedLast.currentSessionId, "");

  const untouched = remapContextViewSession(
    { openThreadIds: ["sess-a", "new-1"], currentSessionId: "sess-a" },
    "new-1",
    null
  );
  assert.equal(untouched.currentSessionId, "sess-a");
});

test("restoreUnsentComposerDraft puts a failed prompt back without clobbering newer input", () => {
  const empty = { input: "", lineRefs: [], attachedPaths: [], pastedImages: [], selectedSkills: [] };
  const img = { id: "img-1", name: "a.png", mimeType: "image/png", dataBase64: "AA==" };
  const skill = { id: "review", name: "Review", path: "/s/review.md", scope: "user" };
  const unsent = {
    input: "fix the bug",
    lineRefs: [{ path: "/a.ts", lineRange: "L1-L2" }],
    attachedPaths: ["/a.ts"],
    pastedImages: [img],
    selectedSkills: [skill],
  } as any;

  // Empty composer -> restored verbatim
  assert.deepEqual(restoreUnsentComposerDraft(empty, unsent), unsent);
  // Nothing unsent -> composer untouched (same reference)
  const typed = { ...empty, input: "new text" };
  assert.equal(restoreUnsentComposerDraft(typed, empty), typed);

  // User typed meanwhile -> unsent first, newer text kept, attachments merged & deduped
  const merged = restoreUnsentComposerDraft(
    {
      input: "new text",
      lineRefs: [{ path: "/a.ts", lineRange: "L1-L2" }, { path: "/b.ts", lineRange: "L5" }],
      attachedPaths: ["/a.ts", "/b.ts"],
      pastedImages: [img],
      selectedSkills: [skill],
    } as any,
    unsent
  );
  assert.equal(merged.input, "fix the bug\nnew text");
  assert.deepEqual(merged.attachedPaths, ["/a.ts", "/b.ts"]);
  assert.equal(merged.lineRefs.length, 2);
  assert.equal(merged.pastedImages.length, 1);
  assert.equal(merged.selectedSkills.length, 1);

  // Attachment-only unsent prompt keeps the user's newer text as-is
  const attachOnly = restoreUnsentComposerDraft(typed, { ...empty, attachedPaths: ["/c.ts"] });
  assert.equal(attachOnly.input, "new text");
  assert.deepEqual(attachOnly.attachedPaths, ["/c.ts"]);
});

test("toReplaceableSessionId only forwards real backend sessions for server-side replacement", () => {
  assert.equal(toReplaceableSessionId("sess-1"), "sess-1");
  assert.equal(toReplaceableSessionId("  sess-2  "), "sess-2");
  assert.equal(toReplaceableSessionId("new-123-ab"), null);
  assert.equal(toReplaceableSessionId("clearing-123-ab"), null);
  assert.equal(toReplaceableSessionId(""), null);
  assert.equal(toReplaceableSessionId("   "), null);
  assert.equal(toReplaceableSessionId(null), null);
  assert.equal(toReplaceableSessionId(undefined), null);
});

test("hasBackgroundTabFor checks whether a background view still owns an optimistic tab", () => {
  assert.equal(hasBackgroundTabFor(undefined, "new-1"), false);
  assert.equal(hasBackgroundTabFor({ openThreadIds: ["sess-a"] }, "new-1"), false);
  assert.equal(hasBackgroundTabFor({ openThreadIds: ["sess-a", "new-1"] }, "new-1"), true);
});

test("shouldInvalidateCachedView preserves views while a temp tab is mid-provisioning", () => {
  assert.equal(shouldInvalidateCachedView("sess-a", ["sess-a"], false), false);
  assert.equal(shouldInvalidateCachedView("sess-b", ["sess-a"], false), true);
  assert.equal(shouldInvalidateCachedView("sess-a", ["clearing-1"], true), false);
  assert.equal(shouldInvalidateCachedView("", ["sess-a"], false), false);
  assert.equal(shouldInvalidateCachedView(null, ["sess-a"], false), false);
});

test("hasFocusCwdMismatch flags only when a non-empty focus differs from the session cwd", () => {
  assert.equal(hasFocusCwdMismatch("/ws/proj-a", "/ws/proj-b"), true);
  assert.equal(hasFocusCwdMismatch("/ws/proj-a", "/ws/proj-a"), false);
  assert.equal(hasFocusCwdMismatch("/ws/proj-a/", "/ws/proj-a"), false);
  assert.equal(hasFocusCwdMismatch("/ws/proj-a", ""), false);
  assert.equal(hasFocusCwdMismatch("", "/ws/proj-b"), false);
  assert.equal(hasFocusCwdMismatch(null, "/ws/proj-b"), false);
  assert.equal(hasFocusCwdMismatch("/ws/proj-a", undefined), false);
});

test("shouldRunBackgroundUpdateCheck still polls when an update is already available so latest.json stays fresh", () => {
  const now = 10 * 60 * 1000;
  // Already have an available update -> background check MUST still run to pick up newer releases
  assert.equal(
    shouldRunBackgroundUpdateCheck({
      status: "available",
      isChecking: false,
      modalOpen: false,
      now,
      lastCheckAt: 0,
      minIntervalMs: 5 * 60 * 1000,
    }),
    true
  );
  // Blocked when modal is open, already checking, downloading/installing, or within throttle window
  assert.equal(
    shouldRunBackgroundUpdateCheck({
      status: "available",
      isChecking: false,
      modalOpen: true,
      now,
      lastCheckAt: 0,
      minIntervalMs: 0,
    }),
    false
  );
  assert.equal(
    shouldRunBackgroundUpdateCheck({
      status: "downloading",
      isChecking: false,
      modalOpen: false,
      now,
      lastCheckAt: 0,
      minIntervalMs: 0,
    }),
    false
  );
  assert.equal(
    shouldRunBackgroundUpdateCheck({
      status: "installing",
      isChecking: false,
      modalOpen: false,
      now,
      lastCheckAt: 0,
      minIntervalMs: 0,
    }),
    false
  );
  assert.equal(
    shouldRunBackgroundUpdateCheck({
      status: "available",
      isChecking: false,
      modalOpen: false,
      now,
      lastCheckAt: now - 60_000,
      minIntervalMs: 5 * 60 * 1000,
    }),
    false
  );
});

test("shouldRefreshBeforeInstall enforces freshness window before downloadAndInstall", () => {
  assert.equal(shouldRefreshBeforeInstall(50_000, 0), true);
  assert.equal(
    shouldRefreshBeforeInstall(50_000, 50_000 - UPDATE_REFRESH_BEFORE_INSTALL_MS + 1),
    false
  );
  assert.equal(
    shouldRefreshBeforeInstall(50_000, 50_000 - UPDATE_REFRESH_BEFORE_INSTALL_MS),
    true
  );
});

test("parseUnifiedDiff tracks old/new line numbers, strips +/- signs cleanly, and counts stats", () => {
  const sample = [
    "diff --git a/src/foo.ts b/src/foo.ts",
    "index 1111111..2222222 100644",
    "--- a/src/foo.ts",
    "+++ b/src/foo.ts",
    "@@ -10,4 +10,5 @@ export function demo() {",
    "   const a = 1;",
    "-  const b = 2;",
    "+  const b = 3;",
    "+  const c = 4;",
    "   return a + b;",
    "",
  ].join("\r\n");

  const parsed = parseUnifiedDiff(sample);
  assert.equal(parsed.addedCount, 2);
  assert.equal(parsed.removedCount, 1);
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.rows.length, 6);

  assert.equal(parsed.rows[0].kind, "hunk");
  assert.equal(parsed.rows[0].oldLineNo, null);
  assert.equal(parsed.rows[0].newLineNo, null);

  assert.deepEqual(parsed.rows[1], {
    kind: "context",
    oldLineNo: 10,
    newLineNo: 10,
    sign: " ",
    text: "  const a = 1;",
  });
  assert.deepEqual(parsed.rows[2], {
    kind: "del",
    oldLineNo: 11,
    newLineNo: null,
    sign: "-",
    text: "  const b = 2;",
  });
  assert.deepEqual(parsed.rows[3], {
    kind: "add",
    oldLineNo: null,
    newLineNo: 11,
    sign: "+",
    text: "  const b = 3;",
  });
  assert.deepEqual(parsed.rows[4], {
    kind: "add",
    oldLineNo: null,
    newLineNo: 12,
    sign: "+",
    text: "  const c = 4;",
  });
  assert.deepEqual(parsed.rows[5], {
    kind: "context",
    oldLineNo: 12,
    newLineNo: 13,
    sign: " ",
    text: "  return a + b;",
  });
});

test("parseUnifiedDiff handles truncation and multi-file commit diffs", () => {
  const multi = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,1 +1,1 @@",
    "-old",
    "+new",
    "diff --git a/b.ts b/b.ts",
    "--- a/b.ts",
    "+++ b/b.ts",
    "@@ -5,1 +5,1 @@",
    "+added",
  ].join("\n");

  const parsed = parseUnifiedDiff(multi);
  assert.equal(parsed.addedCount, 2);
  assert.equal(parsed.removedCount, 1);
  assert.equal(parsed.rows.some((r) => r.kind === "meta" && r.text === "File: b.ts"), true);

  const capped = parseUnifiedDiff(multi, 2);
  assert.equal(capped.truncated, true);
  assert.equal(capped.rows.length, 2);
  assert.equal(capped.totalLines, 6);
});
