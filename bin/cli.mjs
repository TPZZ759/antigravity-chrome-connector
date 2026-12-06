#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureConfig } from "../server/config.mjs";
import { probeDirectCdp } from "../server/cdp-fallback.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

const args = process.argv.slice(2);
const cmd = args[0] || "mcp";

function printHelp() {
  console.log(`antigravity-chrome-connector v${pkg.version}

Usage:
  antigravity-chrome-connector [mcp]       Start the stdio MCP server (default)
  antigravity-chrome-connector pair        Print a 6-digit code to pair the Chrome/Brave extension
  antigravity-chrome-connector setup       Register the MCP server and local config (--client antigravity|claude|cursor)
  antigravity-chrome-connector hub         Run the shared localhost WebSocket hub in the foreground
  antigravity-chrome-connector status      Print local hub and direct CDP health
  antigravity-chrome-connector --version   Print package version
  antigravity-chrome-connector --help      Show this help message
`);
}

function requestJson(host, port, urlPath, { method = "GET", headers = {}, body = null, timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host,
        port,
        path: urlPath,
        method,
        timeout: timeoutMs,
        headers: {
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, data: JSON.parse(data || "{}") });
          } catch {
            resolve({ status: res.statusCode, data: { raw: data } });
          }
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Request timed out"));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

async function ensureHub(cfg) {
  try {
    const h = await requestJson(cfg.host, cfg.port, "/health", { timeoutMs: 800 });
    if (h.status === 200 && h.data?.ok) return h.data;
  } catch {}

  const child = spawn(process.execPath, [path.join(ROOT, "server", "hub.mjs")], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      AG_CHROME_PORT: String(cfg.port),
      AG_CHROME_TOKEN: cfg.token,
    },
  });
  child.unref();

  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      const h = await requestJson(cfg.host, cfg.port, "/health", { timeoutMs: 500 });
      if (h.status === 200 && h.data?.ok) return h.data;
    } catch {}
  }
  throw new Error(`Could not start local Hub on http://${cfg.host}:${cfg.port}`);
}

if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  printHelp();
  process.exit(0);
}

if (cmd === "--version" || cmd === "-v" || cmd === "version") {
  console.log(pkg.version);
  process.exit(0);
}

if (cmd === "mcp") {
  await import("../server/mcp-server.mjs");
} else if (cmd === "hub") {
  await import("../server/hub.mjs");
} else if (cmd === "setup") {
  const child = spawn(process.execPath, [path.join(ROOT, "scripts", "setup.mjs"), ...args.slice(1)], {
    stdio: "inherit",
  });
  child.on("exit", (code) => process.exit(code ?? 0));
} else if (cmd === "pair") {
  const cfg = ensureConfig();
  const port = Number(process.env.AG_CHROME_PORT || cfg.port);
  const token = process.env.AG_CHROME_TOKEN || cfg.token;
  await ensureHub({ ...cfg, port, token });
  const res = await requestJson(cfg.host, port, "/pair/start", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status !== 200 || !res.data?.ok) {
    console.error(`Failed to start pairing: ${res.data?.error || `HTTP ${res.status}`}`);
    process.exit(1);
  }
  console.log("");
  console.log("  Antigravity Chrome Connector Pairing");
  console.log(`  Code:   ${res.data.code}`);
  console.log(`  Hub:    ${res.data.wsUrl}`);
  console.log(`  Valid:  ${Math.round((res.data.expiresInSec || 300) / 60)} minutes (single use)`);
  console.log("");
  console.log("  Open the Antigravity Chrome Connector extension popup and enter this code.");
  console.log("");
} else if (cmd === "status") {
  const cfg = ensureConfig();
  const port = Number(process.env.AG_CHROME_PORT || cfg.port);
  let hub = { ok: false };
  try {
    const r = await requestJson(cfg.host, port, "/health", { timeoutMs: 800 });
    hub = r.data;
  } catch {}
  const directCdp = await probeDirectCdp();
  console.log(JSON.stringify({ version: pkg.version, hub, directCdp }, null, 2));
} else {
  console.error(`Unknown command: ${cmd}\n`);
  printHelp();
  process.exit(1);
}
