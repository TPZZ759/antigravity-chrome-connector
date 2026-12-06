import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const EXT_DIR = path.join(ROOT, "extension");
const DIST_DIR = path.join(ROOT, "dist");

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8"));

assert.equal(manifest.manifest_version, 3, "manifest_version must be 3");
assert.equal(manifest.version, pkg.version, "manifest.json version must match package.json version");

const ALLOW_FILES = [
  "manifest.json",
  "background.js",
  "content-engine.js",
  "panel.html",
  "panel.js",
  "panel.css",
  "icons/icon16.png",
  "icons/icon32.png",
  "icons/icon48.png",
  "icons/icon128.png",
];

// MV3 Chrome Web Store compliance scan
for (const rel of ALLOW_FILES) {
  const full = path.join(EXT_DIR, rel);
  assert.ok(fs.existsSync(full), `Missing required extension file: ${rel}`);
  if (rel.endsWith(".js")) {
    const chk = spawnSync(process.execPath, ["--check", full], { encoding: "utf8" });
    assert.equal(chk.status, 0, `Syntax error in extension/${rel}: ${chk.stderr}`);
    const src = fs.readFileSync(full, "utf8");
    assert.ok(!/\bnew\s+Function\s*\(/.test(src), `MV3 CSP violation: new Function() found in extension/${rel}`);
    assert.ok(!/\beval\s*\(/.test(src), `MV3 CSP violation: eval() found in extension/${rel}`);
  }
}

const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-cws-pack-"));
const outZip = path.join(DIST_DIR, `antigravity-chrome-connector-v${pkg.version}-cws.zip`);
fs.mkdirSync(DIST_DIR, { recursive: true });
if (fs.existsSync(outZip)) fs.unlinkSync(outZip);

try {
  for (const rel of ALLOW_FILES) {
    const dst = path.join(stageDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(EXT_DIR, rel), dst);
  }
  // Explicitly assert no secret config slipped into staging
  assert.ok(!fs.existsSync(path.join(stageDir, "bridge.config.json")), "bridge.config.json must never be packaged");

  if (process.platform === "win32") {
    const ps = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `Compress-Archive -Path "${path.join(stageDir, "*")}" -DestinationPath "${outZip}" -Force`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(ps.status, 0, `Compress-Archive failed: ${ps.stderr}`);
  } else {
    const z = spawnSync("zip", ["-r", "-q", outZip, "."], { cwd: stageDir, encoding: "utf8" });
    assert.equal(z.status, 0, `zip failed: ${z.stderr}`);
  }

  const size = fs.statSync(outZip).size;
  assert.ok(size > 5000, `CWS zip unexpectedly small (${size} bytes)`);
  console.log(`PASS: Built Chrome Web Store package (${size} bytes): ${outZip}`);
  console.log(`Included ${ALLOW_FILES.length} files (bridge.config.json excluded, 0 eval/new Function).`);
} finally {
  fs.rmSync(stageDir, { recursive: true, force: true });
}
