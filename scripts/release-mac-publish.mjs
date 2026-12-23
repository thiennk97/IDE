#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO = process.env.GITHUB_REPO || "thiennk97/IDE";
const ROOT = process.cwd();
const args = new Set(process.argv.slice(2));
const skipBuild = args.has("--skip-build");
const dryRun = args.has("--dry-run");

const tauriConfPath = path.join(ROOT, "src-tauri", "tauri.conf.json");
const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, "utf8"));
const version = tauriConf.version;
const tag = `v${version}`;

function fail(msg) {
  console.error(`\n[release-mac] ERROR: ${msg}`);
  process.exit(1);
}

function getGithubToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim();
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN.trim();
  try {
    const tok = execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (tok) return tok;
  } catch {
    // gh not installed or not authenticated
  }
  return "";
}

async function ghFetch(url, token, options = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": "matchbox-release-mac",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(options.headers || {}),
  };
  const res = await fetch(url, { ...options, headers });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`GitHub API ${res.status} ${res.statusText} (${url}): ${text.slice(0, 400)}`);
  }
  return res;
}

function findBundleArtifacts() {
  const bundleBases = [
    path.join(ROOT, "src-tauri", "target", "aarch64-apple-darwin", "release", "bundle"),
    path.join(ROOT, "src-tauri", "target", "release", "bundle"),
  ];
  for (const base of bundleBases) {
    const dmgDir = path.join(base, "dmg");
    const macosDir = path.join(base, "macos");
    if (!fs.existsSync(macosDir)) continue;

    const tarGz = fs
      .readdirSync(macosDir)
      .find((f) => f.endsWith(".app.tar.gz"));
    const sig = tarGz && fs.existsSync(path.join(macosDir, `${tarGz}.sig`)) ? `${tarGz}.sig` : null;
    const dmg = fs.existsSync(dmgDir)
      ? fs.readdirSync(dmgDir).find((f) => f.endsWith(".dmg") && f.includes(version)) ||
        fs.readdirSync(dmgDir).find((f) => f.endsWith(".dmg"))
      : null;

    if (tarGz && sig) {
      return {
        tarGzPath: path.join(macosDir, tarGz),
        sigPath: path.join(macosDir, sig),
        dmgPath: dmg ? path.join(dmgDir, dmg) : null,
      };
    }
  }
  return null;
}

function runLocalSignedBuild() {
  const keyPath =
    process.env.TAURI_SIGNING_PRIVATE_KEY ||
    path.join(os.homedir(), ".tauri", "matchbox-ide.key");
  if (!process.env.TAURI_SIGNING_PRIVATE_KEY && !fs.existsSync(keyPath)) {
    fail(`Signing key not found at ${keyPath}. Set TAURI_SIGNING_PRIVATE_KEY.`);
  }
  const keyValue = fs.existsSync(keyPath) ? fs.readFileSync(keyPath, "utf8") : keyPath;

  console.log(`[release-mac] Building signed MatchBoxIDE ${tag} (aarch64-apple-darwin)...`);
  const res = spawnSync(
    "npx",
    ["tauri", "build", "--target", "aarch64-apple-darwin"],
    {
      cwd: ROOT,
      stdio: "inherit",
      env: {
        ...process.env,
        TAURI_SIGNING_PRIVATE_KEY: keyValue,
        TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD || "",
      },
    }
  );
  if (res.status !== 0) {
    fail(`tauri build exited with code ${res.status}`);
  }
}

async function uploadAsset(token, release, assetName, buffer, contentType) {
  const existing = (release.assets || []).find((a) => a.name === assetName);
  if (existing) {
    console.log(`[release-mac] Replacing existing asset: ${assetName}`);
    await ghFetch(
      `https://api.github.com/repos/${REPO}/releases/assets/${existing.id}`,
      token,
      { method: "DELETE" }
    );
  }
  const uploadBase = release.upload_url.replace(/\{[^}]+\}$/, "");
  const uploadUrl = `${uploadBase}?name=${encodeURIComponent(assetName)}`;
  console.log(`[release-mac] Uploading ${assetName} (${(buffer.length / 1024 / 1024).toFixed(2)} MB)...`);
  await ghFetch(uploadUrl, token, {
    method: "POST",
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(buffer.length),
    },
    body: buffer,
  });
}

