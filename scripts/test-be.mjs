#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const srcTauriDir = path.join(repoRoot, "src-tauri");

const env = { ...process.env };

if (process.platform === "win32") {
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") || "PATH";
  const entries = (env[pathKey] || "").split(";").filter(Boolean);
  const winlibsCandidates = [
    path.join(os.homedir(), "AppData", "Local", "winlibs", "mingw64", "bin"),
    "C:\\winlibs\\mingw64\\bin",
    "C:\\mingw64\\bin",
  ];
  const winlibs = winlibsCandidates.find((dir) => fs.existsSync(path.join(dir, "gcc.exe")));
  if (winlibs) {
    const cleaned = entries.filter((p) => !/llvm-mingw/i.test(p) && p.toLowerCase() !== winlibs.toLowerCase());
    env[pathKey] = [winlibs, ...cleaned].join(";");
  }
}

const extraArgs = process.argv.slice(2);
const cargoArgs = ["test", "--lib", "--tests", ...extraArgs];

console.log(`[MatchBoxIDE BE Tests] cargo ${cargoArgs.join(" ")}`);
const res = spawnSync("cargo", cargoArgs, {
  cwd: srcTauriDir,
  env,
  stdio: "inherit",
  shell: false,
});

process.exit(res.status ?? 1);
