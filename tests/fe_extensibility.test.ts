import test from "node:test";
import assert from "node:assert/strict";
import { detectLspTargets, inferLspLanguageId } from "../src/lib/languages";
import { isSafeExternalUrl, splitTrailingUrlPunctuation } from "../src/lib/pathUtils";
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