async function main() {
  if (!skipBuild) {
    runLocalSignedBuild();
  }

  const artifacts = findBundleArtifacts();
  if (!artifacts) {
    fail("Signed macOS bundle (.app.tar.gz + .sig) not found. Run without --skip-build.");
  }
  console.log("[release-mac] Found artifacts:", artifacts);

  const signature = fs.readFileSync(artifacts.sigPath, "utf8").trim();
  const tarName = "MatchBoxIDE_aarch64.app.tar.gz";
  const sigName = `${tarName}.sig`;
  const dmgName = `MatchBoxIDE_${version}_aarch64.dmg`;
  const downloadUrl = `https://github.com/${REPO}/releases/download/${tag}/${tarName}`;

  if (dryRun) {
    console.log("[release-mac] Dry run OK:", { tag, tarName, dmgName, downloadUrl, sigLen: signature.length });
    return;
  }

  const token = getGithubToken();
  if (!token) {
    fail(
      `Missing GitHub auth token.\n` +
        `Run one of:\n` +
        `  1) brew install gh && gh auth login\n` +
        `  2) GITHUB_TOKEN=<your_pat> npm run release:mac:publish -- --skip-build`
    );
  }

  // 1) Find or create draft release for tag
  const relListRes = await ghFetch(`https://api.github.com/repos/${REPO}/releases?per_page=30`, token);
  const relList = await relListRes.json();
  let release = relList.find((r) => r.tag_name === tag);

  if (!release) {
    console.log(`[release-mac] Creating draft release ${tag}...`);
    const createRes = await ghFetch(`https://api.github.com/repos/${REPO}/releases`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tag_name: tag,
        name: `MatchBoxIDE ${tag}`,
        body: `MatchBoxIDE ${tag}`,
        draft: true,
        prerelease: false,
      }),
    });
    release = await createRes.json();
  } else {
    console.log(`[release-mac] Found release ${tag} (id=${release.id}, draft=${release.draft})`);
  }

  // 2) Download & merge existing latest.json (preserves windows-x86_64 entries from CI)
  let latestJson = {
    version,
    notes: release.body || `MatchBoxIDE ${tag}`,
    pub_date: new Date().toISOString(),
    platforms: {},
  };

  const existingLatest = (release.assets || []).find((a) => a.name === "latest.json");
  if (existingLatest) {
    console.log("[release-mac] Merging with existing latest.json on release...");
    const latestRes = await ghFetch(
      `https://api.github.com/repos/${REPO}/releases/assets/${existingLatest.id}`,
      token,
      { headers: { Accept: "application/octet-stream" } }
    );
    try {
      const parsed = await latestRes.json();
      latestJson = {
        ...latestJson,
        ...parsed,
        version,
        pub_date: new Date().toISOString(),
        platforms: { ...(parsed.platforms || {}) },
      };
    } catch {
      console.warn("[release-mac] Existing latest.json was invalid JSON, regenerating.");
    }
  }

  latestJson.platforms["darwin-aarch64"] = { signature, url: downloadUrl };
  latestJson.platforms["darwin-aarch64-app"] = { signature, url: downloadUrl };

  // 3) Upload macOS assets + merged latest.json
  await uploadAsset(token, release, tarName, fs.readFileSync(artifacts.tarGzPath), "application/gzip");
  await uploadAsset(token, release, sigName, Buffer.from(signature, "utf8"), "text/plain");
  if (artifacts.dmgPath) {
    await uploadAsset(token, release, dmgName, fs.readFileSync(artifacts.dmgPath), "application/octet-stream");
  }
  await uploadAsset(
    token,
    release,
    "latest.json",
    Buffer.from(JSON.stringify(latestJson, null, 2), "utf8"),
    "application/json"
  );

  // 4) Auto-publish only when BOTH macOS & Windows entries exist in latest.json
  const platforms = Object.keys(latestJson.platforms);
  const hasMac = Boolean(latestJson.platforms["darwin-aarch64"]);
  const hasWin = Boolean(
    latestJson.platforms["windows-x86_64"] ||
      latestJson.platforms["windows-x86_64-nsis"] ||
      latestJson.platforms["windows-x86_64-msi"]
  );

  console.log(`[release-mac] Platforms in latest.json: ${platforms.join(", ")}`);

  if (hasMac && hasWin) {
    if (release.draft) {
      console.log(`[release-mac] Both macOS & Windows ready — publishing ${tag}...`);
      const pubRes = await ghFetch(
        `https://api.github.com/repos/${REPO}/releases/${release.id}`,
        token,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ draft: false }),
        }
      );
      const published = await pubRes.json();
      console.log(`[release-mac] Published: ${published.html_url}`);
    } else {
      console.log(`[release-mac] Release ${tag} is already published: ${release.html_url}`);
    }
  } else {
    console.log(
      `[release-mac] Uploaded macOS artifacts to Draft ${tag}. ` +
        `Release stays Draft until Windows CI uploads its assets (then CI auto-publishes).`
    );
  }
}

main().catch((err) => fail(err.message || String(err)));
