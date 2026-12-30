import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpFile = path.join(
  os.tmpdir(),
  `matchbox-fe-tests-${process.pid}-${Date.now()}.mjs`
);

try {
  await build({
    entryPoints: ["tests/fe_extensibility.test.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: tmpFile,
    logLevel: "silent",
  });

  const result = spawnSync(process.execPath, ["--test", tmpFile], {
    stdio: "inherit",
  });
  process.exitCode = result.status ?? 1;
} finally {
  try {
    if (fs.existsSync(tmpFile)) {
      fs.unlinkSync(tmpFile);
    }
  } catch {
    // ignore cleanup failure
  }
}
