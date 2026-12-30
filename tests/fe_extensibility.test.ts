import test from "node:test";
import assert from "node:assert/strict";
import { detectLspTargets, inferLspLanguageId } from "../src/lib/languages";
import { extractUserMessageImages } from "../src/lib/chatImageUtils";
import { getFeatureGuideGroups } from "../src/lib/featureGuide";
import {
  dragDropPositionToCss,
  isImageFilePath,
  isSafeExternalUrl,
  splitTrailingUrlPunctuation,
} from "../src/lib/pathUtils";
import {
  applySlashReplacement,
  BUILTIN_SLASH_COMMANDS,
  filterSlashMenuItems,
  matchSlashTrigger,
} from "../src/lib/slashSkillUtils";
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
